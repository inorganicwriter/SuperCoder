/** 上下文用量：界面显示的和决定压缩的是同一个数。 */

import { describe, expect, it } from "vitest";
import { usagePercent } from "../../src/client/features/composer/usage-text.js";
import { contextUsage } from "../../src/host/agent/usage.js";
import type { SessionEvent } from "../../src/shared/session/events.js";

const at = "2026-01-01T00:00:00.000Z";
const user = (seq: number, text = "问"): SessionEvent => ({ seq, at, type: "user/message", text, attachments: [] }) as SessionEvent;
const reply = (seq: number, inputTokens?: number): SessionEvent =>
  ({ seq, at, type: "assistant/message", step: 0, text: "答", ...(inputTokens === undefined ? {} : { usage: { inputTokens } }) }) as SessionEvent;
const usage = (events: SessionEvent[], rewind: { toSeq: number; seq: number } | null = null) =>
  contextUsage({ events, rewind, system: "S", shared: "", origin: "https://a.example", contextWindow: 100_000 });

describe("context usage", () => {
  it("prefers what the service measured, but not below what is already in the conversation", () => {
    expect(usage([user(1), reply(2, 30_000)]).used).toBe(30_000);
    expect(usage([user(1), reply(2, 30_000), user(3, "长".repeat(50_000))]).used).toBeGreaterThan(50_000);
  });

  it("drops back after a rewind instead of counting the request that was undone", () => {
    const events = [user(1), reply(2, 10_000), user(3), reply(4, 90_000), { seq: 5, at, type: "user/rewind", toSeq: 2 } as SessionEvent];
    expect(usage(events, { toSeq: 2, seq: 5 }).used).toBe(10_000);
  });

  it("drops back after compression and shows the summary", () => {
    const events = [user(1), reply(2, 90_000), user(3), { seq: 4, at, type: "context/summary", throughSeq: 2, text: "- 摘要" } as SessionEvent];
    const result = usage(events);
    expect(result.used).toBeLessThan(100);
    expect(result.summary).toBe("- 摘要");
  });

  it("writes the share without rounding a small one down to nothing or up to full", () => {
    expect([usagePercent(0, 1_000), usagePercent(3, 1_000), usagePercent(415, 1_000), usagePercent(999, 1_000), usagePercent(1_200, 1_000)]).toEqual(["0%", "<1%", "41%", "99%", "120%"]);
  });
});
