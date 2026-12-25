/**
 * 思考模型的多轮与工具调用。
 *
 * 模拟的服务按 DeepSeek 公开的规则严格检查请求：带工具时，每条历史回复都要带回思考内容，
 * 否则返回 400；空的助手消息、对不上号的工具结果也一律拒绝。
 */

import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTestBackend } from "../../src/host/boot/secrets.js";
import { silentLogger } from "../../src/host/boot/logger.js";
import { startHost } from "../../src/host/index.js";
import type { ModelProfile } from "../../src/shared/domain/model.js";
import type { MethodName, MethodParams, MethodResult } from "../../src/shared/protocol/methods.js";
import { TEST_MODEL } from "../helpers/model.js";
import { makeTempHome } from "../helpers/temp.js";

interface WireMessage {
  readonly role: string;
  readonly content: string | null;
  readonly reasoning_content?: string;
  readonly tool_call_id?: string;
  readonly tool_calls?: readonly { readonly id: string; readonly extra_content?: unknown; readonly function: { readonly name: string } }[];
}
type Delta = Record<string, unknown>;

const DEEPSEEK: ModelProfile = { ...TEST_MODEL, id: "ds", kind: "deepseek", baseUrl: "https://ds.invalid", model: "thinker" };
const KIMI: ModelProfile = { ...TEST_MODEL, id: "kimi", baseUrl: "https://api.moonshot.cn/v1", model: "kimi" };
const OTHER: ModelProfile = { ...TEST_MODEL, id: "other", baseUrl: "https://other.invalid/v1", model: "plain" };
const call = (index: number, name: string, extra: Delta = {}): Delta => ({ index, id: "dup", type: "function", function: { name, arguments: "{}" }, ...extra });

function problem(url: string, messages: readonly WireMessage[]): string | null {
  for (const [at, message] of messages.entries()) {
    if (message.role === "assistant") {
      if ((message.content ?? "") === "" && message.tool_calls === undefined) return `empty assistant message at ${String(at)}`;
      const strict = url.includes("ds.invalid") || url.includes("moonshot");
      if (strict && !message.reasoning_content) return "The reasoning_content in the thinking mode must be passed back to the API.";
      if (!strict && message.reasoning_content !== undefined) return "unknown field reasoning_content";
      const results = messages.slice(at + 1, at + 1 + (message.tool_calls?.length ?? 0)).map((next) => next.tool_call_id);
      if (JSON.stringify(results) !== JSON.stringify(message.tool_calls?.map((item) => item.id) ?? [])) return "tool results do not follow their calls";
    }
  }
  return null;
}

async function boot(replies: readonly (readonly Delta[])[]) {
  const temp = makeTempHome();
  const requests: WireMessage[][] = [];
  const frame = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`;
  const host = await startHost({
    home: temp.home,
    port: 0,
    logger: silentLogger(),
    skipInstanceLock: true,
    secretBackend: createTestBackend(),
    rendererDir: null,
    fetchImpl: (async (url: string, init: RequestInit) => {
      const { messages } = JSON.parse(String(init.body)) as { messages: WireMessage[] };
      const wrong = problem(url, messages);
      if (wrong !== null) return new Response(JSON.stringify({ error: { message: wrong } }), { status: 400 });
      const deltas = replies[requests.push(messages) - 1] ?? [{ content: "没有更多" }];
      const body = deltas.map((delta) => frame({ choices: [{ index: 0, delta, finish_reason: null }], usage: null })).join("");
      return new Response(`${body}${frame({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: null })}data: [DONE]\n\n`, { status: 200 });
    }) as unknown as typeof fetch,
  });
  const rpc = async <M extends MethodName>(method: M, params: MethodParams<M>): Promise<MethodResult<M>> => {
    const result = await host.rpc(method, params);
    if (result.kind !== "result" || !result.ok) throw new Error(JSON.stringify(result));
    return result.result as MethodResult<M>;
  };
  const path = join(temp.home, "ws");
  mkdirSync(path);
  const workspace = await rpc("workspace.add", { path });
  const { sessionId } = await rpc("session.create", { workspaceId: workspace.id, title: "思考" });
  for (const profile of [OTHER, KIMI, DEEPSEEK]) {
    await rpc("model.upsert", { profile });
    await rpc("secret.set", { key: `model:${profile.id}`, value: "k" });
  }
  return {
    requests,
    use: (profile: ModelProfile) => rpc("model.upsert", { profile: { ...profile, default: true } }),
    /** 发一句并等它结束，返回最后一条回复。 */
    say: async (text: string): Promise<string> => {
      await rpc("message.send", { sessionId, text });
      for (let wait = 0; wait < 200; wait += 1) {
        const summary = (await rpc("session.list", { workspaceId: workspace.id })).find((item) => item.sessionId === sessionId);
        if (summary?.status === "idle") break;
        await new Promise((done) => setTimeout(done, 20));
      }
      const events = readFileSync(join(temp.home, "sessions", sessionId, "log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { type?: string; text?: string });
      return events.filter((event) => event.type === "assistant/message").at(-1)?.text ?? "";
    },
    close: async () => {
      await host.close();
      temp.cleanup();
    },
  };
}

describe("thinking models", () => {
  it("get their reasoning back through tool calls and later turns", async () => {
    const chat = await boot([
      [{ role: "assistant", content: null, reasoning_content: "先看" }, { reasoning_content: "状态" }, { content: null, tool_calls: [call(0, "query_task_status"), call(1, "query_task_status")] }],
      [{ reasoning_content: "够了" }, { content: "都查过了" }],
      [{ reasoning_content: "收尾" }, { content: "不客气" }],
    ]);
    try {
      expect(await chat.say("查一下")).toBe("都查过了");
      expect(await chat.say("谢谢")).toBe("不客气");
      const history = chat.requests[2]!.filter((message) => message.role !== "system");
      expect(history.map((message) => message.role)).toEqual(["user", "assistant", "tool", "tool", "assistant", "user"]);
      expect(history[1]).toMatchObject({ content: null, reasoning_content: "先看状态" });
      expect(history[1]?.tool_calls?.map((item) => item.function.name)).toEqual(["query_task_status", "query_task_status"]);
      // 服务给了重复的编号，传回时要各不相同。
      expect(new Set(history[1]?.tool_calls?.map((item) => item.id)).size).toBe(2);
      expect(history[4]).toMatchObject({ content: "都查过了", reasoning_content: "够了" });
    } finally {
      await chat.close();
    }
  });

  it("does not leak reasoning to another service, and fills the gap when switching back", async () => {
    const chat = await boot([[{ reasoning_content: "想" }, { content: "一" }], [{ content: "二" }], [{ content: "三" }]]);
    try {
      expect(await chat.say("1")).toBe("一");
      await chat.use(OTHER);
      expect(await chat.say("2")).toBe("二");
      await chat.use(DEEPSEEK);
      expect(await chat.say("3")).toBe("三");
      expect(chat.requests[2]!.filter((message) => message.role === "assistant").map((message) => message.reasoning_content)).toEqual(["想", " "]);
    } finally {
      await chat.close();
    }
  });

  it("can move a conversation started with another model to a thinking model", async () => {
    const chat = await boot([[{ content: "一" }], [{ reasoning_content: "想" }, { content: "二" }], [{ content: "三" }]]);
    try {
      await chat.use(OTHER);
      expect(await chat.say("1")).toBe("一");
      await chat.use(KIMI);
      expect(await chat.say("2")).toBe("二");
      expect(await chat.say("3")).toBe("三");
      expect(chat.requests[2]!.filter((message) => message.role === "assistant").map((message) => message.reasoning_content)).toEqual([" ", "想"]);
    } finally {
      await chat.close();
    }
  });

  it("returns the data a service attaches to a tool call unchanged", async () => {
    const signature = { google: { thought_signature: "SIG==" } };
    const chat = await boot([[{ content: null, tool_calls: [call(0, "query_task_status", { extra_content: signature })] }], [{ content: "好" }]]);
    try {
      await chat.use(OTHER);
      expect(await chat.say("查")).toBe("好");
      expect(chat.requests[1]!.find((message) => message.tool_calls !== undefined)?.tool_calls?.[0]?.extra_content).toEqual(signature);
    } finally {
      await chat.close();
    }
  });
});
