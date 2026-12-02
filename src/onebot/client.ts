import type { MilkyClient, MilkyEventSubscription } from "@fraqjs/fraq";
import { ENDPOINTS, type ActionContext } from "./actions.js";
import { InboundConverter, type MilkyEvent } from "./inbound.js";
import { WebSocketTransport, type OneBotTransport } from "./transport.js";
import { isRecord } from "./util.js";

export interface OneBot11ClientOptions {
  /** OneBot v11 forward WebSocket URL, e.g. `ws://127.0.0.1:3001/`. */
  wsUrl: string;
  /** `access_token`: passed to the implementation as `?access_token=`. */
  accessToken?: string;
  /** Action (API) timeout in milliseconds. Default 15000. */
  timeoutMs?: number;
  /** Connect guard in milliseconds (maximum wait for the WebSocket to open). Default 15000. */
  connectTimeoutMs?: number;
  /** Group profile cache TTL used while converting inbound messages. */
  groupInfoTtlMs?: number;
  log?(message: string, error?: unknown): void;
  /** Transport override (tests). Defaults to the built-in WebSocket transport. */
  transport?: OneBotTransport;
}

/**
 * OneBot v11 protocol client.
 *
 * The framework kernel calls Milky endpoint names and expects Milky-shaped events,
 * so this client implements `callApi(endpoint, params)` and `start(onEvent)` and
 * delegates framing to the self-implemented transport (`src/onebot/transport.ts`),
 * while `actions.ts` + `inbound.ts` hold the field translation.
 */
export class OneBot11Client {
  readonly name = "onebot-v11";
  private readonly transport: OneBotTransport;
  private readonly inbound: InboundConverter;
  private readonly log: (message: string, error?: unknown) => void;

  constructor(options: OneBot11ClientOptions) {
    const log = options.log ?? (() => {});
    this.log = log;
    this.transport =
      options.transport ??
      new WebSocketTransport({
        wsUrl: options.wsUrl,
        accessToken: options.accessToken,
        timeoutMs: options.timeoutMs,
        connectTimeoutMs: options.connectTimeoutMs,
        log,
      });
    this.inbound = new InboundConverter({
      call: (action, params) => this.call(action, params),
      groupInfoTtlMs: options.groupInfoTtlMs,
      log,
    });
  }

  /** Framework entry point: dispatch one Milky endpoint name onto its OneBot action. */
  async callApi(endpoint: string, params?: unknown): Promise<unknown> {
    const handler = ENDPOINTS[endpoint];
    if (!handler)
      throw new Error(
        `OneBot v11 适配层未实现 endpoint ${endpoint}（见 src/onebot/actions.ts）`,
      );
    const context: ActionContext = {
      call: (action, actionParams) => this.call(action, actionParams),
      inbound: this.inbound,
      log: this.log,
    };
    return handler(context, isRecord(params) ? params : {});
  }

  /** Framework entry point: this client is also the event source. */
  async start(
    onEvent: (event: MilkyEvent) => void | Promise<void>,
  ): Promise<MilkyEventSubscription> {
    return this.transport.start(async (raw) => {
      const event = await this.inbound.convert(raw);
      if (event) await onEvent(event);
    });
  }

  /** Call one OneBot v11 action through the transport. */
  async call(
    action: string,
    params: Record<string, unknown> = {},
  ): Promise<unknown> {
    return this.transport.call(action, params);
  }
}

/** Build the framework-visible client for `Context.fromClient`. */
export function asMilkyClient(client: OneBot11Client): MilkyClient {
  return client as unknown as MilkyClient;
}
