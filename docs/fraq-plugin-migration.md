# Fraq plugin migration result

Completed between 2026-07-27 and 2026-08-01.

## Adopted official plugins

- `@fraqjs/plugin-ai`: official model/provider resolution and AI SDK 7 integration.
- `@fraqjs/plugin-mock`: isolated Fraq integration tests without real QQ or model calls.
- `@fraqjs/plugin-kysely`: shared SQLite lifecycle and append-only schema migrations.
- `@fraqjs/plugin-message-store`: persistent incoming message history, supplemented by the local outgoing-message adapter.
- `@fraqjs/plugin-hono`: HTTP and WebSocket listener lifecycle for the dashboard.

Project-owned behavior remains local where it carries application semantics: agent orchestration, permissions, sandboxing, tone pass, reflection memory, resource boundaries, dashboard APIs, SSE replay, and rolling prompt history.

## Production verification

- The legacy memory JSON import was verified record-for-record before removal.
- A live SQLite backup passed `PRAGMA quick_check` before cleanup.
- From the migration cutover through 2026-08-01, observability recorded 273 completed runs with no failed or unterminated runs and no malformed JSONL events.
- Memory and MessageStore row counts continued growing after multiple process restarts.
- Backend tests, frontend tests, type checks, production builds, dashboard APIs, SPA fallback, SSE replay/heartbeat, and graceful shutdown passed.

## Cleanup result

- Removed the custom AI provider resolver, legacy memory importer, custom Milky resource registry, and hand-written Node HTTP server.
- Added a clean-before-build step so deleted TypeScript modules cannot survive in `dist/`.
- Archived one verified copy of the legacy JSON memory tree and removed duplicate trees and intermediate SQLite snapshots.
- Restricted runtime configuration, databases, backups, and observability logs to the owning user.
- Installed the bot as a lingering user-level systemd service with automatic failure restart and journal logging.

From the pre-migration baseline (`1bd1fb8`) through phase six (`aaefe28`), the repository changed 111 files with 10,134 added and 4,908 removed lines. The additions include the isolated backend/frontend test suites and the Vue dashboard rebuild; the removed code includes the 71-line custom AI resolver, 304-line one-shot memory importer, 75-line resource registry, hand-written HTTP server, and the duplicated Milky rendering paths.

The detailed working checklist remains outside version control because it contains historical migration tracking rather than maintained product documentation.
