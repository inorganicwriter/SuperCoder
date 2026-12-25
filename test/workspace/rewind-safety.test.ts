/**
 * 回撤的安全边界，全部走真实 RPC 与真实 git。
 *
 * 每条都对应一个曾经真实存在的漏洞：忽略文件拖垮整次回撤、Agent 提交后假成功、
 * 基线丢失时静默抹掉用户改动、回合进行中也能回撤、不经确认就删文件。
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { WebSocket } from "ws";
import type { ServerFrame } from "../../src/shared/protocol/rpc.js";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startHost, type RunningHost } from "../../src/host/index.js";
import { SettingsStore } from "../../src/host/boot/config.js";
import { silentLogger } from "../../src/host/boot/logger.js";
import { sessionLogFile } from "../../src/host/boot/paths.js";
import { createTestBackend } from "../../src/host/boot/secrets.js";
import { openLog, type SessionLog } from "../../src/host/session/log.js";
import { snapshotWorkspace } from "../../src/host/workspace/snapshot.js";
import { takeSnapshot } from "../../src/host/workspace/snapshot-store.js";
import type { MethodName, MethodParams, MethodResult } from "../../src/shared/protocol/methods.js";
import { seedModel } from "../helpers/model.js";
import { makeTempHome } from "../helpers/temp.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function git(root: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
}

async function call<M extends MethodName>(host: RunningHost, method: M, params: MethodParams<M>): Promise<MethodResult<M>> {
  const frame = await host.rpc(method, params);
  if (!frame.ok) throw new Error(`${method} 失败：${JSON.stringify(frame.error)}`);
  return frame.result as MethodResult<M>;
}

async function errorOf<M extends MethodName>(host: RunningHost, method: M, params: MethodParams<M>) {
  const frame = await host.rpc(method, params);
  if (frame.ok) throw new Error(`${method} 应当失败，实际成功：${JSON.stringify(frame.result)}`);
  return frame.error;
}

/** 一个已有首次提交的仓库、一个会话，以及"写任务开始"的快照与基线（顺序与 DelegationRunner 一致）。 */
async function setup(options: { readonly fetchImpl?: typeof fetch; readonly repo?: boolean } = {}) {
  const temp = makeTempHome("sc-rewind-safety-");
  cleanups.push(() => temp.cleanup());
  const ws = join(temp.home, "ws");
  mkdirSync(ws);
  const write = (path: string, text: string): void => writeFileSync(join(ws, path), text);
  const read = (path: string): string => readFileSync(join(ws, path), "utf8");
  write("a.txt", "original\n");
  if (options.repo !== false) {
    git(ws, "init", "-q");
    git(ws, "config", "user.email", "test@example.com");
    git(ws, "config", "user.name", "Test");
    git(ws, "config", "core.autocrlf", "false");
    write(".gitignore", "dist/\n");
    git(ws, "add", ".");
    git(ws, "commit", "-qm", "init");
  }
  const boot = async (): Promise<RunningHost> => {
    const host = await startHost({
      home: temp.home,
      port: 0,
      logger: silentLogger(),
      skipInstanceLock: true,
      secretBackend: createTestBackend(),
      rendererDir: null,
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    });
    cleanups.push(() => host.close());
    return host;
  };
  if (options.fetchImpl !== undefined) seedModel(new SettingsStore(temp.paths));
  const first = await boot();
  const workspaceId = (await call(first, "workspace.add", { path: ws })).id;
  const { sessionId } = await call(first, "session.create", { workspaceId });
  await first.close();
  const logPath = sessionLogFile(temp.paths, sessionId);

  const withLog = async (use: (log: SessionLog) => Promise<void> | void): Promise<void> => {
    const opened = openLog(logPath, { title: "回撤", createdAt: "2026-01-01T00:00:00.000Z", workspace: workspaceId, language: "zh-CN" });
    if (!opened.ok) throw new Error(opened.error.message);
    try {
      await use(opened.value.log);
    } finally {
      opened.value.log.close();
    }
  };
  const startTask = (taskId = "task_1"): Promise<void> =>
    withLog(async (log) => {
      await takeSnapshot({ logPath, append: (type, payload) => log.append(type, payload) }, ws, taskId, (error) => {
        throw error;
      });
    });
  return { ws, write, read, boot, sessionId, workspaceId, logPath, withLog, startTask };
}

async function previewAndRewind(host: RunningHost, sessionId: string, toSeq = 0) {
  const preview = await call(host, "message.rewind.preview", { sessionId, toSeq });
  const result = await call(host, "message.rewind", { sessionId, toSeq, confirmToken: preview.token });
  return { preview, result };
}

describe("Rewind Safety", () => {
  it("restores tracked files even when git-ignored build output also changed", async () => {
    const f = await setup();
    mkdirSync(join(f.ws, "dist"));
    f.write("dist/out.js", "v1");
    await f.startTask();
    f.write("a.txt", "agent edit\n");
    f.write("dist/out.js", "v2 longer");

    const { preview } = await previewAndRewind(await f.boot(), f.sessionId);
    expect(preview).toMatchObject({ restore: ["a.txt"], remove: [], unrecoverable: [] });
    expect(f.read("a.txt")).toBe("original\n");
    expect(f.read("dist/out.js")).toBe("v2 longer");
  });

  it("restores pre-existing untracked and dirty files, deletes only files added by the task", async () => {
    const f = await setup();
    f.write("a.txt", "my uncommitted work\n");
    f.write("notes[1].md", "my notes\n");
    f.write("notes1.md", "glob bystander\n");
    await f.startTask();
    f.write("a.txt", "agent edit\n");
    f.write("notes[1].md", "agent overwrote\n");
    f.write("new.txt", "agent file\n");

    const { preview, result } = await previewAndRewind(await f.boot(), f.sessionId);
    expect(preview.restore.sort()).toEqual(["a.txt", "notes[1].md"]);
    expect(preview.remove).toEqual(["new.txt"]);
    expect(result.restoredFiles.sort()).toEqual(["a.txt", "new.txt", "notes[1].md"]);
    expect(f.read("a.txt")).toBe("my uncommitted work\n");
    expect(f.read("notes[1].md")).toBe("my notes\n");
    expect(f.read("notes1.md")).toBe("glob bystander\n");
    expect(existsSync(join(f.ws, "new.txt"))).toBe(false);
  });

  it("restores content after the agent committed its changes, without touching commits or the index", async () => {
    const f = await setup();
    await f.startTask();
    f.write("a.txt", "agent edit\n");
    f.write("new.txt", "agent file\n");
    git(f.ws, "add", ".");
    git(f.ws, "commit", "-qm", "agent");
    const head = git(f.ws, "rev-parse", "HEAD");

    await previewAndRewind(await f.boot(), f.sessionId);
    expect(f.read("a.txt")).toBe("original\n");
    expect(existsSync(join(f.ws, "new.txt"))).toBe(false);
    expect(git(f.ws, "rev-parse", "HEAD")).toBe(head);
    expect(git(f.ws, "diff", "--cached", "--name-only")).toBe("");
  });

  it.each(["true", "input", "false"])("restores original line endings byte for byte with core.autocrlf=%s", async (autocrlf) => {
    const f = await setup();
    f.write("lf.sh", "echo one\necho two\n");
    f.write("crlf.bat", "echo one\r\necho two\r\n");
    git(f.ws, "config", "core.autocrlf", autocrlf);
    git(f.ws, "add", ".");
    git(f.ws, "commit", "-qm", "scripts");
    f.write("loose.txt", "untracked\nlf\n");
    await f.startTask();
    for (const path of ["lf.sh", "crlf.bat", "loose.txt"]) f.write(path, "agent edit\n");

    await previewAndRewind(await f.boot(), f.sessionId);
    expect(f.read("lf.sh")).toBe("echo one\necho two\n");
    expect(f.read("crlf.bat")).toBe("echo one\r\necho two\r\n");
    expect(f.read("loose.txt")).toBe("untracked\nlf\n");
  });

  it("keeps the baseline of uncommitted work alive through git gc", async () => {
    const f = await setup();
    f.write("a.txt", "my uncommitted work\n");
    await f.startTask();
    f.write("a.txt", "agent edit\n");
    git(f.ws, "gc", "-q", "--prune=now");

    await previewAndRewind(await f.boot(), f.sessionId);
    expect(f.read("a.txt")).toBe("my uncommitted work\n");
  });

  it("refuses instead of guessing when the baseline is gone", async () => {
    const f = await setup();
    f.write("a.txt", "my uncommitted work\n");
    await f.startTask();
    f.write("a.txt", "agent edit\n");
    for (const ref of git(f.ws, "for-each-ref", "--format=%(refname)", "refs/supercoder").split("\n")) git(f.ws, "update-ref", "-d", ref);
    git(f.ws, "gc", "-q", "--prune=now");

    const host = await f.boot();
    const error = await errorOf(host, "message.rewind", { sessionId: f.sessionId, toSeq: 0 });
    expect(error.code).toBe("unsupported");
    expect(error.message).toContain("没有改动任何文件");
    expect(f.read("a.txt")).toBe("agent edit\n");
  });

  it("uses the first attempt's baseline when the same task was retried", async () => {
    const f = await setup();
    await f.startTask("task_1");
    f.write("a.txt", "first attempt\n");
    await f.startTask("task_1");
    f.write("a.txt", "second attempt, longer\n");

    await previewAndRewind(await f.boot(), f.sessionId);
    expect(f.read("a.txt")).toBe("original\n");
  });

  it("never deletes a previously ignored file after the agent stops ignoring it", async () => {
    const f = await setup();
    mkdirSync(join(f.ws, "dist"));
    f.write("dist/mine.js", "user file");
    await f.startTask();
    f.write(".gitignore", "\n");

    const { preview } = await previewAndRewind(await f.boot(), f.sessionId);
    expect(preview.remove).toEqual([]);
    expect(f.read("dist/mine.js")).toBe("user file");
    expect(f.read(".gitignore")).toBe("dist/\n");
  });

  it("requires confirmation, and a fresh one when files change after the preview", async () => {
    const f = await setup();
    await f.startTask();
    f.write("a.txt", "agent edit\n");
    const host = await f.boot();
    const target = { sessionId: f.sessionId, toSeq: 0 };

    expect((await errorOf(host, "message.rewind", target)).code).toBe("conflict");
    const { token } = await call(host, "message.rewind.preview", target);
    f.write("mine.txt", "written by the user after the preview\n");
    expect((await errorOf(host, "message.rewind", { ...target, confirmToken: token })).code).toBe("conflict");
    expect(f.read("a.txt")).toBe("agent edit\n");
    expect(existsSync(join(f.ws, "mine.txt"))).toBe(true);
    expect(readFileSync(f.logPath, "utf8")).not.toContain('"type":"user/rewind"');
  });

  it("refuses while any turn is running in the workspace, then works once it stops", async () => {
    const hang = ((_url: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })) as unknown as typeof fetch;
    const f = await setup({ fetchImpl: hang });
    const host = await f.boot();
    await call(host, "secret.set", { key: "model:test-model", value: "test-key" });
    const other = await call(host, "session.create", { workspaceId: f.workspaceId });
    const { turnId } = await call(host, "message.send", { sessionId: f.sessionId, text: "hi" });

    for (const sessionId of [f.sessionId, other.sessionId]) {
      expect((await errorOf(host, "message.rewind", { sessionId, toSeq: 0 })).code).toBe("busy");
      expect((await errorOf(host, "message.rewind.preview", { sessionId, toSeq: 0 })).code).toBe("busy");
    }
    await call(host, "turn.interrupt", { sessionId: f.sessionId, turnId });
    await expect.poll(async () => (await host.rpc("message.rewind.preview", { sessionId: f.sessionId, toSeq: 0 })).ok).toBe(true);
    // 预览与回撤都要归还会话和工作区，否则之后再也发不出消息。
    await call(host, "message.rewind", { sessionId: f.sessionId, toSeq: 0 });
    await call(host, "message.send", { sessionId: f.sessionId, text: "again" });
  });

  it("rewinds conversation only when nothing changed, and refuses file changes outside git", async () => {
    const f = await setup({ repo: false });
    await f.startTask();
    const host = await f.boot();
    await call(host, "message.rewind", { sessionId: f.sessionId, toSeq: 0 });
    f.write("a.txt", "agent edit\n");
    const error = await errorOf(host, "message.rewind", { sessionId: f.sessionId, toSeq: 0 });
    expect(error.code).toBe("unsupported");
    expect(f.read("a.txt")).toBe("agent edit\n");
  });

  it("leaves file lists kept in older logs out of what the window receives", async () => {
    const f = await setup();
    await f.withLog((log) => {
      log.append("snapshot/taken", { taskId: "task_old", files: [{ path: "a.txt", mtimeMs: 1, size: 9 }] });
    });
    const host = await f.boot();
    const ws = new WebSocket(`ws://127.0.0.1:${String(host.port)}/ws?token=${host.token}`, { headers: { Origin: `http://127.0.0.1:${String(host.port)}` } });
    try {
      const received = new Promise<ServerFrame>((done, reject) => {
        ws.on("error", reject);
        ws.on("message", (raw: unknown) => {
          const frame = JSON.parse(String(raw)) as ServerFrame;
          if (frame.kind === "events") done(frame);
        });
      });
      ws.on("open", () => ws.send(JSON.stringify({ kind: "subscribe", sessionId: f.sessionId, sinceSeq: 0 })));
      // 事件本身还在，序号才接得上；只是不带清单。
      expect(await received).toMatchObject({ events: [{ type: "snapshot/taken", taskId: "task_old", files: [] }] });
    } finally {
      ws.close();
    }
  });

  it("refuses to touch files when the file list is missing or damaged", async () => {
    const f = await setup();
    f.write(".gitignore", "private.txt\n");
    f.write("private.txt", "only copy\n");
    await f.startTask();
    // 任务期间改了忽略规则：没有清单的话，这个原有文件看起来就像是新增的。
    f.write(".gitignore", "");
    f.write("a.txt", "agent edit\n");
    const dir = join(f.logPath, "..", "snapshots");
    const [name] = readdirSync(dir);
    const file = join(dir, name!);
    const intact = readFileSync(file);
    const host = await f.boot();
    for (const damage of [() => rmSync(file), () => writeFileSync(file, intact.subarray(0, 20)), () => writeFileSync(file, gzipSync(""))]) {
      damage();
      const error = await errorOf(host, "message.rewind.preview", { sessionId: f.sessionId, toSeq: 0 });
      expect(error.code).toBe("unsupported");
      expect(error.message).toContain("清单");
    }
    expect(f.read("a.txt")).toBe("agent edit\n");
    writeFileSync(file, intact);
    const { preview } = await previewAndRewind(host, f.sessionId);
    expect(preview.remove).toEqual([]);
    expect(f.read("private.txt")).toBe("only copy\n");
    expect(f.read("a.txt")).toBe("original\n");
  });

  it("still rewinds sessions recorded with the older stash baseline without deleting user files", async () => {
    const f = await setup();
    f.write("a.txt", "my uncommitted work\n");
    f.write("notes.md", "my notes\n");
    await f.withLog(async (log) => {
      log.append("snapshot/taken", { taskId: "task_old", files: (await snapshotWorkspace(f.ws)).files.map((file) => ({ ...file })) });
    });
    const dir = join(f.logPath, "..", "baselines");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "task_old.json"), JSON.stringify({ taskId: "task_old", gitRef: git(f.ws, "stash", "create") }));
    f.write("a.txt", "agent edit\n");
    f.write("notes.md", "agent overwrote it\n");

    const { preview } = await previewAndRewind(await f.boot(), f.sessionId);
    expect(preview).toMatchObject({ restore: ["a.txt"], remove: [], unrecoverable: ["notes.md"] });
    expect(f.read("a.txt")).toBe("my uncommitted work\n");
    expect(f.read("notes.md")).toBe("agent overwrote it\n");
  });

  it("leaves the user's index alone and releases baseline refs when the session is deleted", async () => {
    const f = await setup();
    f.write("staged.txt", "staged\n");
    git(f.ws, "add", "staged.txt");
    f.write("loose.txt", "loose\n");
    const before = git(f.ws, "status", "--porcelain");
    await f.startTask();
    expect(git(f.ws, "status", "--porcelain")).toBe(before);
    expect(git(f.ws, "stash", "list")).toBe("");
    expect(git(f.ws, "for-each-ref", "refs/supercoder")).not.toBe("");

    await call(await f.boot(), "session.delete", { sessionId: f.sessionId });
    expect(git(f.ws, "for-each-ref", "refs/supercoder")).toBe("");
  });
});
