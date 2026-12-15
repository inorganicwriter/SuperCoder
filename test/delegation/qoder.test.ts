import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  QoderProvider,
  parseQoderModelList,
  resolveQoderLaunch,
} from "../../src/host/delegation/providers/qoder.js";
import { BUILTIN_AGENT_IDS, createProviderFamilies } from "../../src/host/delegation/registry.js";
import type { DelegationRequest } from "../../src/shared/domain/delegation.js";

const baseRequest: DelegationRequest = {
  childId: "q1",
  agentId: "qoder",
  workspace: process.cwd(),
  goal: "inspect repository",
  instruction: "",
  mode: "write",
  signal: new AbortController().signal,
  onEvent: () => {},
};

function makeDesktopInstall(root: string, edition: "cn" | "intl" = "cn"): { exePath: string; workerPath: string } {
  const exeName = edition === "cn" ? "Qoder CN.exe" : "Qoder.exe";
  const sdkPkg = edition === "cn" ? "qoder-cn-agent-sdk" : "qoder-agent-sdk";
  const exePath = join(root, exeName);
  const workerDir = join(root, "resources", "app.asar.unpacked", "node_modules", "@qoder-ai", sdkPkg, "dist", "_worker");
  const workerPath = join(workerDir, "qoder-worker-runtime.obf.mjs");
  mkdirSync(workerDir, { recursive: true });
  writeFileSync(exePath, "");
  writeFileSync(workerPath, "");
  return { exePath, workerPath };
}

describe("Qoder adapter", () => {
  it("discovers Qoder CN desktop via Qoder CN Launcher state.ini", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "qoder-launcher-"));
    const home = join(tmp, "home");
    const localAppData = join(tmp, "localappdata");
    const customInstall = join(tmp, "CustomDrive", "Qoder CN");
    try {
      const { exePath, workerPath } = makeDesktopInstall(customInstall, "cn");
      const launcherDir = join(localAppData, "Qoder CN", "Qoder CN Launcher");
      mkdirSync(launcherDir, { recursive: true });
      writeFileSync(
        join(launcherDir, "state.ini"),
        `[launcher]\nschemaVersion=3\nstatus=healthy\ninstallDir=${customInstall}\nappExecutable=Qoder CN.exe\ntargetVersion=0.4.11\n`,
      );

      const launch = await resolveQoderLaunch({
        homeDir: home,
        localAppData,
        findInstalled: () => null,
        which: async () => null,
      });
      expect(launch).toEqual({
        binary: exePath,
        prefixArgs: [workerPath],
        electronRunAsNode: true,
      });

      const family = createProviderFamilies({
        homeDir: home,
        localAppData,
        findInstalled: () => null,
        which: async () => null,
      }).find((item) => item.id === "qoder");
      expect(BUILTIN_AGENT_IDS).toContain("qoder");
      expect(family).toBeDefined();
      expect(await family!.entries[0]!.provider.detect()).toMatchObject({
        installed: true,
        binaryPath: exePath,
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("prefers standalone qoderclicn when present on PATH", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "qoder-cli-"));
    try {
      const launch = await resolveQoderLaunch({
        homeDir: tmp,
        localAppData: join(tmp, "local"),
        which: async (cmd) => (cmd === "qoderclicn" ? "C:\\bin\\qoderclicn.exe" : null),
      });
      expect(launch).toEqual({
        binary: "C:\\bin\\qoderclicn.exe",
        prefixArgs: [],
        electronRunAsNode: false,
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("streams deltas, enforces read-only tools, injects superagent MCP, and skips --verbose", async () => {
    const seen: Array<{ args: readonly string[]; stdin: string; env?: NodeJS.ProcessEnv | undefined }> = [];
    const lines = [
      { type: "system", subtype: "init", session_id: "qs_1" },
      { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "第一部分" } } },
      { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "，第二部分" } } },
      { type: "result", subtype: "success", result: "第一部分，第二部分", session_id: "qs_1", is_error: false },
    ].map((line) => JSON.stringify(line)).join("\n") + "\n";

    const outputs: string[] = [];
    const provider = new QoderProvider({
      detect: async () => ({ installed: true, binaryPath: "qoderclicn" }),
      run: async (args, stdin, onStdout, env) => {
        seen.push({ args, stdin, env });
        onStdout?.(lines);
        return { code: 0, signal: null, stdout: lines, stderr: "", durationMs: 1, timedOut: false, aborted: false, overflowed: false };
      },
    });

    const result = await provider.delegate({
      ...baseRequest,
      mode: "read-only",
      model: "auto",
      resumeSessionId: "qs_prev",
      superagentMcp: { name: "supercoder", url: "http://127.0.0.1:9999/mcp", bearerToken: "tok" },
      onEvent: (event) => {
        if (event.type === "output") outputs.push(event.text);
      },
    });

    expect(result).toMatchObject({ status: "ok", answer: "第一部分，第二部分", sessionId: "qs_1" });
    expect(outputs).toEqual(["第一部分", "，第二部分"]);
    expect(seen[0]?.stdin).toBe("inspect repository");
    expect(seen[0]?.args).not.toContain("--verbose");
    expect(seen[0]?.args).toContain("dont_ask");
    expect(seen[0]?.args).toContain("Read,Glob,Grep,WebFetch,WebSearch");
    expect(seen[0]?.args).toContain("--resume");
    expect(seen[0]?.args).toContain("qs_prev");
    expect(seen[0]?.args).toContain("--mcp-config");
    expect(seen[0]?.args).toContain("mcp__supercoder__*");
  });

  it("maps Not logged in errors to auth diagnostics with login guidance", async () => {
    const out = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: true,
      result: "Not logged in · Please run /login",
      session_id: "qs_auth",
    });
    const provider = new QoderProvider({
      detect: async () => ({ installed: true, binaryPath: "qoderclicn" }),
      run: async () => ({
        code: 1,
        signal: null,
        stdout: out,
        stderr: "",
        durationMs: 1,
        timedOut: false,
        aborted: false,
        overflowed: false,
      }),
    });
    const result = await provider.delegate(baseRequest);
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.diagnostic.category).toBe("auth");
      expect(result.diagnostic.detail).toContain("qoderclicn login");
    }
  });

  it("parses JSON/text model lists and falls back cleanly when unauthenticated", async () => {
    expect(parseQoderModelList('{"models":[{"id":"q3-coder","displayName":"Q3 Coder"}]}')).toEqual([
      { id: "q3-coder", label: "Q3 Coder", provider: "Qoder" },
    ]);
    expect(parseQoderModelList("MODEL\nAuto\nFast\nQwen4-Max\n")).toEqual([
      { id: "Auto", label: "Auto", provider: "Qoder" },
      { id: "Fast", label: "Fast", provider: "Qoder" },
      { id: "Qwen4-Max", label: "Qwen4-Max", provider: "Qoder" },
    ]);
    const provider = new QoderProvider({
      run: async () => ({
        code: 1,
        signal: null,
        stdout: "",
        stderr: "Not logged in",
        durationMs: 1,
        timedOut: false,
        aborted: false,
        overflowed: false,
      }),
    });
    expect(await provider.listModels(process.cwd())).toEqual([
      { id: "auto", label: "Auto", provider: "Qoder" },
    ]);
  });
});
