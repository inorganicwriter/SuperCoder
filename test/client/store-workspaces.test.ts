/** 侧栏按工作区分组：跨工作区打开会话、开始新对话、连续切换时不串。 */

import { describe, expect, it } from "vitest";
import { ClientStore, type ClientTransport } from "../../src/client/object/store.js";
import type { MethodName, MethodParams, MethodResult } from "../../src/shared/protocol/methods.js";

const WORKSPACES = ["ws1", "ws2", "ws3"].map((id) => ({ id, path: `D:/${id}`, name: id, nativeSessions: {} }));

class GroupedTransport implements ClientTransport {
  sessions = [
    { sessionId: "a1", workspace: "ws1" },
    { sessionId: "b1", workspace: "ws2" },
    { sessionId: "b2", workspace: "ws2" },
    { sessionId: "c1", workspace: "ws3" },
  ];
  readonly currentStatus = "open" as const;
  subscribedSession: string | null = null;
  readonly created: Array<{ workspaceId: string; title?: string }> = [];
  /** 指定工作区的 activate 会等到放行，用来制造"后点的先完成"。 */
  readonly gates = new Map<string, Promise<void>>();

  connect(): void {}
  close(): void {}
  subscribe(sessionId: string): void {
    this.subscribedSession = sessionId;
  }
  unsubscribe(): void {
    this.subscribedSession = null;
  }

  async rpc<M extends MethodName>(method: M, params: MethodParams<M>): Promise<MethodResult<M>> {
    const reply = (value: unknown): MethodResult<M> => value as MethodResult<M>;
    if (method === "workspace.list") return reply({ activeId: "ws1", items: WORKSPACES });
    if (method === "workspace.activate") await this.gates.get((params as { id: string }).id);
    if (method === "session.list") return reply(this.sessions.map((session) => ({ ...session, title: session.sessionId })));
    if (method === "session.create") {
      const input = params as { workspaceId: string; title?: string };
      this.created.push(input);
      this.sessions = [{ sessionId: "new", workspace: input.workspaceId }, ...this.sessions];
      return reply({ sessionId: "new" });
    }
    if (method === "message.send") return reply({ turnId: "t1" });
    return reply(method.endsWith(".list") ? [] : {});
  }
}

async function openStore(): Promise<{ store: ClientStore; transport: GroupedTransport }> {
  const transport = new GroupedTransport();
  const store = new ClientStore({ transport, locale: "zh-CN" });
  await store.refreshAll();
  return { store, transport };
}

describe("sessions grouped by workspace", () => {
  it("lists every workspace while the active list stays scoped", async () => {
    const { store } = await openStore();
    expect(store.snapshot().allSessions).toHaveLength(4);
    expect(store.snapshot().sessions.map((session) => session.sessionId)).toEqual(["a1"]);
    expect(store.snapshot().activeSessionId).toBe("a1");
  });

  it("opens the clicked session in another workspace, not its first one", async () => {
    const { store, transport } = await openStore();
    await store.openSession("ws2", "b2");
    expect(store.snapshot()).toMatchObject({ activeWorkspaceId: "ws2", activeSessionId: "b2" });
    expect(transport.subscribedSession).toBe("b2");
  });

  it("lets the later click win when an earlier switch finishes last", async () => {
    const { store, transport } = await openStore();
    let release = (): void => {};
    transport.gates.set("ws2", new Promise<void>((resolve) => (release = resolve)));
    const slow = store.openSession("ws2", "b2");
    await store.openSession("ws3", "c1");
    release();
    await slow;
    expect(store.snapshot()).toMatchObject({ activeWorkspaceId: "ws3", activeSessionId: "c1" });
    expect(transport.subscribedSession).toBe("c1");
  });

  it("creates the session only when the first message is sent, titled after it", async () => {
    const { store, transport } = await openStore();
    await store.startDraft("ws2");
    expect(store.snapshot()).toMatchObject({ activeWorkspaceId: "ws2", activeSessionId: null });
    expect(transport.subscribedSession).toBeNull();
    // 刷新（例如重连）不会把用户从空白页拉回旧会话。
    await store.refreshAll();
    expect(store.snapshot().activeSessionId).toBeNull();
    expect(transport.created).toEqual([]);

    expect(await store.send("修复登录\n细节若干")).toBe(true);
    expect(transport.created).toEqual([{ workspaceId: "ws2", title: "修复登录" }]);
    expect(store.snapshot().activeSessionId).toBe("new");
  });
});
