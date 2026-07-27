export interface SseEventSourceLike {
  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
  ): void;
  close(): void;
}

/**
 * Minimal SSE client that can send Last-Event-ID on the first request.
 * Native EventSource cannot set this header, which would make the backend replay
 * every persisted event immediately after the snapshot has already loaded them.
 */
export class ResumableEventSource
  extends EventTarget
  implements SseEventSourceLike
{
  private closed = false;
  private retryMs = 2000;
  private controller: AbortController | null = null;

  constructor(
    private readonly url: string,
    private readonly fetcher: typeof fetch,
    private lastEventId: number,
  ) {
    super();
    queueMicrotask(() => void this.run());
  }

  close(): void {
    this.closed = true;
    this.controller?.abort();
    this.controller = null;
  }

  private async run(): Promise<void> {
    while (!this.closed) {
      this.controller = new AbortController();
      try {
        const response = await this.fetcher(this.url, {
          headers:
            this.lastEventId >= 0
              ? { "Last-Event-ID": String(this.lastEventId) }
              : undefined,
          signal: this.controller.signal,
        });
        if (!response.ok || !response.body) {
          throw new Error(`SSE ${response.status} ${response.statusText}`);
        }
        this.dispatchEvent(new Event("open"));
        await this.consume(response.body);
        if (!this.closed) throw new Error("SSE connection closed");
      } catch (error) {
        if (this.closed || this.controller.signal.aborted) return;
        this.dispatchEvent(new CustomEvent("error", { detail: error }));
        await wait(this.retryMs);
      }
    }
  }

  private async consume(body: ReadableStream<Uint8Array>): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (!this.closed) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder
          .decode(value, { stream: true })
          .replace(/\r\n/g, "\n");
        let boundary = buffer.indexOf("\n\n");
        while (boundary !== -1) {
          this.parseBlock(buffer.slice(0, boundary));
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf("\n\n");
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  private parseBlock(block: string): void {
    let eventName = "message";
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      const separator = line.indexOf(":");
      const field = separator === -1 ? line : line.slice(0, separator);
      let value = separator === -1 ? "" : line.slice(separator + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "event") eventName = value;
      else if (field === "data") data.push(value);
      else if (field === "id" && /^\d+$/.test(value))
        this.lastEventId = Number(value);
      else if (field === "retry" && /^\d+$/.test(value))
        this.retryMs = Number(value);
    }
    if (!data.length) return;
    this.dispatchEvent(
      new MessageEvent(eventName, {
        data: data.join("\n"),
        lastEventId: this.lastEventId >= 0 ? String(this.lastEventId) : "",
      }),
    );
  }
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
