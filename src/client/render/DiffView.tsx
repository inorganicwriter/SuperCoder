/** 统一 diff 的只读视图：新增、删除各用一种底色，左侧是新文件的行号。 */

import { memo, useMemo } from "react";
import styles from "./diff.module.css";

interface DiffLine {
  readonly kind: "add" | "del" | "same" | "hunk" | "file";
  readonly text: string;
  readonly line: number | null;
}

/** 一次最多渲染这么多行，再长就不是"看一眼"了。 */
const MAX_LINES = 4_000;

export function parseDiff(patch: string): DiffLine[] {
  const result: DiffLine[] = [];
  let line = 0;
  let inHunk = false;
  for (const raw of patch.replace(/\r?\n$/, "").split(/\r?\n/)) {
    if (result.length >= MAX_LINES) break;
    if (raw.startsWith("diff --git ")) {
      inHunk = false;
      result.push({ kind: "file", text: raw.replace(/^diff --git a\/.* b\//, ""), line: null });
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(raw);
    if (hunk !== null) {
      inHunk = true;
      line = Number(hunk[1]);
      result.push({ kind: "hunk", text: (hunk[2] ?? "").trim(), line: null });
      continue;
    }
    // index、---、+++ 这些文件头，以及"末尾没有换行"的说明，不必给人看。
    if (!inHunk || raw.startsWith("\\")) continue;
    if (raw.startsWith("-")) {
      result.push({ kind: "del", text: raw.slice(1), line: null });
      continue;
    }
    result.push({ kind: raw.startsWith("+") ? "add" : "same", text: raw.slice(1), line });
    line += 1;
  }
  return result;
}

export const DiffView = memo(function DiffView({ patch, showFiles = false }: { readonly patch: string; readonly showFiles?: boolean }): JSX.Element {
  const lines = useMemo(() => parseDiff(patch), [patch]);
  return (
    <div className={styles.diff}>
      <div className={styles.inner}>
        {lines.map((item, index) => {
          if (item.kind === "file") return showFiles ? <div key={index} className={styles.file}>{item.text}</div> : null;
          // 第一个区块前不需要分隔。
          if (item.kind === "hunk") return index <= 1 ? null : <div key={index} className={styles.hunk}>⋯ {item.text}</div>;
          return (
            <div key={index} className={`${styles.line} ${styles[item.kind] ?? ""}`}>
              <span className={styles.number} aria-hidden="true">{item.line ?? ""}</span>
              <span className={styles.sign}>{item.kind === "add" ? "+" : item.kind === "del" ? "−" : " "}</span>
              <span>{item.text}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
});
