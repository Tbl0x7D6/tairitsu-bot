import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../src/preprocess/chat.js";
import { ContainerRegistry } from "../src/sandbox/registry.js";
import { HistoryCache } from "../src/session/history-cache.js";

function message(text: string): ChatMessage {
  return {
    raw: {} as ChatMessage["raw"],
    senderId: 1,
    senderName: "test",
    content: text,
    time: new Date(0),
    seq: 1,
  };
}

describe("scene-qualified session resources", () => {
  it("isolates history for friend and group sessions with the same numeric ID", () => {
    const history = new HistoryCache(10);
    history.push("friend", 42, message("private"));
    history.push("group", 42, message("group"));

    expect(history.get("friend", 42).map((entry) => entry.content)).toEqual([
      "private",
    ]);
    expect(history.get("group", 42).map((entry) => entry.content)).toEqual([
      "group",
    ]);
  });

  it("uses separate container managers for friend and group sessions with the same numeric ID", () => {
    const registry = new ContainerRegistry("test-image");

    const friend = registry.get("friend", 42);
    const group = registry.get("group", 42);

    expect(friend).not.toBe(group);
    expect(registry.get("friend", 42)).toBe(friend);
    expect(friend.sessionKey).toBe("friend:42");
    expect(group.sessionKey).toBe("group:42");
  });
});
