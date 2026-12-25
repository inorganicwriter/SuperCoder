/**
 * 主界面骨架：左栏会话 + 中间对话 + 右侧面板与抽屉。
 */

import { useEffect, useState } from "react";
import { useClientState, useStore, readBootstrap } from "./SessionProvider.js";
import { Icon } from "./Icon.js";
import { Sidebar } from "./Sidebar.js";
import { applyTheme, writeTheme, type ThemeMode } from "../theme/mode.js";
import { Conversation } from "../features/conversation/Conversation.js";
import { FileExplorer, type ExplorerTab } from "../features/explorer/FileExplorer.js";
import { useGitStatus } from "../features/explorer/git-status.js";
import { OverviewPanel } from "../features/overview/OverviewPanel.js";
import { Composer } from "../features/composer/Composer.js";
import { Setup } from "../features/setup/Setup.js";
import { isRunnable, needsSetup } from "../object/lead.js";
import { WorkspaceBar } from "../features/workspaces/WorkspaceBar.js";
import { InboxPanel } from "../features/inbox/InboxPanel.js";
import type { InboxItem } from "../../shared/session/derive.js";
import { TaskPanel } from "../features/tasks/TaskPanel.js";
import { CapsulePanel } from "../features/capsules/CapsulePanel.js";
import { getLocale, setLocale, t, type Locale } from "../locale/index.js";
import { Modal } from "./Modal.js";
import type { SettingsSection } from "../features/settings/SettingsModal.js";
import { SettingsModal } from "../features/settings/SettingsModal.js";
import { SearchBox } from "../features/search/SearchBox.js";
import styles from "./shell.module.css";

/** 右侧抽屉：老界面的抽屉只有"上下文"和"任务详情"两页。 */
type DrawerTab = "capsules" | "tasks";

const DRAWER_TABS: ReadonlyArray<{ id: DrawerTab; key: Parameters<typeof t>[0] }> = [
  { id: "capsules", key: "nav.capsules" },
  { id: "tasks", key: "nav.tasks" },
];

/** 独立弹窗只剩工作区；MCP 并入了设置。 */
type ModalTab = "workspace";

const MODAL_TITLE: Readonly<Record<ModalTab, Parameters<typeof t>[0]>> = {
  workspace: "nav.workspaces",
};

/** 右侧面板同一时间只开一个；窄窗口启动时收起概览。 */
type RightPanel = "overview" | "files";

function readFlag(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeFlag(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // 写入失败只影响下次启动的默认状态。
  }
}

function readPanel(): RightPanel | null {
  const saved = readFlag("sc.rightPanel");
  if (saved === "files") return saved;
  // 与 overview.module.css 的断点一致：再窄概览就浮在对话上，启动时不该盖住输入框。
  return saved !== "none" && window.innerWidth > 1100 ? "overview" : null;
}

/** 跳转后闪一下描边，指出落在哪张卡片上。 */
function flash(element: HTMLElement): void {
  element.classList.remove("sc-flash");
  // 读一次布局，连续点同一条也能重放动画。
  void element.offsetWidth;
  element.classList.add("sc-flash");
  window.setTimeout(() => element.classList.remove("sc-flash"), 2600);
}

export function App({ initialTheme = "light" }: { readonly initialTheme?: ThemeMode }): JSX.Element {
  const state = useClientState();
  const store = useStore();
  const [drawer, setDrawer] = useState<DrawerTab | null>(null);
  const [modal, setModal] = useState<ModalTab | null>(null);
  const [settings, setSettings] = useState<SettingsSection | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  // 同一个对话框承担两种用途：重命名（预填当前标题）、删除（只确认）。
  const [chatDialog, setChatDialog] = useState<{
    readonly mode: "rename" | "delete";
    readonly sessionId: string;
    readonly value: string;
  } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [restored, setRestored] = useState<{ readonly sessionId: string; readonly text: string } | null>(null);
  const [notifOpen, setNotifOpen] = useState(false);
  const [setupHeld, setSetupHeld] = useState(false);
  // 会话行菜单：位置在打开时按按钮矩形计算一次；fixed 定位，滚动时不需要重算。
  const [rowMenu, setRowMenu] = useState<{
    readonly sessionId: string;
    readonly title: string;
    readonly top: number;
    readonly left: number;
  } | null>(null);
  // 已读的"结果未知"通知：只影响通知列表，任务本身仍在对话和任务面板里。
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => {
    try {
      return new Set(JSON.parse(window.localStorage.getItem("sc.dismissedNotices") ?? "[]") as string[]);
    } catch {
      return new Set();
    }
  });
  const [locale, setLocaleState] = useState<Locale>(getLocale());
  const [notice, setNotice] = useState<string | null>(null);
  const [theme, setTheme] = useState<ThemeMode>(initialTheme);
  const [panel, setPanel] = useState<RightPanel | null>(readPanel);
  const [explorerTab, setExplorerTab] = useState<ExplorerTab>("files");
  const [sidebarOpen, setSidebarOpen] = useState(() => readFlag("sc.sidebarOpen") !== "0");

  useEffect(() => {
    applyTheme(document.documentElement, theme);
    writeTheme(window.localStorage, theme);
    readBootstrap()?.setTheme?.(theme);
  }, [theme]);

  // Ctrl K 搜索、Ctrl N 新对话、Ctrl B 收放侧栏（Mac 上是 ⌘）。放在 window 上，输入框里也能用。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key !== "k" && key !== "n" && key !== "b") return;
      event.preventDefault();
      if (key === "k") setSearchOpen((open) => !open);
      else if (key === "n") {
        if (store.snapshot().activeWorkspaceId !== "") void store.startDraft();
      } else {
        setSidebarOpen((open) => {
          writeFlag("sc.sidebarOpen", open ? "0" : "1");
          return !open;
        });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [store]);

  // 事件只订阅当前对话；别的对话还在跑时定期看一眼，侧栏的状态点才会变。
  const othersRunning = state.allSessions.some(
    (session) => session.sessionId !== state.activeSessionId && (session.status === "running" || session.status === "awaiting"),
  );
  useEffect(() => {
    if (!othersRunning) return;
    const timer = window.setInterval(() => void store.refreshSessions().catch(() => undefined), 4_000);
    return () => window.clearInterval(timer);
  }, [othersRunning, store]);

  // 菜单是独立的 fixed 浮层，不在弹窗组件内，Esc 需要在窗口级别处理。
  useEffect(() => {
    if (rowMenu === null) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setRowMenu(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [rowMenu]);

  const activeWorkspace = state.workspaces.find((item) => item.id === state.activeWorkspaceId);
  const activeSession = state.sessions.find((item) => item.sessionId === state.activeSessionId);
  // 待处理事项里已包含结果未知的任务，不要再另外拼接一次。
  const notices = (state.view?.pending ?? []).filter((item) => !(item.kind === "task-unknown" && dismissed.has(item.id)));
  const pickNotice = (item: InboxItem): void => {
    setNotifOpen(false);
    // 每类通知都有对应的定位目标：审批与提问在对话末尾的待处理区，结果未知在它的任务卡片上。
    const anchor =
      item.kind === "approval"
        ? `sc-approval-${item.id}`
        : item.kind === "question"
          ? `sc-question-${item.id}`
          : `sc-task-${item.id}`;
    // 审批与提问找不到卡片时退回待处理区；结果未知的任务和待处理区无关，找不到就开任务面板。
    const target = document.getElementById(anchor) ?? (item.kind === "task-unknown" ? null : document.getElementById("sc-pending"));
    if (target === null) {
      // 目标不在当前视图（例如已被折叠）时，打开任务面板，避免点击没有反馈。
      if (item.kind === "task-unknown") setDrawer("tasks");
      return;
    }
    target.scrollIntoView({ behavior: "smooth", block: "center" });
    flash(target);
  };
  const dismissNotice = (item: InboxItem): void => {
    const next = new Set(dismissed).add(item.id);
    setDismissed(next);
    try {
      window.localStorage.setItem("sc.dismissedNotices", JSON.stringify([...next].slice(-500)));
    } catch {
      // 写入失败只影响重启后的已读状态。
    }
  };

  const showPanel = (next: RightPanel | null): void => {
    setPanel(next);
    writeFlag("sc.rightPanel", next ?? "none");
  };

  const showSidebar = (open: boolean): void => {
    setSidebarOpen(open);
    writeFlag("sc.sidebarOpen", open ? "1" : "0");
  };

  const openChanges = (): void => {
    setExplorerTab("git");
    showPanel("files");
  };

  const openRowMenu = (session: { readonly sessionId: string; readonly title: string }, anchor: HTMLElement): void => {
    const rect = anchor.getBoundingClientRect();
    // 菜单下方空间不足时翻到行的上方。
    const below = rect.bottom + 4;
    setRowMenu({
      sessionId: session.sessionId,
      title: session.title,
      top: below + 76 > window.innerHeight ? Math.max(8, rect.top - 80) : below,
      left: Math.max(8, rect.right - 140),
    });
  };

  const openDrawer = (tab: DrawerTab): void => {
    setModal(null);
    setDrawer((current) => (current === tab ? null : tab));
  };

  const openSettings = (section: SettingsSection): void => {
    setModal(null);
    setSettings((current) => (current === section ? null : section));
  };

  const openModal = (tab: ModalTab): void => {
    setDrawer(null);
    setModal((current) => (current === tab ? null : tab));
  };

  const hasWorkspace = activeWorkspace !== undefined;
  const hasSession = state.activeSessionId !== null;
  const setup = setupHeld || needsSetup(state);
  const changeLocale = (next: Locale): void => {
    setLocale(next);
    setLocaleState(next);
  };
  // 回合或任务状态一变，工作区就可能被改过。
  const { git, refresh: refreshGit } = useGitStatus(
    state.activeWorkspaceId,
    `${state.view?.status ?? ""}:${state.tasks.map((task) => task.state).join()}`,
  );

  return (
    <div className={styles.shell}>
      {sidebarOpen ? (
        <Sidebar
          menuSessionId={rowMenu?.sessionId ?? null}
          onMenu={openRowMenu}
          onSearch={() => setSearchOpen(true)}
          onWorkspaces={() => openModal("workspace")}
          onSettings={() => openSettings("account")}
          onCollapse={() => showSidebar(false)}
        />
      ) : null}

      <main className={styles.main}>
        <header className={styles.header}>
          <div className={styles.headerLeft}>
            {sidebarOpen ? null : (
              <>
                <button type="button" className={styles.iconButton} aria-label={t("nav.expand")} title={t("nav.expand")} onClick={() => showSidebar(true)}>
                  <Icon name="sidebar" size={18} />
                </button>
                <button type="button" className={styles.iconButton} aria-label={t("nav.newChat")} title={t("nav.newChat")} disabled={!hasWorkspace} onClick={() => void store.startDraft()}>
                  <Icon name="plus" size={18} />
                </button>
              </>
            )}
            <h1 className={styles.title}>{setup ? "" : (activeSession?.title ?? t("nav.newChat"))}</h1>
            {activeSession === undefined ? null : (
              <button
                type="button"
                className={styles.iconButton}
                aria-label={t("chat.more")}
                title={t("chat.more")}
                aria-haspopup="menu"
                onClick={(event) => openRowMenu(activeSession, event.currentTarget)}
              >
                <Icon name="more" />
              </button>
            )}
          </div>
          <div className={styles.headerRight}>
            {/* 连接正常时不占位置，断开或重连才说明。 */}
            {state.status === "open" ? null : (
              <span className={styles.connection} role="status" title={state.statusDetail ?? undefined}>
                <span className={`${styles.dot} ${state.status === "connecting" ? styles.dotConnecting : styles.dotClosed}`} />
                {state.status === "connecting" ? t("status.connecting") : t("status.closed")}
              </span>
            )}
            <div className={styles.notifWrap}>
              <button
                type="button"
                className={styles.iconButton}
                aria-expanded={notifOpen}
                aria-label={t("nav.pending")}
                title={t("nav.pending")}
                onClick={() => setNotifOpen((open) => !open)}
              >
                <Icon name="bell" size={18} />
                {notices.length === 0 ? null : (
                  <span className={styles.notifBadge}>{notices.length}</span>
                )}
              </button>
              {notifOpen ? (
                <>
                  <div className={styles.popoverBackdrop} onClick={() => setNotifOpen(false)} />
                  <div className={styles.notifPopover} role="dialog" aria-label={t("nav.pending")}>
                    <InboxPanel items={notices} onPick={pickNotice} onDismiss={dismissNotice} />
                  </div>
                </>
              ) : null}
            </div>
            {/* 引导时两个面板都还没有内容。 */}
            {setup ? null : (
              <>
                <button
                  type="button"
                  className={styles.iconButton}
                  aria-pressed={panel === "overview"}
                  aria-label={t("overview.title")}
                  title={t("overview.title")}
                  onClick={() => showPanel(panel === "overview" ? null : "overview")}
                >
                  <Icon name="list" size={18} />
                </button>
                <button
                  type="button"
                  className={styles.iconButton}
                  aria-pressed={panel === "files"}
                  aria-label={t("explorer.title")}
                  title={t("explorer.title")}
                  onClick={() => {
                    setExplorerTab("files");
                    showPanel(panel === "files" ? null : "files");
                  }}
                >
                  <Icon name="panel" size={18} />
                </button>
              </>
            )}
          </div>
        </header>

        {state.error !== null && settings === null ? (
          <div className={styles.notice} role="alert">
            <span>
              <strong>{t("error.title")}：</strong>
              {state.error}
            </span>
            <button type="button" className={styles.iconButton} onClick={() => store.dismissError()}>
              {t("action.close")}
            </button>
          </div>
        ) : null}

        {notice !== null ? (
          <div className={styles.notice}>
            <span>{notice}</span>
            <button type="button" className={styles.iconButton} onClick={() => setNotice(null)}>
              {t("action.close")}
            </button>
          </div>
        ) : null}

        <div className={styles.bodyRow}>
          {/* 空白页与对话共用同一个输入框：发出第一条消息时它不会重建，失败时文字还在。 */}
          <div className={hasSession || setup || !hasWorkspace ? styles.column : `${styles.column} ${styles.columnDraft}`}>
            <div className={styles.scroll}>
              {setup ? (
                <Setup onHold={setSetupHeld} onLocale={changeLocale} onOpenWorkspaces={() => openModal("workspace")} />
              ) : !hasWorkspace ? null : hasSession ? (
                <Conversation onRestoreDraft={(sessionId, text) => setRestored({ sessionId, text })} />
              ) : (
                <h2 className={styles.heroTitle}>{t("hero.title")}</h2>
              )}
            </div>
            {hasWorkspace && !setup ? (
              <div className={styles.docked}>
                <Composer
                  workspaceName={activeWorkspace.name}
                  git={git}
                  restored={restored}
                  examples={state.loaded && state.allSessions.length === 0 && state.agents.some(isRunnable)}
                  onFixLead={openSettings}
                  onOpenWorkspace={() => openModal("workspace")}
                  onOpenChanges={openChanges}
                />
              </div>
            ) : null}
          </div>

          {panel === "overview" && !setup ? (
            <OverviewPanel
              git={git}
              onWorkspaces={() => openModal("workspace")}
              onChanges={openChanges}
              onCapsules={() => openDrawer("capsules")}
              onTasks={() => openDrawer("tasks")}
              onSettings={openSettings}
            />
          ) : null}
          {panel === "files" && !setup && activeWorkspace !== undefined ? (
            <FileExplorer key={`${activeWorkspace.id}:${explorerTab}`} workspaceId={activeWorkspace.id} git={git} onRefreshGit={refreshGit} initialTab={explorerTab} />
          ) : null}
        </div>

        {drawer !== null ? (
          <section className={styles.drawer} aria-label={t("drawer.title")}>
            <div className={styles.drawerHead}>
              <h2 className={styles.drawerTitle}>{t("drawer.title")}</h2>
              <button type="button" className={styles.iconButton} onClick={() => setDrawer(null)}>
                {t("action.close")}
              </button>
            </div>
            <div className={styles.drawerTabs}>
              {DRAWER_TABS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={
                    item.id === drawer ? `${styles.drawerTab} ${styles.drawerTabActive}` : styles.drawerTab
                  }
                  onClick={() => setDrawer(item.id)}
                >
                  {t(item.key)}
                </button>
              ))}
            </div>
            <div className={styles.drawerBody}>
              {drawer === "capsules" ? <CapsulePanel /> : null}
              {drawer === "tasks" ? <TaskPanel /> : null}
            </div>
          </section>
        ) : null}
      </main>

      {rowMenu === null ? null : (
        <>
          <div className={styles.menuBackdrop} onClick={() => setRowMenu(null)} />
          <div className={styles.rowMenu} style={{ top: rowMenu.top, left: rowMenu.left }} role="menu">
            <button
              type="button"
              role="menuitem"
              className={styles.rowMenuItem}
              onClick={() => {
                const { sessionId, title } = rowMenu;
                setRowMenu(null);
                setChatDialog({ mode: "rename", sessionId, value: title });
              }}
            >
              {t("action.rename")}
            </button>
            <button
              type="button"
              role="menuitem"
              className={`${styles.rowMenuItem} ${styles.rowMenuItemDanger}`}
              onClick={() => {
                const { sessionId, title } = rowMenu;
                setRowMenu(null);
                setChatDialog({ mode: "delete", sessionId, value: title });
              }}
            >
              {t("action.delete")}
            </button>
          </div>
        </>
      )}

      {chatDialog !== null && chatDialog.mode === "delete" ? (
        <Modal title={t("chat.dialogDelete")} onClose={() => setChatDialog(null)}>
          <div className={styles.chatForm}>
            <p className={styles.chatFormHint}>{t("chat.deleteBody").replace("{title}", () => chatDialog.value)}</p>
            <div className={styles.chatFormActions}>
              <button type="button" className={styles.ghostAction} onClick={() => setChatDialog(null)}>
                {t("action.cancel")}
              </button>
              <button
                type="button"
                className={styles.dangerAction}
                disabled={deleting}
                onClick={() => {
                  if (deleting) return;
                  setDeleting(true);
                  void (async () => {
                    // 失败时留在弹窗里：错误显示在设置/主界面上，用户可以再点一次。
                    try {
                      if (await store.deleteSession(chatDialog.sessionId)) setChatDialog(null);
                    } finally {
                      setDeleting(false);
                    }
                  })();
                }}
              >
                {t("action.delete")}
              </button>
            </div>
          </div>
        </Modal>
      ) : null}

      {chatDialog === null || chatDialog.mode === "delete" ? null : (
        <Modal
          title={t("chat.dialogRename")}
          onClose={() => setChatDialog(null)}
        >
          <form
            className={styles.chatForm}
            onSubmit={(event) => {
              event.preventDefault();
              const value = chatDialog.value.trim();
              void (async () => {
                await store.renameSession(value, chatDialog.sessionId);
                setChatDialog(null);
              })();
            }}
          >
            <label className={styles.chatFormLabel} htmlFor="sc-chat-name">
              {t("chat.name")}
            </label>
            <input
              id="sc-chat-name"
              className={styles.chatFormInput}
              value={chatDialog.value}
              placeholder={t("chat.namePlaceholder")}
              autoFocus
              onChange={(event) =>
                setChatDialog({ ...chatDialog, value: event.currentTarget.value })
              }
            />
            <div className={styles.chatFormActions}>
              <button type="button" className={styles.ghostAction} onClick={() => setChatDialog(null)}>
                {t("action.cancel")}
              </button>
              <button type="submit" className={styles.primaryAction}>
                {t("action.save")}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {searchOpen ? (
        <Modal title={t("search.title")} onClose={() => setSearchOpen(false)}>
          <SearchBox
            onPick={(sessionId) => {
              setSearchOpen(false);
              const target = state.allSessions.find((session) => session.sessionId === sessionId);
              if (target !== undefined) void store.openSession(target.workspace, sessionId);
            }}
          />
        </Modal>
      ) : null}

      {settings === null ? null : (
        <SettingsModal
          section={settings}
          onSection={setSettings}
          onClose={() => setSettings(null)}
          theme={theme}
          onTheme={setTheme}
          locale={locale}
          onLocale={changeLocale}
        />
      )}

      {modal === null ? null : (
        <Modal title={t(MODAL_TITLE[modal])} onClose={() => setModal(null)}>
          <WorkspaceBar onDone={() => setModal(null)} />
        </Modal>
      )}
    </div>
  );
}
