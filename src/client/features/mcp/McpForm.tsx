/**
 * 新增 / 编辑一个 MCP 服务器。
 *
 * 只有一个主输入框：命令、网址或说明文档里的 JSON 片段都能直接贴，类型自动判断。
 * 访问令牌与敏感环境变量由宿主加密保存，回到这里只看得到"已保存"。
 */

import { useState } from "react";
import type { McpServer, McpServerInput } from "../../../shared/domain/mcp.js";
import { isValidProxyUrl, type NetworkMode } from "../../../shared/domain/sandbox.js";
import { t } from "../../locale/index.js";
import { Select } from "../../render/Select.js";
import { useClientState, useStore } from "../../render/SessionProvider.js";
import { useUnsaved } from "../settings/guard.js";
import { RemoveRow, SecretChips, SubHead } from "../settings/parts.js";
import styles from "../settings/rows.module.css";
import { deriveId, formatEnv, guessMcpName, parseEnv, parseMcpSnippet, parseMcpTarget } from "../settings/text.js";
import { ConnectButton, McpStatus, describeTarget } from "./parts.js";

interface Draft {
  readonly text: string;
  readonly label: string;
  readonly token: string;
  readonly clearToken: boolean;
  readonly envText: string;
  readonly secretKeys: readonly string[];
  readonly networkMode: NetworkMode;
  readonly proxyUrl: string;
}

const toDraft = (server: McpServer | null): Draft => ({
  text: server === null ? "" : describeTarget(server),
  label: server?.label ?? "",
  token: "",
  clearToken: false,
  envText: formatEnv(server?.sandbox?.env ?? {}),
  secretKeys: server?.sandbox?.secretEnvKeys ?? [],
  networkMode: server?.sandbox?.networkMode ?? "inherit",
  proxyUrl: server?.sandbox?.proxyUrl ?? "",
});

const SNIPPET_ERROR = {
  invalid: "mcp.snippetInvalid",
  several: "mcp.snippetSeveral",
  headers: "mcp.snippetHeaders",
  sse: "mcp.snippetSse",
} as const;

export function McpForm({ server, onBack, onSaved }: {
  /** null = 新增。 */
  readonly server: McpServer | null;
  readonly onBack: () => void;
  readonly onSaved: (server: McpServerInput) => void;
}): JSX.Element {
  const { servers } = useClientState();
  const store = useStore();
  const [initial] = useState(() => toDraft(server));
  const [draft, setDraft] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useUnsaved(JSON.stringify(draft) !== JSON.stringify(initial));

  const target = parseMcpTarget(draft.text);
  const http = target?.transport === "http";
  const tokenSaved =
    server?.transport === "http" && server.oauthSecretKey !== undefined && !draft.clearToken &&
    http && new URL(target.target).origin === originOf(server.target);
  // http 只支持"继承"与"离线"；从命令改成网址时，其余两种按继承处理。
  const mode: NetworkMode = http && draft.networkMode !== "offline" ? "inherit" : draft.networkMode;

  const set = (part: Partial<Draft>): void => {
    setError(null);
    setDraft((prev) => ({ ...prev, ...part }));
  };

  const onText = (text: string): void => {
    // JSON 片段贴进来就拆成各个字段；还没贴完整时先原样留着，保存时再报错。
    const snippet = /^\s*[{"]/.test(text) && text.includes("{") ? parseMcpSnippet(text) : null;
    if (snippet === null) set({ text });
    else if (snippet.ok) {
      const { name, env, token } = snippet.value;
      set({
        text: snippet.value.text,
        ...(name === "" ? {} : { label: name }),
        ...(Object.keys(env).length === 0 ? {} : { envText: formatEnv(env) }),
        ...(token === "" ? {} : { token }),
      });
    } else {
      set({ text });
      setError(t(SNIPPET_ERROR[snippet.reason]));
    }
  };

  const save = async (): Promise<void> => {
    if (saving) return;
    if (/^\s*\{/.test(draft.text)) return setError(t("mcp.snippetInvalid"));
    if (target === null) return setError(t("mcp.targetInvalid"));
    const env = http ? { ok: true as const, env: {} } : parseEnv(draft.envText);
    if (!env.ok) return setError(t("settings.envInvalid").replace("{line}", env.line));
    const proxyUrl = draft.proxyUrl.trim();
    if (mode === "proxy" && (proxyUrl === "" || !isValidProxyUrl(proxyUrl))) return setError(t("settings.proxyInvalid"));
    const label = draft.label.trim() === "" ? guessMcpName(target) : draft.label.trim();
    const secretKeys = http ? [] : draft.secretKeys;
    const hasSandbox = mode !== "inherit" || Object.keys(env.env).length > 0 || secretKeys.length > 0;
    const input: McpServerInput = {
      id: server?.id ?? deriveId(label, new Set(servers.map((item) => item.id)), "mcp"),
      label,
      ...target,
      enabled: server?.enabled ?? true,
      ...(hasSandbox
        ? {
            sandbox: {
              networkMode: mode,
              ...(mode === "proxy" ? { proxyUrl } : {}),
              ...(Object.keys(env.env).length > 0 ? { env: env.env } : {}),
              ...(secretKeys.length > 0 ? { secretEnvKeys: [...secretKeys] } : {}),
            },
          }
        : {}),
    };
    const token = !http ? undefined : draft.token.trim() !== "" ? draft.token.trim() : draft.clearToken ? null : undefined;
    setSaving(true);
    const saved = await store.saveMcp(input, server === null, token);
    setSaving(false);
    if (saved) onSaved(input);
  };

  return (
    <div className={styles.panel}>
      <SubHead title={server === null ? t("mcp.add") : server.label} onBack={onBack} />
      {server === null ? null : (
        <section className={styles.section}>
          <div className={styles.sectionHead}>
            <McpStatus server={server} />
            <ConnectButton server={server} />
          </div>
          {server.tools !== null && server.tools.length > 0 ? (
            <details>
              <summary className={styles.detailsSummary}>{t("mcp.tools")}</summary>
              <ul className={styles.tools}>
                {server.tools.map((tool) => (
                  <li key={tool.name}><code>{tool.name}</code>{tool.description === "" ? null : <p>{tool.description}</p>}</li>
                ))}
              </ul>
            </details>
          ) : null}
        </section>
      )}
      <form className={styles.form} onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <label className={styles.field}>
          <span>{t("mcp.target")}</span>
          <textarea
            rows={2}
            autoFocus={server === null}
            spellCheck={false}
            value={draft.text}
            placeholder={"npx -y @modelcontextprotocol/server-filesystem D:/docs"}
            onChange={(event) => onText(event.target.value)}
          />
          <span className={styles.hint}>
            {target === null || error !== null || /^\s*\{/.test(draft.text) ? t("mcp.targetHint") : http ? t("mcp.isHttp") : t("mcp.isStdio").replace("{command}", target.target)}
          </span>
        </label>
        <label className={styles.field}>
          <span>{t("mcp.label")}</span>
          <input value={draft.label} placeholder={target === null ? "" : guessMcpName(target)} onChange={(event) => set({ label: event.target.value })} />
        </label>
        {http ? (
          <div className={styles.field}>
            <span>{t("mcp.token")}</span>
            <div className={styles.inline}>
              <input
                type="password"
                autoComplete="off"
                aria-label={t("mcp.token")}
                value={draft.token}
                placeholder={tokenSaved ? t("model.keyKeep") : t("mcp.tokenOptional")}
                onChange={(event) => set({ token: event.target.value })}
              />
              {tokenSaved ? <button type="button" className={styles.secondary} onClick={() => set({ clearToken: true, token: "" })}>{t("mcp.tokenClear")}</button> : null}
            </div>
          </div>
        ) : target !== null ? (
          <>
            <label className={styles.field}>
              <span>{t("mcp.envVars")}</span>
              <textarea rows={2} spellCheck={false} value={draft.envText} placeholder="KEY=VALUE" onChange={(event) => set({ envText: event.target.value })} />
              <span className={styles.hint}>{t("agent.envVarsHint")}</span>
            </label>
            <SecretChips keys={draft.secretKeys} onRemove={(key) => set({ secretKeys: draft.secretKeys.filter((item) => item !== key) })} />
          </>
        ) : null}
        {target === null ? null : (
          <details className={styles.details}>
            <summary className={styles.detailsSummary}>{t("mcp.networkMode")}</summary>
            <div className={`${styles.form} ${styles.detailsBody}`}>
              <Select
                value={mode}
                ariaLabel={t("mcp.networkMode")}
                options={[
                  { value: "inherit", label: t("agent.netInherit") },
                  ...(http ? [] : [{ value: "direct", label: t("agent.netDirect") }, { value: "proxy", label: t("agent.netProxy") }]),
                  { value: "offline", label: t("agent.netOffline") },
                ]}
                onChange={(next) => set({ networkMode: next as NetworkMode })}
              />
              {mode === "proxy" ? (
                <label className={styles.field}>
                  <span>{t("agent.proxyUrl")}</span>
                  <input value={draft.proxyUrl} placeholder={t("agent.proxyUrlPlaceholder")} onChange={(event) => set({ proxyUrl: event.target.value })} />
                </label>
              ) : null}
            </div>
          </details>
        )}
        {error === null ? null : <p role="alert" className={`${styles.hint} ${styles.bad}`}>{error}</p>}
        <div className={styles.formActions}>
          <button type="submit" className={styles.primary} disabled={saving || draft.text.trim() === ""}>
            {saving ? t("settings.saving") : server?.enabled === false ? t("action.save") : t("mcp.saveAndConnect")}
          </button>
        </div>
      </form>
      {server === null ? null : (
        <RemoveRow label={t("mcp.remove")} warning={t("mcp.removeWarning")} onRemove={async () => { if (await store.removeMcp(server.id)) onBack(); }} />
      )}
    </div>
  );
}

function originOf(raw: string): string | null {
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}
