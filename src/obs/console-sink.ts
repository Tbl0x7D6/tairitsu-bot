import type { ObsEvent } from "./events.js";

const DIM = "\x1b[90m";
const YELLOW = "\x1b[33m";
const CYAN = "\x1b[36m";
const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const RESET = "\x1b[0m";

function short(v: unknown, n = 200): string {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  if (!s) return "";
  return s.length > n ? s.slice(0, n) + "…" : s;
}

/** Development-time color printing (gray reasoning, yellow tools, green reply). */
export function consoleSink(e: ObsEvent): void {
  switch (e.type) {
    case "run.start":
      console.log(
        `\n${CYAN}▶ run ${e.runId} [${e.scene}:${e.peerId}] ${e.userName}: ${short(e.input, 120)}${RESET}`,
      );
      break;
    case "llm.request": {
      const msgCount = e.messages.length;
      console.log(
        `${DIM}→ req#${e.callIndex} ${e.provider ?? "?"}/${e.model} msgs=${msgCount}${RESET}`,
      );
      break;
    }
    case "agent.step":
      console.log(`${DIM}— step ${e.step}${RESET}`);
      break;
    case "llm.reasoning":
      process.stdout.write(DIM + e.delta + RESET);
      break;
    case "llm.text":
      process.stdout.write(e.delta);
      break;
    case "tool.call":
      console.log(
        `\n${YELLOW}🔧 ${e.toolName}(${short(e.input, 160)})${RESET}`,
      );
      break;
    case "tool.result":
      console.log(
        `${YELLOW}📦 ${e.toolName} → ${e.ok ? "" : RED + "ERR " + RESET + YELLOW}${short(e.output, 200)} (${e.durationMs}ms)${RESET}`,
      );
      break;
    case "sandbox":
      console.log(
        `${DIM}🐳 sandbox.${e.action}${e.detail ? " " + e.detail : ""}${RESET}`,
      );
      break;
    case "audit":
      console.log(
        `${e.passed ? GREEN : RED}🛡 audit.${e.phase}: ${e.passed ? "pass" : "block"} ${e.reason}${RESET}`,
      );
      break;
    case "memory":
      console.log(`${DIM}🧠 memory[${e.userId}]: ${e.detail}${RESET}`);
      break;
    case "memory.inject": {
      const tag = `${DIM}🧠 memory.inject[${e.senderName}]`;
      const groupPart =
        e.groupFacts || e.groupObservations
          ? ` · group ${e.groupFacts?.length ?? 0}gf/${e.groupObservations?.length ?? 0}co`
          : "";
      const counts = `${DIM} · ${e.facts.length} facts / ${e.observations.length} obs${groupPart}${RESET}`;
      console.log(`${tag}${counts}`);
      break;
    }
    case "reply":
      console.log(
        `\n${GREEN}↩ reply [${e.scene}:${e.peerId}]: ${short(e.text, 200)}${RESET}`,
      );
      break;
    case "tone.start":
      console.log(
        `${DIM}✎ tone ${e.model} temp=${e.temperature} draft: ${short(e.draft, 120)}${RESET}`,
      );
      break;
    case "tone.delta":
      process.stdout.write(DIM + e.delta + RESET);
      break;
    case "tone.finish":
      console.log(
        `\n${e.ok ? GREEN : RED}✓ tone ${e.ok ? "ok" : "fail"} ${e.durationMs}ms segs=${e.segments.length}/${e.sent} sent${e.degraded ? " (degraded)" : ""}${RESET}`,
      );
      break;
    case "reply.send":
      console.log(
        `${e.ok ? GREEN : RED}↩ send[${e.index}]${e.durationMs !== undefined ? ` ${e.durationMs}ms` : ""}: ${short(e.text, 160)}${RESET}`,
      );
      break;
    case "reply.forward":
      console.log(
        `${e.ok ? GREEN : RED}↩ forward[${e.segments}seg/${e.totalChars}ch]${e.durationMs !== undefined ? ` ${e.durationMs}ms` : ""}: ${e.title}${RESET}`,
      );
      break;
    case "run.finish": {
      const u = e.usage
        ? ` tokens ${e.usage.inputTokens}/${e.usage.outputTokens}`
        : "";
      console.log(
        `${e.ok ? GREEN : RED}■ run ${e.runId} ${e.ok ? "ok" : "fail"} ${e.durationMs}ms steps=${e.steps ?? "?"}${u}${RESET}\n`,
      );
      break;
    }
    case "run.error":
      console.log(`${RED}✖ run ${e.runId} error: ${e.message}${RESET}`);
      break;
    default:
      break;
  }
}
