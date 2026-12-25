/**
 * MCP 服务器注册表。遵循架构设计规范（mcp.*）、。
 *
 * 配置存在 settings.json（同一份 `fields` 守卫）；连接是运行时状态，不落盘。
 * 连接失败不抛出到界面崩掉：写进 `lastError`，用户看得见、可以重试。
 */

import type { McpServer, McpServerInput, McpToolSummary } from "../../shared/domain/mcp.js";
import { isSensitiveEnvKey } from "../../shared/domain/sandbox.js";
import type { Logger } from "../boot/logger.js";
import { fail, messageOf } from "../boot/failure.js";
import type { Settings, SettingsStore } from "../boot/config.js";
import type { SecretStore } from "../boot/secrets.js";
import type { AgentNetworkProxy } from "../delegation/network-proxy.js";
import { connectMcp, type McpConnection, type McpToolInfo } from "./client.js";
import { buildAuthorizationUrl } from "./oauth.js";

function mcpSecretKey(serverId: string, envKey: string): string {
  return `mcp-env:${serverId}:${envKey}`;
}

function mcpTokenKey(serverId: string): string {
  return `mcp-token:${serverId}`;
}

function originOf(raw: string): string | null {
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

interface ConnState {
  readonly connection: McpConnection | null;
  readonly connected: boolean | null;
  readonly lastError: string | null;
  readonly tools: readonly McpToolSummary[] | null;
}

const IDLE: ConnState = { connection: null, connected: null, lastError: null, tools: null };

const summarize = (tools: readonly McpToolInfo[]): McpToolSummary[] =>
  tools.map((tool) => ({ name: tool.name, description: tool.description }));

export interface McpRegistryDeps {
  readonly settings: SettingsStore;
  readonly secrets: SecretStore;
  readonly logger: Logger;
  readonly fetchImpl?: typeof fetch;
  readonly networkProxy?: AgentNetworkProxy;
}

export class McpRegistry {
  private settings: Settings;
  private readonly states = new Map<string, ConnState>();
  private readonly connecting = new Map<string, Promise<void>>();

  constructor(private readonly deps: McpRegistryDeps) {
    const loaded = deps.settings.load();
    this.settings = loaded.ok ? loaded.value : {
      language: "zh-CN",
      defaultModel: null,
      approvalPolicy: "ask",
      verificationCommand: "git status --porcelain",
      mcpServers: [],
      models: [],
    };
    for (const server of this.settings.mcpServers) {
      this.states.set(server.id, IDLE);
    }
  }

  list(): McpServer[] {
    return this.settings.mcpServers.map((server) => {
      const state = this.states.get(server.id);
      return {
        ...server,
        connected: state?.connected ?? null,
        lastError: state?.lastError ?? null,
        connecting: this.connecting.has(server.id),
        tools: state?.tools === undefined || state.tools === null ? null : [...state.tools],
      };
    });
  }

  add(input: McpServerInput, token?: string): void {
    if (this.settings.mcpServers.some((server) => server.id === input.id)) {
      throw new Error(`MCP 服务器 id 重复：${input.id}`);
    }
    this.store(input, undefined, token);
  }

  /** 按 id 替换配置并断开旧连接；不自动重连，由调用方决定。 */
  async update(input: McpServerInput, token?: string | null): Promise<void> {
    const existing = this.settings.mcpServers.find((server) => server.id === input.id);
    if (existing === undefined) fail("not_found", `没有这个 MCP 服务器：${input.id}`);
    const previous = this.states.get(input.id)?.connection ?? null;
    this.store(input, existing, token);
    if (previous !== null) await previous.close().catch(() => undefined);
  }

  /**
   * 写入一份配置：敏感的环境变量与令牌进 secrets.bin，其余进 settings.json。
   * 任何一步失败都把动过的密钥恢复原样。
   */
  private store(input: McpServerInput, existing: McpServerInput | undefined, token: string | null | undefined): void {
    const touched = new Map<string, string | null>();
    const writeSecret = (key: string, value: string): void => {
      const before = this.deps.secrets.get(key);
      const saved = this.deps.secrets.set(key, value);
      if (!saved.ok) throw new Error(saved.error);
      if (!touched.has(key)) touched.set(key, before);
    };
    const { oauthSecretKey: _ignored, sandbox, ...rest } = input;
    let normalized: McpServerInput;
    try {
      const plainEnv: Record<string, string> = {};
      // 编辑时传回来的 secretEnvKeys 是"继续保留"的那些，只认确实存过的。
      const secretKeys = new Set(
        (sandbox?.secretEnvKeys ?? []).filter(
          (key) => existing === undefined || existing.sandbox?.secretEnvKeys?.includes(key) === true,
        ),
      );
      for (const [key, value] of Object.entries(sandbox?.env ?? {})) {
        if (isSensitiveEnvKey(key)) {
          writeSecret(mcpSecretKey(input.id, key), value);
          secretKeys.add(key);
        } else {
          plainEnv[key] = value;
        }
      }
      const tokenKey = this.resolveToken(input, existing, token, writeSecret);
      normalized = {
        ...rest,
        ...(tokenKey === undefined ? {} : { oauthSecretKey: tokenKey }),
        ...(sandbox === undefined
          ? {}
          : {
              sandbox: {
                networkMode: sandbox.networkMode,
                ...(sandbox.proxyUrl === undefined ? {} : { proxyUrl: sandbox.proxyUrl }),
                ...(Object.keys(plainEnv).length > 0 ? { env: plainEnv } : {}),
                ...(secretKeys.size > 0 ? { secretEnvKeys: [...secretKeys].sort() } : {}),
              },
            }),
      };
      const others = this.settings.mcpServers;
      this.persist({
        ...this.settings,
        mcpServers:
          existing === undefined
            ? [...others, normalized]
            : others.map((server) => (server.id === input.id ? normalized : server)),
      });
    } catch (error) {
      for (const [key, before] of touched) {
        if (before === null) this.deps.secrets.clear(key);
        else this.deps.secrets.set(key, before);
      }
      throw error;
    }
    if (existing !== undefined) this.clearSecrets(existing, normalized);
    this.connecting.delete(input.id);
    this.states.set(input.id, IDLE);
  }

  private resolveToken(
    input: McpServerInput,
    existing: McpServerInput | undefined,
    token: string | null | undefined,
    writeSecret: (key: string, value: string) => void,
  ): string | undefined {
    if (input.transport !== "http" || token === null) return undefined;
    if (token !== undefined && token.trim() !== "") {
      const key = mcpTokenKey(input.id);
      writeSecret(key, token.trim());
      return key;
    }
    // 换了主机就不沿用旧令牌，免得把它发给另一家。
    if (existing?.transport !== "http" || originOf(existing.target) !== originOf(input.target)) return undefined;
    return existing.oauthSecretKey;
  }

  /** 清掉 `before` 用过、`after` 不再用的密钥。手工指定的令牌键名可能与别处共用，不动。 */
  private clearSecrets(before: McpServerInput, after?: McpServerInput): void {
    for (const key of before.sandbox?.secretEnvKeys ?? []) {
      if (after?.sandbox?.secretEnvKeys?.includes(key) !== true) this.deps.secrets.clear(mcpSecretKey(before.id, key));
    }
    if (before.oauthSecretKey === mcpTokenKey(before.id) && after?.oauthSecretKey !== before.oauthSecretKey) {
      this.deps.secrets.clear(before.oauthSecretKey);
    }
  }

  async remove(id: string): Promise<void> {
    const existing = this.settings.mcpServers.find((server) => server.id === id);
    const connection = this.states.get(id)?.connection ?? null;
    this.persist({
      ...this.settings,
      mcpServers: this.settings.mcpServers.filter((server) => server.id !== id),
    });
    this.states.delete(id);
    this.connecting.delete(id);
    if (existing !== undefined) this.clearSecrets(existing);
    if (connection !== null) await connection.close().catch(() => undefined);
  }

  /** 开始连接但不等结果；进度与失败原因都在 `list()` 里。 */
  startConnect(id: string): McpServer {
    const server = this.find(id);
    if (!server.enabled) fail("denied", `${server.label} 已停用，启用后才能连接。`);
    void this.connect(id).catch((error: unknown) => {
      this.deps.logger.warn({ server: id, error: messageOf(error) }, "MCP 连接失败");
    });
    return this.find(id);
  }

  /** 连一个服务器。失败写进 lastError，不抛出；并发对同一 ID 复用在途连接。 */
  async connect(id: string): Promise<McpServer> {
    const inflight = this.connecting.get(id);
    if (inflight !== undefined) {
      await inflight;
      return this.find(id);
    }
    const task = this.doConnect(id);
    this.connecting.set(id, task);
    try {
      await task;
    } finally {
      // 期间改过配置的话，这里可能已经是新一次连接，不能误删。
      if (this.connecting.get(id) === task) this.connecting.delete(id);
    }
    return this.find(id);
  }

  private async doConnect(id: string): Promise<void> {
    const server = this.settings.mcpServers.find((candidate) => candidate.id === id);
    if (server === undefined) fail("not_found", `没有这个 MCP 服务器：${id}`);
    if (!server.enabled) fail("denied", `${server.label} 已停用，启用后才能连接。`);
    // 连接要等一会儿：期间配置被改、被删或整个注册表关闭时，这次的结果作废。
    const stale = (): boolean => !this.settings.mcpServers.includes(server) || !this.states.has(id);
    const token = server.oauthSecretKey === undefined ? null : this.deps.secrets.get(server.oauthSecretKey);
    const secretEnv: Record<string, string> = {};
    for (const key of server.sandbox?.secretEnvKeys ?? []) {
      const value = this.deps.secrets.get(mcpSecretKey(server.id, key));
      if (value !== null) secretEnv[key] = value;
    }
    try {
      const connection = await connectMcp(server, {
        oauthToken: token,
        logger: this.deps.logger,
        ...(Object.keys(secretEnv).length === 0 ? {} : { secretEnv }),
        ...(this.deps.networkProxy === undefined ? {} : { networkProxy: this.deps.networkProxy }),
      });
      const tools = await connection.listTools().then(summarize, () => null);
      if (stale()) {
        await connection.close().catch(() => undefined);
        return;
      }
      const previous = this.states.get(id)?.connection ?? null;
      this.states.set(id, { connection, connected: true, lastError: null, tools });
      if (previous !== null) await previous.close().catch(() => undefined);
    } catch (error) {
      if (stale()) return;
      const previous = this.states.get(id)?.connection ?? null;
      this.states.set(id, { ...IDLE, connected: false, lastError: messageOf(error) });
      if (previous !== null) await previous.close().catch(() => undefined);
    }
  }

  private find(id: string): McpServer {
    const listed = this.list().find((candidate) => candidate.id === id);
    if (listed === undefined) fail("not_found", `没有这个 MCP 服务器：${id}`);
    return listed;
  }

  /** 启动时尽力而为地连上所有启用的服务器。 */
  async connectEnabled(): Promise<void> {
    for (const server of this.settings.mcpServers) {
      if (!server.enabled) continue;
      await this.connect(server.id).catch(() => undefined);
    }
  }

  async authorizationUrl(id: string): Promise<string> {
    const server = this.settings.mcpServers.find((candidate) => candidate.id === id);
    if (server === undefined) throw new Error(`没有这个 MCP 服务器：${id}`);
    if (server.transport !== "http") {
      throw new Error(`${server.label} 是本机 stdio 服务器，不需要 OAuth 授权。`);
    }
    if (server.sandbox?.networkMode === "offline") {
      throw new Error("当前 MCP 服务已配置为离线模式，禁止发起 OAuth 远程授权。");
    }
    const request = await buildAuthorizationUrl(server.target, this.deps.fetchImpl ?? fetch);
    return request.url;
  }

  /** 所有已连接服务器的工具，供模型侧使用。尚未尝试连接的已启用服务会按需懒连接一次。 */
  async tools(): Promise<Array<McpToolInfo & { readonly serverId: string }>> {
    for (const server of this.settings.mcpServers) {
      if (!server.enabled) continue;
      const state = this.states.get(server.id);
      if (state?.connected === null) {
        await this.connect(server.id).catch(() => undefined);
      }
    }
    const all: Array<McpToolInfo & { readonly serverId: string }> = [];
    for (const [id, state] of this.states) {
      if (state.connection === null) continue;
      try {
        const tools = await state.connection.listTools();
        this.states.set(id, { ...state, tools: summarize(tools) });
        for (const tool of tools) all.push({ ...tool, serverId: id });
      } catch (error) {
        this.deps.logger.warn({ server: id, error: messageOf(error) }, "列 MCP 工具失败");
      }
    }
    return all;
  }

  async callTool(serverId: string, name: string, args: Record<string, unknown>): Promise<unknown> {
    const state = this.states.get(serverId);
    if (state?.connection == null) {
      throw new Error(`MCP 服务 ${serverId} 尚未连接。`);
    }
    return state.connection.callTool(name, args);
  }

  async close(): Promise<void> {
    for (const state of this.states.values()) {
      if (state.connection !== null) await state.connection.close().catch(() => undefined);
    }
    this.states.clear();
  }

  private persist(next: Settings): void {
    const saved = this.deps.settings.savePart({ mcpServers: next.mcpServers }, next);
    if (!saved.ok) throw new Error(saved.error.message);
    this.settings = next;
  }
}
