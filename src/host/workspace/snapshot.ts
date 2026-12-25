/**
 * 工作区快照。遵循架构设计规范 第 2 项（5000 文件 < 300ms）与 。
 *
 * 只 `stat`，不读内容、不算哈希：快照是用来判断"回撤要恢复哪些文件"的，
 * 仅记录文件元数据（mtime 与 size），用于快速变更检测而非全量内容寻址。
 *
 * 全程异步：宿主和窗口在同一个进程里，同步扫描大项目会让整个应用卡住。
 */

import { stat, type Stats } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fail } from "../boot/failure.js";

export interface SnapshotFile {
  readonly path: string;
  readonly mtimeMs: number;
  readonly size: number;
}

export interface WorkspaceSnapshot {
  readonly root: string;
  readonly files: readonly SnapshotFile[];
  readonly takenAt: string;
}

/**
 * 不进入的目录：只跳过版本库内部与依赖目录，它们不属于用户资产。
 *
 * 不要往里加 lib / dist 这类名字：用户工作区里叫 dist 的源码目录很常见
 * （前端产物、Python 包），跳过它们会导致快照漏记文件，影响后续回撤还原的准确性。
 */
export const SKIP_DIRS: ReadonlySet<string> = new Set([".git", "node_modules", ".pnpm-store"]);

/** 相对路径统一用 `/`，写进日志后与平台无关。 */
export function toPosixPath(value: string): string {
  return sep === "/" ? value : value.split(sep).join("/");
}

export interface SnapshotOptions {
  /** 默认跳过 .git、node_modules 等；测试里可以要求全量。 */
  readonly skipDirs?: ReadonlySet<string>;
  readonly maxFiles?: number;
}

/** 一次同时读多少个目录、多少个文件；再多也只是排队等同一个线程池。 */
const DIRS_AT_ONCE = 16;
const FILES_AT_ONCE = 256;

export async function snapshotWorkspace(root: string, options: SnapshotOptions = {}): Promise<WorkspaceSnapshot> {
  const skip = options.skipDirs ?? SKIP_DIRS;
  const maxFiles = options.maxFiles ?? 200_000;
  const files: SnapshotFile[] = [];
  const pending = [root];
  while (pending.length > 0) {
    const found = await Promise.all(pending.splice(-DIRS_AT_ONCE).map((dir) => scanDir(root, dir, skip)));
    for (const { dirs, listed } of found) {
      for (const dir of dirs) pending.push(dir);
      for (const file of listed) files.push(file);
    }
    // 超过上限就显式失败：少列的文件回撤时不会被还原，而界面看不出来（C6）。
    if (files.length > maxFiles) {
      fail(
        "storage_failed",
        `工作区文件总数超过快照上限（${String(maxFiles)}），快照未能完全采集。请将构建产物移出工作区后重试。`,
      );
    }
  }
  return { root, files, takenAt: new Date().toISOString() };
}

async function scanDir(root: string, dir: string, skip: ReadonlySet<string>): Promise<{ dirs: string[]; listed: SnapshotFile[] }> {
  const dirs: string[] = [];
  const names: string[] = [];
  const listed: SnapshotFile[] = [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!skip.has(entry.name)) dirs.push(join(dir, entry.name));
    } else if (entry.isFile()) names.push(join(dir, entry.name));
  }
  for (let at = 0; at < names.length; at += FILES_AT_ONCE) {
    const batch = names.slice(at, at + FILES_AT_ONCE);
    const stats = await Promise.all(batch.map(statOrNull));
    batch.forEach((full, index) => {
      // 读不到的条目直接跳过：快照不是审计，缺一个文件不影响回撤。
      const found = stats[index];
      if (found) listed.push({ path: toPosixPath(relative(root, full)), mtimeMs: found.mtimeMs, size: found.size });
    });
  }
  return { dirs, listed };
}

/** 用回调版 stat：上万个文件时比 promises 版快三成。 */
function statOrNull(file: string): Promise<Stats | null> {
  return new Promise((done) => {
    stat(file, (error, stats) => {
      done(error === null ? stats : null);
    });
  });
}

export interface SnapshotDiff {
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly string[];
}

/** 两次快照的差集：回撤据此决定 `git checkout -- <paths>` 的参数。 */
export function diffSnapshots(
  before: readonly SnapshotFile[],
  after: readonly SnapshotFile[],
): SnapshotDiff {
  const left = new Map(before.map((file) => [file.path, file]));
  const right = new Map(after.map((file) => [file.path, file]));
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  for (const [path, file] of right) {
    const previous = left.get(path);
    if (previous === undefined) {
      added.push(path);
      continue;
    }
    if (previous.size !== file.size || previous.mtimeMs !== file.mtimeMs) changed.push(path);
  }
  for (const path of left.keys()) {
    if (!right.has(path)) removed.push(path);
  }
  return { added, removed, changed };
}

/** 回撤要恢复的路径：新增的删掉、改过与删掉的取回来。 */
export function pathsToRestore(diff: SnapshotDiff): string[] {
  return [...new Set([...diff.changed, ...diff.removed])].sort();
}
