import { NCWebsocket } from "node-napcat-ts";
import { isRecord, toStr } from "./util.js";

/**
 * OneBot v11 transport contract.
 *
 * `node-napcat-ts` is the production implementation; tests inject a fake so the
 * mapping layer stays hermetic.
 */
export interface TransportSubscription {
  closed: Promise<void>;
  stop(): void | Promise<void>;
}

export interface OneBotTransport {
  readonly name: string;
  call(action: string, params?: Record<string, unknown>): Promise<unknown>;
  start(
    onEvent: (raw: unknown) => void | Promise<void>,
  ): Promise<TransportSubscription>;
}

/** The slice of `node-napcat-ts` the transport uses (also the test seam). */
export interface NapCatSocketLike {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  send(action: string, params: unknown): Promise<unknown>;
  on(event: string, handler: (payload: never) => void): unknown;
}

export interface NapCatTransportOptions {
  /** Forward WebSocket URL of the OneBot v11 implementation, e.g. `ws://127.0.0.1:3001/`. */
  wsUrl: string;
  accessToken?: string;
  /** Action (API) timeout, forwarded to the SDK `apiTimeout`. Default 15000. */
  timeoutMs?: number;
  /** Guard for the SDK connect call, which never rejects on failure. Default 15000. */
  connectTimeoutMs?: number;
  log?(message: string, error?: unknown): void;
  /** Test seam; defaults to a real `NCWebsocket` with SDK-internal reconnect disabled. */
  createSocket?(): NapCatSocketLike;
}

const DEFAULT_TIMEOUT_MS = 15_000;

/** Aggregate SDK events: the SDK bubbles `message.group.normal` up to `message`. */
const EVENT_KEYS = [
  "message",
  "message_sent",
  "notice",
  "request",
  "meta_event",
] as const;

function describeSocketError(payload: unknown): string {
  if (!isRecord(payload)) return "unknown socket error";
  if (isRecord(payload.info)) {
    const info = payload.info;
    return `${toStr(info.message, "socket error")} (errno=${String(info.errno ?? "?")})`;
  }
  const errors = payload.errors;
  if (Array.isArray(errors) && errors.length > 0)
    return errors
      .map((entry) =>
        toStr((entry as { message?: unknown })?.message, String(entry)),
      )
      .join("; ");
  return "socket error";
}

/** Normalise SDK failures (plain `APIErrorResponse` objects) into `Error`s. */
export function toActionError(action: string, error: unknown): Error {
  if (error instanceof Error) return error;
  if (isRecord(error)) {
    const retcode = error.retcode;
    const message = toStr(error.message ?? error.wording, "unknown error");
    return new Error(
      `OneBot v11 action ${action} failed with retcode ${typeof retcode === "number" ? retcode : "?"}: ${message}`,
    );
  }
  return new Error(`OneBot v11 action ${action} failed: ${String(error)}`);
}

function defaultCreateSocket(options: {
  wsUrl: string;
  accessToken?: string;
  timeoutMs: number;
}): NapCatSocketLike {
  return new NCWebsocket({
    baseUrl: options.wsUrl,
    accessToken: options.accessToken,
    apiTimeout: options.timeoutMs,
    // Reconnection is owned by the framework event-source registry (exponential
    // backoff configured in `onebot.reconnect`), so the SDK must not reconnect too.
    reconnection: { enable: false },
  }) as unknown as NapCatSocketLike;
}

/**
 * OneBot v11 transport backed by `node-napcat-ts`.
 *
 * One `start()` owns exactly one socket: it resolves once the socket is open and
 * rejects when it cannot be established, which lets the framework registry own
 * reconnection. Actions are correlated by the SDK over the same WebSocket (echo),
 * so no HTTP API server is required on the implementation side.
 */
export class NapCatTransport implements OneBotTransport {
  readonly name = "onebot-v11-napcat";
  private readonly wsUrl: string;
  private readonly accessToken?: string;
  private readonly timeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly log: (message: string, error?: unknown) => void;
  private readonly createSocket: () => NapCatSocketLike;
  private socket?: NapCatSocketLike;

  constructor(options: NapCatTransportOptions) {
    this.wsUrl = options.wsUrl;
    this.accessToken = options.accessToken?.trim() || undefined;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.log = options.log ?? (() => {});
    this.createSocket =
      options.createSocket ??
      (() =>
        defaultCreateSocket({
          wsUrl: this.wsUrl,
          accessToken: this.accessToken,
          timeoutMs: this.timeoutMs,
        }));
  }

  async call(
    action: string,
    params: Record<string, unknown> = {},
  ): Promise<unknown> {
    const socket = this.socket;
    if (!socket)
      throw new Error(
        `OneBot v11 action ${action} 失败：WebSocket 尚未连接（node-napcat-ts 未启动）`,
      );
    try {
      return await socket.send(action, params);
    } catch (error) {
      throw toActionError(action, error);
    }
  }

  async start(
    onEvent: (raw: unknown) => void | Promise<void>,
  ): Promise<TransportSubscription> {
    const socket = this.createSocket();
    this.socket = socket;
    let stopped = false;
    let opened = false;
    let closedSettled = false;
    let settleClosed: (error?: Error) => void = () => {};
    const closed = new Promise<void>((resolve, reject) => {
      settleClosed = (error?: Error) => {
        if (closedSettled) return;
        closedSettled = true;
        if (error) reject(error);
        else resolve();
      };
    });
    // The registry attaches to `closed` only after start() resolves.
    closed.catch(() => {});

    let queue: Promise<void> = Promise.resolve();
    const dispatch = (payload: unknown): void => {
      queue = queue
        .then(async () => {
          if (stopped) return;
          await onEvent(payload);
        })
        .catch((error) => this.log("处理 OneBot v11 事件失败", error));
    };
    for (const key of EVENT_KEYS)
      socket.on(key, dispatch as (payload: never) => void);

    socket.on("socket.open", (() => {
      opened = true;
    }) as (payload: never) => void);
    socket.on("socket.close", ((payload: unknown) => {
      if (stopped) {
        settleClosed();
        return;
      }
      const code = isRecord(payload) ? Number(payload.code ?? 0) : 0;
      settleClosed(new Error(`OneBot v11 WebSocket 已关闭 (code=${code})`));
    }) as (payload: never) => void);
    socket.on("socket.error", ((payload: unknown) => {
      const detail = describeSocketError(payload);
      if (!opened) {
        settleClosed(new Error(`OneBot v11 WebSocket 连接失败: ${detail}`));
        return;
      }
      this.log(`OneBot v11 WebSocket 错误: ${detail}`);
    }) as (payload: never) => void);

    let timer: NodeJS.Timeout | undefined;
    const connectTimeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              `OneBot v11 WebSocket 连接超时 (${this.connectTimeoutMs}ms): ${this.wsUrl}`,
            ),
          ),
        this.connectTimeoutMs,
      );
    });
    try {
      // The SDK connect() only resolves on open; close/error settle `closed`.
      await Promise.race([socket.connect(), closed, connectTimeout]);
    } catch (error) {
      stopped = true;
      settleClosed(error as Error);
      void Promise.resolve()
        .then(() => socket.disconnect())
        .catch((disconnectError) =>
          this.log("关闭 OneBot v11 WebSocket 失败", disconnectError),
        );
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }

    return {
      closed,
      stop: async () => {
        stopped = true;
        try {
          await socket.disconnect();
        } catch (error) {
          this.log("关闭 OneBot v11 WebSocket 失败", error);
        }
        settleClosed();
      },
    };
  }
}
