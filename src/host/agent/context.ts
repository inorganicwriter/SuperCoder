/**
 * 上下文重建。遵循架构设计规范。
 *
 * 对话上下文由会话事件日志动态投影生成，不维护独立的持久化历史副本。
 * 倒带（`user/rewind`）之后只喂窗口内的事件，所以模型看不到被丢弃的中间段。
 */

import type { ChatMessage, ToolCallRequest } from "../models/llm.js";
import type { SessionEvent } from "../../shared/session/events.js";
import { estimateTokens } from "./tokens.js";

// 长度主要由按 token 计的压缩控制（见 compress.ts）；条数上限只是极端情况下的兜底。
export const MAX_CONTEXT_MESSAGES = 1000;
export const MAX_TOOL_TEXT = 48_000;
/** 压缩后仍放不下时，工具输出先缩到这么长，再省略最早的消息。 */
const TIGHT_TOOL_TEXT = 4_000;

export interface ContextInput {
  readonly events: readonly SessionEvent[];
  readonly system: string;
  readonly rewind: { readonly toSeq: number; readonly seq: number } | null;
  readonly maxMessages?: number;
  /** 整个请求的 token 上限（按估算）；只在压缩不了或压缩后仍放不下时给。 */
  readonly maxTokens?: number;
  /** 本工作区其它对话里保存的共享上下文（胶囊），放在系统提示之后。 */
  readonly shared?: string;
  /** 这次请求发给哪家服务；只带回出自同一家的思考内容。 */
  readonly origin?: string;
}

/**
 * 当前生效的压缩摘要：窗口内最新的一条 context/summary。
 * 回撤到摘要覆盖范围之内时，摘要失效（它概括的内容里有被回撤掉的部分）。
 */
export function activeSummary(
  events: readonly SessionEvent[],
  rewind: { readonly toSeq: number; readonly seq: number } | null,
): { readonly seq: number; readonly throughSeq: number; readonly text: string } | null {
  for (let at = events.length - 1; at >= 0; at -= 1) {
    const event = events[at];
    if (event?.type !== "context/summary" || !inRewindWindow(event.seq, rewind)) continue;
    if (rewind !== null && event.seq <= rewind.seq && event.throughSeq > rewind.toSeq) continue;
    return { seq: event.seq, throughSeq: event.throughSeq, text: event.text };
  }
  return null;
}

/** 倒带窗口：`seq ≤ toSeq` 或 `seq > rewindSeq`。中间段留在盘上但不进上下文。 */
export function inRewindWindow(
  seq: number,
  rewind: { readonly toSeq: number; readonly seq: number } | null,
): boolean {
  if (rewind === null) return true;
  return seq <= rewind.toSeq || seq > rewind.seq;
}

/** 一条助手回复，连同它发起的工具调用。结果按调用的顺序紧跟在后面。 */
interface AssistantTurn {
  readonly content: string;
  readonly reasoning?: string;
  readonly extras: ReadonlyMap<string, Record<string, unknown>>;
  readonly calls: ToolCallRequest[];
  readonly results: Map<string, string>;
}

function assistantTurn(content: string, kept?: { readonly text: string; readonly calls: readonly { readonly callId: string; readonly extra: Record<string, unknown> }[] }): AssistantTurn {
  return {
    content,
    ...(kept === undefined || kept.text === "" ? {} : { reasoning: kept.text }),
    extras: new Map(kept?.calls.map((call) => [call.callId, call.extra])),
    calls: [],
    results: new Map(),
  };
}

export function buildTurnContext(input: ContextInput): ChatMessage[] {
  const entries: Array<ChatMessage | AssistantTurn> = [];
  const byCall = new Map<string, AssistantTurn>();
  /** 模型刚说的那句：接下来的调用都是它发起的，要放在同一条消息里传回。 */
  let speaking: AssistantTurn | null = null;
  let reasoning: Extract<SessionEvent, { type: "assistant/reasoning" }> | undefined;
  const summary = activeSummary(input.events, input.rewind);

  for (const event of input.events) {
    if (!inRewindWindow(event.seq, input.rewind)) continue;
    // 已被摘要概括的部分不再逐条喂给模型。
    if (summary !== null && event.seq <= summary.throughSeq) continue;
    switch (event.type) {
      case "user/message":
        speaking = null;
        reasoning = undefined;
        entries.push({ role: "user", content: event.text });
        break;
      case "assistant/reasoning":
        reasoning = event.origin === input.origin ? event : undefined;
        break;
      case "assistant/message":
        speaking = assistantTurn(event.text, reasoning);
        reasoning = undefined;
        entries.push(speaking);
        break;
      case "tool/call": {
        // 外部 Agent 主导时，调用之前没有回复：每次调用各成一条。
        const turn: AssistantTurn = speaking ?? assistantTurn("");
        if (speaking === null) entries.push(turn);
        const extra = turn.extras.get(event.callId);
        turn.calls.push({ id: event.callId, name: event.name, arguments: JSON.stringify(event.args ?? {}), ...(extra === undefined ? {} : { extra }) });
        byCall.set(event.callId, turn);
        break;
      }
      case "tool/result":
        byCall.get(event.callId)?.results.set(event.callId, renderOutcome(event.outcome));
        break;
      default:
        break;
    }
  }
  const messages = entries.flatMap((entry) => ("role" in entry ? [entry] : renderAssistant(entry)));

  const head: ChatMessage[] = [{ role: "system", content: input.system }];
  if (input.shared !== undefined && input.shared.trim() !== "") {
    head.push({ role: "system", content: `Shared context saved in earlier chats of this workspace:
${input.shared}` });
  }
  if (summary !== null) {
    head.push({ role: "system", content: `Summary of the earlier part of this conversation:
${summary.text}` });
  }
  const body = trimOldest(
    messages,
    input.maxMessages ?? MAX_CONTEXT_MESSAGES,
    input.maxTokens === undefined ? Number.POSITIVE_INFINITY : input.maxTokens - estimateTokens(head),
  );
  const dropped = messages.length - body.length;
  if (dropped > 0) {
    head.push({
      role: "system",
      content: `（早前 ${dropped} 条消息因为超出上下文上限被省略；需要时用工具重新查证。）`,
    });
  }
  return [...head, ...body];
}

/**
 * 从最早的开始省略，直到条数和 token 都放得下。工具结果总是跟着它的调用：
 * 单独留下一条结果，模型接口会拒绝整个请求。最近一条用户消息一定保留，否则模型不知道在做什么。
 */
function trimOldest(all: readonly ChatMessage[], maxMessages: number, maxTokens: number): ChatMessage[] {
  if (all.length <= maxMessages && (maxTokens === Number.POSITIVE_INFINITY || estimateTokens(all) <= maxTokens)) return [...all];
  const toolText = Math.max(200, Math.min(TIGHT_TOOL_TEXT, Math.floor(maxTokens / 2)));
  const messages = maxTokens === Number.POSITIVE_INFINITY
    ? all
    : all.map((message) => (message.role === "tool" ? { ...message, content: clipMiddle(message.content, toolText) } : message));
  const lastUser = messages.reduce((found, message, at) => (message.role === "user" ? at : found), -1);
  const request = messages[lastUser];
  const room = maxTokens - (request === undefined ? 0 : estimateTokens([request]));

  let start = messages.length;
  let used = 0;
  while (start > 0) {
    // 工具结果和前面那条调用算一组，要么都留要么都省略。
    let from = start - 1;
    while (from > 0 && messages[from]?.role === "tool") from -= 1;
    const cost = from <= lastUser && lastUser < start ? 0 : estimateTokens(messages.slice(from, start));
    const extra = from > lastUser && lastUser >= 0 ? 1 : 0;
    const fits = messages.length - from + extra <= maxMessages && used + cost <= room;
    if (!fits && start < messages.length) break;
    used += cost;
    start = from;
  }
  const kept = messages.slice(start);
  return request !== undefined && lastUser < start ? [request, ...kept] : kept;
}

function renderAssistant(turn: AssistantTurn): ChatMessage[] {
  // 只有调用、没说话的回复不能单独成一条空消息：有的服务会因此拒绝整个请求。
  if (turn.content === "" && turn.calls.length === 0) return [];
  return [
    {
      role: "assistant",
      content: turn.content,
      ...(turn.reasoning === undefined ? {} : { reasoning: turn.reasoning }),
      ...(turn.calls.length === 0 ? {} : { toolCalls: turn.calls }),
    },
    ...turn.calls.map((call): ChatMessage => ({
      role: "tool",
      // 没有结果的调用（进程崩过）不能凭空补结果：留一条说明，模型就不会以为工具跑完了。
      content: turn.results.get(call.id) ?? "（这次调用没有结果记录：当时进程可能异常退出。不要假设它成功了。）",
      toolCallId: call.id,
    })),
  ];
}

function renderOutcome(outcome: { status: string } & Record<string, unknown>): string {
  const text = JSON.stringify(outcome);
  return clipMiddle(text, MAX_TOOL_TEXT);
}

/** 保留首尾，避免外部 Agent 末尾的最终结论被切掉；同时明确要求不要重复查询同一任务。 */
function clipMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const headLen = Math.floor(max * 0.6);
  const tailLen = max - headLen;
  const omitted = text.length - max;
  return `${text.slice(0, headLen)}\n…（中间省略 ${omitted} 字符，已保留开头与结尾结论；请直接基于已有内容整理回复，不要重复查询同一任务）…\n${text.slice(-tailLen)}`;
}
