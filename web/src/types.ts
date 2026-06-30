// ⚠️ 手工镜像自 src/obs/events.ts。修改任一处时同步另一处。
// 后端单测（test/unit.test.ts 的 obs 事件序列化样本）锁住形状防漂移。

export type Scene = "group" | "friend" | "temp";

export interface Base {
  runId: string;
  ts: number;
  seq: number;
}

export type PromptPart =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "tool-call"; toolCallId: string; toolName: string; input: unknown }
  | {
      type: "tool-result";
      toolCallId: string;
      toolName: string;
      output: unknown;
    }
  | { type: "file"; mediaType: string; filename?: string }
  | { type: "unknown"; raw: unknown };

export interface SerializedPromptMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | PromptPart[];
}

export type ObsEvent =
  | (Base & {
      type: "run.start";
      scene: Scene;
      peerId: number;
      senderId: number;
      userName: string;
      input: string;
      prompt?: string;
    })
  | (Base & {
      type: "run.finish";
      ok: boolean;
      durationMs: number;
      reply?: string;
      steps?: number;
      usage?: { inputTokens: number; outputTokens: number };
    })
  | (Base & { type: "run.error"; message: string; stack?: string })
  | (Base & { type: "agent.step"; step: number; finishReason?: string })
  | (Base & { type: "llm.reasoning"; step: number; delta: string })
  | (Base & { type: "llm.text"; step: number; delta: string })
  | (Base & {
      type: "llm.usage";
      step: number;
      inputTokens: number;
      outputTokens: number;
    })
  | (Base & {
      type: "llm.request";
      step?: number;
      callIndex: number;
      provider?: string;
      model: string;
      messages: SerializedPromptMessage[];
    })
  | (Base & {
      type: "tool.call";
      step: number;
      toolName: string;
      callId: string;
      input: unknown;
    })
  | (Base & {
      type: "tool.result";
      step: number;
      toolName: string;
      callId: string;
      ok: boolean;
      output: unknown;
      durationMs: number;
    })
  | (Base & {
      type: "sandbox";
      action: "ensure" | "exec" | "detach" | "destroy";
      detail?: string;
    })
  | (Base & { type: "memory"; userId: string; detail: string })
  | (Base & {
      type: "memory.inject";
      senderId: number;
      senderName: string;
      facts: MemoryFact[];
      observations: { ts: number; summary: string }[];
      section: string;
      groupFacts?: MemoryFact[];
      groupObservations?: { ts: number; summary: string }[];
    })
  | (Base & {
      type: "audit";
      phase: "input" | "output";
      passed: boolean;
      reason: string;
    })
  | (Base & { type: "reply"; scene: Scene; peerId: number; text: string })
  | (Base & {
      type: "tone.start";
      model: string;
      draft: string;
      temperature: number;
    })
  | (Base & { type: "tone.delta"; delta: string })
  | (Base & {
      type: "tone.finish";
      ok: boolean;
      text: string;
      segments: string[];
      sent: number;
      degraded: boolean;
      usage?: { inputTokens: number; outputTokens: number };
      durationMs: number;
    })
  | (Base & {
      type: "reply.send";
      index: number;
      text: string;
      ok: boolean;
      durationMs?: number;
    })
  | (Base & {
      type: "reply.forward";
      segments: number;
      title: string;
      totalChars: number;
      ok: boolean;
      durationMs?: number;
    })
  | (Base & {
      /** 运行被删除（手动/批量清理）。仅广播不落盘，前端收到后从列表移除。 */
      type: "run.delete";
    });

export interface ObsRun {
  runId: string;
  startedAt: number;
  endedAt?: number;
  scene?: Scene;
  peerId?: number;
  senderId?: number;
  userName?: string;
  input?: string;
  prompt?: string;
  reply?: string;
  ok?: boolean;
  events: ObsEvent[];
}

/** 列表用的轻量摘要：不含 events，打开页面只载这个，详情按需拉。 */
export interface RunSummary {
  runId: string;
  startedAt: number;
  endedAt?: number;
  scene?: Scene;
  peerId?: number;
  senderId?: number;
  userName?: string;
  input?: string;
  ok?: boolean;
  /** 事件总数（列表上显示活跃度，不载入事件本体）。 */
  eventCount: number;
}

export interface Snapshot {
  runs: RunSummary[];
  seq: number;
}

// ─── 记忆管理（人工编辑 reflection）────────────────────────────────
/** 记忆列表条目（镜像后端 ReflectionEntry）。 */
export interface ReflectionEntry {
  /** 落盘文件名（去 .json）。编辑/删除原样回传。 */
  key: string;
  kind: "person" | "group";
  scope?: "per_session" | "global";
  senderId?: number;
  peerId?: number;
  /** 场景标签（群/私聊），个人 per_session 推得。 */
  scene?: "group" | "friend";
  updatedAt: number;
  factCount: number;
}

/** 结构化记忆事实（镜像后端 MemoryFact）。 */
export interface MemoryFact {
  text: string;
  ts: number;
}

export interface ReflectionFacts {
  facts: MemoryFact[];
}
