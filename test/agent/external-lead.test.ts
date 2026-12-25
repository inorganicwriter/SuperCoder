/** 外部 Agent 主导时：没能正常结束也要留下已输出的内容；同一工作区一次只让一个对话修改。 */

import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SettingsStore } from "../../src/host/boot/config.js";
import { silentLogger } from "../../src/host/boot/logger.js";
import { SecretStore, createTestBackend } from "../../src/host/boot/secrets.js";
import { ExternalTurnRunner } from "../../src/host/agent/external-turn.js";
import { AgentHub } from "../../src/host/agent/hub.js";
import { QuestionBroker } from "../../src/host/agent/questions.js";
import { SuperagentMcpBridge } from "../../src/host/agent/superagent-mcp.js";
import { SuperagentPreferences } from "../../src/host/agent/superagent-preferences.js";
import { AgentNetworkProxy } from "../../src/host/delegation/network-proxy.js";
import { AgentSandboxPreferences } from "../../src/host/delegation/sandbox-preferences.js";
import { ModelCatalog } from "../../src/host/models/catalog.js";
import { SessionStore } from "../../src/host/session/store.js";
import { ApprovalBroker } from "../../src/host/tools/approval.js";
import { ToolPipeline } from "../../src/host/tools/pipeline.js";
import { ToolRegistry } from "../../src/host/tools/registry.js";
import { WorkspaceLocks } from "../../src/host/workspace/locks.js";
import type { DelegationRequest, DelegationResult } from "../../src/shared/domain/delegation.js";
import { makeTempHome } from "../helpers/temp.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function setup(delegate: (request: DelegationRequest) => Promise<DelegationResult>) {
  const temp = makeTempHome();
  const logger = silentLogger();
  const sessions = new SessionStore({ paths: temp.paths, logger });
  const secrets = new SecretStore(temp.paths.secretsFile, createTestBackend());
  const registry = new ToolRegistry();
  const approvals = new ApprovalBroker(logger);
  const tools = new ToolPipeline({ registry, approvals, policy: () => "never", logger });
  const superagentPrefs = new SuperagentPreferences(temp.home);
  superagentPrefs.set({ kind: "agent", agentId: "stub" });
  const superagentMcp = new SuperagentMcpBridge({ registry, pipeline: tools, logger });
  const networkProxy = new AgentNetworkProxy();
  const locks = new WorkspaceLocks();
  const common = { registry, approvals, logger, language: () => "zh-CN" as const };
  const externalRunner = new ExternalTurnRunner({
    ...common,
    select: { resolveCandidates: async () => [{ level: 1, provider: { id: "stub", delegate } }] } as never,
    sandboxes: new AgentSandboxPreferences({ file: join(temp.home, "sandboxes.json"), secrets, sandboxesDir: temp.paths.sandboxesDir }),
    networkProxy,
    superagentPrefs,
    superagentMcp,
    workspacePath: () => "",
  });
  const hub = new AgentHub({
    ...common,
    models: new ModelCatalog({ settings: new SettingsStore(temp.paths), secrets }),
    tools,
    questions: new QuestionBroker(logger),
    workspacePathOf: () => "",
    superagent: () => superagentPrefs.get(),
    externalRunner,
    locks,
  });
  cleanups.push(() => temp.cleanup(), () => sessions.closeAll(), () => networkProxy.close(), () => superagentMcp.close());
  return { hub, locks, open: (title: string, workspace = "ws1") => sessions.get(sessions.create(workspace, title).sessionId) };
}

const aborted = (signal: AbortSignal): Promise<void> => new Promise((done) => (signal.aborted ? done() : signal.addEventListener("abort", () => done())));

describe("an external lead that does not finish", () => {
  const run = async (finish: (request: DelegationRequest) => Promise<DelegationResult>, interrupt = false): Promise<{ status: string; texts: string[] }> => {
    let started = (): void => undefined;
    const running = new Promise<void>((done) => (started = done));
    const { hub, open } = setup(async (request) => {
      request.onEvent({ type: "output", text: "已经改了 a.ts，" });
      request.onEvent({ type: "output", text: "正在改 b.ts" });
      started();
      return finish(request);
    });
    const session = open("改代码");
    const { turnId } = hub.send({ session, text: "改", attachments: [] });
    const done = hub.waitTurn(turnId);
    await running;
    if (interrupt) hub.interrupt(session, turnId);
    return { status: await done, texts: session.view().messages.filter((message) => message.role === "assistant").map((message) => message.text) };
  };

  it("keeps what it had said when the user interrupts", async () => {
    const result = await run(async ({ signal }) => {
      await aborted(signal);
      return { status: "aborted", durationMs: 1 };
    }, true);
    expect(result).toEqual({ status: "interrupted", texts: ["已经改了 a.ts，正在改 b.ts"] });
  });

  it("keeps it in front of the reason when the agent fails, crashes or loses contact", async () => {
    const failed = await run(async () => ({ status: "failed", durationMs: 1, diagnostic: { stage: "turn", category: "unknown", detail: "进程退出" } }));
    expect(failed.texts).toHaveLength(1);
    expect(failed.texts[0]).toMatch(/^已经改了 a\.ts，正在改 b\.ts\n\n外部 Superagent 执行失败：.*进程退出/);
    const crashed = await run(async () => Promise.reject(new Error("管道断开")));
    expect(crashed.texts[0]).toMatch(/^已经改了 a\.ts，正在改 b\.ts\n\n回合异常中止：管道断开/);
    const lost = await run(async () => ({ status: "unknown", observed: "没有收到结果", since: "2026-01-01T00:00:00.000Z" }));
    expect(lost.texts).toEqual(["已经改了 a.ts，正在改 b.ts\n\n没有收到结果"]);
  });

  it("does not repeat a reply that finished normally", async () => {
    expect((await run(async () => ({ status: "ok", answer: "都改好了", durationMs: 1 }))).texts).toEqual(["都改好了"]);
  });
});

describe("two chats in one workspace", () => {
  it("refuses the second until the first is done, without recording its message", async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((done) => (release = done));
    const { hub, locks, open } = setup(async () => {
      await gate;
      return { status: "ok", answer: "好", durationMs: 1 };
    });
    const first = open("登录页");
    const second = open("文案");
    const running = hub.send({ session: first, text: "改", attachments: [] });
    expect(() => hub.send({ session: second, text: "也改", attachments: [] })).toThrow(/登录页/);
    expect(second.isBusy).toBe(false);
    expect(second.allEvents()).toHaveLength(0);
    // 别的工作区不受影响。
    const elsewhere = hub.send({ session: open("别处", "ws2"), text: "改", attachments: [] });

    const finished = [hub.waitTurn(running.turnId), hub.waitTurn(elsewhere.turnId)];
    release();
    expect(await Promise.all(finished)).toEqual(["completed", "completed"]);
    const next = hub.send({ session: second, text: "也改", attachments: [] });
    expect(await hub.waitTurn(next.turnId)).toBe("completed");
    expect(locks.acquire("ws1", "after", "any").ok).toBe(true);
  });
});
