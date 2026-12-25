/** 首次引导：什么时候出现、谁算能用；启动时 Agent 探测慢，不能误报也不能拖住别的数据。 */

import { describe, expect, it } from "vitest";
import { leadStatus, needsSetup } from "../../src/client/object/lead.js";
import { ClientStore, type ClientState, type ClientTransport } from "../../src/client/object/store.js";
import type { MethodName, MethodParams, MethodResult } from "../../src/shared/protocol/methods.js";

const agent = (id: string, extra: object = {}): unknown => ({ id, label: id, installed: true, level: 2, ...extra });
const model = (extra: object = {}): unknown => ({ id: "m1", label: "M", kind: "deepseek", default: true, hasKey: true, ...extra });
const make = (extra: object = {}): ClientState =>
  ({
    loaded: true,
    agentsLoaded: true,
    workspaces: [{ id: "ws1" }],
    activeWorkspaceId: "ws1",
    allSessions: [],
    superagent: { kind: "model" },
    agents: [],
    models: [model()],
    ...extra,
  }) as unknown as ClientState;

describe("who can lead", () => {
  it("explains what is missing for a model", () => {
    expect(leadStatus(make())).toBe("ready");
    expect(leadStatus(make({ models: [] }))).toBe("noModel");
    expect(leadStatus(make({ models: [model({ hasKey: false })] }))).toBe("noKey");
  });

  it("does not call an agent unavailable while agents are still being detected", () => {
    const superagent = { kind: "agent", agentId: "codex" };
    expect(leadStatus(make({ superagent, agentsLoaded: false }))).toBe("checking");
    expect(leadStatus(make({ superagent }))).toBe("agentUnavailable");
    expect(leadStatus(make({ superagent, agents: [agent("codex")] }))).toBe("ready");
    expect(leadStatus(make({ superagent, agents: [agent("codex", { level: 4 })] }))).toBe("agentUnavailable");
  });
});

describe("when the first-run page shows", () => {
  it("waits for data, then shows until there is a folder and a working lead", () => {
    expect(needsSetup(make({ loaded: false, workspaces: [], activeWorkspaceId: "" }))).toBe(false);
    expect(needsSetup(make({ workspaces: [], activeWorkspaceId: "" }))).toBe(true);
    expect(needsSetup(make({ models: [] }))).toBe(true);
    expect(needsSetup(make())).toBe(false);
  });

  it("never covers existing conversations just because the lead stopped working", () => {
    expect(needsSetup(make({ models: [], allSessions: [{ sessionId: "a" }] }))).toBe(false);
    expect(needsSetup(make({ superagent: { kind: "agent", agentId: "codex" }, agentsLoaded: false }))).toBe(false);
  });
});

class StartupTransport implements ClientTransport {
  readonly currentStatus = "open" as const;
  readonly subscribedSession = null;
  items: Array<{ id: string; path: string; name: string; nativeSessions: object }> = [];
  /** 按请求顺序排队，由测试决定哪个先回来。 */
  readonly detections: Array<{ workspaceId: string | undefined; resolve: (value: unknown) => void; reject: (error: Error) => void }> = [];

  connect(): void {}
  close(): void {}
  subscribe(): void {}
  unsubscribe(): void {}

  async rpc<M extends MethodName>(method: M, params: MethodParams<M>): Promise<MethodResult<M>> {
    const reply = (value: unknown): MethodResult<M> => value as MethodResult<M>;
    if (method === "agent.list") {
      const workspaceId = (params as { workspaceId?: string }).workspaceId;
      return reply(await new Promise((resolve, reject) => this.detections.push({ workspaceId, resolve, reject })));
    }
    if (method === "workspace.list") return reply({ activeId: this.items[0]?.id ?? "", items: this.items });
    if (method === "workspace.add") throw new Error("没有找到这个文件夹：D:/nope");
    if (method === "superagent.get") return reply({ kind: "model" });
    return reply(method.endsWith(".list") ? [] : {});
  }
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("startup", () => {
  it("is usable before agent detection finishes", async () => {
    const transport = new StartupTransport();
    const store = new ClientStore({ transport, locale: "zh-CN" });
    const refreshing = store.refreshAll();
    await settle();
    expect(store.snapshot()).toMatchObject({ loaded: true, agentsLoaded: false });
    expect(needsSetup(store.snapshot())).toBe(true);
    transport.detections[0]?.resolve([agent("codex")]);
    await refreshing;
    expect(store.snapshot().agentsLoaded).toBe(true);
    expect(store.snapshot().agents.map((item) => item.id)).toEqual(["codex"]);
  });

  it("stops looking and says why when detection fails", async () => {
    const transport = new StartupTransport();
    const store = new ClientStore({ transport, locale: "zh-CN" });
    const refreshing = store.refreshAll();
    await settle();
    transport.detections[0]?.reject(new Error("detect failed"));
    await refreshing;
    expect(store.snapshot()).toMatchObject({ loaded: true, agentsLoaded: true, error: "detect failed" });
  });

  it("ignores a slow detection that belongs to the workspace just left", async () => {
    const transport = new StartupTransport();
    transport.items = ["ws1", "ws2"].map((id) => ({ id, path: `D:/${id}`, name: id, nativeSessions: {} }));
    const store = new ClientStore({ transport, locale: "zh-CN" });
    const refreshing = store.refreshAll();
    await settle();
    const switching = store.selectWorkspace("ws2");
    await settle();
    transport.detections.find((item) => item.workspaceId === "ws2")?.resolve([agent("for-ws2")]);
    await switching;
    transport.detections.find((item) => item.workspaceId === "ws1")?.resolve([agent("for-ws1")]);
    await refreshing;
    expect(store.snapshot().agents.map((item) => item.id)).toEqual(["for-ws2"]);
  });

  it("reports a folder that could not be added", async () => {
    const store = new ClientStore({ transport: new StartupTransport(), locale: "zh-CN" });
    expect(await store.addWorkspace("D:/nope")).toBe(false);
    expect(store.snapshot().error).toBe("没有找到这个文件夹：D:/nope");
  });
});
