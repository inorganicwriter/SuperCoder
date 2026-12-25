/** 交给系统打开的地址：界面过滤之外的第二道关。 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import ts from "typescript";

// 主进程代码是 .cts（CommonJS），vitest 不认；按打包时的方式转译后再加载。
const source = readFileSync(new URL("../../electron/links.cts", import.meta.url), "utf8");
const loaded: { exports: Record<string, unknown> } = { exports: {} };
new Function("module", "exports", ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(loaded, loaded.exports);
const { openableUrl, isOwnPage } = loaded.exports as {
  openableUrl: (raw: unknown) => string | null;
  isOwnPage: (url: string, home: string) => boolean;
};

describe("links handed to the system", () => {
  it("lets web and mail addresses through and nothing else", () => {
    expect(openableUrl("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(openableUrl("mailto:me@example.com")).toBe("mailto:me@example.com");
    for (const url of ["ms-msdt:/id", "search-ms:query=a", "file:///c:/windows", "javascript:alert(1)", "calc.exe", "", null, 1]) {
      expect(openableUrl(url)).toBeNull();
    }
  });

  it("recognises the app's own page by origin, not by prefix", () => {
    const home = "http://127.0.0.1:5000";
    expect(isOwnPage("http://127.0.0.1:5000/index.html", home)).toBe(true);
    expect(isOwnPage("http://127.0.0.1:50001/", home)).toBe(false);
    expect(isOwnPage("http://127.0.0.1:5000@evil.example/", home)).toBe(false);
    expect(isOwnPage("not a url", home)).toBe(false);
  });
});
