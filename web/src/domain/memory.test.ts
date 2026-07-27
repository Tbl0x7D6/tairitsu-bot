import { describe, expect, it, vi } from "vitest";
import { dateToTimestamp, timestampToDate, todayUtc } from "./memory.js";

describe("memory date conversion", () => {
  it("round-trips dates through UTC without timezone drift", () => {
    const timestamp = dateToTimestamp("2026-07-27");
    expect(timestamp).toBe(Date.UTC(2026, 6, 27));
    expect(timestampToDate(timestamp)).toBe("2026-07-27");
  });

  it("uses the UTC calendar day for new facts", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-27T23:30:00.000Z"));
    expect(todayUtc()).toBe("2026-07-27");
    vi.useRealTimers();
  });
});
