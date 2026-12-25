/** 上下文用量：决定何时压缩，也用于界面显示，两处必须是同一个数。 */

import type { ContextUsage } from "../../shared/domain/context-usage.js";
import type { SessionEvent } from "../../shared/session/events.js";
import type { ChatMessage } from "../models/llm.js";
import { COMPRESS_AT, DEFAULT_CONTEXT_TOKENS } from "./compress.js";
import { activeSummary, buildTurnContext, inRewindWindow } from "./context.js";
import { estimateTokens } from "./tokens.js";

type Rewind = { readonly toSeq: number; readonly seq: number } | null;

/**
 * 这次请求大概要用多少上下文：取"上一次请求的真实输入 token"和"本次估算"的较大者。
 * 真实用量只认最新摘要之后、且没被回撤掉的那次——别的都不代表现在。
 */
export function contextUsed(events: readonly SessionEvent[], rewind: Rewind, messages: readonly ChatMessage[]): number {
  const summarySeq = activeSummary(events, rewind)?.seq ?? 0;
  let measured = 0;
  for (let at = events.length - 1; at >= 0; at -= 1) {
    const event = events[at];
    if (event === undefined || event.seq <= summarySeq) break;
    if (event.type === "assistant/message" && event.usage?.inputTokens !== undefined && inRewindWindow(event.seq, rewind)) {
      measured = event.usage.inputTokens;
      break;
    }
  }
  return Math.max(measured, estimateTokens(messages));
}

export function contextUsage(input: {
  readonly events: readonly SessionEvent[];
  readonly rewind: Rewind;
  readonly system: string;
  readonly shared: string;
  readonly origin: string;
  readonly contextWindow: number | undefined;
}): ContextUsage {
  const { events, rewind, system, shared, origin } = input;
  const window = input.contextWindow ?? DEFAULT_CONTEXT_TOKENS;
  return {
    used: contextUsed(events, rewind, buildTurnContext({ events, system, rewind, shared, origin })),
    window,
    assumed: input.contextWindow === undefined,
    compressAt: Math.floor(COMPRESS_AT * window),
    summary: activeSummary(events, rewind)?.text ?? null,
  };
}
