/**
 * 设置页：左边一列分区，右边是内容。
 *
 * 分五区：账户（版本与数据目录）、通用（外观、语言）、模型、Agent、MCP。
 * 后三区都是"列表 → 点一行进子页"，各自的数据与动作在自己的面板里；
 * 这里负责外壳、错误条，以及离开时对未保存更改的询问。
 */

import { useCallback, useMemo, useRef, useState } from "react";

import { t, type Locale } from "../../locale/index.js";
import type { ThemeMode } from "../../theme/mode.js";
import { Modal } from "../../render/Modal.js";
import { AgentPanel } from "../agents/AgentPanel.js";
import { McpPanel } from "../mcp/McpPanel.js";
import { useClientState, useStore } from "../../render/SessionProvider.js";
import { AccountPanel } from "../account/AccountPanel.js";
import { ModelPanel } from "../models/ModelPanel.js";
import { SettingsGuardContext, type SettingsGuard } from "./guard.js";
import { PageHead } from "./parts.js";
import rows from "./rows.module.css";
import styles from "./settings.module.css";

export type SettingsSection = "account" | "general" | "models" | "agents" | "mcp";

const SECTIONS: ReadonlyArray<{
  id: SettingsSection;
  labelKey: Parameters<typeof t>[0];
  descKey: Parameters<typeof t>[0];
}> = [
  { id: "account", labelKey: "settings.account", descKey: "settings.accountDesc" },
  { id: "general", labelKey: "settings.general", descKey: "settings.generalDesc" },
  { id: "models", labelKey: "settings.models", descKey: "settings.modelsDesc" },
  { id: "agents", labelKey: "settings.agents", descKey: "settings.agentsDesc" },
  { id: "mcp", labelKey: "settings.mcp", descKey: "settings.mcpDesc" },
];

export interface SettingsModalProps {
  readonly section: SettingsSection;
  readonly onSection: (section: SettingsSection) => void;
  readonly onClose: () => void;
  readonly theme: ThemeMode;
  readonly onTheme: (theme: ThemeMode) => void;
  readonly locale: Locale;
  readonly onLocale: (locale: Locale) => void;
}

export function SettingsModal({
  section,
  onSection,
  onClose,
  theme,
  onTheme,
  locale,
  onLocale,
}: SettingsModalProps): JSX.Element {
  const state = useClientState();
  const store = useStore();
  const current: (typeof SECTIONS)[number] = SECTIONS.find((item) => item.id === section) ?? {
    id: "account",
    labelKey: "settings.account",
    descKey: "settings.accountDesc",
  };

  const dirty = useRef(new Set<string>());
  const back = useRef<(() => void) | null>(null);
  const [pending, setPending] = useState<{ readonly action: () => void } | null>(null);
  const guard = useMemo<SettingsGuard>(() => ({
    setDirty: (key, isDirty) => {
      if (isDirty) dirty.current.add(key);
      else if (dirty.current.delete(key) && dirty.current.size === 0) setPending(null);
    },
    setBack: (next) => { back.current = next; },
    leave: (action) => {
      if (dirty.current.size === 0) action();
      else setPending({ action });
    },
  }), []);
  const escape = useCallback(() => {
    if (pending !== null) setPending(null);
    else if (back.current !== null) back.current();
    else guard.leave(onClose);
  }, [guard, onClose, pending]);

  return (
    <SettingsGuardContext.Provider value={guard}>
    <Modal title={t("settings.title")} onClose={() => guard.leave(onClose)} onEscape={escape} wide>
    <div className={styles.layout}>
      <nav className={styles.nav} aria-label={t("settings.title")}>
        {SECTIONS.map((item) => (
          <button
            key={item.id}
            type="button"
            className={
              item.id === section ? `${styles.navItem} ${styles.navItemActive}` : styles.navItem
            }
            aria-current={item.id === section ? "page" : undefined}
            onClick={() => { if (item.id !== section) guard.leave(() => onSection(item.id)); }}
          >
            {t(item.labelKey)}
          </button>
        ))}
      </nav>

      <section className={styles.pane}>
        {state.error !== null ? (
          <div className={styles.error} role="alert">
            <span>{state.error}</span>
            <button type="button" onClick={() => store.dismissError()}>{t("action.close")}</button>
          </div>
        ) : null}
        {section === "account" || section === "general" ? <PageHead title={t(current.labelKey)} desc={t(current.descKey)} /> : null}
        {section === "account" ? <AccountPanel /> : null}
        {section === "general" ? (
          <GeneralSection theme={theme} onTheme={onTheme} locale={locale} onLocale={onLocale} />
        ) : null}
        {section === "models" ? <ModelPanel /> : null}
        {section === "agents" ? <AgentPanel /> : null}
        {section === "mcp" ? <McpPanel /> : null}
        {pending === null ? null : (
          <div className={rows.saveBar} role="alertdialog" aria-label={t("settings.unsaved")}>
            <span className={rows.saveBarText}>{t("settings.unsaved")}</span>
            <button type="button" className={rows.secondary} onClick={() => { dirty.current.clear(); setPending(null); pending.action(); }}>
              {t("settings.discard")}
            </button>
            <button type="button" className={rows.primary} autoFocus onClick={() => setPending(null)}>{t("settings.keepEditing")}</button>
          </div>
        )}
      </section>
    </div>
    </Modal>
    </SettingsGuardContext.Provider>
  );
}

function GeneralSection({
  theme,
  onTheme,
  locale,
  onLocale,
}: Pick<SettingsModalProps, "theme" | "onTheme" | "locale" | "onLocale">): JSX.Element {
  return (
    <>
      <div className={styles.field}>
        <span className={styles.fieldLabel}>{t("settings.theme")}</span>
        <div className={styles.segmented}>
          <button
            type="button"
            className={theme === "light" ? `${styles.segment} ${styles.segmentOn}` : styles.segment}
            aria-pressed={theme === "light"}
            onClick={() => onTheme("light")}
          >
            {t("settings.themeLight")}
          </button>
          <button
            type="button"
            className={theme === "dark" ? `${styles.segment} ${styles.segmentOn}` : styles.segment}
            aria-pressed={theme === "dark"}
            onClick={() => onTheme("dark")}
          >
            {t("settings.themeDark")}
          </button>
        </div>
      </div>

      <div className={styles.field}>
        <span className={styles.fieldLabel}>{t("settings.language")}</span>
        <div className={styles.segmented}>
          <button
            type="button"
            className={locale === "zh-CN" ? `${styles.segment} ${styles.segmentOn}` : styles.segment}
            aria-pressed={locale === "zh-CN"}
            onClick={() => onLocale("zh-CN")}
          >
            {t("settings.langZh")}
          </button>
          <button
            type="button"
            className={locale === "en" ? `${styles.segment} ${styles.segmentOn}` : styles.segment}
            aria-pressed={locale === "en"}
            onClick={() => onLocale("en")}
          >
            {t("settings.langEn")}
          </button>
        </div>
      </div>
    </>
  );
}
