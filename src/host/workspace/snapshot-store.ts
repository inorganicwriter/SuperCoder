/**
 * 快照清单的存放。
 *
 * 清单按工作区的文件数增长，两万个文件约 2 MB。写进会话日志的话，它会常驻内存，
 * 每次打开对话还要再传一遍；所以压缩后单独放在会话目录的 `snapshots/` 下，日志只记引用。
 *
 * 文件名就是内容的 sha256：清单没变时共用一份，读的时候也能认出缺失或损坏。
 * 读不到绝不能当成"空清单"——回撤靠它判断哪些文件是用户原有的，当成空的会误删。
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { createGunzip, gzip } from "node:zlib";
import type { SessionEvent } from "../../shared/session/events.js";
import { recordBaseline } from "./baseline.js";
import { snapshotWorkspace, type SnapshotFile } from "./snapshot.js";

const gzipAsync = promisify(gzip);
/** 每次序列化多少条就让出一次，免得大清单一口气占住进程。 */
const LINES_PER_CHUNK = 2_000;

export type SnapshotEvent = Extract<SessionEvent, { type: "snapshot/taken" | "snapshot/saved" }>;

export function isSnapshotEvent(event: SessionEvent): event is SnapshotEvent {
  return event.type === "snapshot/taken" || event.type === "snapshot/saved";
}

/** 会话里用得到的部分：日志位置，以及追加一条快照事件。 */
export interface SnapshotTarget {
  readonly logPath: string;
  append(type: "snapshot/saved", payload: { taskId: string; list: string; count: number }): { readonly seq: number };
}

function listFile(logPath: string, list: string): string {
  return join(dirname(logPath), "snapshots", `${list}.gz`);
}

const breathe = (): Promise<void> => new Promise((done) => setImmediate(done));

/**
 * 写任务开始前：扫描工作区、存清单、记事件，再记 Git 基线。
 * 快照失败抛错；基线失败只交给 `onBaselineError`，之后的文件回撤会明确拒绝。
 */
export async function takeSnapshot(
  session: SnapshotTarget,
  root: string,
  taskId: string,
  onBaselineError: (error: unknown) => void,
): Promise<void> {
  const { files } = await snapshotWorkspace(root);
  const list = await saveSnapshotList(session.logPath, files);
  // 清单先落盘再记事件：日志里的引用一定指得到东西。
  const { seq } = session.append("snapshot/saved", { taskId, list, count: files.length });
  await recordBaseline({ root, logPath: session.logPath, taskId, snapshotSeq: seq }).catch(onBaselineError);
}

export async function saveSnapshotList(logPath: string, files: readonly SnapshotFile[]): Promise<string> {
  const hash = createHash("sha256");
  const packed: Buffer[] = [];
  for (let at = 0; at < files.length; at += LINES_PER_CHUNK) {
    const text = files.slice(at, at + LINES_PER_CHUNK).map((file) => `${JSON.stringify([file.path, file.mtimeMs, file.size])}\n`).join("");
    hash.update(text);
    // 多段 gzip 首尾相接仍是合法的 gzip。
    packed.push(await gzipAsync(text));
  }
  if (packed.length === 0) packed.push(await gzipAsync(""));
  const list = hash.digest("hex");
  const target = listFile(logPath, list);
  await mkdir(dirname(target), { recursive: true });
  const tmp = `${target}.${randomUUID()}.tmp`;
  try {
    const handle = await open(tmp, "w");
    try {
      await handle.writeFile(Buffer.concat(packed));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, target);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
  return list;
}

/** 某次快照的文件清单；缺失或损坏时返回 null。 */
export async function readSnapshotFiles(logPath: string, event: SnapshotEvent): Promise<readonly SnapshotFile[] | null> {
  if (event.type === "snapshot/taken") return event.files;
  try {
    const gunzip = createGunzip();
    gunzip.end(await readFile(listFile(logPath, event.list)));
    const hash = createHash("sha256");
    const parts: Buffer[] = [];
    for await (const part of gunzip as AsyncIterable<Buffer>) {
      hash.update(part);
      parts.push(part);
    }
    if (hash.digest("hex") !== event.list) return null;
    const files: SnapshotFile[] = [];
    for (const line of Buffer.concat(parts).toString("utf8").split("\n")) {
      if (line === "") continue;
      const [path, mtimeMs, size] = JSON.parse(line) as [string, number, number];
      files.push({ path, mtimeMs, size });
      if (files.length % LINES_PER_CHUNK === 0) await breathe();
    }
    return files.length === event.count ? files : null;
  } catch {
    return null;
  }
}
