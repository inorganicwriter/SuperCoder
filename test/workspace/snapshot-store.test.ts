/** 大项目的快照：扫描和存清单时不能卡住进程，清单也不能进会话日志、不能发给界面。 */

import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { snapshotWorkspace } from "../../src/host/workspace/snapshot.js";
import { readSnapshotFiles, saveSnapshotList, takeSnapshot, type SnapshotEvent } from "../../src/host/workspace/snapshot-store.js";
import { makeTempHome } from "../helpers/temp.js";

const saved = (list: string, count: number): SnapshotEvent => ({ type: "snapshot/saved", seq: 1, at: "2026-01-01T00:00:00.000Z", taskId: "t", list, count });

/** 执行期间事件循环转了多少圈；同步扫描时一圈也转不了。 */
async function turnsDuring<T>(work: () => Promise<T>): Promise<{ turns: number; value: T }> {
  let turns = 0;
  let running = true;
  const count = (): void => {
    turns += 1;
    if (running) setImmediate(count);
  };
  setImmediate(count);
  try {
    const value = await work();
    return { value, turns };
  } finally {
    running = false;
  }
}

describe("snapshot file lists", () => {
  it("stays out of the log and lets the process keep working while it scans", async () => {
    const temp = makeTempHome();
    try {
      const root = join(temp.home, "ws");
      for (let dir = 0; dir < 40; dir += 1) {
        const target = join(root, `package-${String(dir)}`, "src");
        mkdirSync(target, { recursive: true });
        for (let file = 0; file < 25; file += 1) writeFileSync(join(target, `some-module-${String(file)}.ts`), "x");
      }
      const events: SnapshotEvent[] = [];
      const logPath = join(temp.home, "session", "log.jsonl");
      const target = {
        logPath,
        append: (type: "snapshot/saved", payload: { taskId: string; list: string; count: number }) => {
          const event: SnapshotEvent = { type, seq: events.length + 1, at: "2026-01-01T00:00:00.000Z", ...payload };
          events.push(event);
          return event;
        },
      };
      expect((await turnsDuring(() => snapshotWorkspace(root))).turns).toBeGreaterThan(5);
      await takeSnapshot(target, root, "t", () => undefined);

      expect(JSON.stringify(events).length).toBeLessThan(300);
      const dir = join(dirname(logPath), "snapshots");
      expect(statSync(join(dir, readdirSync(dir)[0]!)).size).toBeLessThan(40_000);
      expect(await readSnapshotFiles(logPath, events[0]!)).toEqual((await snapshotWorkspace(root)).files);

      // 没有变化就共用同一份清单，也不留临时文件。
      await takeSnapshot(target, root, "t2", () => undefined);
      expect(readdirSync(dir)).toHaveLength(1);
    } finally {
      temp.cleanup();
    }
  });

  it("keeps unusual names and an empty project apart from a missing list", async () => {
    const temp = makeTempHome();
    try {
      const logPath = join(temp.home, "log.jsonl");
      const files = [{ path: "目录/带\n换行 \"引号\".ts", mtimeMs: 1766600000123.5, size: 0 }];
      expect(await readSnapshotFiles(logPath, saved(await saveSnapshotList(logPath, files), 1))).toEqual(files);
      expect(await readSnapshotFiles(logPath, saved(await saveSnapshotList(logPath, []), 0))).toEqual([]);
      expect(await readSnapshotFiles(logPath, saved("0".repeat(64), 0))).toBeNull();
    } finally {
      temp.cleanup();
    }
  });
});
