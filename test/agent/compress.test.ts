/**
 * 上下文压缩与共享上下文。
 */

import { describe, expect, it } from "vitest";
import { activeSummary, buildTurnContext } from "../../src/host/agent/context.js";
import { compressionCut, summarize, transcriptPieces } from "../../src/host/agent/compress.js";
import { estimateText, estimateTokens } from "../../src/host/agent/tokens.js";
import { sharedContextFor } from "../../src/host/index.js";
import { contextOverflow, createMockClient, type LlmChunk, type LlmClient, type LlmRequest } from "../../src/host/models/llm.js";
import type { Capsule } from "../../src/shared/domain/capsule.js";
import { SessionDerivation } from "../../src/shared/session/derive.js";
import type { SessionEvent } from "../../src/shared/session/events.js";
import { diffShape, shapeOf } from "../../src/shared/session/shape.js";

const at = (seq: number): string => new Date(1_700_000_000_000 + seq * 1000).toISOString();
const user = (seq: number, text: string): SessionEvent => ({ seq, at: at(seq), type: "user/message", text, attachments: [] }) as SessionEvent;
const reply = (seq: number, text: string): SessionEvent => ({ seq, at: at(seq), type: "assistant/message", step: 0, text }) as SessionEvent;
const summary = (seq: number, throughSeq: number, text: string): SessionEvent => ({ seq, at: at(seq), type: "context/summary", throughSeq, text }) as SessionEvent;

describe("Log Format Guard", () => {
  it("allows loading older logs when new unknown event types are added", () => {
    const current = shapeOf();
    const older = current.split(";").filter((part) => !part.startsWith("context/summary:")).join(";");
    expect(diffShape(older, current)).toBeNull();
  });

  it("rejects loading when existing event fields are modified or missing", () => {
    const current = shapeOf();
    const changed = current.replace("user/message:seq,at,text,attachments", "user/message:seq,at,text");
    expect(diffShape(changed, current)).not.toBeNull();
  });
});

describe("Context Summarization", () => {
  const events = [user(1, "第一件事"), reply(2, "做完了"), user(3, "第二件事"), reply(4, "也做完了"), summary(5, 2, "- 第一件事已完成"), user(6, "第三件事")];

  it("replaces compressed history with system prompt summary instead of raw messages", () => {
    const messages = buildTurnContext({ events, system: "SYS", rewind: null });
    const contents = messages.map((message) => message.content);
    expect(contents).not.toContain("第一件事");
    expect(contents).toContain("第二件事");
    expect(contents.some((text) => text.includes("- 第一件事已完成"))).toBe(true);
  });

  it("invalidates summary when rewinding before summarized range", () => {
    expect(activeSummary(events, null)?.throughSeq).toBe(2);
    expect(activeSummary(events, { toSeq: 1, seq: 7 })).toBeNull();
  });

  it("injects shared context capsules as system prompt messages", () => {
    const messages = buildTurnContext({ events: [user(1, "你好")], system: "SYS", rewind: null, shared: "## 约定\n用 pnpm" });
    expect(messages[1]?.content).toContain("用 pnpm");
  });
});

describe("Compression Cut Point and Summary", () => {
  const events = [user(1, "一"), reply(2, "1"), user(3, "二"), reply(4, "2"), user(5, "三"), reply(6, "3"), user(7, "四")];

  it("retains the two most recent user messages and subsequent turns", () => {
    expect(compressionCut(events, null)).toBe(4);
  });

  it("skips recompressing ranges already covered by existing summary", () => {
    expect(compressionCut([...events, summary(8, 4, "s")], null)).toBeNull();
  });

  it("transcripts include only messages prior to compression cut point", () => {
    const transcript = transcriptPieces(events, null, 4, 1_000_000).join("\n");
    expect(transcript).toContain("一");
    expect(transcript).toContain("二");
    expect(transcript).not.toContain("四");
  });

  it("estimates token budget using word count for CJK and character ratios for Latin text", () => {
    expect(estimateTokens([{ role: "user", content: "你好世界" }])).toBe(4 + 4);
    expect(estimateTokens([{ role: "user", content: "abcdefgh" }])).toBe(2 + 4);
  });

  it("invokes active model to generate summary or degrades to null when empty", async () => {
    expect(await summarize(createMockClient([{ text: "- 摘要" }]), ["user: 一"], new AbortController().signal)).toBe("- 摘要");
    expect(await summarize(createMockClient([{ text: "" }]), ["user: 一"], new AbortController().signal)).toBeNull();
  });
});

describe("compressing a long conversation again", () => {
  // 旧摘要很长，之后又聊了远超一段容量的内容。
  const old = `目标：迁移登录模块 ${"细节".repeat(4_000)} 决定：保留旧接口`;
  const events: SessionEvent[] = [user(1, "最初"), summary(2, 1, old)];
  for (let seq = 3; seq < 203; seq += 2) events.push(user(seq, `问题${String(seq)}`), reply(seq + 1, "答".repeat(3_000)));
  const cut = compressionCut(events, null)!;

  it("hands over the whole earlier summary and every message, in pieces the model can take", () => {
    const pieces = transcriptPieces(events, null, cut, 64_000);
    const all = pieces.join("\n\n");
    expect(all).toContain("目标：迁移登录模块");
    expect(all).toContain("决定：保留旧接口");
    expect(all).toContain("user: 问题3\n");
    expect(all).not.toContain("最初");
    expect(pieces.length).toBeGreaterThan(1);
    for (const piece of pieces) expect(estimateText(piece)).toBeLessThanOrEqual(33_000);
  });

  it("uses the earlier summary even when it was written after the new cut", () => {
    const late = [user(1, "一"), user(2, "二"), user(3, "三"), summary(4, 1, "旧摘要"), user(5, "四")];
    const text = transcriptPieces(late, null, compressionCut(late, null)!, 64_000).join("\n");
    expect(text).toContain("旧摘要");
    expect(text).toContain("二");
    expect(text).not.toContain("user: 一");
  });

  it("carries the running summary into each next piece and gives up if one fails", async () => {
    const requests: LlmRequest[] = [];
    const client = (fail: number): LlmClient => ({
      id: "c",
      async *stream(request): AsyncGenerator<LlmChunk> {
        requests.push(request);
        if (requests.length === fail) yield { type: "error", message: "x", retryable: false };
        else yield { type: "text", text: `摘要${String(requests.length)}` };
      },
    });
    expect(await summarize(client(0), ["甲", "乙", "丙"], new AbortController().signal)).toBe("摘要3");
    expect(requests[1]?.messages[1]?.content).toContain("摘要1");
    expect(requests[2]?.messages[1]?.content).toMatch(/摘要2[\s\S]*丙/);
    requests.length = 0;
    expect(await summarize(client(2), ["甲", "乙", "丙"], new AbortController().signal)).toBeNull();
  });
});

describe("leaving out the oldest messages", () => {
  const call = (seq: number, id: string, size = 1): SessionEvent[] => [
    { seq, at: at(seq), type: "tool/call", callId: id, name: "t", args: {} } as SessionEvent,
    { seq: seq + 1, at: at(seq + 1), type: "tool/result", callId: id, outcome: { status: "ok", value: "v".repeat(size) } } as SessionEvent,
  ];
  const paired = (messages: ReturnType<typeof buildTurnContext>): boolean =>
    messages.every((message, index) => message.role !== "tool" || messages[index - 1]?.toolCalls?.[0]?.id === message.toolCallId);

  it("never leaves a tool result without its call, and keeps the user's request", () => {
    const events = [user(1, "请求"), ...Array.from({ length: 20 }, (_, i) => call(2 + i * 2, `c${String(i)}`)).flat()];
    for (const maxMessages of [4, 5, 6, 7]) {
      const body = buildTurnContext({ events, system: "S", rewind: null, maxMessages }).filter((message) => message.role !== "system");
      expect(body.length).toBeLessThanOrEqual(maxMessages);
      expect(body[0]?.content).toBe("请求");
      expect(body.at(-1)?.toolCallId).toBe("c19");
      expect(paired(body)).toBe(true);
    }
  });

  it("fits a token limit by shortening tool output before dropping messages", () => {
    const events = [user(1, "旧问题"), reply(2, "旧回答".repeat(2_000)), user(3, "请求"), ...call(4, "a", 40_000), ...call(6, "b", 40_000)];
    const messages = buildTurnContext({ events, system: "S", rewind: null, maxTokens: 5_000 });
    expect(estimateTokens(messages)).toBeLessThanOrEqual(5_200);
    const contents = messages.map((message) => message.content);
    expect(contents).toContain("请求");
    expect(contents.some((text) => text.startsWith("旧回答"))).toBe(false);
    expect(messages.filter((message) => message.role === "tool")).toHaveLength(2);
    expect(paired(messages)).toBe(true);
  });

  it("leaves a context that already fits untouched", () => {
    const events = [user(1, "一"), ...call(2, "a", 10_000)];
    expect(buildTurnContext({ events, system: "S", rewind: null, maxTokens: 50_000 })).toEqual(buildTurnContext({ events, system: "S", rewind: null }));
  });
});

describe("recognising a context overflow", () => {
  it("reads the limit out of common error texts", () => {
    expect(contextOverflow(400, "This model's maximum context length is 65,536 tokens. However, you requested 70000 tokens")).toEqual({ limit: 65_536 });
    expect(contextOverflow(400, "prompt is too long: 210000 tokens > 200000 maximum")).toEqual({ limit: 200_000 });
    expect(contextOverflow(400, "the request exceeds the available context size (4096 tokens)")).toEqual({ limit: 4_096 });
    expect(contextOverflow(400, '{"code":"context_length_exceeded"}')).toEqual({});
  });

  it("does not mistake other failures for one", () => {
    expect(contextOverflow(400, "max_tokens must be at most 8192")).toBeNull();
    expect(contextOverflow(401, "maximum context length")).toBeNull();
    expect(contextOverflow(500, "context length")).toBeNull();
  });
});

describe("Shared Context", () => {
  const capsule = (over: Partial<Capsule>): Capsule => ({
    capsuleId: "c",
    title: "约定",
    humanSummary: "用 pnpm",
    technicalHandoff: "",
    touchedFiles: [],
    scope: "workspace",
    sessionId: "other",
    workspaceId: "ws",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  });

  it("injects only capsules from external sessions, workspace-level, or prior to session start", () => {
    const text = sharedContextFor(
      [
        capsule({ capsuleId: "a", title: "带入" }),
        capsule({ capsuleId: "b", title: "本对话自己的", sessionId: "me" }),
        capsule({ capsuleId: "c", title: "仅对话级", scope: "chat" }),
        capsule({ capsuleId: "d", title: "开始后才存", createdAt: "2026-06-01T00:00:00.000Z", updatedAt: "2026-06-01T00:00:00.000Z" }),
        capsule({ capsuleId: "e", title: "开始前存、开始后编辑", updatedAt: "2026-06-01T00:00:00.000Z" }),
      ],
      "me",
      "2026-03-01T00:00:00.000Z",
    );
    expect(text).toContain("带入");
    expect(text).not.toContain("本对话自己的");
    expect(text).not.toContain("仅对话级");
    expect(text).not.toContain("开始后才存");
    expect(text).toContain("开始前存、开始后编辑");
  });

  it("removes deleted capsules from derived view", () => {
    const derivation = new SessionDerivation({ sessionId: "s", workspaceId: "ws" });
    const saved = { at: at(1), capsuleId: "x", title: "t", humanSummary: "h", technicalHandoff: "", touchedFiles: [], scope: "workspace" };
    derivation.apply({ ...saved, seq: 1, type: "capsule/saved", action: "create" } as SessionEvent);
    expect(derivation.view().capsules).toHaveLength(1);
    derivation.apply({ ...saved, seq: 2, type: "capsule/saved", action: "remove" } as SessionEvent);
    expect(derivation.view().capsules).toHaveLength(0);
  });
});
