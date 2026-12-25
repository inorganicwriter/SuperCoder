/**
 * 写任务开始前的 Git 基线：回撤时"恢复成什么样"的唯一依据。
 *
 * 基线是一份完整的工作区树（已跟踪、未提交、未跟踪的文件都在内，被 .gitignore 忽略的除外），
 * 用临时索引生成，不碰用户的索引、stash 与分支。它挂在 `refs/supercoder/baselines/` 下，
 * 否则没有引用的提交会被 `git gc` 清掉，用户任务前的未提交改动就再也找不回来。
 *
 * 文件名带快照的 seq：同一个任务重试或合入时会再拍一次快照，只按 taskId 存会把第一次的
 * 基线覆盖掉，回撤就会"恢复"到已经被改过的状态。
 */

import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { err, ok, type Result } from "../../shared/result.js";
import { ensureDir, writeJsonAtomic } from "../boot/atomic.js";
import { runProcess, sanitizedEnv } from "../boot/exec.js";
import { isSafeId } from "../boot/paths.js";
import { isGitRepo } from "./git.js";
import { SKIP_DIRS } from "./snapshot.js";

const REF_PREFIX = "refs/supercoder/baselines/";
const GIT_TIMEOUT_MS = 60_000;

interface BaselineRecord {
  readonly taskId: string;
  readonly gitRef: string;
  /** 保活引用与所属仓库；旧版本写的记录没有这两项。 */
  readonly ref?: string;
  readonly root?: string;
}

function baselinesDir(logPath: string): string {
  return join(dirname(logPath), "baselines");
}

/** 把当前工作区写成一棵 git 树，返回树的哈希。只新增对象，不改用户的索引。 */
export async function writeWorkingTree(root: string): Promise<Result<string, string>> {
  const dir = mkdtempSync(join(tmpdir(), "supercoder-index-"));
  try {
    const where = await runProcess("git", ["rev-parse", "--git-path", "index"], { cwd: root, timeoutMs: 10_000 });
    if (where.code !== 0) return err(where.stderr.trim());
    const index = join(dir, "index");
    const source = resolve(root, where.stdout.trim());
    if (existsSync(source)) {
      // 从现有索引起步，没动过的文件不用重新算哈希。时间戳必须一起带过来：
      // git 靠它识别"索引写入的同一时刻又被改过"的文件，换成新时间会漏掉改动。
      copyFileSync(source, index);
      const stat = statSync(source);
      utimesSync(index, stat.atime, stat.mtime);
    }
    const env = sanitizedEnv({ GIT_INDEX_FILE: index });
    const excludes = [...SKIP_DIRS].filter((name) => name !== ".git").map((name) => `:(exclude,glob)**/${name}/**`);
    const add = await runProcess(
      "git",
      ["-c", "core.safecrlf=false", "-c", "core.splitIndex=false", "add", "-A", "--", ".", ...excludes],
      { cwd: root, timeoutMs: GIT_TIMEOUT_MS, env },
    );
    if (add.code !== 0) return err((add.stderr || add.stdout).trim().slice(0, 300));
    const tree = await runProcess("git", ["write-tree"], { cwd: root, timeoutMs: GIT_TIMEOUT_MS, env });
    if (tree.code !== 0) return err(tree.stderr.trim().slice(0, 300));
    return ok(tree.stdout.trim());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 为一次快照记录基线。非 Git 工作区返回 null；失败抛错，由调用方记日志（之后的回撤会明确拒绝）。 */
export async function recordBaseline(input: {
  readonly root: string;
  readonly logPath: string;
  readonly taskId: string;
  readonly snapshotSeq: number;
}): Promise<string | null> {
  const { root, logPath, taskId, snapshotSeq } = input;
  if (!isGitRepo(root)) return null;
  if (!isSafeId(taskId)) throw new Error(`任务标识不合法：${taskId}`);
  const tree = await writeWorkingTree(root);
  if (!tree.ok) throw new Error(tree.error);
  const commit = await runProcess(
    "git",
    ["-c", "user.name=SuperCoder", "-c", "user.email=supercoder@local", "commit-tree", tree.value, "-m", `supercoder baseline ${taskId}`],
    { cwd: root, timeoutMs: 20_000 },
  );
  if (commit.code !== 0) throw new Error(commit.stderr.trim().slice(0, 300));
  const gitRef = commit.stdout.trim();
  const ref = `${REF_PREFIX}${taskId}-${String(snapshotSeq)}`;
  const kept = await runProcess("git", ["update-ref", ref, gitRef], { cwd: root, timeoutMs: 20_000 });
  if (kept.code !== 0) throw new Error(kept.stderr.trim().slice(0, 300));
  const dir = baselinesDir(logPath);
  ensureDir(dir);
  writeJsonAtomic(join(dir, `${taskId}.${String(snapshotSeq)}.json`), { taskId, gitRef, ref, root } satisfies BaselineRecord);
  return gitRef;
}

function readRecord(file: string): BaselineRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<BaselineRecord>;
    return typeof parsed.gitRef === "string" ? (parsed as BaselineRecord) : null;
  } catch {
    return null;
  }
}

/** 取某次快照的基线提交。旧版本只按 taskId 存，取不到新记录时退回旧记录。 */
export function readBaselineRef(logPath: string, taskId: string, snapshotSeq: number): string | null {
  if (!isSafeId(taskId)) return null;
  const dir = baselinesDir(logPath);
  const record = readRecord(join(dir, `${taskId}.${String(snapshotSeq)}.json`)) ?? readRecord(join(dir, `${taskId}.json`));
  return record?.gitRef ?? null;
}

/** 收集会话持有的保活引用；返回的函数在会话删除后调用，尽力释放它们。 */
export function collectBaselineRefs(logPath: string): () => Promise<void> {
  const byRoot = new Map<string, string[]>();
  const dir = baselinesDir(logPath);
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      const record = readRecord(join(dir, name));
      if (record?.ref === undefined || record.root === undefined || !record.ref.startsWith(REF_PREFIX)) continue;
      byRoot.set(record.root, [...(byRoot.get(record.root) ?? []), record.ref]);
    }
  }
  return async () => {
    for (const [root, refs] of byRoot) {
      if (!isGitRepo(root)) continue;
      await runProcess("git", ["update-ref", "--stdin"], {
        cwd: root,
        timeoutMs: 20_000,
        input: refs.map((ref) => `delete ${ref}\n`).join(""),
      });
    }
  };
}
