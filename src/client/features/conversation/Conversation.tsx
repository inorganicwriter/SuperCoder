/**
 * 对话区。事件按 seq 排好后再分组：
 * - 用户消息单独一块（右侧气泡，悬停时下面出现"编辑 / 回撤到此处"）；
 * - 两条用户消息之间的所有助手内容（文字、工具调用、任务分派卡片）归在同一块；
 * - 连续的工具调用收成一行"调用了 N 个工具"，展开才看明细；dispatch_task 由任务分派卡片代替；
 * - 等审批的工具与没回答的提问固定在对话末尾，不会随新内容漂到上面；
 * - 新内容到达时贴底滚动，用户往上翻看时不打断。
 */

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { TaskView } from "../../../shared/domain/task.js";
import type { MessageView, QuestionView, ToolCallView } from "../../../shared/session/derive.js";
import { t } from "../../locale/index.js";
import { Icon } from "../../render/Icon.js";
import { Markdown } from "../../render/Markdown.js";
import { useClientState, useStore } from "../../render/SessionProvider.js";
import type { RewindPreview } from "../../object/store.js";
import { ApprovalCard } from "../approvals/ApprovalCard.js";
import { QuestionCard } from "../approvals/QuestionCard.js";
import { RewindDialog } from "./RewindDialog.js";
import { TaskCard } from "./TaskCard.js";
import { toolLabel, toolOutput, toolSubject } from "./tool-label.js";
import styles from "./conversation.module.css";

const VISIBLE_LIMIT = 200;

type Item =
  | { readonly kind: "message"; readonly seq: number; readonly message: MessageView }
  | { readonly kind: "tool"; readonly seq: number; readonly tool: ToolCallView }
  | { readonly kind: "question"; readonly seq: number; readonly question: QuestionView }
  | { readonly kind: "task"; readonly seq: number; readonly task: TaskView };

/** 助手块里的一段：文字、一组连续工具调用、一张任务分派卡片、一条已回答的提问。 */
type Part =
  | { readonly kind: "text"; readonly key: string; readonly text: string }
  | { readonly kind: "tools"; readonly key: string; readonly tools: readonly ToolCallView[] }
  | { readonly kind: "task"; readonly key: string; readonly task: TaskView }
  | { readonly kind: "answered"; readonly key: string; readonly question: QuestionView };

type Block =
  | { readonly kind: "user"; readonly key: string; readonly message: MessageView }
  | { readonly kind: "assistant"; readonly key: string; readonly parts: readonly Part[] };

const TOOL_STATE_KEY = {
  pending: "conversation.toolPending",
  "awaiting-approval": "conversation.toolAwaiting",
  running: "conversation.toolPending",
  ok: "conversation.toolOk",
  error: "conversation.toolError",
  uncertain: "conversation.toolUncertain",
} as const;

const TOOL_STATE_CLASS = {
  pending: "pending",
  "awaiting-approval": "awaitingApproval",
  running: "running",
  ok: "ok",
  error: "error",
  uncertain: "uncertain",
} as const;

/** 把按 seq 排好的条目分成用户块与助手块，助手块内再把连续的工具调用合并。 */
function toBlocks(items: readonly Item[]): Block[] {
  const blocks: Block[] = [];
  let parts: Part[] = [];
  const flush = (): void => {
    if (parts.length > 0) blocks.push({ kind: "assistant", key: `a-${parts[0]!.key}`, parts });
    parts = [];
  };
  for (const item of items) {
    if (item.kind === "message" && item.message.role === "user") {
      flush();
      blocks.push({ kind: "user", key: `u-${String(item.seq)}`, message: item.message });
      continue;
    }
    if (item.kind === "message") {
      if (item.message.text.trim() !== "") parts.push({ kind: "text", key: `m-${String(item.seq)}`, text: item.message.text });
      continue;
    }
    if (item.kind === "task") {
      parts.push({ kind: "task", key: `t-${item.task.childId}`, task: item.task });
      continue;
    }
    if (item.kind === "question") {
      // 还在等回答的提问固定在对话末尾（见 Conversation）；已回答或已过期的留在原位置。
      if (item.question.answer !== null || item.question.expired) parts.push({ kind: "answered", key: `q-${item.question.questionId}`, question: item.question });
      continue;
    }
    // 派任务有任务卡片，提问有提问卡片，都不再单列成工具行。
    if ((item.tool.name === "dispatch_task" || item.tool.name === "ask_user_decision") && item.tool.state !== "error" && item.tool.state !== "uncertain") continue;
    const last = parts[parts.length - 1];
    if (last?.kind === "tools") parts[parts.length - 1] = { ...last, tools: [...last.tools, item.tool] };
    else parts.push({ kind: "tools", key: `tools-${item.tool.callId}`, tools: [item.tool] });
  }
  flush();
  return blocks;
}

/** 被拒绝、审批超时或执行前就中断的调用：什么都没做，不能算失败。 */
const notRun = (tool: ToolCallView): boolean => tool.outcome?.status === "error" && tool.outcome.code === "denied";

function ToolState({ tool }: { readonly tool: ToolCallView }): JSX.Element {
  return notRun(tool) ? (
    <span className={styles.toolState}>{t("conversation.toolNotRun")}</span>
  ) : (
    <span className={`${styles.toolState} ${styles[TOOL_STATE_CLASS[tool.state]]}`}>{t(TOOL_STATE_KEY[tool.state])}</span>
  );
}

const ToolGroup = memo(function ToolGroup({ tools }: { readonly tools: readonly ToolCallView[] }): JSX.Element {
  const failed = tools.filter((tool) => (tool.state === "error" || tool.state === "uncertain") && !notRun(tool)).length;
  // 正在跑的那个最值得看；都跑完了就显示唯一的一个，或者总数。
  const current = tools.length === 1 ? tools[0]! : tools.find((tool) => tool.state !== "ok" && tool.state !== "error" && tool.state !== "uncertain");
  const summary = current === undefined ? t("conversation.toolCount").replace("{n}", String(tools.length)) : toolLabel(current.name);
  const subject = current === undefined ? "" : toolSubject(current.args);
  return (
    <details className={styles.toolGroup}>
      <summary className={styles.toolSummary}>
        <Icon name="chevron" size={14} />
        <span className={styles.toolTitle}>{summary}</span>
        {subject === "" ? null : <code className={styles.toolSubject}>{subject}</code>}
        {/* 单独一次成功的调用不必再说"成功"。 */}
        {current !== undefined && current.state !== "ok" ? <ToolState tool={current} /> : null}
        {tools.length > 1 && failed > 0 ? (
          <span className={`${styles.toolState} ${styles.error}`}>{t("conversation.toolFailed").replace("{n}", String(failed))}</span>
        ) : null}
      </summary>
      <ul className={styles.toolList}>
        {tools.map((tool) => {
          const output = tool.outcome === null ? "" : tool.outcome.status === "ok" ? toolOutput(tool.outcome.value) : tool.outcome.status === "uncertain" ? tool.outcome.detail : tool.outcome.message;
          const args = toolSubject(tool.args);
          return (
            <li key={tool.callId} className={styles.toolItem}>
              <span className={styles.toolName}>{toolLabel(tool.name)}</span>
              {args === "" ? null : <code className={styles.toolSubject}>{args}</code>}
              <ToolState tool={tool} />
              {output === "" ? null : <pre className={styles.toolDetail}>{output}</pre>}
            </li>
          );
        })}
      </ul>
    </details>
  );
});

/** 节流流式文本，避免逐 token 触发全量 Markdown + KaTeX 重解析。 */
function useThrottledValue(value: string, intervalMs = 50): string {
  const [shown, setShown] = useState(value);
  const lastUpdatedAt = useRef(0);
  useEffect(() => {
    if (value === "") {
      setShown("");
      lastUpdatedAt.current = 0;
      return;
    }
    const elapsed = Date.now() - lastUpdatedAt.current;
    if (elapsed >= intervalMs) {
      lastUpdatedAt.current = Date.now();
      setShown(value);
      return;
    }
    const timer = window.setTimeout(() => {
      lastUpdatedAt.current = Date.now();
      setShown(value);
    }, Math.max(1, intervalMs - elapsed));
    return () => window.clearTimeout(timer);
  }, [value, intervalMs]);
  return shown;
}

/**
 * 贴底滚动：滚动容器是外层的 .scroll。只有用户本来就在底部附近（120px 内）时才跟随，
 * 往上翻看历史时不把人拽回去。
 */
function useStickToBottom(root: React.RefObject<HTMLDivElement>, resetKey: string): { readonly away: boolean; readonly toBottom: () => void } {
  const pinned = useRef(true);
  const [away, setAway] = useState(false);
  // 换了对话，或自己刚发了一条：一定回到最新处，不沿用上一个对话的滚动状态。
  const lastKey = useRef(resetKey);
  if (lastKey.current !== resetKey) {
    lastKey.current = resetKey;
    pinned.current = true;
  }
  // 首次渲染可能是占位符（会话视图还没到），那时 root 是 null；所以监听器不能只在挂载时绑一次，
  // 每次渲染都确认一下绑在当前的滚动容器上。
  const bound = useRef<{ readonly scroller: HTMLElement; readonly onScroll: () => void } | null>(null);

  useLayoutEffect(() => {
    const scroller = root.current?.parentElement;
    if (scroller !== null && scroller !== undefined && bound.current?.scroller !== scroller) {
      if (bound.current !== null) bound.current.scroller.removeEventListener("scroll", bound.current.onScroll);
      const onScroll = (): void => {
        pinned.current = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120;
        setAway(!pinned.current);
      };
      scroller.addEventListener("scroll", onScroll, { passive: true });
      bound.current = { scroller, onScroll };
    }
    if (scroller !== null && scroller !== undefined && pinned.current) scroller.scrollTop = scroller.scrollHeight;
  });

  useEffect(() => () => {
    if (bound.current !== null) bound.current.scroller.removeEventListener("scroll", bound.current.onScroll);
  }, []);

  const toBottom = (): void => {
    const scroller = bound.current?.scroller;
    scroller?.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
  };
  return { away, toBottom };
}

/** 等模型开口或等工具跑完时的进度：让人知道还在动、动了多久。 */
function Working({ since }: { readonly since: string }): JSX.Element {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - Date.parse(since)) / 1_000));
  const elapsed = seconds < 60 ? t("conversation.seconds").replace("{n}", String(seconds)) : t("conversation.minutes").replace("{m}", String(Math.floor(seconds / 60))).replace("{s}", String(seconds % 60));
  return (
    <div className={styles.working}>
      <span className={styles.pulse} aria-hidden="true" />
      <span role="status">{t("conversation.working")}</span>
      {Number.isFinite(seconds) ? <span>{elapsed}</span> : null}
    </div>
  );
}

function CopyButton({ text }: { readonly text: string }): JSX.Element {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className={styles.actionButton}
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1_500);
        }, () => undefined);
      }}
    >
      <Icon name={copied ? "check" : "copy"} size={13} />
      {copied ? t("action.copied") : t("action.copy")}
    </button>
  );
}

export function Conversation({ onRestoreDraft }: { readonly onRestoreDraft: (sessionId: string, text: string) => void }): JSX.Element {
  const state = useClientState();
  const store = useStore();
  const view = state.view;
  const rootRef = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState<{ readonly seq: number; readonly text: string } | null>(null);
  /** 等用户确认文件清单的回撤；resend 有值时，回撤成功后把它重新发出去。 */
  const [rewinding, setRewinding] = useState<{ readonly toSeq: number; readonly preview: RewindPreview; readonly resend: string | null } | null>(null);
  const [visibleLimit, setVisibleLimit] = useState(VISIBLE_LIMIT);
  const throttledStreaming = useThrottledValue(view?.streaming?.text ?? "");

  useEffect(() => {
    setVisibleLimit(VISIBLE_LIMIT);
    setRewinding(null);
  }, [view?.sessionId]);
  const cancelRewind = useCallback(() => setRewinding(null), []);

  const items = useMemo<Item[]>(() => {
    if (view === null) return [];
    const merged: Item[] = [
      ...view.messages.map((message) => ({ kind: "message" as const, seq: message.seq, message })),
      ...view.tools.map((tool) => ({ kind: "tool" as const, seq: tool.seq, tool })),
      // 任务分派卡片按 spawn 的序号插进对话；旧日志派生出的任务没有序号时排到最后。
      ...view.tasks.map((task) => ({ kind: "task" as const, seq: task.seq ?? Number.MAX_SAFE_INTEGER, task })),
      ...view.questions.map((question) => ({ kind: "question" as const, seq: question.seq, question })),
    ];
    return merged.sort((left, right) => left.seq - right.seq);
  }, [view]);

  const hidden = Math.max(0, items.length - visibleLimit);
  const blocks = useMemo(() => toBlocks(hidden === 0 ? items : items.slice(hidden)), [items, hidden]);
  const awaiting = (view?.tools ?? []).filter((tool) => tool.state === "awaiting-approval");
  const unanswered = (view?.questions ?? []).filter((question) => question.answer === null && !question.expired);

  // 每次渲染（新事件、流式增量、任务输出）都检查是否贴底。
  const { away, toBottom } = useStickToBottom(rootRef, `${state.activeSessionId ?? ""}:${String(view?.counts.user ?? 0)}`);

  if (view === null) {
    // 一条事件都没有的会话不会推来视图：这是空对话，不是还在连接。
    const empty = state.sessions.some((session) => session.sessionId === state.activeSessionId && session.lastSeq === 0);
    return <div className={styles.placeholder}>{empty ? t("hero.title") : t("status.connecting")}</div>;
  }

  const performRewind = async (toSeq: number, token: string, resend: string | null): Promise<void> => {
    setRewinding(null);
    // 只回撤不重发时，把那条消息的原文放回输入框，改一改就能再发。
    const original = view.messages.find((message) => message.seq === toSeq + 1 && message.role === "user")?.text;
    if (!(await store.rewind(toSeq, token))) return;
    setEditing(null);
    if (resend === null) {
      if (original !== undefined) onRestoreDraft(view.sessionId, original);
      return;
    }
    await store.send(resend);
  };

  /** 回撤到 seq 这条消息之前。会动到文件时先让用户确认清单，只动对话时直接执行。 */
  const requestRewind = async (seq: number, resend: string | null): Promise<void> => {
    const toSeq = Math.max(0, seq - 1);
    const preview = await store.previewRewind(toSeq);
    if (preview === null) return;
    if (preview.restore.length + preview.remove.length + preview.unrecoverable.length > 0) {
      setRewinding({ toSeq, preview, resend });
      return;
    }
    await performRewind(toSeq, preview.token, resend);
  };

  const submitEdit = async (seq: number, text: string): Promise<void> => {
    const value = text.trim();
    if (value === "") return;
    // 重新发送＝回撤到这条之前，再把新内容发出去；回撤失败时保留编辑框并中止发送。
    await requestRewind(seq, value);
  };

  const lastBlock = blocks[blocks.length - 1];
  const streamingInLast = view.streaming !== null && lastBlock?.kind === "assistant";

  return (
    <div ref={rootRef} className={styles.scroller}>
      {rewinding !== null ? (
        <RewindDialog
          preview={rewinding.preview}
          onCancel={cancelRewind}
          onConfirm={() => void performRewind(rewinding.toSeq, rewinding.preview.token, rewinding.resend)}
        />
      ) : null}
      {hidden > 0 ? (
        <button
          type="button"
          className={styles.truncated}
          onClick={() => setVisibleLimit((limit) => limit + VISIBLE_LIMIT)}
        >
          {t("conversation.loadMore").replace("{n}", String(hidden))}
        </button>
      ) : null}

      {blocks.map((block, index) => {
        if (block.kind === "user") {
          const message = block.message;
          const isEditing = editing !== null && editing.seq === message.seq;
          return (
            <article key={block.key} className={styles.userRow}>
              <div className={styles.userBody}>
                {isEditing ? (
                  <div className={styles.editBox}>
                    <textarea
                      className={styles.editInput}
                      value={editing.text}
                      aria-label={t("conversation.edit")}
                      autoFocus
                      onChange={(event) => setEditing({ seq: message.seq, text: event.target.value })}
                      onKeyDown={(event) => {
                        if (event.key === "Escape") setEditing(null);
                        if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                          event.preventDefault();
                          if (!state.busy) void submitEdit(message.seq, editing.text);
                        }
                      }}
                    />
                    <p className={styles.editHint}>{t("conversation.editHint")}</p>
                    <div className={styles.editActions}>
                      <button type="button" className={styles.buttonSecondary} onClick={() => setEditing(null)}>
                        {t("action.cancel")}
                      </button>
                      <button
                        type="button"
                        className={styles.buttonPrimary}
                        disabled={state.busy || editing.text.trim() === ""}
                        onClick={() => void submitEdit(message.seq, editing.text)}
                      >
                        {t("conversation.saveAndResend")}
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className={styles.userBubble}>{message.text}</div>
                    <div className={styles.actions}>
                      <CopyButton text={message.text} />
                      <button type="button" className={styles.actionButton} onClick={() => setEditing({ seq: message.seq, text: message.text })}>
                        <Icon name="edit" size={13} />
                        {t("conversation.edit")}
                      </button>
                      <button type="button" className={styles.actionButton} disabled={state.busy} onClick={() => void requestRewind(message.seq, null)}>
                        <Icon name="undo" size={13} />
                        {t("conversation.rewindTo")}
                      </button>
                    </div>
                  </>
                )}
              </div>
            </article>
          );
        }

        const isLast = index === blocks.length - 1;
        const reply = block.parts.flatMap((part) => (part.kind === "text" ? [part.text] : [])).join("\n\n");
        return (
          <article key={block.key} className={styles.assistant}>
            {block.parts.map((part) => {
              if (part.kind === "text") return <Markdown key={part.key} text={part.text} className={styles.assistantBody} />;
              if (part.kind === "tools") return <ToolGroup key={part.key} tools={part.tools} />;
              if (part.kind === "task") return <TaskCard key={part.key} task={part.task} />;
              return (
                <div key={part.key} className={styles.questionDone}>
                  {part.question.question} → {part.question.answer ?? t("question.expired")}
                </div>
              );
            })}
            {isLast && view.streaming !== null ? (
              <div className={styles.streamingBody} aria-live="polite">
                <Markdown text={throttledStreaming} className={styles.assistantBody} />
                <span className={styles.cursor} aria-hidden="true" />
              </div>
            ) : null}
            {reply === "" || (isLast && state.busy) ? null : (
              <div className={styles.replyActions}>
                <CopyButton text={reply} />
              </div>
            )}
          </article>
        );
      })}

      {view.streaming !== null && !streamingInLast ? (
        <article className={styles.assistant} aria-live="polite">
          {throttledStreaming === "" ? <span className={styles.streamingLabel}>{t("conversation.streaming")}</span> : null}
          <div className={styles.streamingBody}>
            <Markdown text={throttledStreaming} className={styles.assistantBody} />
            <span className={styles.cursor} aria-hidden="true" />
          </div>
        </article>
      ) : null}

      {state.busy && view.streaming === null && awaiting.length === 0 && unanswered.length === 0 ? (
        <Working since={view.messages.filter((message) => message.role === "user").at(-1)?.at ?? ""} />
      ) : null}

      {/* 等你处理的事固定在末尾：审批与提问不会被后续内容顶到上面去。 */}
      {awaiting.length > 0 || unanswered.length > 0 ? (
        <div className={styles.pendingDock} id="sc-pending">
          {awaiting.map((tool, index) => (
            <ApprovalCard
              primary={index === 0} key={`ap-${tool.callId}`} callId={tool.callId} toolName={tool.name} detail={tool.approvalDetail ?? JSON.stringify(tool.args, null, 2)} />
          ))}
          {unanswered.map((question, index) => (
            <QuestionCard primary={awaiting.length === 0 && index === 0} key={`q-${question.questionId}`} question={question} />
          ))}
        </div>
      ) : null}

      {away ? (
        <button type="button" className={styles.toBottom} aria-label={t("conversation.toBottom")} title={t("conversation.toBottom")} onClick={toBottom}>
          <Icon name="chevron" size={18} />
        </button>
      ) : null}
    </div>
  );
}
