/** 模型档案与 MCP 服务器：编辑、删除、连接，以及密钥跟着谁走。 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { McpServerInput } from "../../src/shared/domain/mcp.js";
import type { ModelProfile } from "../../src/shared/domain/model.js";
import { SettingsStore } from "../../src/host/boot/config.js";
import { silentLogger } from "../../src/host/boot/logger.js";
import { SecretStore, createTestBackend } from "../../src/host/boot/secrets.js";
import { McpRegistry } from "../../src/host/mcp/registry.js";
import { ModelCatalog } from "../../src/host/models/catalog.js";
import { makeTempHome } from "../helpers/temp.js";

const PROFILE: ModelProfile = {
  id: "one", label: "One", kind: "openai-compatible", baseUrl: "https://api.example.test/v1", model: "m", structuredOutput: "none", default: true,
};
const HTTP: McpServerInput = { id: "remote", label: "Remote", transport: "http", target: "https://mcp.example.test/mcp", args: [], enabled: true };

/** 够用的 MCP 服务器：握手、列一个工具；带参数时先等一会儿再握手。 */
const SERVER = `
const delay = Number(process.argv[2] ?? 0);
let buffer = "";
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let at = buffer.indexOf("\\n"); at >= 0; at = buffer.indexOf("\\n")) {
    const message = JSON.parse(buffer.slice(0, at));
    buffer = buffer.slice(at + 1);
    if (message.method === "initialize") setTimeout(() => send(message.id, { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "t", version: "1" } }), delay);
    if (message.method === "tools/list") send(message.id, { tools: [{ name: "read_note", description: "Read", inputSchema: { type: "object" } }] });
  }
});
`;

let temp: ReturnType<typeof makeTempHome>;
let settings: SettingsStore;
let secrets: SecretStore;
let registry: McpRegistry;
let requests: Array<{ url: string; headers: Record<string, string> }>;
let respond: () => Response;
let catalog: ModelCatalog;

beforeEach(() => {
  temp = makeTempHome();
  settings = new SettingsStore(temp.paths);
  secrets = new SecretStore(temp.paths.secretsFile, createTestBackend());
  requests = [];
  respond = () => Response.json({ data: [{ id: "b" }, { id: "a" }, { id: "b" }] });
  registry = new McpRegistry({ settings, secrets, logger: silentLogger() });
  catalog = new ModelCatalog({
    settings,
    secrets,
    fetchImpl: (async (url: string, init: { headers: Record<string, string> }) => {
      requests.push({ url, headers: init.headers });
      return respond();
    }) as unknown as typeof fetch,
  });
});

afterEach(async () => {
  await registry.close();
  temp.cleanup();
});

describe("shared settings file", () => {
  it("keeps models and MCP servers saved by the other side in the same run", () => {
    catalog.upsert(PROFILE);
    registry.add(HTTP);
    catalog.upsert({ ...PROFILE, id: "two", default: false });
    const loaded = settings.load();
    expect(loaded.ok && loaded.value.models.map((item) => item.id)).toEqual(["one", "two"]);
    expect(loaded.ok && loaded.value.mcpServers.map((item) => item.id)).toEqual(["remote"]);
  });
});

describe("model profiles", () => {
  it("deletes the key with the profile, unless another profile shares it", () => {
    catalog.upsert({ ...PROFILE, secretKey: "shared" });
    catalog.upsert({ ...PROFILE, id: "two", secretKey: "shared" });
    secrets.set("shared", "k");
    catalog.remove("two");
    expect(secrets.has("shared")).toBe(true);
    catalog.remove("one");
    expect(secrets.has("shared")).toBe(false);
  });

  it("lists available models and only sends the saved key to its own host", async () => {
    catalog.upsert(PROFILE);
    secrets.set("model:one", "saved-key");
    const same = await catalog.available({ baseUrl: "https://api.example.test/v1/", kind: "openai-compatible", id: "one" });
    expect(same).toEqual({ ok: true, models: ["a", "b"], message: "" });
    expect(requests[0]).toMatchObject({ url: "https://api.example.test/v1/models", headers: { authorization: "Bearer saved-key" } });
    await catalog.available({ baseUrl: "https://elsewhere.test/v1", kind: "openai-compatible", id: "one" });
    expect(requests[1]?.headers["authorization"]).toBeUndefined();
  });

  it("explains a rejected key and an unusable address", async () => {
    respond = () => new Response("", { status: 401 });
    expect((await catalog.available({ baseUrl: "https://api.example.test", kind: "openai-compatible", key: "x" })).message).toContain("401");
    expect((await catalog.available({ baseUrl: "not a url", kind: "openai-compatible" })).ok).toBe(false);
    expect((await catalog.available({ baseUrl: "file:///etc", kind: "openai-compatible" })).ok).toBe(false);
    expect(requests).toHaveLength(1);
  });
});

describe("MCP servers", () => {
  it("keeps, replaces and drops saved secrets when a server is edited", async () => {
    const stdio: McpServerInput = { id: "fs", label: "FS", transport: "stdio", target: "node", args: [], enabled: true };
    registry.add({ ...stdio, sandbox: { networkMode: "inherit", env: { API_TOKEN: "one", OTHER_SECRET: "two" } } });
    await registry.update({ ...stdio, label: "Files", sandbox: { networkMode: "inherit", secretEnvKeys: ["API_TOKEN", "NEVER_SAVED_KEY"] } });
    expect(registry.list()[0]).toMatchObject({ label: "Files", sandbox: { secretEnvKeys: ["API_TOKEN"] } });
    expect(secrets.get("mcp-env:fs:API_TOKEN")).toBe("one");
    expect(secrets.has("mcp-env:fs:OTHER_SECRET")).toBe(false);
  });

  it("keeps the token on the same host and forgets it on another", async () => {
    registry.add(HTTP, "tok");
    await registry.update({ ...HTTP, target: "https://mcp.example.test/v2" });
    expect(secrets.get("mcp-token:remote")).toBe("tok");
    await registry.update({ ...HTTP, target: "https://elsewhere.test/mcp" });
    expect(secrets.has("mcp-token:remote")).toBe(false);
    expect(registry.list()[0]?.oauthSecretKey).toBeUndefined();
    await registry.update(HTTP, "tok2");
    await registry.remove("remote");
    expect(secrets.has("mcp-token:remote")).toBe(false);
  });

  it("connects after a failure is fixed and reports the tools", async () => {
    const script = join(temp.home, "server.mjs");
    writeFileSync(script, SERVER);
    const server: McpServerInput = { id: "notes", label: "Notes", transport: "stdio", target: join(temp.home, "missing.exe"), args: [], enabled: true };
    registry.add(server);
    expect(await registry.connect("notes")).toMatchObject({ connected: false, tools: null });
    await registry.update({ ...server, target: process.execPath, args: [script] });
    expect(registry.list()[0]).toMatchObject({ connected: null, lastError: null });
    expect(registry.startConnect("notes").connecting).toBe(true);
    expect(await registry.connect("notes")).toMatchObject({ connected: true, connecting: false, tools: [{ name: "read_note", description: "Read" }] });
    await registry.update({ ...server, enabled: false });
    expect(registry.list()[0]?.connected).toBeNull();
    expect(() => registry.startConnect("notes")).toThrow(/停用/);
  });

  it("ignores a connection that finishes after the server was changed", async () => {
    const script = join(temp.home, "server.mjs");
    writeFileSync(script, SERVER);
    const server: McpServerInput = { id: "slow", label: "Slow", transport: "stdio", target: process.execPath, args: [script, "400"], enabled: true };
    registry.add(server);
    const pending = registry.connect("slow");
    await registry.update({ ...server, enabled: false });
    expect(await pending).toMatchObject({ connected: null, enabled: false, connecting: false });
    expect(await registry.tools()).toEqual([]);
  });
});
