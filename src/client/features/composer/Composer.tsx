/**
 * 输入区。遵循架构设计规范 P2：发送 / 中断、模型选择、状态提示。
 *
 * 键盘：Enter 发送，Shift+Enter 换行，Esc 中断正在处理的这一轮。
 */

import { useEffect, useRef, useState } from "react";
import { t } from "../../locale/index.js";
import { leadStatus } from "../../object/lead.js";
import { Icon } from "../../render/Icon.js";
import { useClientState, useStore } from "../../render/SessionProvider.js";
import type { GitSummary } from "../explorer/git-status.js";
import { COMPOSER_INPUT_ID } from "./input-id.js";
import { ContextMeter } from "./ContextMeter.js";
import { ModelSelector } from "./ModelSelector.js";
import styles from "./composer.module.css";

/** 发不出去时说明原因，点一下就到能解决它的设置页。 */
const LEAD_HINT = {
  noModel: { key: "composer.noModel", section: "models" },
  noKey: { key: "composer.noKey", section: "models" },
  agentUnavailable: { key: "composer.agentUnavailable", section: "agents" },
} as const;

const EXAMPLES = ["composer.exampleIntro", "composer.exampleReview", "composer.exampleTests"] as const;

export function Composer({
  workspaceName,
  git,
  restored,
  examples,
  onFixLead,
  onOpenWorkspace,
  onOpenChanges,
}: {
  readonly workspaceName: string;
  readonly git: GitSummary | null;
  /** 回撤后要还回输入框的原文。 */
  readonly restored: { readonly sessionId: string; readonly text: string } | null;
  /** 第一次对话时在下面给几个例子，点了只填进输入框，不直接发。 */
  readonly examples: boolean;
  readonly onFixLead: (section: "models" | "agents") => void;
  readonly onOpenWorkspace: () => void;
  readonly onOpenChanges: () => void;
}): JSX.Element {
  const state = useClientState();
  const store = useStore();
  const input = useRef<HTMLTextAreaElement>(null);
  const branch = git?.branch ?? "";
  // 草稿按对话分开存：切到别的对话时，没写完的话不会跟过去、也不会发错地方。
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({});
  const draftKey = state.activeSessionId ?? `new:${state.activeWorkspaceId}`;
  const text = drafts[draftKey] ?? "";
  const setText = (value: string): void => setDrafts((current) => ({ ...current, [draftKey]: value }));
  useEffect(() => {
    if (restored === null) return;
    // 已经写了新的内容就接在后面，两边都不丢。
    setDrafts((current) => {
      const existing = current[restored.sessionId] ?? "";
      return { ...current, [restored.sessionId]: existing.trim() === "" ? restored.text : `${restored.text}\n\n${existing}` };
    });
    input.current?.focus();
  }, [restored]);
  const disabled = state.status !== "open";
  // 数据还没读到时先不说缺模型。
  const lead = disabled ? "ready" : state.loaded ? leadStatus(state) : "checking";
  const blocked = lead !== "ready";

  // 开始新对话就能直接打字。
  const drafting = state.activeSessionId === null;
  useEffect(() => {
    if (drafting && !disabled) input.current?.focus();
  }, [drafting, disabled]);

  const pending = state.view?.pending ?? [];
  // 模型在等回答时，输入框里写的就是回答，不是打断它的新消息。
  const question = pending.some((item) => item.kind === "approval") ? undefined : pending.find((item) => item.kind === "question");

  const send = (): void => {
    const value = text.trim();
    // 正在处理时也能发：store 会先打断当前这一轮再发出去（追问）。
    if (value === "" || disabled || (blocked && question === undefined)) return;
    setText("");
    const sent = question === undefined ? store.send(value) : store.answerQuestion(question.id, value);
    // 没发出去（上一轮打断后仍没停）就把内容还给用户，不静默丢掉。新对话可能已经建好，要还到它名下。
    void sent.then((ok) => {
      if (ok) return;
      const state = store.snapshot();
      const key = draftKey.startsWith("new:") ? state.activeSessionId ?? draftKey : draftKey;
      setDrafts((current) => ((current[key] ?? "") === "" ? { ...current, [key]: value } : current));
    });
  };

  const fix = lead === "ready" || lead === "checking" ? null : LEAD_HINT[lead];
  const hint = question !== undefined || !state.busy ? "" : text.trim() === "" ? t("composer.busy") : t("composer.willInterrupt");

  return (
    <div>
      <div className={styles.composer}>
        <textarea
          ref={input}
          id={COMPOSER_INPUT_ID}
          className={styles.input}
          value={text}
          rows={1}
          placeholder={question === undefined ? t("composer.placeholder") : t("composer.answer")}
          disabled={disabled}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            // 输入法组字时的 Enter 是选词，不是发送。
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              send();
            } else if (event.key === "Escape" && state.busy) {
              event.preventDefault();
              void store.interrupt();
            }
          }}
        />
        {state.busy && text.trim() === "" ? (
          <button type="button" className={styles.stopButton} aria-label={t("action.stop")} title={t("action.stop")} onClick={() => void store.interrupt()}>
            <Icon name="stop" />
          </button>
        ) : (
          <button
            type="button"
            className={styles.sendButton}
            aria-label={t("action.send")}
            title={t("action.send")}
            onClick={send}
            disabled={disabled || (blocked && question === undefined) || text.trim() === ""}
          >
            <Icon name="send" size={18} />
          </button>
        )}
      </div>
      <div className={styles.status}>
        <button type="button" className={styles.chip} title={t("nav.workspaces")} onClick={onOpenWorkspace}>
          <Icon name="folder" size={14} />
          <span>{workspaceName}</span>
        </button>
        {branch === "" ? null : (
          <button type="button" className={styles.chip} title={t("explorer.branch")} onClick={onOpenChanges}>
            <Icon name="branch" size={14} />
            <span>{branch}</span>
          </button>
        )}
        {git === null || git.changes.length === 0 ? null : (
          <button type="button" className={styles.chip} title={t("overview.changes")} onClick={onOpenChanges}>
            <span>{t("overview.files").replace("{n}", String(git.changes.length))}</span>
            <span className={styles.added}>+{git.additions.toLocaleString()}</span>
            <span className={styles.deleted}>−{git.deletions.toLocaleString()}</span>
          </button>
        )}
        <span className={styles.hint} role="status">
          {fix === null ? hint : <button type="button" className={styles.fix} title={t(fix.key)} onClick={() => onFixLead(fix.section)}>{t(fix.key)}</button>}
        </span>
        <ContextMeter onOpenModels={() => onFixLead("models")} />
        <ModelSelector onOpenModels={() => onFixLead("models")} />
      </div>
      {examples ? (
        // 开始打字后只隐藏、不移除，居中的输入框才不会跳。
        <ul className={styles.examples} aria-label={t("composer.examples")} style={{ visibility: text === "" ? "visible" : "hidden" }}>
          {EXAMPLES.map((key) => (
            <li key={key}>
              <button type="button" onClick={() => { setText(t(key)); input.current?.focus(); }}>{t(key)}</button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
