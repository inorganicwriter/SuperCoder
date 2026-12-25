/** 设置表单的文本解析：命令行往返、环境变量、MCP 片段。 */

import { describe, expect, it } from "vitest";
import { deriveId, guessMcpName, joinCommand, parseEnv, parseMcpSnippet, parseMcpTarget, parseTokenCount, splitCommand } from "../../src/client/features/settings/text.js";

describe("command line text", () => {
  it("keeps Windows paths intact and honours quotes", () => {
    expect(splitCommand('"C:\\Program Files\\node.exe" run D:\\a\\b')).toEqual(["C:\\Program Files\\node.exe", "run", "D:\\a\\b"]);
    expect(splitCommand('node "unfinished')).toBeNull();
  });

  it("reads back exactly the parts it wrote", () => {
    for (const parts of [["npx", "-y", "pkg"], ["C:\\My Tools\\", "a b", ""], ["say", `it's "quoted" text`, '"', "'"], ["x", '{"a": "b c"}']]) {
      expect(splitCommand(joinCommand(parts))).toEqual(parts);
    }
  });
});

describe("token counts", () => {
  it("accepts the usual ways of writing one", () => {
    expect(["128000", "128,000", "128k", " 1M ", "1.5m"].map(parseTokenCount)).toEqual([128_000, 128_000, 128_000, 1_000_000, 1_500_000]);
  });

  it("tells blank from unreadable or implausibly small", () => {
    expect(parseTokenCount("  ")).toBeUndefined();
    expect(["128", "0", "-5", "很大", "128kb"].map(parseTokenCount)).toEqual([null, null, null, null, null]);
  });
});

describe("environment lines", () => {
  it("skips blanks and comments and keeps '=' inside values", () => {
    expect(parseEnv("A=1\n\n# note\nURL=x?a=b")).toEqual({ ok: true, env: { A: "1", URL: "x?a=b" } });
  });

  it("reports the name of a bad line without echoing its value", () => {
    expect(parseEnv("BAD NAME=sk-secret")).toEqual({ ok: false, line: "BAD NAME" });
  });
});

describe("MCP targets and snippets", () => {
  it("tells commands from URLs and suggests a name", () => {
    const command = parseMcpTarget("npx -y @modelcontextprotocol/server-filesystem@1.2.0 D:/docs");
    expect(command).toEqual({ transport: "stdio", target: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem@1.2.0", "D:/docs"] });
    expect(guessMcpName(command!)).toBe("filesystem");
    const remote = parseMcpTarget(" https://mcp.example.com/mcp ");
    expect(remote?.transport).toBe("http");
    expect(guessMcpName(remote!)).toBe("mcp.example.com");
    expect(parseMcpTarget("")).toBeNull();
  });

  it("unpacks the config shapes found in server docs", () => {
    const entry = { command: "uvx", args: ["mcp-server-git", "--repository", "D:/my repo"], env: { GIT_TOKEN: "t" } };
    const expected = { ok: true, value: { name: "git", text: 'uvx mcp-server-git --repository "D:/my repo"', env: { GIT_TOKEN: "t" }, token: "" } };
    expect(parseMcpSnippet(JSON.stringify({ mcpServers: { git: entry } }))).toEqual(expected);
    expect(parseMcpSnippet(JSON.stringify({ servers: { git: entry } }))).toEqual(expected);
    expect(parseMcpSnippet(`"git": ${JSON.stringify(entry)},`)).toEqual(expected);
    expect(parseMcpSnippet(JSON.stringify({ url: "https://a.example/mcp", headers: { Authorization: "Bearer abc" } }))).toMatchObject({ ok: true, value: { token: "abc" } });
  });

  it("says what it cannot take instead of dropping it", () => {
    const http = { url: "https://a.example/mcp" };
    expect(parseMcpSnippet("{")).toEqual({ ok: false, reason: "invalid" });
    expect(parseMcpSnippet(JSON.stringify({ mcpServers: { a: http, b: http } }))).toEqual({ ok: false, reason: "several" });
    expect(parseMcpSnippet(JSON.stringify({ ...http, headers: { "X-Key": "1" } }))).toEqual({ ok: false, reason: "headers" });
    expect(parseMcpSnippet(JSON.stringify({ ...http, type: "sse" }))).toEqual({ ok: false, reason: "sse" });
  });
});

describe("derived ids", () => {
  it("falls back for names without latin letters and avoids collisions", () => {
    expect(deriveId("文件系统", new Set(), "mcp")).toBe("mcp");
    expect(deriveId("DeepSeek", new Set(["deepseek", "deepseek-2"]), "model")).toBe("deepseek-3");
  });
});
