import { isRecord, toStr } from "./util.js";

/**
 * OneBot v11 transport contract.
 *
 * `WebSocketTransport` is the production implementation: it speaks OneBot v11 over
 * one forward WebSocket, correlating actions with the implementation through `echo`.
 * Tests inject a fake transport so the mapping layer stays hermetic.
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

/** The subset of the WebSocket API the transport needs (injectable for tests). */
export interface WebSocketLike {
  addEventListener(type: string, listener: (event: unknown) => void): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  readonly readyState?: number;
}

export interface WebSocketTransportOptions {
  /** Forward WebSocket URL of the OneBot v11 implementation, e.g. `ws://127.0.0.1:3001/`. */
  wsUrl: string;
  accessToken?: string;
  /** Action (API) timeout. Default 15000. */
  timeoutMs?: number;
  /** Connect guard. Default 15000. */
  connectTimeoutMs?: number;
  log?(message: string, error?: unknown): void;
  /** Socket factory; defaults to the global WebSocket. */
  createSocket?(url: string): WebSocketLike;
}

interface PendingCall {
  action: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const WS_OPEN = 1;

function readFrame(event: unknown): string | undefined {
  if (!isRecord(event)) return undefined;
  const data = event.data;
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data))
    return new TextDecoder().decode(data as Uint8Array);
  return undefined;
}

/** Interpret one OneBot v11 action response envelope. */
export function unwrapActionResponse(
  action: string,
  response: unknown,
): unknown {
  if (!isRecord(response)) return undefined;
  const retcode = response.retcode;
  const failed =
    response.status === "failed" ||
    (typeof retcode === "number" && retcode !== 0 && retcode !== 1);
  if (failed) {
    const detail =
      toStr(response.message) || toStr(response.wording) || "unknown error";
    throw new Error(
      `OneBot v11 action ${action} failed with retcode ${typeof retcode === "number" ? retcode : "?"}: ${detail}`,
    );
  }
  return response.data;
}

/**
 * Self-implemented OneBot v11 transport: one forward WebSocket carries both events
 * and action calls.
 *
 * - Actions are serialised as `{action, params, echo}` and matched to their
 *   `{status, retcode, data, echo}` response; each call has an independent timeout.
 * - One `start()` owns exactly one socket: it resolves once the socket is open and
 *   rejects when it cannot be established, so the framework registry owns
 *   reconnection (backoff from `onebot.reconnect`).
 */
export class WebSocketTransport implements OneBotTransport {
  readonly name = "onebot-v11-websocket";
  private readonly wsUrl: string;
  private readonly accessToken?: string;
  private readonly timeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly log: (message: string, error?: unknown) => void;
  private readonly createSocket: (url: string) => WebSocketLike;
  private readonly pending = new Map<string, PendingCall>();
  private socket?: WebSocketLike;
  private opened = false;
  private echoCounter = 0;
  /** Resolves when the socket opens, rejects when it fails or closes. */
  private connection?: Promise<void>;

  constructor(options: WebSocketTransportOptions) {
    this.wsUrl = options.wsUrl;
    this.accessToken = options.accessToken?.trim() || undefined;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.log = options.log ?? (() => {});
    this.createSocket =
      options.createSocket ??
      ((url: string) => new WebSocket(url) as unknown as WebSocketLike);
  }

  /** WebSocket URL including the `access_token` query parameter when configured. */
  url(): string {
    if (!this.accessToken) return this.wsUrl;
    const url = new URL(this.wsUrl);
    if (!url.searchParams.has("access_token"))
      url.searchParams.set("access_token", this.accessToken);
    return url.toString();
  }

  async call(
    action: string,
    params: Record<string, unknown> = {},
  ): Promise<unknown> {
    // The framework starts event sources without awaiting them, so an action issued
    // right after ctx.start() must wait for the socket instead of failing.
    const connection = this.connection;
    if (!connection)
      throw new Error(
        `OneBot v11 action ${action} 失败：WebSocket 尚未连接（传输层未启动）`,
      );
    try {
      await connection;
    } catch (error) {
      throw new Error(
        `OneBot v11 action ${action} 失败：${(error as Error).message}`,
      );
    }
    const socket = this.socket;
    if (!socket || !this.opened)
      throw new Error(`OneBot v11 action ${action} 失败：WebSocket 已断开`);
    if (socket.readyState !== undefined && socket.readyState !== WS_OPEN)
      throw new Error(`OneBot v11 action ${action} 失败：WebSocket 已断开`);

    const echo = `tairitsu-${++this.echoCounter}`;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(echo);
        reject(
          new Error(`OneBot v11 action ${action} 超时 (${this.timeoutMs}ms)`),
        );
      }, this.timeoutMs);
      this.pending.set(echo, { action, resolve, reject, timer });
      try {
        socket.send(JSON.stringify({ action, params, echo }));
      } catch (error) {
        this.pending.delete(echo);
        clearTimeout(timer);
        reject(
          new Error(
            `OneBot v11 action ${action} 发送失败: ${(error as Error).message}`,
          ),
        );
      }
    });
  }

  async start(
    onEvent: (raw: unknown) => void | Promise<void>,
  ): Promise<TransportSubscription> {
    const url = this.url();
    const socket = this.createSocket(url);
    this.socket = socket;
    this.opened = false;
    let resolveConnection: () => void = () => {};
    let rejectConnection: (error: Error) => void = () => {};
    const connection = new Promise<void>((resolve, reject) => {
      resolveConnection = resolve;
      rejectConnection = reject;
    });
    connection.catch(() => {});
    this.connection = connection;
    let stopped = false;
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

    const failPending = (reason: string): void => {
      for (const [echo, call] of this.pending) {
        this.pending.delete(echo);
        clearTimeout(call.timer);
        call.reject(
          new Error(`OneBot v11 action ${call.action} 失败：${reason}`),
        );
      }
    };

    let queue: Promise<void> = Promise.resolve();
    socket.addEventListener("message", (event) => {
      const frame = readFrame(event);
      if (frame === undefined) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(frame);
      } catch (error) {
        this.log("OneBot v11 事件不是合法 JSON", error);
        return;
      }
      if (!isRecord(parsed)) return;
      const echo = parsed.echo;
      if (echo !== undefined && echo !== null) {
        // Action responses must never queue behind events: handlers await actions
        // (get_msg / get_group_info) while converting a message, so queuing the
        // response would deadlock until the action timeout.
        this.settle(String(echo), parsed);
        return;
      }
      queue = queue
        .then(async () => {
          if (stopped) return;
          await onEvent(parsed);
        })
        .catch((error) => this.log("处理 OneBot v11 事件失败", error));
    });

    socket.addEventListener("open", () => {
      this.opened = true;
      resolveConnection();
    });
    socket.addEventListener("close", (event) => {
      this.opened = false;
      this.socket = undefined;
      const code = isRecord(event) ? Number(event.code ?? 0) : 0;
      rejectConnection(new Error(`OneBot v11 WebSocket 已关闭 (code=${code})`));
      failPending("连接已关闭");
      if (stopped) {
        settleClosed();
        return;
      }
      settleClosed(new Error(`OneBot v11 WebSocket 已关闭 (code=${code})`));
    });
    socket.addEventListener("error", (error) => {
      this.log(`OneBot v11 WebSocket 错误: ${url}`, error);
    });

    let timer: NodeJS.Timeout | undefined;
    const connectTimeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              `OneBot v11 WebSocket 连接超时 (${this.connectTimeoutMs}ms): ${url}`,
            ),
          ),
        this.connectTimeoutMs,
      );
    });
    try {
      await Promise.race([
        new Promise<void>((resolve, reject) => {
          socket.addEventListener("open", () => resolve());
          socket.addEventListener("error", () =>
            reject(new Error(`OneBot v11 WebSocket 连接失败: ${url}`)),
          );
          socket.addEventListener("close", (event) => {
            const code = isRecord(event) ? Number(event.code ?? 0) : 0;
            reject(
              new Error(
                `OneBot v11 WebSocket 连接被关闭 (code=${code}): ${url}`,
              ),
            );
          });
        }),
        closed,
        connectTimeout,
      ]);
    } catch (error) {
      stopped = true;
      rejectConnection(error as Error);
      settleClosed(error as Error);
      try {
        socket.close();
      } catch {
        // Already closed.
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }

    return {
      closed,
      stop: () => {
        stopped = true;
        rejectConnection(new Error("OneBot v11 WebSocket 已关闭 (stop)"));
        failPending("连接已关闭");
        try {
          socket.close(1000, "shutdown");
        } catch (error) {
          this.log("关闭 OneBot v11 WebSocket 失败", error);
        }
        settleClosed();
      },
    };
  }

  /** Resolve or reject one pending action call from its `echo` response. */
  private settle(echo: string, response: Record<string, unknown>): void {
    const call = this.pending.get(echo);
    if (!call) return;
    this.pending.delete(echo);
    clearTimeout(call.timer);
    try {
      call.resolve(unwrapActionResponse(call.action, response));
    } catch (error) {
      call.reject(error as Error);
    }
  }
}
