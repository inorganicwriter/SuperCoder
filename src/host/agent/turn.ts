/**
 * 一个回合。遵循架构设计规范。
 *
 * 顺序：`turn/start` → `user/message` → 循环（`request/header` → 流式 delta → `assistant/message`
 * → 工具调用 → 工具结果）→ `turn/end`。
 *
 * 硬规则：
 * - 流式增量只驻内存（`publishTransient`），落盘的是整条 `assistant/message`
 * - 模型报错不假装成功：落 `assistant/attempt`，明确告诉用户怎么回事，再结束回合
 * - 打断后如果工具结果未知，`turn/end` 记 `unknown`（C7）
 */

import type {
  ChatMessage,
  LlmChunk,
  LlmRequest,
  LlmToolSpec,
  ToolCallRequest,
} from "../models/llm.js";
import type { SessionEvent } from "../../shared/session/events.js";
import type { ModelCatalog } from "../models/catalog.js";
import type { SessionHandle } from "../session/handle.js";
import type { Logger } from "../boot/logger.js";
import type { ToolPipeline } from "../tools/pipeline.js";
import type { ExternalToolSource, ToolRegistry } from "../tools/registry.js";
import type { ApprovalBroker } from "../tools/approval.js";
import { activeSummary, buildTurnContext } from "./context.js";
import { COMPRESS_AT, DEFAULT_CONTEXT_TOKENS, compressionCut, summarize, transcriptPieces } from "./compress.js";
import { estimateTokens } from "./tokens.js";
import { partitionToolCalls, type PreparedToolCall } from "./parallel.js";
import { buildSystemPrompt } from "./prompt/system.js";

export const MAX_STEPS = 8;

const OVERFLOW_HINT = {
  "zh-CN": "\n\n这次请求超出了模型的上下文窗口。请在「模型管理」里填写它的上下文窗口，或开始新对话。",
  en: "\n\nThis request is larger than the model's context window. Set its context window under Models, or start a new chat.",
} as const;

export interface TurnDeps {
  readonly models: ModelCatalog;
  readonly tools: ToolPipeline;
  readonly registry: ToolRegistry;
  readonly externalTools?: ExternalToolSource;
  readonly approvals: ApprovalBroker;
  readonly logger: Logger;
  readonly language: () => "zh-CN" | "en";
  readonly workspacePath: () => string;
  readonly maxSteps?: number;
  readonly canParallelDispatch?: (agentId: string, mode: "read-only" | "write") => boolean;
  readonly maxParallelCalls?: number;
  /** 本工作区其它对话保存的共享上下文（胶囊），新对话开始时带入。 */
  readonly sharedContext?: (session: SessionHandle) => string;
}

export interface TurnInput {
  readonly session: SessionHandle;
  readonly turnId: string;
  readonly text: string;
  readonly attachments: readonly string[];
  readonly modelId: string;
  readonly signal: AbortSignal;
}

export type TurnStatus = "completed" | "interrupted" | "unknown";

type ChunkFailure = Extract<LlmChunk, { type: "error" }>;

export class TurnRunner {
  constructor(private readonly deps: TurnDeps) {}

  private get maxSteps(): number {
    return this.deps.maxSteps ?? MAX_STEPS;
  }

  async run(input: TurnInput): Promise<TurnStatus> {
    const { session, signal } = input;
    const language = this.deps.language();
    let sawUncertain = false;
    let status: TurnStatus = "completed";
    let reason: string | undefined;

    session.append("turn/start", { chatId: session.sessionId });
    session.append("user/message", {
      text: input.text,
      attachments: [...input.attachments],
    });

    let client;
    try {
      client = this.deps.models.clientFor(input.modelId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      session.append("assistant/message", { step: 0, text: message });
      session.append("turn/end", { status: "completed", reason: "model_unavailable" });
      return "completed";
    }

    const profile = this.deps.models.get(input.modelId);
    const externalSpecs = (await this.deps.externalTools?.listSpecs().catch(() => [])) ?? [];
    const toolSpecs: LlmToolSpec[] = [
      ...this.deps.registry.specs(),
      ...externalSpecs.map(({ name, description, parameters }) => ({ name, description, parameters })),
    ];
    const toolNames = [...this.deps.registry.names(), ...externalSpecs.map((spec) => spec.name)];
    const system = buildSystemPrompt({
      workspacePath: this.deps.workspacePath(),
      toolNames,
      language,
      model: profile.model,
    });
    const shared = this.deps.sharedContext?.(session) ?? "";
    let contextWindow = profile.contextWindow ?? DEFAULT_CONTEXT_TOKENS;
    /** 接口刚报过超限：下一次请求必须缩到这么多 token 以内。 */
    let shrinkTo: number | null = null;
    /** 概括失败过就不在本轮反复试，直接省略较早的内容。 */
    let summaryFailed = false;

    try {
      // 每个 step 只允许重试一次。重试不走 step 自增，所以这里是 while 而不是 for：
      // `continue` 只表示"同一个 step 再来一次"，step 只在一次成功的步骤收尾时前进。
      // 早期用 `step -= 1` 抵消 for 的自增，只要模型持续返回 retryable 就永不结束。
      const retriedSteps = new Set<number>();
      const shrunkSteps = new Set<number>();
      let step = 0;
      let finishedNaturally = false;
      while (step < this.maxSteps) {
        if (signal.aborted) {
          status = sawUncertain ? "unknown" : "interrupted";
          break;
        }
        const view = session.view();
        const rewind = view.rewind === null ? null : { toSeq: view.rewind.toSeq, seq: view.rewind.seq };
        let messages = buildTurnContext({ events: session.allEvents(), system, rewind, shared });

        // 用到窗口的 80%，或接口刚报过超限：先把较早的对话交给当前模型概括，再继续这一步。
        const limit = Math.min(Math.floor(COMPRESS_AT * contextWindow), shrinkTo ?? Number.POSITIVE_INFINITY);
        // 接口没说上限时，写摘要的请求也得按刚才失败的大小来切，否则它自己又会超。
        const pieceWindow = Math.min(contextWindow, shrinkTo ?? contextWindow);
        shrinkTo = null;
        let used = contextUsed(session.allEvents(), rewind, messages);
        if (used >= limit) {
          const cut = summaryFailed ? null : compressionCut(session.allEvents(), rewind);
          if (cut !== null) {
            const text = await summarize(client, transcriptPieces(session.allEvents(), rewind, cut, pieceWindow), signal);
            if (signal.aborted) continue;
            if (text === null) summaryFailed = true;
            else {
              session.append("context/summary", { throughSeq: cut, text });
              messages = buildTurnContext({ events: session.allEvents(), system, rewind, shared });
              used = contextUsed(session.allEvents(), rewind, messages);
            }
          }
          if (used >= limit) {
            // 真实用量比估算大时按比例收紧，否则"估算放得下"仍会超。
            const maxTokens = Math.floor(limit * Math.min(1, estimateTokens(messages) / used));
            messages = buildTurnContext({ events: session.allEvents(), system, rewind, shared, maxTokens });
            this.deps.logger.warn({ sessionId: session.sessionId, maxTokens }, "上下文压缩后仍放不下，已省略较早的内容");
          }
        }

        session.append("request/header", {
          step,
          provider: profile.kind,
          model: profile.model,
          system,
          toolNames,
        });

        const request: LlmRequest = { messages, tools: toolSpecs, signal };
        let text = "";
        const calls: ToolCallRequest[] = [];
        let failure: ChunkFailure | null = null;
        let usage: { inputTokens?: number; outputTokens?: number } | undefined;

        for await (const chunk of client.stream(request)) {
          if (signal.aborted) break;
          const handled = this.consume(chunk, session, step, text, calls);
          text = handled.text;
          if (handled.usage !== undefined) usage = handled.usage;
          if (handled.failure !== null) {
            failure = handled.failure;
            break;
          }
        }

        if (text !== "" || calls.length > 0) {
          session.append("assistant/message", {
            step,
            text,
            ...(usage === undefined ? {} : { usage }),
          });
        }

        if (signal.aborted) {
          status = sawUncertain ? "unknown" : "interrupted";
          break;
        }

        if (failure !== null) {
          session.append("assistant/attempt", {
            step,
            reason: failure.message,
            ...(text === "" ? {} : { partial: text }),
          });
          // 窗口没填或填大了：记住接口给的上限，缩短后重试一次。
          if (failure.overflow !== undefined && !shrunkSteps.has(step)) {
            shrunkSteps.add(step);
            contextWindow = Math.min(contextWindow, failure.overflow.limit ?? contextWindow);
            shrinkTo = Math.floor(estimateTokens(messages) * 0.6);
            continue;
          }
          // 步骤不可重试或已达到重试上限，直接返回失败状态。
          if (!failure.retryable || retriedSteps.has(step)) {
            session.append("assistant/message", {
              step,
              text: `${language === "zh-CN" ? "模型调用失败" : "Model call failed"}：${failure.message}${failure.overflow === undefined ? "" : OVERFLOW_HINT[language]}`,
            });
            reason = "model_error";
            break;
          }
          // C6：超长/可重试错误显式失败并重试一次。重试沿用同一个 step；不写入 assistant/message 以免污染后续上下文。
          retriedSteps.add(step);
          continue;
        }

        if (calls.length === 0) {
          finishedNaturally = true;
          break;
        }

        const workspace = this.deps.workspacePath();
        const prepared: PreparedToolCall[] = calls.map((call) => {
          const args = parseArgs(call.arguments);
          return args.ok
            ? { kind: "valid", call, args: args.value }
            : { kind: "invalid", call, message: args.message };
        });
        const batches = partitionToolCalls(prepared, {
          canParallelDispatch: this.deps.canParallelDispatch,
          maxParallel: this.deps.maxParallelCalls,
        });
        const executeOne = async (item: PreparedToolCall): Promise<void> => {
          if (item.kind === "invalid") {
            session.append("tool/call", {
              callId: item.call.id,
              name: item.call.name,
              args: item.call.arguments,
            });
            session.append("tool/result", {
              callId: item.call.id,
              outcome: {
                status: "error",
                code: "invalid_args",
                message: item.message,
                retryable: true,
              },
            });
            return;
          }
          const { outcome } = await this.deps.tools.run({
            session,
            workspaceId: session.meta.workspace,
            workspacePath: workspace,
            mode: "write",
            name: item.call.name,
            args: item.args,
            signal,
          });
          if (outcome.status === "uncertain") sawUncertain = true;
        };

        for (const batch of batches) {
          if (signal.aborted) break;
          if (batch.length === 1) {
            await executeOne(batch[0]!);
          } else {
            await Promise.all(batch.map((item) => executeOne(item)));
          }
        }
        // 一次完整步骤（含工具执行）收尾：走到这里才进入下一步。
        step += 1;
      }

      if (!finishedNaturally && !signal.aborted && reason === undefined && step >= this.maxSteps) {
        session.append("assistant/message", {
          step,
          text:
            language === "zh-CN"
              ? `已达到单回合最大工具调用步数上限（${String(this.maxSteps)} 步），当前回合暂告一段落。如需继续执行后续步骤，请直接发送追问。`
              : `Reached the maximum step limit (${String(this.maxSteps)}) for this turn. Send a follow-up message if you would like me to continue.`,
        });
        reason = "max_steps";
      }

      if (status === "completed" && signal.aborted) {
        status = sawUncertain ? "unknown" : "interrupted";
      }
    } catch (error) {
      this.deps.logger.error({ error, turnId: input.turnId }, "回合异常");
      session.append("assistant/message", {
        step: this.maxSteps,
        text: `${language === "zh-CN" ? "回合异常中止" : "Turn aborted by an internal error"}：${
          error instanceof Error ? error.message : String(error)
        }`,
      });
      status = sawUncertain ? "unknown" : "interrupted";
    } finally {
      this.deps.approvals.resetTurnScope(session.sessionId);
    }

    session.append("turn/end", {
      status,
      ...(reason === undefined ? {} : { reason }),
    });
    return status;
  }

  private consume(
    chunk: LlmChunk,
    session: SessionHandle,
    step: number,
    text: string,
    calls: ToolCallRequest[],
  ): {
    text: string;
    usage?: { inputTokens?: number; outputTokens?: number };
    failure: ChunkFailure | null;
  } {
    if (chunk.type === "text") {
      const next = text + chunk.text;
      // 流式增量只驻内存：借下一次写入的序号送给订阅者。
      session.publishTransient({
        type: "request/delta",
        seq: session.lastSeq + 1,
        at: new Date().toISOString(),
        step,
        text: chunk.text,
      });
      return { text: next, failure: null };
    }
    if (chunk.type === "tool-call") {
      calls.push(chunk.call);
      return { text, failure: null };
    }
    if (chunk.type === "done") {
      return chunk.usage === undefined
        ? { text, failure: null }
        : { text, usage: chunk.usage, failure: null };
    }
    return { text, failure: chunk };
  }
}

function parseArgs(raw: string): { ok: true; value: unknown } | { ok: false; message: string } {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch (error) {
    return {
      ok: false,
      message: `工具参数不是合法 JSON：${String(error)}。`,
    };
  }
}

/**
 * 这次请求大概要用多少上下文：取"上一次请求的真实输入 token"和"本次估算"的较大者。
 * 真实用量只认最新摘要之后的那次——压缩前的用量已经不代表现在。
 */
function contextUsed(
  events: readonly SessionEvent[],
  rewind: { readonly toSeq: number; readonly seq: number } | null,
  messages: readonly ChatMessage[],
): number {
  const summarySeq = activeSummary(events, rewind)?.seq ?? 0;
  let measured = 0;
  for (let at = events.length - 1; at >= 0; at -= 1) {
    const event = events[at];
    if (event === undefined || event.seq <= summarySeq) break;
    if (event.type === "assistant/message" && event.usage?.inputTokens !== undefined) {
      measured = event.usage.inputTokens;
      break;
    }
  }
  return Math.max(measured, estimateTokens(messages));
}
