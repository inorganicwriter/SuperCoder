/** 选一个文件夹作为工作区：桌面端用系统对话框，浏览器里手动填路径。 */

import { useState } from "react";
import { t } from "../../locale/index.js";
import { canPickDirectory, pickDirectory, useStore } from "../../render/SessionProvider.js";
import styles from "./workspaces.module.css";

export function FolderPicker({ primary = false }: { readonly primary?: boolean }): JSX.Element {
  const store = useStore();
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);

  const add = async (choose: () => Promise<string | null>): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      const target = await choose();
      if (target !== null && (await store.addWorkspace(target))) setPath("");
    } finally {
      setBusy(false);
    }
  };

  if (canPickDirectory()) {
    return (
      <div className={styles.addRow}>
        <button type="button" className={primary ? styles.pickPrimary : styles.pick} disabled={busy} onClick={() => void add(pickDirectory)}>
          {busy ? t("workspace.picking") : t("workspace.pick")}
        </button>
      </div>
    );
  }
  return (
    <form className={styles.addRow} onSubmit={(event) => { event.preventDefault(); void add(() => Promise.resolve(unquote(path))); }}>
      <input value={path} placeholder={t("workspace.path")} aria-label={t("workspace.path")} spellCheck={false} onChange={(event) => setPath(event.target.value)} />
      <button type="submit" className={primary ? styles.pickPrimary : undefined} disabled={busy || path.trim() === ""}>{t("workspace.add")}</button>
    </form>
  );
}

/** 资源管理器的"复制文件地址"会带一对引号。 */
function unquote(raw: string): string {
  const value = raw.trim();
  return /^".*"$/.test(value) ? value.slice(1, -1) : value;
}
