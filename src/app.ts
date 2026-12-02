import { randomUUID } from "node:crypto";
import { seg, type Context, type milky } from "@fraqjs/fraq";
import { AiService } from "@fraqjs/plugin-ai";
import type { AppConfig } from "./config.js";
import { getEnabledIds, NUDGE_REPLY_WEIGHT_TOTAL } from "./config.js";
import type { Obs } from "./obs/index.js";
import { containerRegistry } from "./sandbox/registry.js";
import { RunScope } from "./sandbox/manager.js";
import { buildTools } from "./tools/index.js";
import type { QQContext, Scene } from "./tools/index.js";
import { createMainAgent } from "./agent/main-agent.js";
import { wrapLanguageModel, type ModelMessage } from "ai";
import {
  createObsMiddleware,
  isWrappableLanguageModel,
} from "./obs/model-middleware.js";
import { runAgent } from "./agent/runner.js";
import { runOutputAudit } from "./agent/output-audit.js";
import type { MutableAgentPhase } from "./agent/phase.js";
import {
  runTonePassAndSend,
  runTonePassAndForward,
} from "./agent/tone-pass.js";
import { buildSystemPrompt } from "./prompt/persona.js";
import { MEMORY_MAINTENANCE_PROMPT } from "./prompt/memory.js";
import { MEMORY_WRITE_TOOLS } from "./tools/memory.js";
import { Memory } from "./memory/index.js";
import { KnowledgeRegistry } from "./knowledge/index.js";
import { buildTonePrompt } from "./prompt/tone.js";
import {
  createChatMessage,
  createSelfTextMessage,
  mergeMessages,
  type ChatMessage,
  type StoredMessage,
} from "./preprocess/chat.js";
import { MessageResources } from "./preprocess/resources.js";
import { HistoryCache } from "./session/history-cache.js";
import {
  extractContent,
  isMentioned,
  hasText,
  isReplyToBot,
} from "./util/segments.js";
import { isBotCommandMessage } from "./commands/memory.js";

type Msg = milky.IncomingMessage;
type Delivery = { text: string; messageSeq: number };
type DeliveryResult = { text: string; deliveries: Delivery[]; ok: boolean };

/**
 * Application core: processes a QQ message through the full pipeline
 * (gate → preprocess → agent → reply), emitting observable events at each
 * join point. Each message gets an independent sandbox (lifecycle tied to processing).
 */
export class App {
  selfId = 0;
  private readonly enabledIds: Set<number> | null;
  private readonly history: HistoryCache;
  private readonly historyPrimes = new Map<string, Promise<void>>();
  private readonly inFlight = new Set<Promise<void>>();
  private accepting = true;
  private readonly knowledge: KnowledgeRegistry;
  private memory?: Memory;

  /** Memory system (undefined when disabled). Injected into obs server for memory edit endpoints. */
  get memorySystem(): Memory | undefined {
    return this.memory;
  }

  /** Called by the memory runtime plugin during Context startup, before event sources connect. */
  setMemory(memory: Memory): void {
    this.memory = memory;
  }

  constructor(
    private readonly ctx: Context,
    private readonly config: AppConfig,
    private readonly obs: Obs,
  ) {
    this.enabledIds = getEnabledIds(config);
    this.history = new HistoryCache(config.session.historyMax);
    const selectedKnowledgeBases = Object.values(config.sessions).flatMap(
      (session) =>
        session.knowledge && session.knowledge.enabled !== false
          ? [session.knowledge.base]
          : [],
    );
    this.knowledge = new KnowledgeRegistry(
      config.knowledge,
      selectedKnowledgeBases,
    );
  }

  /** Lazy-resolved: AiService is provided by AiPlugin during ctx.start(). */
  private get ai(): AiService {
    return this.ctx.resolve(AiService);
  }

  async setup(): Promise<void> {
    const info = await this.ctx.client.get_login_info();
    this.selfId = info.uin;
  }

  /** Registered on ctx.on("message_receive"). */
  handle = async (event: milky.MessageReceiveEvent): Promise<void> => {
    if (!this.accepting) return;
    // Every OneBot v11 event carries self_id, and the transport only connects during
    // ctx.start() — before get_login_info() can run — so trust the event instead of
    // blocking on startup login (blocking here also delays history priming).
    this.selfId = event.self_id;
    const work = this.handleMessage(event);
    this.inFlight.add(work);
    try {
      await work;
    } finally {
      this.inFlight.delete(work);
    }
  };

  private async handleMessage(event: milky.MessageReceiveEvent): Promise<void> {
    const message = event.data;
    if (message.message_scene === "temp") return; // temporary sessions not supported
    if (message.sender_id === this.selfId) return;
    // Fraq's Router owns deterministic commands. Keep them out of chat history,
    // the LLM run, output audit, tone pass, and background memory maintenance.
    if (isBotCommandMessage(message, this.selfId)) return;

    const scene: Scene = message.message_scene;
    const peerId = message.peer_id;
    const senderId = message.sender_id;
    const groupId = scene === "group" ? message.peer_id : undefined;
    const senderName = this.nameOf(message);
    const content = extractContent(message.segments);
    const mentioned = isMentioned(message.segments, this.selfId);

    await this.ensureHistoryPrimed(scene, peerId, message.message_seq);
    const historySnapshot = this.history.get(scene, peerId);

    const triggerMsg = createChatMessage(message);
    this.history.push(scene, peerId, triggerMsg);

    if (
      !this.shouldTrigger({
        scene,
        peerId,
        segments: message.segments,
        mentioned,
      })
    )
      return;

    await this.run({
      message,
      scene,
      peerId,
      senderId,
      groupId,
      senderName,
      content,
      historySnapshot,
      triggerMsg,
    });
  }

  /** Stop accepting new runs and let active replies plus queued memory maintenance finish. */
  async drain(): Promise<void> {
    this.accepting = false;
    await Promise.allSettled([...this.inFlight]);
    await this.memory?.drainMaintenance();
  }

  /** Registered on ctx.on("group_nudge"). Responds only when this bot is poked. */
  handleGroupNudge = async (event: milky.GroupNudgeEvent): Promise<void> => {
    this.selfId = event.self_id;
    const {
      group_id: groupId,
      sender_id: senderId,
      receiver_id: receiverId,
    } = event.data;

    if (senderId === this.selfId) return;
    if (receiverId !== this.selfId) return;
    if (this.enabledIds && !this.enabledIds.has(groupId)) return;
    if (!this.config.bot.groupChatEnabled) return;

    const message = this.pickNudgeReply(groupId);
    if (!message) return;

    try {
      await this.ctx.client.send_group_message({
        group_id: groupId,
        message: [{ type: "text", data: { text: message } }],
      });
    } catch (e) {
      console.warn(
        `[tairitsu] group_nudge: failed to send reply to group ${groupId}:`,
        (e as Error).message,
      );
    }
  };

  // Gate & trigger logic

  private shouldTrigger(o: {
    scene: Scene;
    peerId: number;
    segments: readonly milky.IncomingSegment[];
    mentioned: boolean;
  }): boolean {
    // Session entries form a group allowlist; private chats are controlled separately below.
    if (
      o.scene === "group" &&
      this.enabledIds &&
      !this.enabledIds.has(o.peerId)
    )
      return false;
    // Scene gate
    if (o.scene === "group" && !this.config.bot.groupChatEnabled) return false;
    if (o.scene === "friend" && !this.config.bot.privateChatEnabled)
      return false;
    // Trigger conditions (hard-coded, no longer configurable):
    //  - Group: mention bot or reply to bot
    //  - Friend: must contain real text (image-only / file-only / mention-only don't trigger)
    if (o.scene === "group")
      return o.mentioned || isReplyToBot(o.segments, this.selfId);
    return hasText(o.segments);
  }

  private async run(o: {
    message: Msg;
    scene: Scene;
    peerId: number;
    senderId: number;
    groupId?: number;
    senderName: string;
    content: string;
    historySnapshot: ChatMessage[];
    triggerMsg: ChatMessage;
  }): Promise<void> {
    const runId = randomUUID();
    const started = Date.now();
    await this.sendTriggerNudge(o.scene, o.groupId, o.senderId, runId);
    // One official resource namespace is shared by fixed context and all tools in this run.
    const resources = new MessageResources();
    const prompt = await mergeMessages(
      this.ctx,
      o.historySnapshot,
      o.triggerMsg,
      o.scene,
      o.peerId,
      resources,
    );
    this.obs.emit({
      type: "run.start",
      runId,
      scene: o.scene,
      peerId: o.peerId,
      senderId: o.senderId,
      userName: o.senderName,
      input: o.content,
      prompt,
    });

    const manager = containerRegistry.get(o.scene, o.peerId);
    const scope = new RunScope(manager);
    try {
      // Bot's own group authority (admin/owner?) decides whether group-management tools mount and
      // whether session masters take effect. Fetched live each run (protocol client caches member info,
      // so it's cheap); degrades to non-admin on fetch failure (tools simply won't mount — never falsely escalate).
      const { botIsAdmin, masters } =
        o.scene === "group" && o.groupId != null
          ? await this.resolveGroupAuthority(o.groupId)
          : { botIsAdmin: false, masters: new Set<number>() };
      const qq: QQContext = {
        ctx: this.ctx,
        client: this.ctx.client,
        scene: o.scene,
        selfId: this.selfId,
        peerId: o.peerId,
        senderId: o.senderId,
        groupId: o.groupId,
        botIsAdmin,
        senderIsMaster: botIsAdmin && masters.has(o.senderId),
      };
      const phase: MutableAgentPhase = { value: "normal" };
      const recentPeople = this.recentPeople(
        o.historySnapshot,
        o.triggerMsg,
        this.config.memory.maxPeople,
      );
      const allowedPersonIds = new Set(
        recentPeople.map((person) => person.senderId),
      );
      let changedItems = 0;
      const tools = buildTools({
        qq,
        scope,
        resources,
        memory: this.memory,
        allowedPersonIds,
        triggerSeq: o.triggerMsg.seq,
        executionGuard: (toolName) => {
          const memoryTool = MEMORY_WRITE_TOOLS.has(toolName);
          if (phase.value === "normal" && memoryTool) {
            return {
              allowed: false,
              reason: "记忆写入只能在后台整理阶段执行",
            };
          }
          if (phase.value === "memory" && !memoryTool) {
            return {
              allowed: false,
              reason: "记忆整理阶段禁止调用非记忆工具",
            };
          }
          return { allowed: true };
        },
        onToolDenied: (toolName, reason) =>
          this.obs.emit({
            type: "tool.denied",
            runId,
            agentPhase: phase.value,
            toolName,
            reason,
          }),
        onMemoryChanged: (count) => {
          changedItems += count;
        },
        knowledge:
          o.scene === "group" && o.groupId != null
            ? this.resolveKnowledge(o.groupId)
            : undefined,
        webSearch: this.config.webSearch.enabled
          ? {
              apiKey:
                process.env.DEEPSEEK_API_KEY || this.config.webSearch.apiKey,
              baseURL: this.config.webSearch.baseURL,
              model: this.config.webSearch.model,
              maxResults: this.config.webSearch.maxResults,
              maxOutputTokens: this.config.webSearch.maxOutputTokens,
              timeoutMs: this.config.webSearch.timeoutMs,
            }
          : undefined,
        visionModel: this.ai.hasModel("vision")
          ? this.ai.model("vision")
          : undefined,
      });
      const memoryData = await this.memory?.buildSection(
        o.peerId,
        o.scene,
        recentPeople,
      );
      const memorySection = memoryData?.section;
      if (memoryData) {
        this.obs.emit({
          type: "memory.inject",
          runId,
          senderId: o.senderId,
          senderName: o.senderName,
          sessionKey: memoryData.sessionKey,
          sessionItems: memoryData.sessionItems,
          people: memoryData.people,
          section: memoryData.section,
        });
      }
      const instructions = buildSystemPrompt(
        {
          botName: this.config.bot.botName,
          selfId: this.selfId,
          scene: o.scene,
          groupId: o.groupId,
          botIsAdmin,
          senderId: o.senderId,
          webSearchEnabled: this.config.webSearch.enabled,
          senderIsMaster: botIsAdmin && masters.has(o.senderId),
        },
        memorySection,
      );
      const baseModel = this.ai.model("agent");
      const model =
        this.config.obs.enabled && isWrappableLanguageModel(baseModel)
          ? wrapLanguageModel({
              model: baseModel,
              middleware: createObsMiddleware(
                this.obs,
                runId,
                () => phase.value,
              ),
            })
          : baseModel;
      const agent = createMainAgent({
        model,
        instructions,
        tools,
        maxSteps: this.config.agent.maxSteps,
        maintenanceMaxSteps: this.config.memory.maintenanceMaxSteps,
        getPhase: () => phase.value,
        thinking: this.config.thinking.agent,
      });

      const baseMessages: ModelMessage[] = [{ role: "user", content: prompt }];
      const result = await runAgent(
        agent,
        { messages: baseMessages },
        this.obs,
        runId,
        { phase: "normal", captureResponseMessages: true },
      );

      let finalReply = result.reply;
      let deliveryOk = true;
      if (result.reply) {
        const delivered = await this.deliverReply(
          result.reply,
          o.message,
          runId,
        );
        finalReply = delivered.text;
        deliveryOk = delivered.ok;
        for (const delivery of delivered.deliveries) {
          this.history.push(
            o.scene,
            o.peerId,
            createSelfTextMessage({
              scene: o.scene,
              peerId: o.peerId,
              selfId: this.selfId,
              botName: this.config.bot.botName,
              text: delivery.text,
              seq: delivery.messageSeq,
            }),
          );
        }
      }
      this.obs.emit({
        type: "run.finish",
        runId,
        ok: deliveryOk,
        durationMs: Date.now() - started,
        reply: finalReply,
        steps: result.steps,
        usage: result.usage,
      });
      if (this.memory) {
        phase.value = "memory";
        const maintenanceMessages: ModelMessage[] = [
          ...baseMessages,
          ...result.responseMessages,
          { role: "user", content: MEMORY_MAINTENANCE_PROMPT },
        ];
        void this.memory
          .enqueueMaintenance(o.peerId, async () => {
            const maintenanceStarted = Date.now();
            this.obs.emit({
              type: "memory.maintenance.start",
              runId,
              agentPhase: "memory",
            });
            try {
              const maintenance = await runAgent(
                agent,
                { messages: maintenanceMessages },
                this.obs,
                runId,
                { phase: "memory", discardTextOutput: true },
              );
              const hit =
                maintenance.usage.promptCacheHitTokens ??
                maintenance.usage.cacheReadTokens;
              const miss =
                maintenance.usage.promptCacheMissTokens ??
                maintenance.usage.noCacheTokens;
              this.obs.emit({
                type: "memory.maintenance.finish",
                runId,
                agentPhase: "memory",
                ok: true,
                steps: maintenance.steps,
                changedItems,
                inputTokens: maintenance.usage.inputTokens,
                outputTokens: maintenance.usage.outputTokens,
                promptCacheHitTokens: hit,
                promptCacheMissTokens: miss,
                cacheHitRatio:
                  hit !== undefined && miss !== undefined && hit + miss > 0
                    ? hit / (hit + miss)
                    : undefined,
                durationMs: Date.now() - maintenanceStarted,
              });
            } catch (error) {
              this.obs.emit({
                type: "memory.maintenance.finish",
                runId,
                agentPhase: "memory",
                ok: false,
                steps: 0,
                changedItems,
                inputTokens: 0,
                outputTokens: 0,
                durationMs: Date.now() - maintenanceStarted,
                error: (error as Error).message,
              });
            }
          })
          .catch(() => undefined);
      }
    } catch (e) {
      const err = e as Error;
      this.obs.emit({
        type: "run.error",
        runId,
        message: err.message,
        stack: err.stack,
      });
      this.obs.emit({
        type: "run.finish",
        runId,
        ok: false,
        durationMs: Date.now() - started,
      });
    } finally {
      this.obs.emit({
        type: "sandbox",
        runId,
        action: "detach",
        detail: scope.currentId ?? undefined,
      });
      o.triggerMsg.containerId = scope.currentId ?? undefined;
      scope.detach();
    }
  }

  /** Best-effort acknowledgement sent before any reply-producing work for a triggered run. */
  private async sendTriggerNudge(
    scene: Scene,
    groupId: number | undefined,
    senderId: number,
    runId: string,
  ): Promise<void> {
    if (!this.config.bot.nudgeOnTrigger) return;
    const started = Date.now();
    try {
      if (scene === "group") {
        if (groupId == null) return;
        await this.ctx.client.send_group_nudge({
          group_id: groupId,
          user_id: senderId,
        });
      } else {
        await this.ctx.client.send_friend_nudge({
          user_id: senderId,
          is_self: false,
        });
      }
      this.obs.emit({
        type: "interaction.nudge",
        runId,
        scene,
        targetId: senderId,
        ok: true,
        durationMs: Date.now() - started,
      });
    } catch (error) {
      const message = (error as Error).message;
      console.warn(
        `[tairitsu] trigger nudge failed for ${scene} user ${senderId}:`,
        message,
      );
      this.obs.emit({
        type: "interaction.nudge",
        runId,
        scene,
        targetId: senderId,
        ok: false,
        durationMs: Date.now() - started,
        error: message,
      });
    }
  }

  /** Current sender first, then other recent-window people by last appearance. */
  private recentPeople(
    history: ChatMessage[],
    trigger: ChatMessage,
    limit: number,
  ): { senderId: number; senderName: string }[] {
    const people: { senderId: number; senderName: string }[] = [];
    const seen = new Set<number>();
    for (const message of [trigger, ...[...history].reverse()]) {
      if (seen.has(message.senderId)) continue;
      seen.add(message.senderId);
      people.push({
        senderId: message.senderId,
        senderName: message.senderName,
      });
      if (people.length >= limit) break;
    }
    return people;
  }

  /**
   * Deliver a reply: by default runs tone pass (streaming, segmented send).
   * Falls back to raw single send when tone is disabled or model unavailable.
   * Returns the final text (for run.finish recording).
   */
  private async deliverReply(
    draft: string,
    message: Msg,
    runId: string,
  ): Promise<DeliveryResult> {
    const session = this.ctx.createSession(this.selfId, message);
    const tone = this.config.tone;
    // Audit only the main agent's raw draft. Once approved, tone is trusted to adjust it safely.
    if (
      this.config.security.auditEnabled &&
      !(await this.auditOutput(draft, runId))
    ) {
      return this.sendAuditBlockedFace(session, runId);
    }
    // Trigger message plain text, fed to tone pass as context hint (resolve pronoun ambiguity).
    const triggerText = extractContent(message.segments);

    if (tone.enabled) {
      let toneModel;
      try {
        toneModel = this.ai.model(tone.model);
      } catch (e) {
        console.warn(
          `[tairitsu] tone: model alias "${tone.model}" not found, falling back to raw draft:`,
          (e as Error).message,
        );
      }
      if (toneModel) {
        const scene = message.message_scene;
        const groupId = scene === "group" ? message.peer_id : undefined;
        // Forward mode: group chat + exceeds threshold. Friend doesn't use forward (can receive long messages).
        const useForward =
          shouldForwardReply(scene, draft.length, tone.forwardThreshold) &&
          groupId != null;

        try {
          if (useForward) {
            let forwardDelivery: DeliveryResult = {
              text: "",
              deliveries: [],
              ok: false,
            };
            // Forward mode collects tone output, then sends the notification and forward card.
            // forwardSend callback includes fallback to segmented send on transport failure.
            const r = await runTonePassAndForward({
              model: toneModel,
              draft,
              system: buildTonePrompt(
                this.config.bot.botName,
                tone.maxSegments,
                triggerText,
              ),
              config: tone,
              obs: this.obs,
              runId,
              notify: async () => {
                const sendStart = Date.now();
                try {
                  // Reply+@ notification: empty text segment array + withMention + withQuote → fraq pushes reply+mention, no body.
                  await session.reply([], {
                    withMention: true,
                    withQuote: true,
                  });
                  this.obs.emit({
                    type: "reply.send",
                    runId,
                    index: 0,
                    text: "",
                    ok: true,
                    durationMs: Date.now() - sendStart,
                  });
                  return true;
                } catch {
                  this.obs.emit({
                    type: "reply.send",
                    runId,
                    index: 0,
                    text: "",
                    ok: false,
                    durationMs: Date.now() - sendStart,
                  });
                  return false;
                }
              },
              forwardSend: async (segments, fullText) => {
                forwardDelivery = await this.sendForwardOrFallback(
                  groupId!,
                  segments,
                  fullText,
                  session,
                  runId,
                );
                return forwardDelivery.ok;
              },
            });
            if (r.ok)
              return {
                text: r.text,
                deliveries: forwardDelivery.deliveries,
                ok: true,
              };
            if (forwardDelivery.deliveries.length > 0)
              return {
                text: r.text,
                deliveries: forwardDelivery.deliveries,
                ok: false,
              };
            // The raw draft already passed audit before tone started.
            return this.sendRawDraft(draft, session, runId);
          }
          const r = await runTonePassAndSend({
            model: toneModel,
            draft,
            system: buildTonePrompt(
              this.config.bot.botName,
              tone.maxSegments,
              triggerText,
            ),
            config: tone,
            session,
            obs: this.obs,
            runId,
            quote: true,
          });
          if (!r.ok) {
            // A partial send must not be followed by the complete raw draft, which would duplicate content.
            if (r.sent > 0)
              return { text: r.text, deliveries: r.deliveries, ok: false };
            return this.sendRawDraft(draft, session, runId);
          }
          return { text: r.text, deliveries: r.deliveries, ok: true };
        } catch (e) {
          console.warn(
            `[tairitsu] tone: unexpected error, falling back to raw draft:`,
            (e as Error).message,
          );
        }
      }
    }

    // Tone-disabled and fallback paths reuse the raw draft that already passed audit.
    return this.sendRawDraft(draft, session, runId);
  }

  /** Output audit is fail-closed: model, timeout, or schema errors all block delivery. */
  private async auditOutput(output: string, runId: string): Promise<boolean> {
    const config = this.config.security;
    const started = Date.now();
    try {
      const model = this.ai.model(config.auditModel);
      const result = await runOutputAudit({ model, output, config });
      this.obs.emit({
        type: "audit",
        runId,
        phase: "output",
        passed: result.passed,
        reason: result.reason,
        model: config.auditModel,
        usage: result.usage,
        durationMs: result.durationMs,
      });
      return result.passed;
    } catch (error) {
      const message = (error as Error).message;
      console.warn(`[tairitsu] output audit failed closed:`, message);
      this.obs.emit({
        type: "audit",
        runId,
        phase: "output",
        passed: false,
        reason: "审计服务异常，按失败关闭策略拦截",
        model: config.auditModel,
        durationMs: Date.now() - started,
        error: message,
      });
      return false;
    }
  }

  /** Replace a blocked reply with one configured QQ face segment. */
  private async sendAuditBlockedFace(
    session: ReturnType<Context["createSession"]>,
    runId: string,
  ): Promise<DeliveryResult> {
    const faceId = this.config.security.auditBlockedFaceId;
    const started = Date.now();
    try {
      await session.reply([seg.face(faceId)], { withQuote: true });
      this.obs.emit({
        type: "reply.send",
        runId,
        index: 0,
        text: `[face:${faceId}]`,
        ok: true,
        durationMs: Date.now() - started,
      });
      return { text: "", deliveries: [], ok: true };
    } catch {
      this.obs.emit({
        type: "reply.send",
        runId,
        index: 0,
        text: `[face:${faceId}]`,
        ok: false,
        durationMs: Date.now() - started,
      });
      return { text: "", deliveries: [], ok: false };
    }
  }

  /** Raw single send of draft (with quote), emits reply.send event. */
  private async sendRawDraft(
    draft: string,
    session: ReturnType<Context["createSession"]>,
    runId: string,
  ): Promise<DeliveryResult> {
    try {
      const sent = await session.reply(draft, { withQuote: true });
      this.obs.emit({
        type: "reply.send",
        runId,
        index: 0,
        text: draft,
        ok: true,
      });
      return {
        text: draft,
        deliveries:
          Number.isSafeInteger(sent.messageSeq) && sent.messageSeq > 0
            ? [{ text: draft, messageSeq: sent.messageSeq }]
            : [],
        ok: true,
      };
    } catch {
      this.obs.emit({
        type: "reply.send",
        runId,
        index: 0,
        text: draft,
        ok: false,
      });
    }
    return { text: draft, deliveries: [], ok: false };
  }

  /**
   * Pack all segments into a merged forward message (reply+@ notification already sent at tone start).
   * Falls back to segmented send on forward API failure (all segments individually, no tone re-run).
   * Returns success (fallback counts as success).
   */
  private async sendForwardOrFallback(
    groupId: number,
    segments: string[],
    fullText: string,
    session: ReturnType<Context["createSession"]>,
    runId: string,
  ): Promise<DeliveryResult> {
    const totalChars = fullText.length;
    const title = `Reply from ${this.config.bot.botName}`;
    const start = Date.now();
    const gap = this.config.tone.minSegmentGapMs;

    try {
      // Each segment is one sub-message, sender is bot. text segments are constructed directly.
      const forwardedMsgs = segments.map((s) => ({
        user_id: this.selfId,
        sender_name: this.config.bot.botName,
        segments: [{ type: "text" as const, data: { text: s } }],
      }));
      const preview = segments.slice(0, 3).map((s) => s.slice(0, 40));
      const sent = await this.ctx.client.send_group_message({
        group_id: groupId,
        message: [
          seg.forward(forwardedMsgs, {
            title,
            preview,
            summary: `${segments.length} messages`,
          }),
        ],
      });
      this.obs.emit({
        type: "reply.forward",
        runId,
        segments: segments.length,
        title,
        totalChars,
        ok: true,
        durationMs: Date.now() - start,
      });
      return {
        text: fullText,
        deliveries:
          Number.isSafeInteger(sent.message_seq) && sent.message_seq > 0
            ? [{ text: fullText, messageSeq: sent.message_seq }]
            : [],
        ok: true,
      };
    } catch (e) {
      console.warn(
        `[tairitsu] tone: forward send failed, falling back to segmented:`,
        (e as Error).message,
      );
      this.obs.emit({
        type: "reply.forward",
        runId,
        segments: segments.length,
        title,
        totalChars,
        ok: false,
        durationMs: Date.now() - start,
      });
      // Fallback: send each segment individually (notify already pinged, no quote/mention). Index starts at 1 (0 was notify). Don't re-run tone.
      const deliveries: Delivery[] = [];
      let allSent = true;
      for (let i = 0; i < segments.length; i++) {
        if (i > 0) await new Promise((r) => setTimeout(r, gap));
        const sendStart = Date.now();
        try {
          const sent = await session.reply(segments[i]);
          if (Number.isSafeInteger(sent.messageSeq) && sent.messageSeq > 0)
            deliveries.push({ text: segments[i], messageSeq: sent.messageSeq });
          this.obs.emit({
            type: "reply.send",
            runId,
            index: i + 1,
            text: segments[i],
            ok: true,
            durationMs: Date.now() - sendStart,
          });
        } catch {
          allSent = false;
          this.obs.emit({
            type: "reply.send",
            runId,
            index: i + 1,
            text: segments[i],
            ok: false,
            durationMs: Date.now() - sendStart,
          });
        }
      }
      return { text: fullText, deliveries, ok: allSent };
    }
  }

  private nameOf(message: Exclude<Msg, { message_scene: "temp" }>): string {
    if (message.message_scene === "group") {
      return (
        message.group_member.card ||
        message.group_member.nickname ||
        String(message.sender_id)
      );
    }
    return String(message.sender_id);
  }

  /**
   * Resolve the bot's authority in a group: its own role (admin/owner?) and the session-configured
   * masters. masters only take effect when the bot itself is admin/owner, so they're returned empty
   * otherwise. Bot role is fetched live each run (the protocol client caches member info, so this is
   * cheap); on fetch failure we degrade to non-admin (group-management tools simply won't mount —
   * never falsely escalate).
   */
  private pickNudgeReply(groupId: number): string | undefined {
    const config = this.config.sessions[String(groupId)]?.nudgeReplies;
    if (!config || config.enabled === false) return undefined;

    const roll = Math.floor(Math.random() * NUDGE_REPLY_WEIGHT_TOTAL) + 1;
    let cursor = 0;
    for (const entry of config.messages) {
      cursor += entry.weight;
      if (roll <= cursor) return entry.message;
    }

    // Config is validated on startup, but keep a safe fallback in case the object is mutated at runtime.
    return config.messages.at(-1)?.message;
  }

  /** Resolve the one knowledge base selected for this group, if any. */
  private resolveKnowledge(groupId: number) {
    const selected = this.config.sessions[String(groupId)]?.knowledge;
    if (!selected || selected.enabled === false) return undefined;
    const baseConfig = this.config.knowledge.bases[selected.base];
    const base = this.knowledge.get(selected.base);
    if (!baseConfig || !base) {
      // Startup validation and registry loading make this unreachable unless the
      // config object is mutated after construction.
      throw new Error(`knowledge base "${selected.base}" is not available`);
    }
    return {
      base,
      description:
        selected.toolDescription?.trim() || baseConfig.toolDescription,
      maxResults: baseConfig.maxResults,
    };
  }

  private async resolveGroupAuthority(
    groupId: number,
  ): Promise<{ botIsAdmin: boolean; masters: Set<number> }> {
    let botIsAdmin = false;
    try {
      const r = await this.ctx.client.get_group_member_info({
        group_id: groupId,
        user_id: this.selfId,
        no_cache: false,
      });
      botIsAdmin = r.member.role === "owner" || r.member.role === "admin";
    } catch {
      // Degrade safely: unknown role → not admin.
    }
    const masters = new Set<number>(
      botIsAdmin ? (this.config.sessions[String(groupId)]?.admins ?? []) : [],
    );
    return { botIsAdmin, masters };
  }

  private async primeHistory(
    scene: Scene,
    peerId: number,
    currentSeq: number,
  ): Promise<void> {
    try {
      const r = await this.ctx.client.get_history_messages({
        message_scene: scene,
        peer_id: peerId,
        limit: this.config.session.historyMax + 1,
      });
      const msgs: ChatMessage[] = r.messages
        .filter(
          (message): message is StoredMessage =>
            message.message_seq !== currentSeq &&
            message.message_scene !== "temp",
        )
        .map(createChatMessage);
      msgs.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
      this.history.prime(scene, peerId, msgs);
    } catch {
      this.history.markPrimed(scene, peerId); // mark even on failure to avoid retrying every message
    }
  }

  /** Coalesce concurrent first messages so a late prime cannot overwrite a newer trigger. */
  private async ensureHistoryPrimed(
    scene: Scene,
    peerId: number,
    currentSeq: number,
  ): Promise<void> {
    if (this.history.isPrimed(scene, peerId)) return;
    const key = `${scene}:${peerId}`;
    let prime = this.historyPrimes.get(key);
    if (!prime) {
      prime = this.primeHistory(scene, peerId, currentSeq).finally(() => {
        if (this.historyPrimes.get(key) === prime)
          this.historyPrimes.delete(key);
      });
      this.historyPrimes.set(key, prime);
    }
    await prime;
  }
}

/**
 * Determine whether to use merged-forward mode: group chat only + threshold enabled (>0) + draft meets threshold.
 * Pure function by design: friend scenes never trigger, threshold=0 disables, exactly-meeting-threshold triggers.
 */
export function shouldForwardReply(
  scene: string,
  draftLength: number,
  forwardThreshold: number,
): boolean {
  return (
    scene === "group" && forwardThreshold > 0 && draftLength >= forwardThreshold
  );
}
