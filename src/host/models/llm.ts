/**
 * 模型调用。遵循架构设计规范（供应商原生结构化输出）、（流式只驻内存）。
 *
 * 一个接口、两个实现：
 * - `openai-compatible`：OpenAI / DeepSeek 这些同形状的 HTTP 接口，SSE 流式
 * - `mock`：按脚本回答的测试替身（产品里不再有离线模型档案，它只给测试用）
 *
 * C6 在这里落地：输出超过上限不截断，显式报错并说明可重试。
 */

import { z } from "zod";
import type { ModelProfile } from "../../shared/domain/model.js";

export interface ToolCallRequest {
  readonly id: string;
  readonly name: string;
  /** 模型给的原始 JSON 字符串；解析失败要显式报错，不能悄悄吞掉。 */
  readonly arguments: string;
  /** 供应商随调用附带的数据，要原样传回。 */
  readonly extra?: Record<string, unknown>;
}

export interface ChatMessage {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: string;
  readonly toolCallId?: string;
  readonly toolCalls?: readonly ToolCallRequest[];
  /** 模型给出这条回复之前的思考内容。 */
  readonly reasoning?: string;
}

export interface LlmToolSpec {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

export type StructuredFormat =
  | { readonly kind: "json-schema"; readonly name: string; readonly schema: Record<string, unknown> }
  | { readonly kind: "json-object" }
  | { readonly kind: "tool"; readonly name: string; readonly schema: Record<string, unknown> }
  | { readonly kind: "none" };

export interface LlmRequest {
  readonly messages: readonly ChatMessage[];
  readonly tools: readonly LlmToolSpec[];
  readonly structured?: StructuredFormat;
  readonly signal?: AbortSignal;
  readonly maxOutputChars?: number;
}

export type LlmChunk =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "reasoning"; readonly text: string }
  | { readonly type: "tool-call"; readonly call: ToolCallRequest }
  | {
      readonly type: "done";
      readonly usage?: { readonly inputTokens?: number; readonly outputTokens?: number };
      /** 达到输出上限，回复没有说完。 */
      readonly truncated?: boolean;
    }
  | {
      readonly type: "error";
      readonly message: string;
      readonly retryable: boolean;
      /** 请求超出模型的上下文窗口；接口说了上限是多少就带上。 */
      readonly overflow?: { readonly limit?: number };
      /** 服务要求过多久再试；没说就由调用方决定。 */
      readonly retryAfterMs?: number;
    };

type LlmErrorChunk = Extract<LlmChunk, { type: "error" }>;

export interface LlmClient {
  readonly id: string;
  stream(request: LlmRequest): AsyncGenerator<LlmChunk>;
}

export const DEFAULT_MAX_OUTPUT_CHARS = 400_000;

export class LlmFailure extends Error {
  readonly retryable: boolean;

  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = "LlmFailure";
    this.retryable = retryable;
  }
}

/** 各家对"超出上下文窗口"的说法不同，没有统一的错误码，只能认正文。 */
export function contextOverflow(status: number, text: string): { readonly limit?: number } | null {
  if (status !== 400 && status !== 413 && status !== 422) return null;
  const said = /context[\s_-]*(?:length|window|size|limit)|maximum context|prompt is too long|input is too long|too many (?:input )?tokens/i;
  if (status !== 413 && !said.test(text)) return null;
  const found =
    /\d[\d,]{3,}(?: tokens)? > (\d[\d,]{3,})/.exec(text) ??
    /(?:maximum context|context[\s_-]*(?:length|window|size|limit))\D{0,40}(\d[\d,]{3,})/i.exec(text);
  const limit = Number(found?.[1]?.replaceAll(",", ""));
  return Number.isSafeInteger(limit) && limit > 0 ? { limit } : {};
}

/** 供应商原生结构化输出：按 profile 的声明拼 body 片段。 */
export function applyStructuredFormat(
  kind: ModelProfile["structuredOutput"],
  format: StructuredFormat | undefined,
  body: Record<string, unknown>,
): void {
  if (format === undefined || format.kind === "none") return;
  if (kind === "json-schema" && format.kind === "json-schema") {
    body["response_format"] = {
      type: "json_schema",
      json_schema: { name: format.name, schema: format.schema, strict: true },
    };
    return;
  }
  if (kind === "json-object" && (format.kind === "json-schema" || format.kind === "json-object")) {
    body["response_format"] = { type: "json_object" };
    return;
  }
  if (kind === "tool" && format.kind === "tool") {
    body["tools"] = [
      {
        type: "function",
        function: { name: format.name, description: "Return the final structured answer.", parameters: format.schema },
      },
    ];
    body["tool_choice"] = { type: "function", function: { name: format.name } };
  }
}

/** 把 zod schema 转成模型侧 JSON Schema（唯一源仍是 zod）。 */
export function jsonSchemaOf(schema: z.ZodTypeAny): Record<string, unknown> {
  return z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
}

export interface OpenAiCompatibleOptions {
  readonly profile: ModelProfile;
  readonly apiKey: string | null;
  readonly fetchImpl?: typeof fetch;
  readonly baseUrlOverride?: string;
}

/**
 * 这些服务的思考模型要求每条历史回复都带思考内容。别的模型答的、旧版本没存的，用一个空格占位：
 * 空串可能被当成没传。
 */
const REASONING_HOSTS = /^https?:\/\/([\w-]+\.)*(deepseek\.com|moonshot\.(cn|ai)|kimi\.com)([:/]|$)/i;

/** 思考内容只对给出它的那家服务有意义，用接口地址的来源区分。 */
export function originOf(profile: ModelProfile): string {
  try {
    return new URL(profile.baseUrl).origin;
  } catch {
    return profile.baseUrl;
  }
}

/**
 * OpenAI 兼容的流式客户端。
 *
 * 只做三件事：发请求、把 SSE 增量译成 chunk、把工具调用拼齐。
 * 任何一步失败都变成显式 error chunk（带 retryable），由上层决定重试与否。
 */
export class OpenAiCompatibleClient implements LlmClient {
  readonly id: string;
  private readonly profile: ModelProfile;
  private readonly apiKey: string | null;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenAiCompatibleOptions) {
    this.profile = options.profile;
    this.id = options.profile.id;
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async *stream(request: LlmRequest): AsyncGenerator<LlmChunk> {
    const withReasoning = this.profile.kind === "deepseek" || REASONING_HOSTS.test(this.profile.baseUrl) || request.messages.some((message) => message.reasoning !== undefined);
    const body: Record<string, unknown> = {
      model: this.profile.model,
      messages: request.messages.map((message) => toOpenAiMessage(message, withReasoning)),
      stream: true,
      stream_options: { include_usage: true },
    };
    if (request.tools.length > 0) {
      body["tools"] = request.tools.map((tool) => ({
        type: "function",
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      }));
    }
    if (this.profile.temperature !== undefined) body["temperature"] = this.profile.temperature;
    if (this.profile.maxOutputTokens !== undefined) {
      body["max_tokens"] = this.profile.maxOutputTokens;
    }
    applyStructuredFormat(this.profile.structuredOutput, request.structured, body);

    const url = `${this.profile.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.apiKey === null ? {} : { authorization: `Bearer ${this.apiKey}` }),
        },
        body: JSON.stringify(body),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
    } catch (error) {
      yield { type: "error", message: `连接模型服务失败：${String(error)}`, retryable: true };
      return;
    }

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      const retryable = response.status === 429 || response.status >= 500;
      const overflow = contextOverflow(response.status, text);
      const retryAfterMs = retryAfter(response);
      yield {
        type: "error",
        message: `模型服务返回 ${response.status}：${text.slice(0, 300)}`,
        retryable,
        ...(overflow === null ? {} : { overflow }),
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      };
      return;
    }
    if (response.body === null) {
      yield { type: "error", message: "模型服务没有返回流", retryable: true };
      return;
    }

    const maxChars = request.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
    let produced = 0;
    let usage: { inputTokens?: number; outputTokens?: number } | undefined;
    const pendingCalls = new Map<number, { id: string; name: string; arguments: string; extra?: Record<string, unknown> }>();

    let finish: string | null = null;
    let ended = false;

    const lines = readSseLines(response.body, request.signal);
    while (true) {
      let line: string;
      try {
        const next = await lines.next();
        if (next.done === true) break;
        line = next.value;
      } catch (error) {
        if (request.signal?.aborted === true) return;
        yield { type: "error", message: `与模型服务的连接中断，回复不完整：${String(error)}`, retryable: true };
        return;
      }
      if (line === "[DONE]") {
        ended = true;
        break;
      }
      let parsed: OpenAiStreamChunk | null;
      try {
        parsed = JSON.parse(line) as OpenAiStreamChunk | null;
      } catch {
        yield { type: "error", message: `模型流里出现非 JSON 行：${line.slice(0, 120)}`, retryable: true };
        return;
      }
      // 各家对"这一块没有这个字段"的写法不同：省略、null 都有，两种都要当作没有。
      if (parsed?.error) {
        yield streamError(parsed.error);
        return;
      }
      if (parsed?.usage) {
        const { prompt_tokens: input, completion_tokens: output } = parsed.usage;
        usage = {
          ...(typeof input === "number" ? { inputTokens: input } : {}),
          ...(typeof output === "number" ? { outputTokens: output } : {}),
        };
      }
      const choice = parsed?.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finish = choice.finish_reason;
      const delta = choice.delta;
      if (delta?.reasoning_content) yield { type: "reasoning", text: delta.reasoning_content };
      if (delta?.content) {
        produced += delta.content.length;
        if (produced > maxChars) {
          yield {
            type: "error",
            message: `模型输出超出长度限制（${maxChars} 字符），已中止当前操作以避免截断。`,
            retryable: true,
          };
          return;
        }
        yield { type: "text", text: delta.content };
      }
      for (const call of delta?.tool_calls ?? []) {
        const index = call.index ?? 0;
        const current = pendingCalls.get(index) ?? { id: "", name: "", arguments: "" };
        pendingCalls.set(index, {
          ...current,
          ...(call.extra_content ? { extra: call.extra_content } : {}),
          id: call.id || current.id,
          name: call.function?.name || current.name,
          arguments: current.arguments + (call.function?.arguments ?? ""),
        });
      }
    }

    if (request.signal?.aborted === true) return;
    if (finish === "content_filter") {
      yield { type: "error", message: "回复被模型服务的内容审核拦截", retryable: false };
      return;
    }
    // 既没说为什么结束、也没有结束标记：连接断在了半路，已收到的内容和工具调用都不完整。
    if (finish === "error" || (finish === null && !ended)) {
      yield { type: "error", message: "模型服务的连接提前断开，回复不完整", retryable: true };
      return;
    }
    const truncated = finish === "length";
    if (truncated && pendingCalls.size > 0) {
      yield { type: "error", message: "达到模型的输出上限，工具调用的参数不完整，没有执行", retryable: false };
      return;
    }

    for (const [index, call] of [...pendingCalls.entries()].sort((left, right) => left[0] - right[0])) {
      yield {
        type: "tool-call",
        call: {
          id: call.id === "" ? `call-${index}` : call.id,
          name: call.name,
          arguments: call.arguments === "" ? "{}" : call.arguments,
          ...(call.extra === undefined ? {} : { extra: call.extra }),
        },
      };
    }
    yield { type: "done", ...(usage === undefined ? {} : { usage }), ...(truncated ? { truncated } : {}) };
  }
}

/** `Retry-After` 可以是秒数，也可以是日期。没给时，限流多等一会儿，别的交给调用方。 */
function retryAfter(response: Response): number | undefined {
  const header = response.headers.get("retry-after")?.trim() ?? "";
  const ms = /^\d+(\.\d+)?$/.test(header) ? Number(header) * 1_000 : Date.parse(header) - Date.now();
  if (Number.isFinite(ms)) return Math.max(0, Math.ceil(ms));
  return response.status === 429 ? 5_000 : undefined;
}

/** 已经返回 200、流到一半才报的错误。 */
function streamError(error: NonNullable<OpenAiStreamChunk["error"]>): LlmErrorChunk {
  const detail = typeof error === "string" ? { message: error } : error;
  const text = detail.message || JSON.stringify(error);
  const status = Number(detail.code ?? Number.NaN);
  const overflow = contextOverflow(400, `${String(detail.code ?? "")} ${text}`);
  const retryable = overflow === null && (Number.isInteger(status) ? status === 429 || status >= 500 : !/invalid|auth|quota|permission/i.test(`${String(detail.code ?? "")} ${detail.type ?? ""}`));
  return {
    type: "error",
    message: `模型服务中途报错：${text.slice(0, 300)}`,
    retryable,
    ...(overflow === null ? {} : { overflow }),
  };
}

interface OpenAiStreamChunk {
  readonly error?: string | { readonly message?: string | null; readonly code?: string | number | null; readonly type?: string | null } | null;
  readonly usage?: { readonly prompt_tokens?: number | null; readonly completion_tokens?: number | null } | null;
  readonly choices?: ReadonlyArray<{
    readonly finish_reason?: string | null;
    readonly delta?: {
      readonly content?: string | null;
      readonly reasoning_content?: string | null;
      readonly tool_calls?: ReadonlyArray<{
        readonly index?: number | null;
        readonly id?: string | null;
        readonly extra_content?: Record<string, unknown> | null;
        readonly function?: { readonly name?: string | null; readonly arguments?: string | null } | null;
      }> | null;
    } | null;
  }> | null;
}

function toOpenAiMessage(message: ChatMessage, withReasoning: boolean): Record<string, unknown> {
  if (message.role === "tool") {
    return { role: "tool", content: message.content, tool_call_id: message.toolCallId ?? "" };
  }
  const reasoning = withReasoning && message.role === "assistant" ? { reasoning_content: message.reasoning ?? " " } : {};
  if (message.role === "assistant" && message.toolCalls !== undefined && message.toolCalls.length > 0) {
    return {
      role: "assistant",
      content: message.content === "" ? null : message.content,
      ...reasoning,
      tool_calls: message.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.arguments },
        ...(call.extra === undefined ? {} : { extra_content: call.extra }),
      })),
    };
  }
  return { role: message.role, content: message.content, ...reasoning };
}

async function* readSseLines(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      if (signal?.aborted === true) return;
      const { value, done } = await reader.read();
      if (done) {
        // 流结束：把 decoder 里没冲出来的尾巴接上，再按同一套规则处理剩余内容。
        // 最后一帧常常没有尾随换行，丢掉它等于悄悄截断结论（C6）。
        buffer += decoder.decode();
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let at = buffer.indexOf("\n");
      while (at >= 0) {
        const raw = buffer.slice(0, at).replace(/\r$/, "");
        buffer = buffer.slice(at + 1);
        const line = raw.startsWith("data:") ? raw.slice(5).trim() : "";
        if (line !== "") yield line;
        at = buffer.indexOf("\n");
      }
    }
    // 收尾：缓冲区里可能只剩最后一行（没有换行结尾）。
    const tail = buffer.replace(/\r$/, "");
    const lastLine = tail.startsWith("data:") ? tail.slice(5).trim() : "";
    if (lastLine !== "") yield lastLine;
  } finally {
    reader.releaseLock();
  }
}

export interface MockScriptStep {
  readonly text?: string;
  readonly toolCalls?: readonly ToolCallRequest[];
}

/** 测试用的脚本化替身：按脚本回答，脚本用尽后回一句固定的话。 */
export class MockLlmClient implements LlmClient {
  readonly id = "mock";
  private cursor = 0;

  constructor(private readonly script: readonly MockScriptStep[] = []) {}

  async *stream(request: LlmRequest): AsyncGenerator<LlmChunk> {
    const scripted = this.script[this.cursor];
    const step = scripted ?? this.defaultStep(request);
    this.cursor += 1;
    // 默认回答按片段间隔一点送出，界面上能看出是流式的；测试脚本不加间隔。
    const pace = scripted === undefined ? 40 : 0;
    for (const call of step.toolCalls ?? []) {
      yield { type: "tool-call", call };
    }
    const text = step.text ?? "";
    if (text !== "") {
      for (const part of chunkText(text, scripted === undefined ? 6 : 24)) {
        if (pace > 0) await new Promise((resolve) => setTimeout(resolve, pace));
        yield { type: "text", text: part };
      }
    }
    yield { type: "done", usage: { inputTokens: 0, outputTokens: text.length } };
  }

  private defaultStep(request: LlmRequest): MockScriptStep {
    const last = [...request.messages].reverse().find((message) => message.role === "user");
    return {
      text: `（测试替身）收到：${last?.content ?? ""}。配置模型档案后即可接入真实模型。`,
    };
  }
}

function chunkText(text: string, size: number): string[] {
  const parts: string[] = [];
  for (let offset = 0; offset < text.length; offset += size) {
    parts.push(text.slice(offset, offset + size));
  }
  return parts;
}

export function createMockClient(script: readonly MockScriptStep[] = []): LlmClient {
  return new MockLlmClient(script);
}
