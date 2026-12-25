/** 交互层里不依赖 DOM 的几条规则：等待也算忙、差异解析、工具行的可读内容。 */

import { describe, expect, it } from "vitest";
import { toolLabel, toolOutput, toolSubject } from "../../src/client/features/conversation/tool-label.js";
import { ClientStore, type ClientTransport } from "../../src/client/object/store.js";
import { parseDiff } from "../../src/client/render/DiffView.js";
import type { MethodName, MethodParams, MethodResult } from "../../src/shared/protocol/methods.js";
import type { SessionEvent } from "../../src/shared/session/events.js";

const SESSION = "88888888-8888-4888-8888-888888888888";

class FailingTransport implements ClientTransport {
  readonly currentStatus = "open" as const;
  subscribedSession: string | null = null;
  connect(): void {}
  close(): void {}
  subscribe(sessionId: string): void {
    this.subscribedSession = sessionId;
  }
  unsubscribe(): void {
    this.subscribedSession = null;
  }
  async rpc<M extends MethodName>(method: M, _params: MethodParams<M>): Promise<MethodResult<M>> {
    if (method === "approval.respond" || method === "question.answer") throw new Error("断线");
    return (method.endsWith(".list") ? [] : {}) as MethodResult<M>;
  }
}

const events = (...items: ReadonlyArray<Record<string, unknown>>): SessionEvent[] =>
  items.map((item, index) => ({ seq: index + 1, at: "2026-01-01T00:00:00.000Z", ...item }) as unknown as SessionEvent);

describe("turn waiting on the user", () => {
  it("stays busy while awaiting approval so it can be interrupted, and reports failed answers", async () => {
    const store = new ClientStore({ transport: new FailingTransport(), locale: "zh-CN" });
    await store.selectSession(SESSION);
    store.applyEvents(
      SESSION,
      events(
        { type: "user/message", text: "跑测试", attachments: [] },
        { type: "turn/start", chatId: "t1" },
        { type: "tool/call", callId: "c1", name: "run_workspace_verification", args: {} },
        { type: "tool/approval-requested", callId: "c1" },
      ),
    );
    expect(store.snapshot().view?.status).toBe("awaiting");
    expect(store.snapshot().busy).toBe(true);
    // 没送达时卡片要能恢复可点，靠的就是这个 false。
    expect(await store.respondApproval("c1", "allow", "none")).toBe(false);
    expect(await store.answerQuestion("q1", "A")).toBe(false);
    expect(store.snapshot().error).toContain("断线");
  });
});

describe("returning to a running session", () => {
  it("is busy again even though the replay contains the end of an earlier turn", async () => {
    const store = new ClientStore({ transport: new FailingTransport(), locale: "zh-CN" });
    await store.selectSession(SESSION);
    const replay = events(
      { type: "user/message", text: "第一轮", attachments: [] },
      { type: "turn/start", chatId: "t1" },
      { type: "turn/end", status: "completed" },
      { type: "user/message", text: "第二轮", attachments: [] },
      { type: "turn/start", chatId: "t2" },
    );
    store.applyEvents(SESSION, replay);
    expect(store.snapshot().busy).toBe(true);
    store.applyEvents(SESSION, [{ ...replay[2]!, seq: 6 } as SessionEvent]);
    expect(store.snapshot().busy).toBe(false);
  });
});

describe("parseDiff", () => {
  it("numbers new lines, drops file headers and keeps lines that look like headers", () => {
    const patch = ["diff --git a/x.ts b/x.ts", "index 1..2 100644", "--- a/x.ts", "+++ b/x.ts", "@@ -3,2 +3,3 @@ fn()", " same", "--- old", "+++ new", "+more", "\\ No newline at end of file", ""].join("\n");
    expect(parseDiff(patch)).toEqual([
      { kind: "file", text: "x.ts", line: null },
      { kind: "hunk", text: "fn()", line: null },
      { kind: "same", text: "same", line: 3 },
      { kind: "del", text: "-- old", line: null },
      { kind: "add", text: "++ new", line: 4 },
      { kind: "add", text: "more", line: 5 },
    ]);
  });
});

describe("tool rows", () => {
  it("shows a readable name, the telling argument and plain command output", () => {
    expect(toolLabel("mcp__files__write")).toBe("files · write");
    expect(toolLabel("run_workspace_verification")).not.toContain("_");
    expect(toolSubject({ custom_cmd: " pnpm test " })).toBe("pnpm test");
    expect(toolSubject({ offset: 1 })).toBe("");
    expect(toolOutput({ exit_code: 1, stdout: "ok\n", stderr: "boom" })).toBe("ok\n\nboom");
    expect(toolOutput({})).toBe("");
    expect(toolOutput("x".repeat(9_000) + "END").endsWith("END")).toBe(true);
  });
});
