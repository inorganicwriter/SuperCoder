/** 解析 `git diff --raw -z` / `git diff-tree --raw -z` 的输出（不含重命名）。格式不认识时返回 null。 */

export interface RawDiffEntry {
  readonly oldMode: string;
  readonly newMode: string;
  readonly status: string;
  readonly path: string;
}

export function parseRawDiffZ(stdout: string): RawDiffEntry[] | null {
  const tokens = stdout.split("\0");
  const entries: RawDiffEntry[] = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const header = tokens[i] ?? "";
    if (header === "") break;
    const filePath = tokens[i + 1] ?? "";
    if (filePath === "") return null;
    const match = /^:([0-7]+)\s+([0-7]+)\s+[0-9a-f]+\s+[0-9a-f]+\s+([A-Z]\d*)$/.exec(header);
    if (match === null) return null;
    entries.push({
      oldMode: match[1]!,
      newMode: match[2]!,
      status: match[3]!,
      path: filePath,
    });
  }
  return entries;
}
