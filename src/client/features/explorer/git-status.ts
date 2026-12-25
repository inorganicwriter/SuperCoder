/** 本机只读接口（/files/*、/git/*）的请求地址，以及工作区的 git 概况。 */

import { useCallback, useEffect, useState } from "react";
import { readBootstrap } from "../../render/SessionProvider.js";

export interface GitSummary {
  readonly isRepo: boolean;
  readonly branch: string;
  readonly changes: ReadonlyArray<{ readonly path: string; readonly status: string }>;
  readonly additions: number;
  readonly deletions: number;
  readonly error: string | null;
}

export function api(path: string): { readonly url: string; readonly headers: Record<string, string> } | null {
  const bootstrap = readBootstrap();
  if (bootstrap === null) return null;
  return {
    url: `http://127.0.0.1:${String(bootstrap.port)}${path}`,
    headers: { authorization: `Bearer ${bootstrap.token}` },
  };
}

/** 读不到时返回 null：git 概况只是辅助信息，不打断用户。 */
async function loadGitStatus(workspaceId: string): Promise<GitSummary | null> {
  const request = api(`/git/status?workspaceId=${encodeURIComponent(workspaceId)}`);
  if (request === null) return null;
  try {
    const response = await fetch(request.url, { headers: request.headers });
    return response.ok ? ((await response.json()) as GitSummary) : null;
  } catch {
    return null;
  }
}

export interface FileDiff {
  readonly path: string;
  readonly patch: string;
  readonly truncated: boolean;
  readonly binary: boolean;
}

/** 切换工作区、`refreshKey` 变化或窗口重新获得焦点时重读；`refresh` 供手动刷新。 */
export function useGitStatus(workspaceId: string, refreshKey: string): { readonly git: GitSummary | null; readonly refresh: () => void } {
  const [manual, setManual] = useState(0);
  const [loaded, setLoaded] = useState<{ readonly workspaceId: string; readonly git: GitSummary | null } | null>(null);
  useEffect(() => {
    if (workspaceId === "") return;
    let current = true;
    const refresh = (): void => {
      void loadGitStatus(workspaceId).then((git) => {
        if (current) setLoaded({ workspaceId, git });
      });
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      current = false;
      window.removeEventListener("focus", refresh);
    };
  }, [workspaceId, refreshKey, manual]);
  // 刚切换工作区时，上一个工作区的分支不能算在新工作区头上。
  return { git: loaded?.workspaceId === workspaceId ? loaded.git : null, refresh: useCallback(() => setManual((count) => count + 1), []) };
}
