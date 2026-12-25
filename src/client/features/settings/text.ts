/**
 * 设置表单里的文本与结构互转：命令行、环境变量、标识、MCP 配置片段。
 * 全是纯函数，表单只负责显示结果。
 */

import { ENV_KEY_PATTERN } from "../../../shared/domain/sandbox.js";

/** 标识由名称派生：小写、只留字母数字与连字符，撞名时加序号。 */
export function deriveId(source: string, taken: ReadonlySet<string>, fallback: string): string {
  const base = source.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || fallback;
  let id = base;
  for (let n = 2; taken.has(id); n += 1) id = `${base}-${String(n)}`;
  return id;
}

/**
 * 按空白拆命令行，单双引号内的空白保留；引号不成对返回 null。
 * 反斜杠就是普通字符：Windows 路径里到处都是，不能当转义。
 */
export function splitCommand(text: string): string[] | null {
  const parts: string[] = [];
  let current = "";
  let started = false;
  let quote: string | null = null;
  for (const char of text) {
    if (quote !== null) {
      if (char === quote) quote = null;
      else current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) parts.push(current);
      current = "";
      started = false;
    } else {
      current += char;
      started = true;
    }
  }
  if (quote !== null) return null;
  if (started) parts.push(current);
  return parts;
}

/** `splitCommand` 的逆操作：拆开后得到同样的各段。 */
export function joinCommand(parts: readonly string[]): string {
  return parts
    .map((part) => {
      if (part !== "" && !/[\s"']/.test(part)) return part;
      if (!part.includes('"')) return `"${part}"`;
      // 含双引号的段：双引号用单引号包，其余用双引号包，首尾相接。
      return part.split(/("+)/).filter((piece) => piece !== "").map((piece) => (piece.startsWith('"') ? `'${piece}'` : `"${piece}"`)).join("");
    })
    .join(" ");
}

export type EnvResult =
  | { readonly ok: true; readonly env: Record<string, string> }
  | { readonly ok: false; readonly line: string };

/** 每行 KEY=VALUE；空行与 # 开头的行忽略。出错时只报变量名，不把可能是密钥的值带出来。 */
export function parseEnv(text: string): EnvResult {
  const env: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    const key = (eq < 0 ? line : line.slice(0, eq)).trim();
    if (eq <= 0 || !ENV_KEY_PATTERN.test(key)) return { ok: false, line: key.slice(0, 40) };
    env[key] = line.slice(eq + 1);
  }
  return { ok: true, env };
}

export const formatEnv = (env: Readonly<Record<string, string>>): string =>
  Object.entries(env).map(([key, value]) => `${key}=${value}`).join("\n");

export interface McpTarget {
  readonly transport: "stdio" | "http";
  readonly target: string;
  readonly args: string[];
}

/** 一行文字是网址还是命令；看不懂返回 null。 */
export function parseMcpTarget(text: string): McpTarget | null {
  const trimmed = text.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      return /\s/.test(trimmed) ? null : { transport: "http", target: new URL(trimmed).toString(), args: [] };
    } catch {
      return null;
    }
  }
  const [target, ...args] = splitCommand(trimmed) ?? [];
  return target === undefined || target === "" ? null : { transport: "stdio", target, args };
}

/** 没起名时从命令或网址猜一个："npx -y @scope/server-filesystem@1.0 D:/x" → filesystem。 */
export function guessMcpName({ transport, target, args }: McpTarget): string {
  if (transport === "http") return new URL(target).hostname;
  const file = (path: string): string => path.split(/[\\/]/).at(-1) ?? path;
  const runner = file(target).replace(/\.(exe|cmd|bat)$/i, "");
  const launched = /^(npx|uvx|bunx|pnpx|node|python3?|uv|pnpm|npm|bun|deno|docker)$/i.test(runner)
    ? args.find((arg) => !arg.startsWith("-") && !/^(run|dlx|exec|x|tool)$/.test(arg))
    : undefined;
  if (launched === undefined) return runner;
  const name = file(launched).replace(/(.)@.*$/, "$1").replace(/\.(m?js|ts|py)$/i, "");
  return name.replace(/^(mcp-)?server-/, "").replace(/^mcp-/, "") || runner;
}

export interface McpSnippet {
  readonly name: string;
  readonly text: string;
  readonly env: Record<string, string>;
  readonly token: string;
}

export type McpSnippetResult =
  | { readonly ok: true; readonly value: McpSnippet }
  | { readonly ok: false; readonly reason: "invalid" | "several" | "headers" | "sse" };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * 认出说明文档里常见的 JSON 配置：`{"mcpServers": {名称: {...}}}`、`{"servers": ...}`、
 * 只有 `{名称: {...}}`，或单个 `{"command": ...}`。支持不了的内容明说，不悄悄丢掉。
 */
export function parseMcpSnippet(text: string): McpSnippetResult {
  const invalid = { ok: false, reason: "invalid" } as const;
  let raw: unknown;
  try {
    const trimmed = text.trim().replace(/,$/, "");
    raw = JSON.parse(trimmed.startsWith("{") ? trimmed : `{${trimmed}}`);
  } catch {
    return invalid;
  }
  if (!isRecord(raw)) return invalid;
  let name = "";
  let entry: Record<string, unknown> = raw;
  if (typeof raw["command"] !== "string" && typeof raw["url"] !== "string") {
    const group = isRecord(raw["mcpServers"]) ? raw["mcpServers"] : isRecord(raw["servers"]) ? raw["servers"] : raw;
    const entries = Object.entries(group);
    if (entries.length > 1) return { ok: false, reason: "several" };
    const only = entries[0];
    if (only === undefined || !isRecord(only[1])) return invalid;
    [name, entry] = [only[0], only[1]];
  }
  if (typeof entry["url"] === "string") {
    if (entry["type"] === "sse") return { ok: false, reason: "sse" };
    const headers = isRecord(entry["headers"]) ? Object.entries(entry["headers"]) : [];
    let token = "";
    for (const [key, value] of headers) {
      const bearer = key.toLowerCase() === "authorization" && typeof value === "string" ? /^Bearer\s+(.+)$/i.exec(value) : null;
      if (bearer === null) return { ok: false, reason: "headers" };
      token = bearer[1] ?? "";
    }
    return { ok: true, value: { name, text: entry["url"], env: {}, token } };
  }
  const command = entry["command"];
  const args = entry["args"] ?? [];
  const env = entry["env"] ?? {};
  if (typeof command !== "string" || !Array.isArray(args) || !args.every((arg) => typeof arg === "string") || !isRecord(env)) return invalid;
  const pairs: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!["string", "number", "boolean"].includes(typeof value) || String(value).includes("\n")) return invalid;
    pairs[key] = String(value);
  }
  return { ok: true, value: { name, text: joinCommand([command, ...(args as string[])]), env: pairs, token: "" } };
}

/** "128000"、"128,000"、"128k"、"1M" → token 数；空白是 undefined（没填），看不懂是 null。 */
export function parseTokenCount(text: string): number | undefined | null {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  const match = /^(\d+(?:\.\d+)?)\s*([km]?)$/i.exec(trimmed.replace(/[,，_]/g, ""));
  if (match === null) return null;
  const unit = match[2]?.toLowerCase();
  const count = Math.round(Number(match[1]) * (unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 1));
  // 再小就放不下系统提示，多半是漏写了 k。
  return Number.isSafeInteger(count) && count >= 1_000 ? count : null;
}
