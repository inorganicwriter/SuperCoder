/**
 * 上下文压缩：用到窗口的 80% 时，把较早的对话交给当前模型概括成一段摘要。
 *
 * - 摘要写成 context/summary 事件：原始事件一条不删，回看、回撤、核实都不受影响；
 * - 最近两条用户消息及其后的内容原样保留，模型对眼前的事不丢细节；
 * - 已有摘要时连同旧摘要一起再概括，摘要不会越叠越长；
 * - 概括失败、或压缩后仍放不下，就缩短工具输出并省略最早的消息，不让一轮对话因此失败。
 */

import type { SessionEvent } from "../../shared/session/events.js";
import type { ChatMessage, LlmClient } from "../models/llm.js";
import { activeSummary, buildTurnContext } from "./context.js";
import { estimateText } from "./tokens.js";

// 当前主流模型的上下文窗口是 1M；档案里填了 contextWindow 就以档案为准。
export const DEFAULT_CONTEXT_TOKENS = 1_000_000;
export const COMPRESS_AT = 0.8;
/** 原样保留的最近用户消息条数（连同它们之后的全部内容）。 */
const KEEP_USER_TURNS = 2;
/** 一次交给模型概括多少 token；更长的对话分几段依次并入摘要。 */
const MAX_PIECE_TOKENS = 200_000;
const MIN_PIECE_TOKENS = 1_000;
/** 单条消息或工具输出的上限：摘要只需要结论。 */
const MAX_ITEM_CHARS = 4_000;

/**
 * 压缩的切点：倒数第 KEEP_USER_TURNS 条用户消息之前的最后一个 seq。
 * 切点必须比现有摘要覆盖得更远，否则压缩没有意义，返回 null。
 */
export function compressionCut(
  events: readonly SessionEvent[],
  rewind: { readonly toSeq: number; readonly seq: number } | null,
): number | null {
  const inWindow = (seq: number): boolean => rewind === null || seq <= rewind.toSeq || seq > rewind.seq;
  const users = events.filter((event) => event.type === "user/message" && inWindow(event.seq));
  const keepFrom = users[users.length - KEEP_USER_TURNS];
  if (keepFrom === undefined) return null;
  const cut = keepFrom.seq - 1;
  const current = activeSummary(events, rewind);
  if (cut <= (current?.throughSeq ?? 0)) return null;
  return cut;
}

/**
 * 把要概括的部分写成转写稿，按窗口大小切成几段，由 `summarize` 依次并入摘要。
 * 旧摘要完整地放在最前面：它是更早那段对话仅存的记录，不能截短或丢掉。
 */
export function transcriptPieces(
  events: readonly SessionEvent[],
  rewind: { readonly toSeq: number; readonly seq: number } | null,
  cut: number,
  contextWindow: number,
): string[] {
  // 留一半窗口给指令、已有摘要和模型的输出。
  const budget = Math.min(MAX_PIECE_TOKENS, Math.max(MIN_PIECE_TOKENS, Math.floor(contextWindow / 2)));
  const items: string[] = [];
  const previous = activeSummary(events, rewind);
  if (previous !== null) {
    // 一个字符最多算 1 个 token，按字符切就不会超。
    const text = `Summary of everything before this point:\n${previous.text}`;
    for (let at = 0; at < text.length; at += budget) items.push(text.slice(at, at + budget));
  }
  const messages = buildTurnContext({
    events: events.filter((event) => event.type !== "context/summary" && event.seq > (previous?.throughSeq ?? 0) && event.seq <= cut),
    system: "",
    rewind,
    maxMessages: Number.MAX_SAFE_INTEGER,
  });
  const clip = Math.min(MAX_ITEM_CHARS, budget);
  for (const message of messages) {
    if (message.role === "system" && message.content === "") continue;
    const calls = message.toolCalls?.map((call) => `${call.name}(${call.arguments})`).join("; ");
    const body = calls !== undefined && calls !== "" ? `[calls ${calls}] ${message.content}` : message.content;
    items.push(`${message.role}: ${body.length > clip ? `${body.slice(0, clip)}…（已截短）` : body}`);
  }
  const pieces: string[] = [];
  let current: string[] = [];
  let used = 0;
  for (const item of items) {
    const cost = estimateText(item);
    if (current.length > 0 && used + cost > budget) {
      pieces.push(current.join("\n\n"));
      current = [];
      used = 0;
    }
    current.push(item);
    used += cost;
  }
  if (current.length > 0) pieces.push(current.join("\n\n"));
  return pieces;
}

const SUMMARY_INSTRUCTION = [
  "Summarize the conversation below so it can replace the original in later turns.",
  "Keep: the user's goals, decisions and preferences; which agents were used, their task IDs and outcomes; files and paths that matter; open questions and next steps.",
  "If the text starts with an earlier summary, merge it in: keep every goal, decision and fact in it that still holds.",
  "Drop: greetings, repeated content, raw tool output already reflected in conclusions.",
  "Write in the user's language, as compact bullet points. Do not invent anything.",
].join("\n");

/** 用当前模型写摘要：逐段并入，前面的内容不会因为总长太长而丢。任何一段失败都返回 null，由调用方退回截断。 */
export async function summarize(client: LlmClient, pieces: readonly string[], signal: AbortSignal): Promise<string | null> {
  let summary: string | null = null;
  for (const piece of pieces) {
    summary = await ask(client, summary === null ? piece : `Summary so far:\n${summary}\n\nThe conversation continues:\n${piece}`, signal);
    if (summary === null) return null;
  }
  return summary;
}

async function ask(client: LlmClient, content: string, signal: AbortSignal): Promise<string | null> {
  const messages: ChatMessage[] = [
    { role: "system", content: SUMMARY_INSTRUCTION },
    { role: "user", content },
  ];
  let text = "";
  try {
    for await (const chunk of client.stream({ messages, tools: [], signal })) {
      if (signal.aborted) return null;
      if (chunk.type === "text") text += chunk.text;
      if (chunk.type === "error") return null;
    }
  } catch {
    return null;
  }
  return text.trim() === "" ? null : text.trim();
}
