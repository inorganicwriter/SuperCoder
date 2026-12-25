/**
 * 能交给系统打开的地址：只有网页和邮件。
 *
 * 界面里已经过滤过一遍；这里再拦一次，因为 `shell.openExternal` 会按协议唤起任意本机程序。
 */
export function openableUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  try {
    const url = new URL(raw);
    return ["http:", "https:", "mailto:"].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

/** 是不是应用自己的页面。按来源比较：前缀比较会把 127.0.0.1:5000 和 127.0.0.1:50001 当成一家。 */
export function isOwnPage(url: string, home: string): boolean {
  try {
    return new URL(url).origin === new URL(home).origin;
  } catch {
    return false;
  }
}
