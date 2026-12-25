/**
 * 工作区状态回撤：文件恢复动作与会话视图裁剪。
 * 选哪些文件、何时拒绝见 rewind-safety.test.ts。
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deriveView } from "../../src/shared/session/derive.js";
import { isGitRepo, restoreFiles } from "../../src/host/workspace/git.js";
import type { SessionEvent } from "../../src/shared/session/events.js";

let root = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "sc-rewind-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("Workspace State Restoration", () => {
  it("restores modified tracked files back to HEAD in git repository", async () => {
    mkdirSync(join(root, ".git"), { recursive: true });
    rmSync(join(root, ".git"), { recursive: true, force: true });
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
    writeFileSync(join(root, "a.txt"), "初版\n");
    execFileSync("git", ["add", "a.txt"], { cwd: root });
    execFileSync("git", ["commit", "--quiet", "-m", "init"], { cwd: root });

    expect(isGitRepo(root)).toBe(true);
    writeFileSync(join(root, "a.txt"), "被 Agent 改坏了\n");
    expect(readFileSync(join(root, "a.txt"), "utf8")).toContain("改坏了");

    const result = await restoreFiles(root, ["a.txt"]);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.restored).toEqual(["a.txt"]);
    expect(readFileSync(join(root, "a.txt"), "utf8").trim()).toBe("初版");
  });

  it("provides actionable message instead of false success for non-git workspaces", async () => {
    writeFileSync(join(root, "a.txt"), "x");
    const result = await restoreFiles(root, ["a.txt"]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("git");
      expect(result.error).toContain("Git 仓库");
    }
  });

  it("succeeds immediately without invoking git when no files require restoration", async () => {
    const result = await restoreFiles(root, []);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.restored).toEqual([]);
  });

  it("SessionDerivation drops rewound tools, tasks, questions, and unknown status", () => {
    const view = deriveView(
      [
        { type: "turn/start", seq: 1, at: "t", chatId: "s1" },
        { type: "user/message", seq: 2, at: "t", text: "第一轮", attachments: [] },
        { type: "assistant/message", seq: 3, at: "t", step: 0, text: "答复一" },
        { type: "turn/end", seq: 4, at: "t", status: "completed" },
        { type: "turn/start", seq: 5, at: "t", chatId: "s1" },
        { type: "user/message", seq: 6, at: "t", text: "第二轮", attachments: [] },
        { type: "tool/call", seq: 7, at: "t", callId: "c2", name: "dispatch_task", args: {} },
        { type: "delegation/spawn", seq: 8, at: "t", childId: "t2", provider: "codex", agentId: "codex", goal: "g", instruction: "i", mode: "write" },
        { type: "delegation/result", seq: 9, at: "t", childId: "t2", result: { status: "unknown", observed: "中断", since: "t" } },
        { type: "question/asked", seq: 10, at: "t", questionId: "q2", question: "选哪个", options: [] },
        { type: "turn/end", seq: 11, at: "t", status: "unknown" },
        { type: "user/rewind", seq: 12, at: "t", toSeq: 4 },
      ] as SessionEvent[],
      { sessionId: "s1", workspaceId: "ws1" },
    );
    expect(view.messages.map((m) => m.text)).toEqual(["第一轮", "答复一"]);
    expect(view.tools).toEqual([]);
    expect(view.tasks).toEqual([]);
    expect(view.questions).toEqual([]);
    expect(view.pending).toEqual([]);
    expect(view.status).toBe("idle");
    expect(view.counts).toEqual({ user: 1, assistant: 1, tool: 0 });
  });
});
