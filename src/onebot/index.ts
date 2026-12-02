import { Context, type ContextOptions } from "@fraqjs/fraq";
import type { OneBotConfig } from "../config.js";
import { OneBot11Client, asMilkyClient } from "./client.js";

/**
 * Build the framework context on top of the OneBot v11 protocol layer.
 *
 * `Context.fromClient` installs the client's `start()` as the event source, so a
 * single object owns both the action transport (one forward WebSocket) and the
 * event stream.
 */
export function createOneBotContext(
  config: OneBotConfig,
  options?: ContextOptions,
): Context {
  const client = new OneBot11Client({
    wsUrl: config.wsUrl,
    accessToken: config.accessToken,
    timeoutMs: config.timeoutMs,
    connectTimeoutMs: config.connectTimeoutMs,
    groupInfoTtlMs: config.groupInfoTtlMs,
    log: (message, error) =>
      console.warn(
        `[tairitsu] ${message}${error ? `: ${(error as Error).message ?? String(error)}` : ""}`,
      ),
  });
  return Context.fromClient(asMilkyClient(client), options);
}

export { OneBot11Client, asMilkyClient } from "./client.js";
export { WebSocketTransport, unwrapActionResponse } from "./transport.js";
export type {
  OneBotTransport,
  TransportSubscription,
  WebSocketLike,
  WebSocketTransportOptions,
} from "./transport.js";
export { InboundConverter } from "./inbound.js";
export { ENDPOINTS, ONE_BOT_ENDPOINTS } from "./actions.js";
export { formatCQString, parseCQString } from "./cq.js";
export { toForwardPlan, toOneBotSegments } from "./outbound.js";
export * from "./types.js";
