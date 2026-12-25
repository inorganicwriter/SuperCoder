/** 外部 Agent 新接手或续用会话时，能看到哪些之前的对话。 */

import { describe, expect, it } from "vitest";
import { conversationSince } from "../../src/host/agent/external-turn.js";
import type { SessionEvent } from "../../src/shared/session/events.js";

const at = "2026-01-01T00:00:00.000Z";
const user = (seq: number, text: string): SessionEvent => ({ seq, at, type: "user/message", text, attachments: [] }) as SessionEvent;
const reply = (seq: number, text: string): SessionEvent => ({ seq, at, type: "assistant/message", step: 0, text }) as SessionEvent;
const summary = (seq: number, throughSeq: number, text: string): SessionEvent => ({ seq, at, type: "context/summary", throughSeq, text }) as SessionEvent;

/** 偶数 seq 是用户、奇数是回复，从 `from` 开始放 `rounds` 轮。 */
const long = (from: number, rounds: number, size: number): SessionEvent[] =>
  Array.from({ length: rounds }, (_, i) => [user(from + i * 2, `问题${String(i)}。`), reply(from + i * 2 + 1, `回答${String(i)}。${"文".repeat(size)}`)]).flat();

describe("what an external lead is told about earlier conversation", () => {
  it("gives a new lead the summary in place of what it covers", () => {
    const events = [user(1, "最初的目标"), reply(2, "好"), user(3, "第二步"), reply(4, "完成"), summary(5, 2, "- 目标：迁移登录"), user(6, "现在的请求")];
    const text = conversationSince(events, null, 0, 6);
    expect(text).toContain("- 目标：迁移登录");
    expect(text).toContain("User: 第二步\n\nAssistant: 完成");
    expect(text).not.toContain("最初的目标");
    expect(text).not.toContain("现在的请求");
  });

  it("never shortens the summary, however long the conversation after it", () => {
    const text = `- 开头${"要点".repeat(10_000)}结尾`;
    const result = conversationSince([user(1, "a"), summary(2, 1, text), ...long(10, 60, 2_000)], null, 0, 1_000);
    expect(result).toContain(text);
    expect(result).toContain("回答59。");
    expect(result).toMatch(/\[\d+ earlier messages omitted/);
  });

  it("without a summary keeps the first request and says how much is left out", () => {
    const events = long(2, 60, 2_000);
    const text = conversationSince(events, null, 0, 1_000);
    const shown = text.match(/^(User|Assistant): /gm)?.length ?? 0;
    const omitted = Number(/\[(\d+) earlier messages omitted/.exec(text)?.[1]);
    expect(text.startsWith("User: 问题0。")).toBe(true);
    expect(text).toContain("回答59。");
    expect(shown + omitted).toBe(events.length);
    expect(text.length).toBeLessThan(45_000);
  });

  it("does not let one huge message push out the rest", () => {
    const text = conversationSince([user(1, "目标"), reply(2, `头${"长".repeat(100_000)}尾`), user(3, "接着"), reply(4, "好")], null, 0, 10);
    expect(text).toContain("User: 目标");
    expect(text).toMatch(/Assistant: 头[\s\S]*characters omitted[\s\S]*尾\n\nUser: 接着/);
    expect(text).not.toContain("earlier messages omitted");
  });

  it("leaves out what was rewound, including a summary of it", () => {
    const events = [user(1, "目标"), reply(2, "好"), user(3, "走错的路"), reply(4, "做了"), summary(5, 4, "- 走错的路"), { seq: 6, at, type: "user/rewind", toSeq: 2 } as SessionEvent, user(7, "换个做法")];
    expect(conversationSince(events, { toSeq: 2, seq: 6 }, 0, 7)).toBe("User: 目标\n\nAssistant: 好");
  });

  it("gives a returning lead only what it has not seen, and nothing when it missed nothing", () => {
    const events = [user(1, "一"), reply(2, "1"), user(3, "二"), reply(4, "2"), user(5, "三")];
    expect(conversationSince(events, null, 2, 5)).toBe("User: 二\n\nAssistant: 2");
    expect(conversationSince(events, null, 4, 5)).toBe("");
    expect(conversationSince([...events, summary(6, 2, "旧")], null, 4, 5)).toBe("");
  });
});
