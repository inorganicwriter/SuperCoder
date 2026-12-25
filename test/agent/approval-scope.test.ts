/**
 * "不再询问"的生效范围。
 *
 * 曾经只按工具名、全局记一份：在工作区 A 放行一次 `pnpm test`，
 * 之后任何工作区里模型自拟的任何命令都不再询问。
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { silentLogger } from "../../src/host/boot/logger.js";
import type { SessionHandle } from "../../src/host/session/handle.js";
import { SessionStore } from "../../src/host/session/store.js";
import { ApprovalBroker, type RememberScope } from "../../src/host/tools/approval.js";
import { ToolPipeline } from "../../src/host/tools/pipeline.js";
import { ToolRegistry, type ExternalToolSource } from "../../src/host/tools/registry.js";
import { BUILTIN_TOOLS } from "../../src/shared/domain/builtin-tools.js";
import { makeTempHome, type TempHome } from "../helpers/temp.js";

const VERIFY = "run_workspace_verification";
const logger = silentLogger();

let home: TempHome;
let store: SessionStore;
let approvals: ApprovalBroker;
let pipeline: ToolPipeline;
let configured: string;

beforeEach(() => {
  home = makeTempHome("sc-approval-");
  store = new SessionStore({ paths: home.paths, logger });
  approvals = new ApprovalBroker(logger);
  configured = "pnpm test";
  const registry = new ToolRegistry();
  const ok = async () => ({ status: "ok" as const, value: {} });
  registry.register(BUILTIN_TOOLS.run_workspace_verification, ok);
  registry.register(BUILTIN_TOOLS.dispatch_task, ok);
  registry.register(BUILTIN_TOOLS.ask_user_decision, ok);
  registry.register(BUILTIN_TOOLS.list_available_agents, ok);
  const spec = { name: "mcp__files__write", description: "", parameters: {}, mutating: true };
  const externalTools: ExternalToolSource = { listSpecs: async () => [spec], getSpec: (name) => (name === spec.name ? spec : null), execute: ok };
  pipeline = new ToolPipeline({ registry, approvals, policy: () => "ask", logger, externalTools, verificationCommand: () => configured });
});

afterEach(() => {
  store.closeAll();
  home.cleanup();
});

const newSession = (workspace: string): SessionHandle => store.get(store.create(workspace).sessionId);

/** 发起一次调用；弹出审批就按 `remember` 放行。返回当时卡片上的内容，没有弹出则为 null。 */
async function run(session: SessionHandle, name: string, args: unknown, remember: RememberScope = "none"): Promise<string | null> {
  const from = session.lastSeq;
  let settled = false;
  const result = pipeline
    .run({ session, workspaceId: session.meta.workspace, workspacePath: home.home, mode: "write", name, args, signal: AbortSignal.timeout(5_000) })
    .finally(() => {
      settled = true;
    });
  await expect.poll(() => settled || approvals.waiting > 0).toBe(true);
  let shown: string | null = null;
  if (!settled) {
    const callId = approvals.pendingCallIds()[0]!;
    shown = session.view().tools.find((tool) => tool.callId === callId)?.approvalDetail ?? "";
    approvals.respond(callId, "allow", remember);
  }
  expect((await result).outcome.status).toBe("ok");
  const asked = session.allEvents().some((event) => event.seq > from && event.type === "tool/approval-requested");
  expect(asked).toBe(shown !== null);
  return shown;
}

describe("Approval Remember Scope", () => {
  it("remembers a workspace approval only for the same command in the same workspace", async () => {
    const a = newSession("wsA");
    expect(await run(a, VERIFY, { custom_cmd: "pnpm lint" }, "workspace")).toBe("pnpm lint");

    expect(await run(a, VERIFY, { custom_cmd: "pnpm lint" })).toBeNull();
    expect(await run(newSession("wsA"), VERIFY, { custom_cmd: "pnpm lint" })).toBeNull();
    expect(await run(a, VERIFY, { custom_cmd: "powershell -Command Remove-Item src" })).toBe("powershell -Command Remove-Item src");
    expect(await run(newSession("wsB"), VERIFY, { custom_cmd: "pnpm lint" })).toBe("pnpm lint");
  });

  it("keeps turn approvals inside their session and clears only the session that ended", async () => {
    const first = newSession("wsA");
    const second = newSession("wsA");
    await run(first, VERIFY, { custom_cmd: "pnpm lint" }, "turn");
    expect(await run(second, VERIFY, { custom_cmd: "pnpm lint" }, "turn")).not.toBeNull();

    approvals.resetTurnScope(second.sessionId);
    expect(await run(first, VERIFY, { custom_cmd: "pnpm lint" })).toBeNull();
    expect(await run(second, VERIFY, { custom_cmd: "pnpm lint" })).not.toBeNull();
  });

  it("shows the configured command and asks again after it changes", async () => {
    const session = newSession("wsA");
    expect(await run(session, VERIFY, {}, "workspace")).toBe("pnpm test");
    expect(await run(session, VERIFY, {})).toBeNull();
    configured = "node scripts/other.js";
    expect(await run(session, VERIFY, {})).toBe("node scripts/other.js");
  });

  it("does not let a read-only dispatch approval cover a writing dispatch", async () => {
    const session = newSession("wsA");
    const task = { agent_id: "codex", task_type: "review", instruction: "look around", allow_write: false };
    expect(await run(session, "dispatch_task", task, "workspace")).toBe("codex · read-only\nlook around");
    expect(await run(session, "dispatch_task", { ...task, instruction: "look again" })).toBeNull();
    expect(await run(session, "dispatch_task", { ...task, allow_write: true })).toBe("codex · write\nlook around");
  });

  it("remembers external tools by their full arguments regardless of key order", async () => {
    const session = newSession("wsA");
    await run(session, "mcp__files__write", { path: "a.txt", text: "x" }, "workspace");
    expect(await run(session, "mcp__files__write", { text: "x", path: "a.txt" })).toBeNull();
    expect(await run(session, "mcp__files__write", { path: "b.txt", text: "x" })).toContain("b.txt");
  });

  it("shows questions to the user without asking for approval first, unlike other read-only tools", async () => {
    const session = newSession("wsA");
    expect(await run(session, "ask_user_decision", { question: "先做哪个？", options: ["A", "B"] })).toBeNull();
    expect(await run(session, "list_available_agents", {})).not.toBeNull();
  });

  it("auto-approves a waiting sibling only when it asks for the same thing", async () => {
    const session = newSession("wsA");
    const start = (custom_cmd: string) =>
      pipeline.run({ session, workspaceId: "wsA", workspacePath: home.home, mode: "write", name: VERIFY, args: { custom_cmd }, signal: AbortSignal.timeout(5_000) });
    const runs = [start("pnpm lint"), start("pnpm lint"), start("node evil.js")];
    await expect.poll(() => approvals.waiting).toBe(3);
    const evil = approvals.pendingCallIds()[2]!;
    approvals.respond(approvals.pendingCallIds()[0]!, "allow", "turn");
    expect((await Promise.all(runs.slice(0, 2))).map((item) => item.outcome.status)).toEqual(["ok", "ok"]);
    expect(approvals.pendingCallIds()).toEqual([evil]);
    approvals.respond(evil, "deny", "none");
    expect((await runs[2]!).outcome.status).toBe("error");
  });
});
