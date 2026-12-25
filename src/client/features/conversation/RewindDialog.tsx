/**
 * 回撤确认：恢复会覆盖文件、删除新增文件，且无法撤销，所以先把清单摆出来。
 * 任务结束后用户自己改过的文件也在清单里，由用户判断要不要继续。
 */

import type { RewindPreview } from "../../object/store.js";
import { t } from "../../locale/index.js";
import { Modal } from "../../render/Modal.js";
import styles from "./conversation.module.css";

/** 单组最多列这么多，其余只报数量。 */
const MAX_LISTED = 200;

function FileGroup({ title, files }: { readonly title: string; readonly files: readonly string[] }): JSX.Element | null {
  if (files.length === 0) return null;
  return (
    <section>
      <h3 className={styles.rewindGroup}>{title.replace("{n}", String(files.length))}</h3>
      <ul className={styles.rewindFiles}>
        {files.slice(0, MAX_LISTED).map((file) => (
          <li key={file}>{file}</li>
        ))}
        {files.length > MAX_LISTED ? <li>{t("rewind.more").replace("{n}", String(files.length - MAX_LISTED))}</li> : null}
      </ul>
    </section>
  );
}

export function RewindDialog({
  preview,
  onCancel,
  onConfirm,
}: {
  readonly preview: RewindPreview;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}): JSX.Element {
  return (
    <Modal title={t("rewind.title")} onClose={onCancel}>
      <div className={styles.rewindBody}>
        <p className={styles.editHint}>{t("rewind.body")}</p>
        <FileGroup title={t("rewind.remove")} files={preview.remove} />
        <FileGroup title={t("rewind.restore")} files={preview.restore} />
        <FileGroup title={t("rewind.unrecoverable")} files={preview.unrecoverable} />
        <div className={styles.editActions}>
          <button type="button" className={styles.buttonSecondary} onClick={onCancel}>
            {t("action.cancel")}
          </button>
          <button type="button" className={styles.buttonPrimary} onClick={onConfirm}>
            {t("rewind.confirm")}
          </button>
        </div>
      </div>
    </Modal>
  );
}
