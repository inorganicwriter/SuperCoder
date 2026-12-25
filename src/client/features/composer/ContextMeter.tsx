/** 输入框下方的上下文用量：平时只有一个小环和百分比，点开看明细和已压缩的摘要。 */

import { useEffect, useState } from "react";
import type { ContextUsage } from "../../../shared/domain/context-usage.js";
import { t } from "../../locale/index.js";
import { useClientState, useStore } from "../../render/SessionProvider.js";
import { usagePercent } from "./usage-text.js";
import styles from "./contextMeter.module.css";

const RADIUS = 5.5;
const LENGTH = 2 * Math.PI * RADIUS;

export function ContextMeter({ onOpenModels }: { readonly onOpenModels: () => void }): JSX.Element | null {
  const state = useClientState();
  const store = useStore();
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<{ readonly sessionId: string; readonly usage: ContextUsage | null } | null>(null);
  const view = state.view;
  const sessionId = view !== null && view.sessionId === state.activeSessionId && view.counts.user > 0 ? view.sessionId : null;
  const model = state.models.find((item) => item.default);
  // 对话前进、回撤、换主导者或改了窗口，用量才会变。
  const version = [view?.counts.user, view?.counts.assistant, view?.counts.tool, view?.rewind?.seq, state.busy, state.superagent.kind, model?.id, model?.contextWindow].join(":");

  useEffect(() => {
    if (sessionId === null) return;
    let current = true;
    void store.contextUsage(sessionId).then((usage) => {
      if (current) setLoaded({ sessionId, usage });
    });
    return () => {
      current = false;
    };
  }, [store, sessionId, version]);
  useEffect(() => setOpen(false), [sessionId]);

  const usage = sessionId !== null && loaded?.sessionId === sessionId ? loaded.usage : null;
  if (usage === null) return null;
  const percent = usagePercent(usage.used, usage.window);
  const filled = Math.min(1, usage.used / usage.window);
  const close = (): void => setOpen(false);

  return (
    <div className={styles.wrap} onKeyDown={(event) => { if (event.key === "Escape") close(); }}>
      <button
        type="button"
        className={usage.used >= usage.compressAt ? `${styles.trigger} ${styles.near}` : styles.trigger}
        aria-expanded={open}
        aria-label={`${t("context.title")} ${percent}`}
        title={t("context.title")}
        onClick={() => setOpen((value) => !value)}
      >
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
          <circle className={styles.track} cx="7" cy="7" r={RADIUS} />
          <circle className={styles.fill} cx="7" cy="7" r={RADIUS} strokeDasharray={`${String(filled * LENGTH)} ${String(LENGTH)}`} transform="rotate(-90 7 7)" />
        </svg>
        <span>{percent}</span>
      </button>
      {open ? (
        <>
          <div className={styles.backdrop} onClick={close} />
          <div className={styles.popover} role="dialog" aria-label={t("context.title")}>
            <div className={styles.head}>
              <span>{t("context.title")}</span>
              <span>{t("context.amount").replace("{used}", usage.used.toLocaleString()).replace("{window}", usage.window.toLocaleString())}</span>
            </div>
            <p>{t("context.compressAt").replace("{n}", usage.compressAt.toLocaleString())}</p>
            {usage.assumed ? (
              <p>
                {t("context.assumed")}{" "}
                <button type="button" className={styles.link} onClick={() => { close(); onOpenModels(); }}>{t("context.setWindow")}</button>
              </p>
            ) : null}
            {usage.summary === null ? null : (
              <details>
                <summary>{t("context.compressed")}</summary>
                <div className={styles.summary}>{usage.summary}</div>
              </details>
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}
