import type { ChatMessage } from "../models/llm.js";

/**
 * 粗估 token：CJK 字符按 1 个、其余按 4 个字符 1 个。
 * 估算 token 占用以判断是否接近窗口阈值，采用略偏保守的上限估算法。
 */
export function estimateTokens(messages: readonly ChatMessage[]): number {
  let tokens = 0;
  for (const message of messages) {
    const calls = message.toolCalls?.map((call) => call.name + call.arguments + (call.extra === undefined ? "" : JSON.stringify(call.extra))).join("") ?? "";
    tokens += estimateText(message.content + (message.reasoning ?? "") + calls) + 4;
  }
  return tokens;
}

export function estimateText(text: string): number {
  const cjk = text.match(/[　-鿿가-힯＀-￯]/g)?.length ?? 0;
  return cjk + Math.ceil((text.length - cjk) / 4);
}
