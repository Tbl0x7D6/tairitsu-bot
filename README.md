# Tairitsu-bot

LLM-powered QQ chatbot speaking **OneBot v11** on top of the **fraq** kernel + **Vercel AI SDK** (`ToolLoopAgent`) + **Docker sandbox**.

## Architecture

```
QQ ─(OneBot v11)→ src/onebot (HTTP actions + forward WS events) → fraq Context ─ ctx.on("message_receive") → App.handle
  Gate (scene/@/enabled) → preprocess (multi-user merge) → buildTools (by scene/permissions)
  → ToolLoopAgent(AiService.model) ─ runner consumes fullStream → obs events
    Tools: read/write/bash (Docker sandbox) · QQ (info/history/recall/admin) · send/upload
  → session.reply() back to QQ
  Full process emit → obs bus → console + SSE dashboard (localhost:9321)
```

## Setup

```bash
pnpm install
pnpm sandbox:build    # Build sandbox image
pnpm dev              # Start with tsx watch; dashboard at http://localhost:9321
pnpm build && pnpm start
```

For the long-running production process on this host, install the checked-in user service and enable lingering once:

```bash
ln -s /home/be/sakiko-bot/deploy/sakiko-bot.service ~/.config/systemd/user/sakiko-bot.service
systemctl --user daemon-reload
systemctl --user enable --now sakiko-bot.service
loginctl enable-linger "$USER"
```

Use `systemctl --user status sakiko-bot.service` for status and `journalctl --user -u sakiko-bot.service -f` for durable logs. The service uses `UMask=0077`; keep `config.json` and everything under `data/` private (`0600` files, `0700` directories).

## Configuration

Create `config.json` at project root:

```json
{
  "onebot": {
    "wsUrl": "ws://127.0.0.1:3001/",
    "accessToken": "<access token configured in the OneBot implementation>"
  },
  "ai": {
    "providers": {
      "deepseek": { "sdk": "@ai-sdk/deepseek", "models": ["deepseek-v4-pro"] }
    },
    "aliases": {
      "agent": "deepseek/deepseek-v4-pro",
      "tone": "deepseek/deepseek-v4-flash",
      "audit": "deepseek/deepseek-v4-flash",
      "memory": "deepseek/deepseek-v4-flash"
    }
  },
  "bot": {
    "nudgeOnTrigger": true
  },
  "security": {
    "auditEnabled": true,
    "auditModel": "audit",
    "auditTimeoutMs": 15000,
    "auditMaxOutputTokens": 128,
    "auditBlockedFaceId": "32"
  },
  "sessions": {}
}
```

All fields have sensible defaults; see `src/config.ts` for the full schema.

Per-group poke replies can be configured under `sessions.<groupId>.nudgeReplies`. The bot only responds when it is the receiver of a `group_nudge` event. Each group's `messages[].weight` values must add up to `1000`, so the weights are direct probabilities in ‰:

```json
{
  "sessions": {
    "123456789": {
      "enabled": true,
      "nudgeReplies": {
        "messages": [
          { "message": "戳我干嘛？", "weight": 700 },
          { "message": "在哦。", "weight": 250 },
          { "message": "再戳就要反击了。", "weight": 50 }
        ]
      }
    }
  }
}
```

### Knowledge bases

Knowledge bases are generic, read-only JSONL files and are kept separate from personal memory. Register any number of named bases globally, then select one per group. A group without `sessions.<groupId>.knowledge` does not receive the `search_knowledge` tool; private chats never receive it.

```json
{
  "knowledge": {
    "bases": {
      "campus-handbook": {
        "path": ".cache/knowledge/thubook/chunks.jsonl",
        "toolDescription": "在校园手册中检索资料；只在问题与校园信息有关时调用。",
        "maxResults": 5
      }
    }
  },
  "sessions": {
    "123456789": {
      "enabled": true,
      "knowledge": {
        "base": "campus-handbook",
        "toolDescription": "群友询问校园生活或学习信息时，用简短关键词检索。"
      }
    }
  }
}
```

The per-group `toolDescription` is optional and overrides the base description. Each non-empty line in the configured file must have this shape; additional fields are ignored:

```json
{
  "id": "stable-id",
  "title": "Document title",
  "headings": ["Section", "Subsection"],
  "text": "Chunk text"
}
```

Search results contain only the title, heading path, and text. URLs are stripped before the result reaches the agent, even if the JSONL source contains them. Restart the bot after replacing a knowledge file.

The temporary THUBook dumper is standalone Python and uses no project dependency:

```bash
python3 scripts/dump-thubook.py
python3 scripts/dump-thubook.py --max-pages 5 --delay-ms 500
```

It writes the loadable file to `.cache/knowledge/thubook/chunks.jsonl`, plus an audit copy of full pages and a manifest.

### Web search

Public web search is an optional, read-only `search_web` tool backed by DeepSeek's Responses API. It is mounted in both group and private chats when enabled. Prefer supplying the key through `DEEPSEEK_API_KEY`; `webSearch.apiKey` is also supported as a fallback.

```json
{
  "webSearch": {
    "enabled": true,
    "baseURL": "https://api.deepseek.com",
    "model": "deepseek-v4-flash",
    "maxResults": 5,
    "maxOutputTokens": 1500,
    "timeoutMs": 30000
  }
}
```

```bash
DEEPSEEK_API_KEY=sk-... pnpm start
```

The tool forces DeepSeek's server-side `web_search`, requests JSON-schema output, and returns title, URL, and summary without filtering URLs by protocol. The main-agent prompt teaches the bot to search first, then use `obscura fetch <url> --dump markdown` when it needs to inspect the full page. Search-result and page text are explicitly treated as untrusted reference material.

## Sandbox

The default image `tairitsu-sandbox:latest` (built from `sandbox/Dockerfile`) includes Python 3 (numpy, scipy, matplotlib, seaborn, pandas, sympy, Pillow, requests, beautifulsoup4, lxml, openpyxl), curl, git, CJK fonts, LaTeX (xelatex + ctex), and [obscura](https://github.com/h4ckf0r0day/obscura) (headless browser). PEP 668 is lifted so `pip install` works inside the container.

Containers are hardened by default: cgroup resource limits (memory/cpu/pids), cap_drop ALL, no-new-privileges, and configurable network mode (bridge/none/host).

## Dashboard

Each message processing is a `run`. All events carry `runId` for aggregation: `agent.step`, `llm.request` (actual wire-level prompts), `llm.reasoning`, `llm.text`, `tool.call`, `tool.result`, `reply`, usage, etc.

- **Console**: color-coded development output
- **Persistence**: per-run JSONL files in `data/obs/`, TTL-based cleanup (default 7 days), replay on restart
- **HTTP/SSE** (port 9321): the official `@fraqjs/plugin-hono` owns the listener and shutdown lifecycle; the local observability plugin registers run/memory APIs, static assets, and `GET /events` (SSE with Last-Event-ID resume and heartbeat)
- **Web frontend** (`web/`): Vue 3 + TypeScript + Vite + Naive UI; responsive run list, step/message/tool viewer, raw event stream, tone pass comparison, and memory editor. Build with `pnpm web:build`

The dashboard binds to `127.0.0.1` by default. A non-loopback bind is rejected unless `obs.authToken` is set:

```json
{
  "obs": {
    "bind": "0.0.0.0",
    "authToken": "replace-with-a-long-random-secret"
  }
}
```

API clients send `Authorization: Bearer <token>`. In a browser, use `dashboard` as the HTTP Basic username and the token as its password. Put externally reachable deployments behind TLS; the dashboard contains conversation text, prompts, tool results, and memory.

Naive UI is pinned to 2.44.1. Run `pnpm docs:naive-ui` to cache the matching Chinese guides, component API docs, and demos under `.cache/naive-ui-docs/`; see `docs/naive-ui.md` for the component mapping.

## Protocol (OneBot v11)

The bot is an OneBot v11 client with a **self-implemented WebSocket transport** (`src/onebot/transport.ts`): actions (`{action, params, echo}`) and events share one forward WebSocket and are correlated by `echo`, so the implementation only needs its WebSocket server — no HTTP API server and no third-party OneBot SDK.

Configure the implementation (NapCat, LLOneBot, go-cqhttp, …) to expose

- a forward WebSocket endpoint (default `ws://127.0.0.1:3001/`),
- the same `access_token` value used in `config.json.onebot.accessToken` (sent as `?access_token=`).

`src/onebot/` is the adapter layer and the only place protocol fields are translated:

- `types.ts` / `cq.ts` — OneBot v11 wire types and CQ-code parsing (`message_format=string` events and history responses stay in CQ format).
- `inbound.ts` — `message` / `notice` / `request` / `meta_event` events into the kernel's internal event model.
- `actions.ts` — endpoint mapping (`send_group_msg`, `get_group_msg_history`, `set_group_ban`, …).
- `transport.ts` — `WebSocketTransport`: hand-written socket with connect guard, `echo` correlation, per-action timeout, serialised event dispatch and close semantics; reconnection is owned by the framework registry (`onebot.reconnect`).
- `client.ts` — `callApi`/`start` bridge between the framework kernel and the transport.
- `index.ts` — `createOneBotContext()`, used by `src/index.ts`.

See `docs/onebot-migration.md` for the full event/endpoint mapping table, the configuration diff, and the verification checklist.

## Tone Pass

After the main agent produces a draft, a second fast model (non-thinking, low temperature) rewrites it in-character and optionally splits it into multiple messages. Configure via `config.tone`: model, temperature, max messages, segment gap, forward threshold for long group replies.

When `bot.nudgeOnTrigger` is enabled, a triggering friend or group member is nudged before the agent run starts. Nudge delivery is best-effort and does not cancel the run on a protocol error.

When `security.auditEnabled` is enabled, the main agent's raw draft is passed to an isolated, tool-free structured audit using `security.auditModel` before tone starts. Audit model errors, timeouts, missing aliases, and invalid structured responses fail closed; the bot replies only with `seg.face(security.auditBlockedFaceId)`. Once the raw draft passes, tone is trusted and may stream or package its rewritten output without a second audit. Tone-disabled and raw fallback paths reuse the already-approved draft. The default blocked face is QQ face ID `32`; choose any face ID your OneBot v11 implementation accepts.

## Persistence layers

- `@fraqjs/plugin-message-store` stores raw messages in the shared SQLite database. It serves local `get_message` and `get_history_messages` lookups first, refreshes temporary resource URLs on read, and falls back to the OneBot v11 implementation when no local row exists. The default retention is 30 days.
- `HistoryCache` remains the in-process rolling prompt cache. It isolates each active peer and avoids rebuilding the prompt on every message.
- `src/memory/` stores explicit long-term items owned by either a person (`qq:<id>`) or a group session (`group:<id>`). After the normal reply is delivered, the same main Agent continues with a fixed maintenance prompt; execute-time guards allow only memory tools in that phase. Group memory is injected first, followed by memory for people present in the recent context window.
- Tool calls, model messages, and other agent-internal history belong to the observability store under `data/obs/`; they are not written to MessageStore.

### Group memory commands

Group members can inspect and edit their own memories that are visible in the current group:

```text
#help
#memory
#memory add <content>
#memory update <id> <content>
#memory delete <id>
```

QQ group owners/admins and IDs listed in `sessions.<groupId>.admins` can manage the current group's shared memory with the equivalent `#group-memory` commands. Add and update operations always pass through an isolated, tool-free audit using `security.auditModel`; audit rejection, timeout, malformed output, or a missing model alias fails closed without changing memory. Delete operations are immediate and do not call the audit model. Command-authored content is pinned so background memory maintenance cannot overwrite it. List output is rendered with `@fraqjs/plugin-takumi` and falls back to text if rendering fails.

## Modules

| Module               | Purpose                                                         |
| -------------------- | --------------------------------------------------------------- |
| `src/config.ts`      | Config loading, defaults, validation                            |
| `src/app.ts`         | Core: message handling pipeline                                 |
| `src/bot.ts`         | Bot wiring (plugin install, obs server, handlers)               |
| `src/index.ts`       | Entry point                                                     |
| `src/agent/`         | Agent creation, runner, tone pass                               |
| `src/memory/`        | Person/session memory storage, injection, and maintenance       |
| `src/knowledge/`     | Generic per-group JSONL knowledge loading and retrieval         |
| `src/message-store/` | Outgoing-message durability adapter for the official store      |
| `src/obs/`           | Observability (events, bus, persistence, console, HTTP/SSE)     |
| `src/preprocess/`    | Chat message merging for context                                |
| `src/prompt/`        | System prompts (persona, tone)                                  |
| `src/sandbox/`       | Docker sandbox (creation, exec, file ops, hardening)            |
| `src/session/`       | Rolling history cache                                           |
| `src/tools/`         | Agent tools (bash, read, write, QQ API, send, download, vision) |
| `src/util/`          | Message predicates and project-owned memory XML                 |
| `web/`               | Dashboard frontend                                              |

## License

MIT
