/**
 * 回撤要动哪些文件。遵循架构设计规范。
 *
 * 以快照对应的 Git 基线为准，比较"基线树"与"当前工作区树"的内容：
 * - 基线里有、现在不同或没了的文件：恢复（Agent 自己提交过也照样能比出来）
 * - 基线里没有、现在多出来的文件：删除；但快照里早就有的文件绝不删
 * - 被 .gitignore 忽略的文件不参与：Git 里没有它们的内容，恢复不了，也不该拖垮整次回撤
 * 没有可用基线时直接拒绝，不猜文件内容——退回索引或 HEAD 会抹掉用户任务前的未提交改动。
 */

import { createHash } from "node:crypto";
import { lstatSync, rmSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { SessionEvent } from "../../shared/session/events.js";
import { runProcess } from "../boot/exec.js";
import { fail } from "../boot/failure.js";
import { readBaselineRef, writeWorkingTree } from "./baseline.js";
import { hasGitCommit, isGitRepo, restoreFiles } from "./git.js";
import { parseRawDiffZ } from "./raw-diff.js";
import { diffSnapshots, SKIP_DIRS, snapshotWorkspace, type SnapshotFile } from "./snapshot.js";
import { isSnapshotEvent, readSnapshotFiles } from "./snapshot-store.js";

const SUBMODULE_MODE = "160000";

export interface RewindPlan {
  /** 恢复到任务开始前内容的文件。 */
  readonly restore: string[];
  /** 任务开始后新增、将被删除的文件。 */
  readonly remove: string[];
  /** 变过但基线里没有内容、只能保持现状的文件。 */
  readonly unrecoverable: string[];
  readonly gitRef: string | null;
  /** 待恢复文件在快照里的字节数，用来认出恢复后行尾被改掉的文件。 */
  readonly originalSizes: ReadonlyMap<string, number>;
  /** 这份清单的指纹：执行时工作区若又变了，指纹对不上，必须重新确认。 */
  readonly token: string;
}

function planOf(plan: Omit<RewindPlan, "token">, tree: string): RewindPlan {
  const token = createHash("sha256")
    .update(JSON.stringify([plan.gitRef, tree, plan.restore, plan.remove, plan.unrecoverable]))
    .digest("hex");
  return { ...plan, token };
}

/** 规划回撤范围。`toSeq` 及之前的事件是要保留的历史，不算在内。只读，不改工作区。 */
export async function planRewind(input: {
  readonly events: readonly SessionEvent[];
  readonly toSeq: number;
  readonly root: string;
  readonly logPath: string;
}): Promise<RewindPlan> {
  const { events, toSeq, root, logPath } = input;
  const nothing = planOf({ restore: [], remove: [], unrecoverable: [], gitRef: null, originalSizes: new Map() }, "");
  const earliest = events.filter(isSnapshotEvent).find((event) => event.seq > toSeq);
  if (earliest === undefined) return nothing;
  const before = await readSnapshotFiles(logPath, earliest);
  if (before === null) {
    fail("unsupported", "任务开始前的文件清单缺失或已损坏，无法判断哪些文件是你原有的。回撤已取消，没有改动任何文件。");
  }

  const recorded = readBaselineRef(logPath, earliest.taskId, earliest.seq);
  const usable = recorded !== null && (await hasGitCommit(root, recorded));
  if (!usable) {
    // 没有基线也可能根本没有文件变化，那就只回撤对话。
    const diff = diffSnapshots(before, (await snapshotWorkspace(root)).files);
    if (diff.added.length + diff.changed.length + diff.removed.length === 0) return nothing;
    fail(
      "unsupported",
      isGitRepo(root)
        ? "找不到任务开始前的 Git 基线（未能记录或已被清理），无法安全恢复文件。回撤已取消，没有改动任何文件。"
        : "当前工作区未初始化 Git 仓库，无法执行文件回撤。请先在工作区初始化 Git 仓库并提交基线代码。",
    );
  }

  const tree = await writeWorkingTree(root);
  if (!tree.ok) fail("storage_failed", `读取工作区当前状态失败，回撤已取消，没有改动任何文件：${tree.error}`);
  const diff = await runProcess("git", ["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", recorded, tree.value], {
    cwd: root,
    timeoutMs: 60_000,
    maxOutputBytes: 64 * 1024 * 1024,
  });
  const entries = diff.code === 0 && !diff.overflowed ? parseRawDiffZ(diff.stdout) : null;
  if (entries === null) fail("storage_failed", "比较任务前后的文件失败，回撤已取消，没有改动任何文件。");

  const preexisting = new Map(before.map((file) => [pathKey(file.path), file]));
  const restore: string[] = [];
  const remove: string[] = [];
  const unrecoverable: string[] = [];
  for (const entry of entries) {
    if (entry.path.split("/").some((segment) => SKIP_DIRS.has(segment))) continue;
    if (entry.oldMode === SUBMODULE_MODE || entry.newMode === SUBMODULE_MODE) {
      unrecoverable.push(entry.path);
      continue;
    }
    if (entry.status !== "A") {
      restore.push(entry.path);
      continue;
    }
    // 快照里已有、基线里没有：当时被忽略（或旧版基线不含未跟踪文件）。是用户原有的文件，绝不删。
    const original = preexisting.get(pathKey(entry.path));
    if (original === undefined) remove.push(entry.path);
    else if (differsFromSnapshot(root, original)) unrecoverable.push(entry.path);
  }
  const originalSizes = new Map<string, number>();
  for (const path of restore) {
    const original = preexisting.get(pathKey(path));
    if (original !== undefined) originalSizes.set(path, original.size);
  }
  return planOf({ restore, remove, unrecoverable, gitRef: recorded, originalSizes }, tree.value);
}

/**
 * 把行尾还原成任务前的样子。git 入库时会按 core.autocrlf 统一行尾，取出时再转换一次，
 * 原本是 LF 的文件可能变成 CRLF（或相反）。字节数和快照对不上的，换一种转换方式再取一次；
 * 两种都对不上（例如原本就是混合行尾）时，保留按用户配置取出的结果。
 */
export async function restoreLineEndings(root: string, plan: RewindPlan): Promise<void> {
  if (plan.gitRef === null) return;
  const differs = (path: string): boolean => {
    const expected = plan.originalSizes.get(path);
    const current = lstatSync(join(root, path), { throwIfNoEntry: false });
    return expected !== undefined && current?.isFile() === true && current.size !== expected;
  };
  let left = plan.restore.filter(differs);
  for (const autocrlf of ["false", "true"]) {
    if (left.length === 0) return;
    await restoreFiles(root, left, plan.gitRef, ["-c", `core.autocrlf=${autocrlf}`]);
    left = left.filter(differs);
  }
  if (left.length > 0) await restoreFiles(root, left, plan.gitRef);
}

/** 删除回撤区间内新建的文件（严格限定在工作区根之内，跳过 .git）。返回真正删掉的与没删掉的。 */
export function removeAddedFiles(
  root: string,
  paths: readonly string[],
): { readonly removed: string[]; readonly failed: string[] } {
  const resolvedRoot = resolve(root);
  const removed: string[] = [];
  const failed: string[] = [];
  for (const rel of paths) {
    if (rel === "" || rel === ".git" || rel.startsWith(".git/") || rel.startsWith(".git\\")) continue;
    const full = resolve(resolvedRoot, rel);
    if (!full.startsWith(resolvedRoot + sep)) continue;
    const stat = lstatSync(full, { throwIfNoEntry: false });
    // 不在了，或恢复时已变回目录：没有东西要删。
    if (stat === undefined || stat.isDirectory()) continue;
    try {
      rmSync(full, { force: true });
      removed.push(rel);
    } catch {
      // 删除单个文件失败时继续清理其余文件，由调用方上报。
      failed.push(rel);
    }
  }
  return { removed, failed };
}

/** Windows 文件名不区分大小写。 */
function pathKey(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

function differsFromSnapshot(root: string, file: SnapshotFile): boolean {
  try {
    const current = statSync(join(root, file.path));
    return current.size !== file.size || current.mtimeMs !== file.mtimeMs;
  } catch {
    return true;
  }
}
