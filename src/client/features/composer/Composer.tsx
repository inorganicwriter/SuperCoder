/**
 * 输入区。遵循架构设计规范 P2：发送 / 中断、模型选择、状态提示。
 *
 * 键盘：Enter 发送，Shift+Enter 换行（与常见聊天一致）。
 */

import { useEffect, useRef, useState } from "react";
import { userModels } from "../../../shared/domain/model.js";
import { t } from "../../locale/index.js";
import { Icon } from "../../render/Icon.js";
import { useClientState, useStore } from "../../render/SessionProvider.js";
import { ModelSelector } from "./ModelSelector.js";
import styles from "./composer.module.css";

export function Composer({
  workspaceName,
  branch,
  onOpenModels,
  onOpenWorkspace,
  onOpenChanges,
}: {
  readonly workspaceName: string;
  readonly branch: string;
  readonly onOpenModels: () => void;
  readonly onOpenWorkspace: () => void;
  readonly onOpenChanges: () => void;
}): JSX.Element {
  const state = useClientState();
  const store = useStore();
  const [text, setText] = useState("");
  const [plusOpen, setPlusOpen] = useState(false);
  const disabled = state.status !== "open";
  const profiles = userModels(state.models);
  const usingExternalAgent = state.superagent.kind === "agent";
  const activeExternalId = state.superagent.kind === "agent" ? state.superagent.agentId : null;
  const activeAgent = activeExternalId === null ? undefined : state.agents.find((agent) => agent.id === activeExternalId);
  const agentReady =
    activeAgent !== undefined && activeAgent.installed && activeAgent.level !== null && activeAgent.level !== 4;
  // 外部 Superagent 启用时不再要求配置 API 模型；仅检查所选外部 Agent 是否就绪。
  const noModel = state.status === "open" && !usingExternalAgent && profiles.length === 0;
  const active = profiles.find((profile) => profile.default);
  const noKey = state.status === "open" && !usingExternalAgent && active !== undefined && !active.hasKey;
  const agentBlocked = state.status === "open" && usingExternalAgent && !agentReady;
  const blocked = agentBlocked || noModel || noKey;

  // 开始新对话就能直接打字。
  const input = useRef<HTMLTextAreaElement>(null);
  const drafting = state.activeSessionId === null;
  useEffect(() => {
    if (drafting && !disabled) input.current?.focus();
  }, [drafting, disabled]);

  const send = (): void => {
    const value = text.trim();
    // 正在处理时也能发：store 会先打断当前这一轮再发出去（追问）。
    if (value === "" || disabled || blocked) return;
    setText("");
    // 没发出去（上一轮打断后仍没停）就把内容还给用户，不静默丢掉。
    void store.send(value).then((sent) => {
      if (!sent) setText((current) => (current === "" ? value : current));
    });
  };

  const hint = agentBlocked
    ? t("composer.agentUnavailable")
    : noModel
      ? t("composer.noModel")
      : noKey
        ? t("composer.noKey")
        : state.busy
          ? t("composer.busy")
          : "";

  return (
    <div>
      <div className={styles.composer}>
        <div className={styles.plusWrap}>
          <button
            type="button"
            className={styles.plusButton}
            aria-expanded={plusOpen}
            aria-label={t("composer.plus")}
            onClick={() => setPlusOpen((open) => !open)}
          >
            <Icon name="plus" size={18} />
          </button>
          {plusOpen ? (
            <>
              <div className={styles.plusBackdrop} onClick={() => setPlusOpen(false)} />
              <ul className={styles.plusMenu} role="menu" aria-label={t("composer.plus")}>
                <li>
                  <button type="button" role="menuitem" disabled title={t("composer.attachWhy")}>
                    {t("composer.attach")}
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setPlusOpen(false);
                      onOpenWorkspace();
                    }}
                  >
                    {t("nav.workspaces")}
                  </button>
                </li>
                <li>
                  <button type="button" role="menuitem" disabled title={t("capsule.readOnly")}>
                    {t("capsule.add")}
                  </button>
                </li>
              </ul>
            </>
          ) : null}
        </div>
        <textarea
          ref={input}
          className={styles.input}
          value={text}
          rows={1}
          placeholder={t("composer.placeholder")}
          disabled={disabled}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            // 输入法组字时的 Enter 是选词，不是发送。
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              send();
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
            disabled={disabled || blocked || text.trim() === ""}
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
        <span className={styles.hint} role="status">{hint}</span>
        <ModelSelector onOpenModels={onOpenModels} />
      </div>
    </div>
  );
}
