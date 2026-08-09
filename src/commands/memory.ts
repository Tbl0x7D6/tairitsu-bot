import {
  param,
  seg,
  type Context,
  type milky,
  type Session,
} from "@fraqjs/fraq";
import { AiService } from "@fraqjs/plugin-ai";
import { TakumiService } from "@fraqjs/plugin-takumi";
import { runMemoryCommandAudit } from "../agent/memory-command-audit.js";
import {
  getEnabledIds,
  type AppConfig,
  type SecurityConfig,
} from "../config.js";
import type { Memory } from "../memory/index.js";
import type {
  MemoryEditOperation,
  MemoryItem,
  MemoryOwnerType,
} from "../memory/types.js";
import { formatMemoryText, renderMemoryCards } from "../ui/memory-card.js";

const PERSONAL_ROOT = "#memory";
const GROUP_ROOT = "#group-memory";
const HELP_ROOT = "#help";
const MAX_CONTENT_LENGTH = 500;

export interface MemoryCommandOptions {
  config: AppConfig;
  getMemory(): Memory | undefined;
}

function firstCommandToken(
  segments: readonly milky.IncomingSegment[],
  selfId: number,
): string | undefined {
  let mentionAllowed = true;
  for (const segment of segments) {
    if (segment.type === "text") {
      const token = segment.data.text.trimStart().split(/\s/, 1)[0];
      if (token) return token;
      continue;
    }
    if (
      mentionAllowed &&
      segment.type === "mention" &&
      segment.data.user_id === selfId
    ) {
      mentionAllowed = false;
      continue;
    }
    return undefined;
  }
  return undefined;
}

/** Used by App.handle to keep deterministic commands out of the LLM pipeline. */
export function isBotCommandMessage(
  message: milky.IncomingMessage,
  selfId: number,
): boolean {
  if (message.message_scene !== "group") return false;
  const token = firstCommandToken(message.segments, selfId);
  return token === HELP_ROOT || token === PERSONAL_ROOT || token === GROUP_ROOT;
}

function groupMessage(
  session: Session,
): milky.IncomingGroupMessage | undefined {
  return session.raw.message_scene === "group" ? session.raw : undefined;
}

function isGroupMemoryAdmin(
  message: milky.IncomingGroupMessage,
  config: AppConfig,
): boolean {
  return (
    message.group_member.role === "owner" ||
    message.group_member.role === "admin" ||
    (config.sessions[String(message.peer_id)]?.admins ?? []).includes(
      message.sender_id,
    )
  );
}

function normalizeContent(content: string): string | undefined {
  const normalized = content.trim();
  return normalized.length > 0 && normalized.length <= MAX_CONTENT_LENGTH
    ? normalized
    : undefined;
}

function validId(id: number): boolean {
  return Number.isSafeInteger(id) && id > 0;
}

function operationError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("does not exist")) return "没有找到这条记忆。";
  if (message.includes("another owner") || message.includes("another session"))
    return "这条记忆不属于当前操作范围。";
  if (message.includes("limit exceeded"))
    return "记忆数量已达到上限，请先删除或合并旧条目。";
  if (message.includes("UNIQUE") || message.includes("unique"))
    return "相同内容的记忆已经存在。";
  return "记忆操作失败，请稍后重试。";
}

async function requireMemory(
  session: Session,
  getMemory: () => Memory | undefined,
): Promise<Memory | undefined> {
  const memory = getMemory();
  if (!memory) {
    await session.reply("记忆功能当前未启用。", { withQuote: true });
    return undefined;
  }
  return memory;
}

async function requireAdmin(
  session: Session,
  config: AppConfig,
): Promise<milky.IncomingGroupMessage | undefined> {
  const message = groupMessage(session);
  if (!message || !isGroupMemoryAdmin(message, config)) {
    await session.reply("只有群主、群管理员或 Bot 管理员可以编辑群记忆。", {
      withQuote: true,
    });
    return undefined;
  }
  return message;
}

async function auditContent(o: {
  ctx: Context;
  session: Session;
  security: SecurityConfig;
  scope: MemoryOwnerType;
  operation: "add" | "update";
  content: string;
}): Promise<boolean> {
  try {
    const result = await runMemoryCommandAudit({
      model: o.ctx.resolve(AiService).model(o.security.auditModel),
      scope: o.scope,
      operation: o.operation,
      content: o.content,
      config: o.security,
    });
    if (result.passed) return true;
    // Do not echo an untrusted model reason: rejected content may have tried to
    // smuggle itself back into the group through that field.
    await o.session.reply("审核未通过，内容不适合保存为长期记忆。", {
      withQuote: true,
    });
  } catch (error) {
    o.ctx.logger.warn("Memory command audit failed closed", error);
    await o.session.reply("审核服务暂时不可用，内容未保存。", {
      withQuote: true,
    });
  }
  return false;
}

async function sendMemoryList(o: {
  ctx: Context;
  session: Session;
  title: string;
  subtitle: string;
  items: readonly MemoryItem[];
}): Promise<void> {
  try {
    const buffers = await renderMemoryCards({
      takumi: o.ctx.resolve(TakumiService),
      title: o.title,
      subtitle: o.subtitle,
      items: o.items,
    });
    await o.session.reply(
      buffers.map((buffer) =>
        seg.image(`base64://${buffer.toString("base64")}`, {
          summary: o.title,
        }),
      ),
      { withQuote: true },
    );
  } catch (error) {
    o.ctx.logger.warn(
      "Failed to render memory card; using text fallback",
      error,
    );
    await o.session.reply(formatMemoryText(o.title, o.items), {
      withQuote: true,
    });
  }
}

async function applyEdit(o: {
  session: Session;
  memory: Memory;
  ownerType: MemoryOwnerType;
  operation: MemoryEditOperation;
}): Promise<void> {
  const message = groupMessage(o.session);
  if (!message) return;
  try {
    const result =
      o.ownerType === "person"
        ? await o.memory.editPersonManually({
            personId: message.sender_id,
            peerId: message.peer_id,
            triggerSeq: message.message_seq,
            operations: [o.operation],
          })
        : await o.memory.editSessionManually({
            peerId: message.peer_id,
            triggerSeq: message.message_seq,
            operations: [o.operation],
          });
    if (result.changed === 0) {
      await o.session.reply("没有发生变更；相同内容可能已经存在。", {
        withQuote: true,
      });
      return;
    }
    const target = o.ownerType === "person" ? "个人记忆" : "群记忆";
    if (o.operation.op === "add")
      await o.session.reply(`${target}已添加。`, { withQuote: true });
    else if (o.operation.op === "update")
      await o.session.reply(`${target} #${o.operation.id} 已更新。`, {
        withQuote: true,
      });
    else
      await o.session.reply(`${target} #${o.operation.id} 已删除。`, {
        withQuote: true,
      });
  } catch (error) {
    await o.session.reply(operationError(error), { withQuote: true });
  }
}

function usage(ownerType: MemoryOwnerType): string {
  const root = ownerType === "person" ? PERSONAL_ROOT : GROUP_ROOT;
  return [
    `${root}`,
    `${root} add <content>`,
    `${root} update <id> <content>`,
    `${root} delete <id>`,
  ].join("\n");
}

function helpText(message: milky.IncomingGroupMessage, config: AppConfig) {
  const sections = ["可用命令", "", "个人记忆", usage("person")];
  if (isGroupMemoryAdmin(message, config)) {
    sections.push("", "群记忆（管理员）", usage("session"));
  }
  if (!config.memory.enabled) {
    sections.push("", "记忆功能当前未启用。");
  }
  return sections.join("\n");
}

export function registerMemoryCommands(
  ctx: Context,
  options: MemoryCommandOptions,
): void {
  const enabledIds = getEnabledIds(options.config);
  const previousActivationResolver = ctx.routeActivationResolver;
  ctx.router.setActivationResolver((route, session) => {
    const root =
      route.path[0] ?? (route.type === "command" ? route.name : undefined);
    if (root === HELP_ROOT || root === PERSONAL_ROOT || root === GROUP_ROOT)
      return [{ type: "direct" }, { type: "mention" }];
    return previousActivationResolver(route, session);
  });

  const router = ctx.router.filter((session) => {
    const message = groupMessage(session);
    return (
      message !== undefined &&
      (enabledIds.size === 0 || enabledIds.has(message.peer_id))
    );
  });

  router
    .command(HELP_ROOT)
    .describe("查看可用群聊命令")
    .execute(async (session) => {
      const message = groupMessage(session);
      if (!message) return;
      await session.reply(helpText(message, options.config), {
        withQuote: true,
      });
    });

  router
    .command(PERSONAL_ROOT)
    .describe("查看自己在当前群可见的长期记忆")
    .execute(async (session) => {
      const message = groupMessage(session);
      const memory = await requireMemory(session, options.getMemory);
      if (!message || !memory) return;
      const items = await memory.readPersonForGroup(
        message.sender_id,
        message.peer_id,
      );
      await sendMemoryList({
        ctx,
        session,
        title: "Memory",
        subtitle: `${items.length} / ${options.config.memory.maxItemsPerPerson} · 当前群可见`,
        items,
      });
    });

  const personal = router.group(PERSONAL_ROOT);
  personal
    .command("add")
    .arg("content", param.greedy())
    .execute(async (session, { content }) => {
      const normalized = normalizeContent(content);
      if (!normalized) {
        await session.reply(`内容必须为 1–${MAX_CONTENT_LENGTH} 个字符。`, {
          withQuote: true,
        });
        return;
      }
      const memory = await requireMemory(session, options.getMemory);
      if (
        !memory ||
        !(await auditContent({
          ctx,
          session,
          security: options.config.security,
          scope: "person",
          operation: "add",
          content: normalized,
        }))
      )
        return;
      await applyEdit({
        session,
        memory,
        ownerType: "person",
        operation: { op: "add", content: normalized },
      });
    });
  personal
    .command("update")
    .arg("id", param.num())
    .arg("content", param.greedy())
    .execute(async (session, { id, content }) => {
      const normalized = normalizeContent(content);
      if (!validId(id) || !normalized) {
        await session.reply(usage("person"), { withQuote: true });
        return;
      }
      const memory = await requireMemory(session, options.getMemory);
      if (
        !memory ||
        !(await auditContent({
          ctx,
          session,
          security: options.config.security,
          scope: "person",
          operation: "update",
          content: normalized,
        }))
      )
        return;
      await applyEdit({
        session,
        memory,
        ownerType: "person",
        operation: { op: "update", id, content: normalized },
      });
    });
  personal
    .command("delete")
    .arg("id", param.num())
    .execute(async (session, { id }) => {
      if (!validId(id)) {
        await session.reply(usage("person"), { withQuote: true });
        return;
      }
      const memory = await requireMemory(session, options.getMemory);
      if (!memory) return;
      await applyEdit({
        session,
        memory,
        ownerType: "person",
        operation: { op: "delete", id },
      });
    });
  personal
    .rawPattern()
    .arg("rest", param.catchAll())
    .execute(async (session) => {
      await session.reply(usage("person"), { withQuote: true });
    });

  router
    .command(GROUP_ROOT)
    .describe("查看当前群的公共长期记忆")
    .execute(async (session) => {
      const message = await requireAdmin(session, options.config);
      if (!message) return;
      const memory = await requireMemory(session, options.getMemory);
      if (!memory) return;
      const items = await memory.readSessionForGroup(message.peer_id);
      await sendMemoryList({
        ctx,
        session,
        title: "Group Memory",
        subtitle: `${items.length} / ${options.config.memory.maxItemsPerSession} · 管理员可编辑`,
        items,
      });
    });

  const group = router.group(GROUP_ROOT);
  group
    .command("add")
    .arg("content", param.greedy())
    .execute(async (session, { content }) => {
      if (!(await requireAdmin(session, options.config))) return;
      const normalized = normalizeContent(content);
      if (!normalized) {
        await session.reply(`内容必须为 1–${MAX_CONTENT_LENGTH} 个字符。`, {
          withQuote: true,
        });
        return;
      }
      const memory = await requireMemory(session, options.getMemory);
      if (
        !memory ||
        !(await auditContent({
          ctx,
          session,
          security: options.config.security,
          scope: "session",
          operation: "add",
          content: normalized,
        }))
      )
        return;
      await applyEdit({
        session,
        memory,
        ownerType: "session",
        operation: { op: "add", content: normalized },
      });
    });
  group
    .command("update")
    .arg("id", param.num())
    .arg("content", param.greedy())
    .execute(async (session, { id, content }) => {
      if (!(await requireAdmin(session, options.config))) return;
      const normalized = normalizeContent(content);
      if (!validId(id) || !normalized) {
        await session.reply(usage("session"), { withQuote: true });
        return;
      }
      const memory = await requireMemory(session, options.getMemory);
      if (
        !memory ||
        !(await auditContent({
          ctx,
          session,
          security: options.config.security,
          scope: "session",
          operation: "update",
          content: normalized,
        }))
      )
        return;
      await applyEdit({
        session,
        memory,
        ownerType: "session",
        operation: { op: "update", id, content: normalized },
      });
    });
  group
    .command("delete")
    .arg("id", param.num())
    .execute(async (session, { id }) => {
      if (!(await requireAdmin(session, options.config))) return;
      if (!validId(id)) {
        await session.reply(usage("session"), { withQuote: true });
        return;
      }
      const memory = await requireMemory(session, options.getMemory);
      if (!memory) return;
      await applyEdit({
        session,
        memory,
        ownerType: "session",
        operation: { op: "delete", id },
      });
    });
  group
    .rawPattern()
    .arg("rest", param.catchAll())
    .execute(async (session) => {
      if (!(await requireAdmin(session, options.config))) return;
      await session.reply(usage("session"), { withQuote: true });
    });
}
