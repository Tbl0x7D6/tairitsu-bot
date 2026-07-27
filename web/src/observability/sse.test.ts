import { describe, expect, it, vi } from "vitest";
import { ResumableEventSource } from "./sse.js";

describe("ResumableEventSource", () => {
  it("sends the snapshot seq as Last-Event-ID and parses SSE fields", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(
        new Response(
          'retry: 1500\n\nid: 43\nevent: obs\ndata: {"type":"run.delete","runId":"r","seq":43,"ts":1}\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
      );
    const source = new ResumableEventSource(
      "/events",
      fetcher as typeof fetch,
      42,
    );

    const message = await new Promise<MessageEvent<string>>((resolve) => {
      source.addEventListener("obs", (event) => {
        source.close();
        resolve(event as MessageEvent<string>);
      });
    });

    expect(fetcher).toHaveBeenCalledWith(
      "/events",
      expect.objectContaining({
        headers: { "Last-Event-ID": "42" },
      }),
    );
    expect(message.lastEventId).toBe("43");
    expect(JSON.parse(message.data)).toMatchObject({
      type: "run.delete",
      seq: 43,
    });
  });

  it("reconnects after a clean stream close", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("retry: 1\n\n", {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      )
      .mockImplementation(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(new DOMException("aborted", "AbortError")),
            );
          }),
      );
    const source = new ResumableEventSource(
      "/events",
      fetcher as typeof fetch,
      7,
    );

    await vi.waitFor(() =>
      expect(fetcher.mock.calls.length).toBeGreaterThanOrEqual(2),
    );
    source.close();
    expect(fetcher).toHaveBeenLastCalledWith(
      "/events",
      expect.objectContaining({ headers: { "Last-Event-ID": "7" } }),
    );
  });
});
