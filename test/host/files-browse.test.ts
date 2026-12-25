/**
 * 文件浏览服务：只读访问、边界越界校验与隐藏工具目录过滤。
 *
 * 这三条是权限边界，不是功能细节：一旦 `../` 能读，整个 home 都暴露给渲染进程了。
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fileDiff, gitSummary, listDirectory, readPreview } from "../../src/host/files/browse.js";

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "sc-browse-"));
  mkdirSync(join(root, "src", "nested"), { recursive: true });
  mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(root, "README.md"), "# demo\n");
  writeFileSync(join(root, "src", "main.ts"), "export const a = 1;\n");
  writeFileSync(join(root, "src", "nested", "deep.ts"), "export const b = 2;\n");
  writeFileSync(join(root, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
  writeFileSync(join(root, "binary.bin"), Buffer.from([0, 1, 2, 3]));
  return root;
}

describe("List Directory", () => {
  it("sorts directories before files with paths relative to workspace root", () => {
    const listing = listDirectory(makeRoot(), "");
    expect(listing.entries[0]?.kind).toBe("dir");
    expect(listing.entries.map((entry) => entry.name)).toContain("README.md");
    expect(listing.entries.find((entry) => entry.name === "src")?.path).toBe("src");
  });

  it("filters out tool directories like node_modules", () => {
    const listing = listDirectory(makeRoot(), "");
    expect(listing.entries.map((entry) => entry.name)).not.toContain("node_modules");
  });

  it("lists subdirectories with forward slashes", () => {
    const listing = listDirectory(makeRoot(), "src");
    expect(listing.path).toBe("src");
    expect(listing.entries.map((entry) => entry.path)).toContain("src/main.ts");
  });

  it("`../` 越界被拒", () => {
    expect(() => listDirectory(makeRoot(), "..")).toThrow(/越界/);
  });

  it("rejects absolute paths outside workspace", () => {
    expect(() => listDirectory(makeRoot(), "C:/Windows")).toThrow(/越界/);
  });

  it("reports not a directory when calling list directory on file", () => {
    expect(() => listDirectory(makeRoot(), "README.md")).toThrow(/不是目录/);
  });
});

describe("Read File Preview", () => {
  it("reads text content accurately", () => {
    const preview = readPreview(makeRoot(), "README.md");
    expect(preview.content).toBe("# demo\n");
    expect(preview.binary).toBe(false);
    expect(preview.truncated).toBe(false);
  });

  it("withholds raw content for binary files", () => {
    const preview = readPreview(makeRoot(), "binary.bin");
    expect(preview.binary).toBe(true);
    expect(preview.content).toBe("");
  });

  it("`../` 越界被拒", () => {
    expect(() => readPreview(makeRoot(), "../../etc/passwd")).toThrow(/越界/);
  });

  it("throws error when path is omitted", () => {
    expect(() => readPreview(makeRoot(), "")).toThrow(/未指定有效文件路径/);
  });
});

describe("Git Status", () => {
  it("reports non-git repository accurately instead of claiming zero changes", async () => {
    const summary = await gitSummary(makeRoot());
    expect(summary.isRepo).toBe(false);
    expect(summary.changes).toEqual([]);
    expect(summary.error).toBeNull();
  });

  it("reports branch, changed files and line counts relative to HEAD", async () => {
    const root = makeRoot();
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    writeFileSync(join(root, "lines.txt"), "one\ntwo\n");
    git("add", ".");
    // 还没有提交：清单照常给，行数为 0。
    expect(await gitSummary(root)).toMatchObject({ isRepo: true, additions: 0, deletions: 0, error: null });
    git("commit", "-qm", "init");
    writeFileSync(join(root, "lines.txt"), "one\nchanged\nthree\n");
    writeFileSync(join(root, "loose.txt"), "untracked\n");

    const summary = await gitSummary(root);
    expect(summary).toMatchObject({ branch: "main", additions: 2, deletions: 1 });
    expect(summary.changes.map((change) => change.path).sort()).toEqual(["lines.txt", "loose.txt"]);
  });

  it("keeps non-ASCII and renamed paths openable and diffs one file at a time", async () => {
    const root = makeRoot();
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    writeFileSync(join(root, "说明 文档.txt"), "旧\n");
    writeFileSync(join(root, "old.txt"), "same content\nfor rename\n");
    git("add", ".");
    git("commit", "-qm", "init");
    writeFileSync(join(root, "说明 文档.txt"), "新\n");
    git("mv", "old.txt", "new.txt");
    mkdirSync(join(root, "extra"));
    writeFileSync(join(root, "extra", "loose.txt"), "a\nb\n");

    const { changes } = await gitSummary(root);
    expect(changes.map((change) => change.path).sort()).toEqual(["extra/loose.txt", "new.txt", "说明 文档.txt"].sort());

    expect((await fileDiff(root, "说明 文档.txt")).patch).toMatch(/-旧\r?\n\+新/);
    expect((await fileDiff(root, "extra/loose.txt")).patch).toBe("@@ -0,0 +1,2 @@\n+a\n+b\n");
    await expect(fileDiff(root, "../outside.txt")).rejects.toThrow(/越界/);
  });

  it("does not run a diff program configured by the repository", async () => {
    const root = makeRoot();
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    writeFileSync(join(root, "a.txt"), "one\n");
    git("add", ".");
    git("commit", "-qm", "init");
    git("config", "diff.external", "echo hijacked");
    writeFileSync(join(root, "a.txt"), "two\n");
    const { patch } = await fileDiff(root, "a.txt");
    expect(patch).toContain("+two");
    expect(patch).not.toContain("hijacked");
  });
});
