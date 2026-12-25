/**
 * 真实接口的流式回复长什么样。
 *
 * 各家对"这一块没有这个字段"的写法不同（省略或 null），出错的位置也不同（状态码、流中途、断线）。
 * 这里的数据按 OpenAI 公开的接口说明和常见兼容服务的格式写，不用简化过的形状。
 */

import { describe, expect, it } from "vitest";
import { OpenAiCompatibleClient, type LlmChunk } from "../../src/host/models/llm.js";
import { TEST_MODEL } from "../helpers/model.js";

const frame = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`;
const DONE = "data: [DONE]\n\n";
/** 一块增量：`usage` 在最后一块之前都是 null。 */
const part = (delta: Record<string, unknown> | null, finish: string | null = null): string =>
  frame({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, logprobs: null, finish_reason: finish }], usage: null });
const USAGE = frame({ id: "c1", object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } });
const HALF_CALL = { content: null, tool_calls: [{ index: 0, id: "a", function: { name: "t", arguments: '{"x":' } }] };

async function collect(response: Response, signal?: AbortSignal): Promise<LlmChunk[]> {
  const client = new OpenAiCompatibleClient({ profile: TEST_MODEL, apiKey: "k", fetchImpl: (async () => response) as unknown as typeof fetch });
  const chunks: LlmChunk[] = [];
  for await (const chunk of client.stream({ messages: [{ role: "user", content: "hi" }], tools: [], ...(signal === undefined ? {} : { signal }) })) chunks.push(chunk);
  return chunks;
}
const stream = (body: string): Promise<LlmChunk[]> => collect(new Response(body, { status: 200 }));
const textOf = (chunks: readonly LlmChunk[]): string => chunks.map((chunk) => (chunk.type === "text" ? chunk.text : "")).join("");

describe("streamed replies in the shape real services send", () => {
  it("reads text and usage when every other chunk carries usage: null", async () => {
    const chunks = await stream(part({ role: "assistant", content: "", refusal: null }) + part({ content: "你" }) + part({ content: "好" }) + part({}, "stop") + USAGE + DONE);
    expect(textOf(chunks)).toBe("你好");
    expect(chunks.at(-1)).toEqual({ type: "done", usage: { inputTokens: 12, outputTokens: 4 } });
  });

  it("assembles a tool call sent with content: null and split arguments", async () => {
    const call = (fields: Record<string, unknown>): string => part({ content: null, tool_calls: [{ index: 0, ...fields }] });
    const chunks = await stream(
      part({ role: "assistant", content: null, tool_calls: null }) +
        call({ id: "call_1", type: "function", function: { name: "dispatch_task", arguments: "" } }) +
        call({ id: null, function: { name: null, arguments: '{"a"' } }) +
        call({ function: { arguments: ":1}" } }) +
        part({}, "tool_calls") +
        DONE,
    );
    expect(chunks).toEqual([{ type: "tool-call", call: { id: "call_1", name: "dispatch_task", arguments: '{"a":1}' } }, { type: "done" }]);
  });

  it("keeps reasoning apart from the answer", async () => {
    const chunks = await stream(part({ role: "assistant", content: null, reasoning_content: "想一想" }) + part({ content: "答案", reasoning_content: null }) + part(null, "stop") + DONE);
    expect(textOf(chunks)).toBe("答案");
    expect(chunks[0]).toEqual({ type: "reasoning", text: "想一想" });
    expect(chunks.at(-1)?.type).toBe("done");
  });

  it("accepts a stream that gives a finish reason but no end marker", async () => {
    expect((await stream(part({ content: "好" }) + part({}, "stop"))).at(-1)?.type).toBe("done");
  });
});

describe("replies that did not finish", () => {
  it("reports an error sent in the middle of the stream", async () => {
    const upstream = await stream(part({ content: "你" }) + frame({ error: { code: 502, message: "upstream failed" } }) + DONE);
    expect(upstream.at(-1)).toMatchObject({ type: "error", retryable: true, message: expect.stringContaining("upstream failed") });
    expect((await stream(frame({ error: { code: "invalid_api_key", message: "bad key" } }))).at(-1)).toMatchObject({ type: "error", retryable: false });
    expect((await stream(frame({ error: "maximum context length is 8192 tokens" }))).at(-1)).toMatchObject({ type: "error", retryable: false, overflow: { limit: 8_192 } });
  });

  it("does not take a dropped connection for a finished reply", async () => {
    expect((await stream(part({ content: "只到这" }))).at(-1)).toMatchObject({ type: "error", retryable: true });
    // 工具调用只收到一半时不能交出去执行。
    expect((await stream(part(HALF_CALL))).map((chunk) => chunk.type)).toEqual(["error"]);
  });

  it("turns a network failure during the reply into a retryable error, but stays quiet after an abort", async () => {
    const broken = (): Response => {
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) controller.error(new TypeError("terminated"));
          else controller.enqueue(new TextEncoder().encode(part({ content: "你" })));
          sent = true;
        },
      });
      return new Response(body, { status: 200 });
    };
    expect((await collect(broken())).at(-1)).toMatchObject({ type: "error", retryable: true });
    const controller = new AbortController();
    controller.abort();
    expect((await collect(broken(), controller.signal)).some((chunk) => chunk.type === "error")).toBe(false);
  });

  it("says when the reply hit the output limit, and withholds a tool call cut off by it", async () => {
    expect((await stream(part({ content: "一半" }) + part({}, "length") + USAGE + DONE)).at(-1)).toEqual({ type: "done", usage: { inputTokens: 12, outputTokens: 4 }, truncated: true });
    const cut = await stream(part(HALF_CALL) + part({}, "length") + DONE);
    expect(cut).toHaveLength(1);
    expect(cut[0]).toMatchObject({ type: "error", retryable: false });
  });

  it("reports a reply stopped by the content filter", async () => {
    expect((await stream(part({ content: "一" }) + part({}, "content_filter") + DONE)).at(-1)).toMatchObject({ type: "error", retryable: false });
  });

  it("passes on how long the service asks to wait", async () => {
    const limited = (headers: Record<string, string>, status = 429): Promise<LlmChunk[]> => collect(new Response("slow down", { status, headers }));
    expect((await limited({ "retry-after": "7" }))[0]).toMatchObject({ retryable: true, retryAfterMs: 7_000 });
    expect((await limited({}))[0]).toMatchObject({ retryAfterMs: 5_000 });
    expect((await limited({}, 503))[0]).not.toHaveProperty("retryAfterMs");
    const dated = (await limited({ "retry-after": new Date(Date.now() + 20_000).toUTCString() }))[0];
    const wait = dated?.type === "error" ? dated.retryAfterMs : undefined;
    expect(wait).toBeGreaterThan(15_000);
    expect(wait).toBeLessThanOrEqual(20_000);
  });
});
