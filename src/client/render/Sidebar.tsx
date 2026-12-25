/**
 * 左栏：新对话与搜索在上，中间按工作区分组列出全部对话，账户在底部。
 * 分组可以收起；悬停分组时出现「新对话」，悬停对话时出现「更多操作」。
 */

import { useState } from "react";
import type { SessionSummary } from "../../shared/session/derive.js";
import { t } from "../locale/index.js";
import { Icon } from "./Icon.js";
import { Logo } from "./Logo.js";
import { useClientState, useStore } from "./SessionProvider.js";
import styles from "./sidebar.module.css";

const COLLAPSED_KEY = "sc.collapsedWorkspaces";

function readCollapsed(): ReadonlySet<string> {
  try {
    return new Set(JSON.parse(window.localStorage.getItem(COLLAPSED_KEY) ?? "[]") as string[]);
  } catch {
    return new Set();
  }
}

/** 正在执行或等待处理的对话在行尾带一个点；其余不显示。 */
function StatusDot({ status }: { readonly status: SessionSummary["status"] }): JSX.Element | null {
  if (status !== "running" && status !== "awaiting") return null;
  const label = status === "running" ? t("conversation.streaming") : t("chat.awaiting");
  return <span className={status === "running" ? styles.dotRunning : styles.dotAwaiting} role="img" aria-label={label} title={label} />;
}

export function Sidebar({
  menuSessionId,
  onMenu,
  onSearch,
  onWorkspaces,
  onSettings,
  onCollapse,
}: {
  readonly menuSessionId: string | null;
  readonly onMenu: (session: { readonly sessionId: string; readonly title: string }, anchor: HTMLElement) => void;
  readonly onSearch: () => void;
  readonly onWorkspaces: () => void;
  readonly onSettings: () => void;
  readonly onCollapse: () => void;
}): JSX.Element {
  const state = useClientState();
  const store = useStore();
  const [collapsed, setCollapsed] = useState(readCollapsed);

  const toggle = (workspaceId: string): void => {
    const next = new Set(collapsed);
    if (!next.delete(workspaceId)) next.add(workspaceId);
    setCollapsed(next);
    try {
      window.localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]));
    } catch {
      // 写入失败只影响下次启动的展开状态。
    }
  };

  return (
    <aside className={styles.sidebar}>
      <div className={styles.top}>
        <span className={styles.brandMark}>
          <Logo size={18} />
        </span>
        <span className={styles.brand}>{t("app.name")}</span>
        <button type="button" className={styles.iconButton} aria-label={t("nav.collapse")} title={t("nav.collapse")} onClick={onCollapse}>
          <Icon name="sidebar" size={18} />
        </button>
      </div>

      <nav className={styles.nav}>
        <button
          type="button"
          className={state.activeSessionId === null ? `${styles.row} ${styles.rowActive}` : styles.row}
          disabled={state.activeWorkspaceId === ""}
          onClick={() => void store.startDraft()}
        >
          <Icon name="plus" />
          <span className={styles.label}>{t("nav.newChat")}</span>
          <span className={styles.shortcut}>Ctrl N</span>
        </button>
        <button type="button" className={styles.row} onClick={onSearch}>
          <Icon name="search" />
          <span className={styles.label}>{t("search.title")}</span>
          <span className={styles.shortcut}>Ctrl K</span>
        </button>
        <button type="button" className={styles.row} onClick={onWorkspaces}>
          <Icon name="folder" />
          <span className={styles.label}>{t("nav.workspaces")}</span>
        </button>
      </nav>

      <div className={styles.groups}>
        {state.workspaces.map((workspace) => {
          const open = !collapsed.has(workspace.id);
          const sessions = state.allSessions.filter((session) => session.workspace === workspace.id);
          return (
            <section key={workspace.id} className={styles.group}>
              <div className={styles.groupHead}>
                <button type="button" className={styles.groupName} aria-expanded={open} title={workspace.path} onClick={() => toggle(workspace.id)}>
                  <span className={styles.groupText}>{workspace.name}</span>
                  <span className={open ? styles.caret : `${styles.caret} ${styles.caretClosed}`}>
                    <Icon name="chevron" size={14} />
                  </span>
                </button>
                <button
                  type="button"
                  className={styles.groupAdd}
                  aria-label={`${t("nav.newChat")}：${workspace.name}`}
                  title={t("nav.newChat")}
                  onClick={() => void store.startDraft(workspace.id)}
                >
                  <Icon name="plus" size={14} />
                </button>
              </div>
              {!open ? null : sessions.length === 0 ? (
                <p className={styles.empty}>{t("nav.noChat")}</p>
              ) : (
                <ul>
                  {sessions.map((session) => {
                    const active = session.sessionId === state.activeSessionId;
                    // 当前对话的状态随事件实时更新，列表里的摘要会慢一拍。
                    const status = active && state.view !== null ? state.view.status : session.status;
                    return (
                      <li key={session.sessionId} className={active ? `${styles.item} ${styles.itemActive}` : styles.item}>
                        <button
                          type="button"
                          className={styles.itemButton}
                          aria-current={active ? "page" : undefined}
                          onClick={() => void store.openSession(workspace.id, session.sessionId)}
                        >
                          <span className={styles.label}>{session.title}</span>
                          <StatusDot status={status} />
                        </button>
                        <button
                          type="button"
                          className={styles.more}
                          aria-label={t("chat.more")}
                          title={t("chat.more")}
                          aria-haspopup="menu"
                          aria-expanded={menuSessionId === session.sessionId}
                          onClick={(event) => onMenu(session, event.currentTarget)}
                        >
                          <Icon name="more" />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          );
        })}
      </div>

      <button type="button" className={styles.foot} onClick={onSettings}>
        <span className={styles.avatar}>U</span>
        <span className={styles.label}>{t("nav.accountSettings")}</span>
      </button>
    </aside>
  );
}
