/** 设置各页共用的零件：标题行、子页标题、带确认的删除、开关、已加密保存的变量。 */

import { useCallback, useState } from "react";
import { t } from "../../locale/index.js";
import { Icon } from "../../render/Icon.js";
import { useBack, useLeave } from "./guard.js";
import styles from "./rows.module.css";

export function PageHead({ title, desc, children }: {
  readonly title: string;
  readonly desc: string;
  readonly children?: React.ReactNode;
}): JSX.Element {
  return (
    <div className={styles.pageHead}>
      <div>
        <h3 className={styles.pageTitle}>{title}</h3>
        <p className={styles.pageDesc}>{desc}</p>
      </div>
      {children === undefined ? null : <div className={styles.pageActions}>{children}</div>}
    </div>
  );
}

/** 子页标题：左边返回。`onBack` 只管切视图，未保存的更改由离开保护处理。 */
export function SubHead({ title, onBack, children }: {
  readonly title: string;
  readonly onBack: () => void;
  readonly children?: React.ReactNode;
}): JSX.Element {
  const leave = useLeave();
  const back = useCallback(() => leave(onBack), [leave, onBack]);
  useBack(back);
  return (
    <div className={styles.subHead}>
      <button type="button" className={styles.back} aria-label={t("action.back")} title={t("action.back")} onClick={back}>
        <Icon name="back" size={16} />
      </button>
      <h3 className={styles.pageTitle}>{title}</h3>
      {children}
    </div>
  );
}

/** 删除：先点一次说明后果，再点一次才执行。 */
export function RemoveRow({ label, warning, onRemove }: {
  readonly label: string;
  readonly warning: string;
  readonly onRemove: () => Promise<void>;
}): JSX.Element {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!asking) {
    return (
      <div className={styles.removeRow}>
        <button type="button" className={styles.dangerText} onClick={() => setAsking(true)}>{label}</button>
      </div>
    );
  }
  return (
    <div className={styles.confirm} role="alertdialog" aria-label={label}>
      <span>{warning}</span>
      <div className={styles.confirmActions}>
        <button type="button" className={styles.secondary} autoFocus disabled={busy} onClick={() => setAsking(false)}>{t("action.cancel")}</button>
        <button
          type="button"
          className={styles.danger}
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void onRemove().finally(() => { setBusy(false); setAsking(false); });
          }}
        >
          {label}
        </button>
      </div>
    </div>
  );
}

export function Switch({ checked, label, disabled = false, onChange }: {
  readonly checked: boolean;
  readonly label: string;
  readonly disabled?: boolean;
  readonly onChange: (next: boolean) => void;
}): JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      title={label}
      disabled={disabled}
      className={checked ? `${styles.switch} ${styles.switchOn}` : styles.switch}
      onClick={() => onChange(!checked)}
    >
      <span aria-hidden="true" />
    </button>
  );
}

/** 已加密保存的变量：只看得到名字，可以逐个移除；要换值就在上面重新写一行。 */
export function SecretChips({ keys, onRemove }: {
  readonly keys: readonly string[];
  readonly onRemove: (key: string) => void;
}): JSX.Element | null {
  if (keys.length === 0) return null;
  return (
    <div className={styles.field}>
      <span>{t("settings.savedSecrets")}</span>
      <div className={styles.chips}>
        {keys.map((key) => (
          <span key={key} className={styles.chip}>
            <code>{key}</code>
            <button type="button" aria-label={`${t("action.remove")} ${key}`} onClick={() => onRemove(key)}>
              <Icon name="close" size={12} />
            </button>
          </span>
        ))}
      </div>
    </div>
  );
}
