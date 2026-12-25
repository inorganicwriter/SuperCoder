import { useEffect, useState } from "react";
import type { ProviderStatus } from "../../../shared/domain/provider.js";
import {
  AgentSandboxProfileSchema,
  DEFAULT_AGENT_SANDBOX_PROFILE,
  isSensitiveEnvKey,
  type AgentSandboxProfile,
  type DockerMount,
  type DockerNetworkIsolation,
  type NetworkMode,
  type SandboxTestResult,
  type WorkspaceIsolation,
} from "../../../shared/domain/sandbox.js";
import { t } from "../../locale/index.js";
import { Select, type SelectOption } from "../../render/Select.js";
import { useClientState, useStore } from "../../render/SessionProvider.js";
import { useUnsaved } from "../settings/guard.js";
import { SecretChips } from "../settings/parts.js";
import styles from "../settings/rows.module.css";
import { formatEnv, parseEnv } from "../settings/text.js";

interface DraftState {
  mode: NetworkMode;
  proxyUrl: string;
  noProxyText: string;
  caCertPath: string;
  allowlistText: string;
  denylistText: string;
  auditOutbound: boolean;
  isolation: WorkspaceIsolation;
  envText: string;
  secretKeys: string[];
  unsetText: string;
  prependPathText: string;
  isolatedHome: boolean;
  backendKind: "process" | "docker";
  dockerImage: string;
  dockerNetwork: DockerNetworkIsolation;
  dockerMemory: string;
  dockerCpus: string;
  dockerReadOnlyRoot: boolean;
  dockerMountsText: string;
}

function splitList(raw: string): string[] {
  return raw
    .split(/[\r\n,]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

function formatMounts(mounts: readonly DockerMount[]): string {
  return mounts.map((mount) => `${mount.host}:${mount.container}:${mount.readOnly ? "ro" : "rw"}`).join("\n");
}

function parseMounts(raw: string): { ok: true; mounts: DockerMount[] } | { ok: false; message: string } {
  const mounts: DockerMount[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    let body = line;
    let readOnly = true;
    const modeMatch = /:(ro|rw)$/i.exec(body);
    if (modeMatch !== null) {
      readOnly = modeMatch[1]!.toLowerCase() === "ro";
      body = body.slice(0, modeMatch.index);
    }
    const splitAt = body.lastIndexOf(":/");
    const windowsDriveOnly = splitAt === 1 && /^[A-Za-z]:\//.test(body);
    if (splitAt <= 0 || windowsDriveOnly) {
      return { ok: false, message: `${t("agent.sandboxInvalid")} (${line})` };
    }
    const host = body.slice(0, splitAt).trim();
    const container = body.slice(splitAt + 1).trim();
    if (host === "" || !container.startsWith("/")) {
      return { ok: false, message: `${t("agent.sandboxInvalid")} (${line})` };
    }
    mounts.push({ host, container, readOnly });
  }
  return { ok: true, mounts };
}

function toDraft(profile: AgentSandboxProfile): DraftState {
  const docker = profile.backend.docker;
  return {
    mode: profile.network.mode,
    proxyUrl: profile.network.proxyUrl ?? "",
    noProxyText: profile.network.noProxy.join(", "),
    caCertPath: profile.network.caCertPath ?? "",
    allowlistText: profile.network.allowlist.join(", "),
    denylistText: profile.network.denylist.join(", "),
    auditOutbound: profile.network.auditOutbound === true,
    isolation: profile.workspace.isolation,
    envText: formatEnv(profile.env.set),
    secretKeys: [...profile.env.secretKeys],
    unsetText: profile.env.unset.join(", "),
    prependPathText: profile.env.prependPath.join("\n"),
    isolatedHome: profile.env.isolatedHome,
    backendKind: profile.backend.kind,
    dockerImage: docker?.image ?? "",
    dockerNetwork: docker?.networkIsolation ?? "proxy-only",
    dockerMemory: docker?.memoryLimit ?? "",
    dockerCpus: docker?.cpuLimit === undefined ? "" : String(docker.cpuLimit),
    dockerReadOnlyRoot: docker?.readOnlyRoot ?? false,
    dockerMountsText: docker ? formatMounts(docker.extraMounts) : "",
  };
}

function buildProfileFromDraft(
  draft: DraftState,
  removedSecrets: readonly string[],
): { ok: true; sandbox: AgentSandboxProfile; secretValues: Record<string, string> } | { ok: false; message: string } {
  const plainSet: Record<string, string> = {};
  const secretValues: Record<string, string> = {};
  for (const key of removedSecrets) {
    secretValues[key] = "";
  }

  const parsedEnv = parseEnv(draft.envText);
  if (!parsedEnv.ok) return { ok: false, message: t("settings.envInvalid").replace("{line}", parsedEnv.line) };
  for (const [key, value] of Object.entries(parsedEnv.env)) {
    if (isSensitiveEnvKey(key)) secretValues[key] = value;
    else plainSet[key] = value;
  }

  let backend: AgentSandboxProfile["backend"] = { kind: "process" };
  if (draft.backendKind === "docker") {
    const parsedMounts = parseMounts(draft.dockerMountsText);
    if (!parsedMounts.ok) return parsedMounts;
    let cpuLimit: number | undefined;
    if (draft.dockerCpus.trim() !== "") {
      const value = Number(draft.dockerCpus.trim());
      if (!Number.isFinite(value) || value <= 0) {
        return { ok: false, message: `${t("agent.sandboxInvalid")} (${draft.dockerCpus})` };
      }
      cpuLimit = value;
    }
    backend = {
      kind: "docker",
      docker: {
        image: draft.dockerImage.trim(),
        networkIsolation: draft.dockerNetwork,
        ...(draft.dockerMemory.trim() === "" ? {} : { memoryLimit: draft.dockerMemory.trim() }),
        ...(cpuLimit === undefined ? {} : { cpuLimit }),
        readOnlyRoot: draft.dockerReadOnlyRoot,
        extraMounts: parsedMounts.mounts,
      },
    };
  }

  const candidate = {
    network: {
      mode: draft.mode,
      ...(draft.mode === "proxy" && draft.proxyUrl.trim() !== "" ? { proxyUrl: draft.proxyUrl.trim() } : {}),
      noProxy: draft.mode !== "offline" ? splitList(draft.noProxyText) : [],
      ...(draft.mode !== "offline" && draft.caCertPath.trim() !== "" ? { caCertPath: draft.caCertPath.trim() } : {}),
      allowlist: splitList(draft.allowlistText),
      denylist: splitList(draft.denylistText),
      ...(draft.mode !== "offline" && draft.auditOutbound ? { auditOutbound: true } : {}),
    },
    env: {
      set: plainSet,
      secretKeys: draft.secretKeys,
      unset: splitList(draft.unsetText),
      prependPath: draft.prependPathText
        .split(/[\r\n;]+/)
        .map((entry) => entry.trim())
        .filter((entry) => entry !== ""),
      isolatedHome: draft.isolatedHome,
    },
    workspace: {
      isolation: draft.isolation,
    },
    backend,
  };

  const parsed = AgentSandboxProfileSchema.safeParse(candidate);
  if (!parsed.success) {
    return {
      ok: false,
      message: parsed.error.issues[0]?.message ?? t("agent.sandboxInvalid"),
    };
  }
  return { ok: true, sandbox: parsed.data, secretValues };
}

interface TextProps {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly placeholder?: string;
  readonly hint?: string;
  readonly multiline?: boolean;
}

function Text({ label, value, onChange, placeholder, hint, multiline = false }: TextProps): JSX.Element {
  return (
    <label className={styles.field}>
      <span>{label}</span>
      {multiline ? (
        <textarea rows={2} spellCheck={false} value={value} placeholder={placeholder} onChange={(event) => onChange(event.target.value)} />
      ) : (
        <input spellCheck={false} value={value} placeholder={placeholder} onChange={(event) => onChange(event.target.value)} />
      )}
      {hint === undefined ? null : <span className={styles.hint}>{hint}</span>}
    </label>
  );
}

function Check({ label, checked, onChange }: { readonly label: string; readonly checked: boolean; readonly onChange: (next: boolean) => void }): JSX.Element {
  return (
    <label className={styles.checkbox}>
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
      <span>{label}</span>
    </label>
  );
}

function Choice({ label, value, options, onChange, disabled = false }: {
  readonly label: string;
  readonly value: string;
  readonly options: readonly SelectOption[];
  readonly onChange: (value: string) => void;
  readonly disabled?: boolean;
}): JSX.Element {
  return (
    <div className={styles.field}>
      <span>{label}</span>
      <Select value={value} disabled={disabled} ariaLabel={label} options={options} onChange={onChange} />
    </div>
  );
}

type Scope = "global" | "workspace";

export function AgentSandboxEditor({ agent }: { readonly agent: ProviderStatus }): JSX.Element {
  const store = useStore();
  const { activeWorkspaceId } = useClientState();
  const savedProfile = agent.sandbox ?? DEFAULT_AGENT_SANDBOX_PROFILE;
  const savedScope: Scope = activeWorkspaceId === "" ? "global" : (agent.sandboxScope ?? "global");
  const savedKey = JSON.stringify(savedProfile);
  const capabilities = agent.sandboxCapabilities ?? { env: true, network: true, worktree: true, docker: false };
  const processUnsupported = !capabilities.network && !capabilities.env;

  const [scope, setScope] = useState<Scope>(savedScope);
  const [draft, setDraft] = useState<DraftState>(() => toDraft(savedProfile));
  const [removedSecrets, setRemovedSecrets] = useState<string[]>([]);
  /** 保存成功后加一：只换了某个密钥的值时配置本身没变，也要把明文从表单里清掉。 */
  const [revision, setRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [asking, setAsking] = useState<"reset" | "inherit" | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [testUrl, setTestUrl] = useState("");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<SandboxTestResult | null>(null);

  useEffect(() => {
    setScope(savedScope);
    setDraft(toDraft(JSON.parse(savedKey) as AgentSandboxProfile));
    setRemovedSecrets([]);
    setLocalError(null);
  }, [savedKey, savedScope, activeWorkspaceId, revision]);

  const dirty = scope !== savedScope || JSON.stringify(draft) !== JSON.stringify(toDraft(savedProfile));
  useUnsaved(dirty);

  const set = (part: Partial<DraftState>): void => {
    setJustSaved(false);
    setLocalError(null);
    setDraft((prev) => ({ ...prev, ...part }));
  };
  const workspaceOption = scope === "workspace" && activeWorkspaceId !== "" ? { workspaceId: activeWorkspaceId } : undefined;

  const write = async (action: () => Promise<boolean>): Promise<void> => {
    setSaving(true);
    const ok = await action();
    setSaving(false);
    if (!ok) return;
    setAsking(null);
    setJustSaved(true);
    setRevision((n) => n + 1);
  };

  const handleSave = (): void => {
    const built = buildProfileFromDraft(draft, removedSecrets);
    if (!built.ok) return setLocalError(built.message);
    void write(() => store.setAgentSandbox(agent.id, built.sandbox, built.secretValues, workspaceOption));
  };

  const handleReset = (): void => {
    const clearSecrets = Object.fromEntries(savedProfile.env.secretKeys.map((key) => [key, ""]));
    const option = savedScope === "workspace" ? { workspaceId: activeWorkspaceId } : undefined;
    void write(() => store.setAgentSandbox(agent.id, DEFAULT_AGENT_SANDBOX_PROFILE, clearSecrets, option));
  };

  const handleInherit = (): void => {
    void write(() =>
      store.setAgentSandbox(agent.id, DEFAULT_AGENT_SANDBOX_PROFILE, undefined, { workspaceId: activeWorkspaceId, clearWorkspaceOverride: true }));
  };

  const handleTest = async (): Promise<void> => {
    setLocalError(null);
    const built = buildProfileFromDraft(draft, []);
    if (!built.ok) return setLocalError(built.message);
    setTesting(true);
    const result = await store.testAgentSandbox(agent.id, testUrl.trim(), built.sandbox, workspaceOption?.workspaceId);
    setTesting(false);
    if (result !== null) setTestResult(result);
  };

  const docker = draft.backendKind === "docker";
  const online = draft.mode !== "offline";
  const changed = savedKey !== JSON.stringify(DEFAULT_AGENT_SANDBOX_PROFILE);

  return (
    <>
      {activeWorkspaceId === "" ? null : (
        <section className={styles.section}>
          {savedScope === "workspace" ? (
            <div className={styles.sectionHead}>
              <span className={styles.hint}>{t("agent.sandboxScopeBadge")}</span>
              <button type="button" className={styles.textButton} disabled={saving} onClick={() => setAsking("inherit")}>{t("agent.sandboxClearOverride")}</button>
            </div>
          ) : (
            <Choice
              label={t("agent.sandboxScope")}
              value={scope}
              options={[{ value: "global", label: t("agent.sandboxScopeGlobal") }, { value: "workspace", label: t("agent.sandboxScopeWorkspace") }]}
              onChange={(next) => { setJustSaved(false); setScope(next as Scope); }}
            />
          )}
        </section>
      )}

      {processUnsupported ? <p className={styles.notice}>{capabilities.note ?? t("agent.sandboxUnsupported")}</p> : (
        <section className={styles.section}>
          <h4 className={styles.sectionTitle}>{t("agent.sectionNetwork")}</h4>
          <Choice
            label={t("agent.networkMode")}
            value={draft.mode}
            options={[
              { value: "inherit", label: t("agent.netInherit") },
              { value: "direct", label: t("agent.netDirect") },
              { value: "proxy", label: t("agent.netProxy") },
              { value: "offline", label: t("agent.netOffline") },
            ]}
            onChange={(next) => set({ mode: next as NetworkMode })}
          />
          {draft.mode === "proxy" ? <Text label={t("agent.proxyUrl")} value={draft.proxyUrl} placeholder={t("agent.proxyUrlPlaceholder")} onChange={(proxyUrl) => set({ proxyUrl })} /> : null}
          {online ? (
            <details>
              <summary className={styles.detailsSummary}>{t("agent.networkRules")}</summary>
              <div className={`${styles.form} ${styles.detailsBody}`}>
                <div className={styles.grid}>
                  <Text label={t("agent.allowlist")} value={draft.allowlistText} placeholder={t("agent.allowlistPlaceholder")} onChange={(allowlistText) => set({ allowlistText })} />
                  <Text label={t("agent.denylist")} value={draft.denylistText} placeholder={t("agent.denylistPlaceholder")} onChange={(denylistText) => set({ denylistText })} />
                  <Text label={t("agent.noProxy")} value={draft.noProxyText} placeholder={t("agent.noProxyPlaceholder")} onChange={(noProxyText) => set({ noProxyText })} />
                  <Text label={t("agent.caCertPath")} value={draft.caCertPath} placeholder={t("agent.caCertPlaceholder")} onChange={(caCertPath) => set({ caCertPath })} />
                </div>
                <Check label={t("agent.auditOutbound")} checked={draft.auditOutbound} onChange={(auditOutbound) => set({ auditOutbound })} />
              </div>
            </details>
          ) : null}
          <div className={styles.field}>
            <span>{t("agent.sandboxTestUrl")}</span>
            <div className={styles.inline}>
              <input value={testUrl} aria-label={t("agent.sandboxTestUrl")} placeholder="https://" onChange={(event) => { setTestUrl(event.target.value); setTestResult(null); }} />
              <button type="button" className={styles.secondary} disabled={testing || testUrl.trim() === ""} onClick={() => void handleTest()}>
                {testing ? t("agent.sandboxTesting") : t("agent.sandboxTestBtn")}
              </button>
            </div>
            {testResult === null ? null : <span role="status" className={`${styles.status} ${testResult.ok ? styles.ok : styles.bad}`}>{testResult.message}</span>}
          </div>
        </section>
      )}

      {capabilities.worktree || !processUnsupported ? (
        <section className={styles.section}>
          <h4 className={styles.sectionTitle}>{t("agent.sectionRuntime")}</h4>
          <Choice
            label={t("agent.workspaceIsolation")}
            value={draft.isolation}
            disabled={!capabilities.worktree}
            options={[{ value: "shared", label: t("agent.isolationShared") }, { value: "worktree", label: t("agent.isolationWorktree") }]}
            onChange={(next) => set({ isolation: next as WorkspaceIsolation })}
          />
          {!processUnsupported && (capabilities.docker === true || docker) ? (
            <Choice
              label={t("agent.backendLabel")}
              value={draft.backendKind}
              options={[{ value: "process", label: t("agent.backendProcess") }, { value: "docker", label: t("agent.backendDocker") }]}
              onChange={(next) => set({ backendKind: next as DraftState["backendKind"] })}
            />
          ) : null}
          {!processUnsupported && docker ? (
            <>
              <Text label={t("agent.dockerImage")} value={draft.dockerImage} placeholder={t("agent.dockerImagePlaceholder")} hint={t("agent.dockerHint")} onChange={(dockerImage) => set({ dockerImage })} />
              <Choice
                label={t("agent.dockerNetwork")}
                value={draft.dockerNetwork}
                options={[
                  { value: "proxy-only", label: t("agent.dockerNetProxyOnly") },
                  { value: "bridge", label: t("agent.dockerNetBridge") },
                  { value: "none", label: t("agent.dockerNetNone") },
                ]}
                onChange={(next) => set({ dockerNetwork: next as DockerNetworkIsolation })}
              />
              <details>
                <summary className={styles.detailsSummary}>{t("agent.dockerLimits")}</summary>
                <div className={`${styles.form} ${styles.detailsBody}`}>
                  <div className={styles.grid}>
                    <Text label={t("agent.dockerMemory")} value={draft.dockerMemory} onChange={(dockerMemory) => set({ dockerMemory })} />
                    <Text label={t("agent.dockerCpus")} value={draft.dockerCpus} onChange={(dockerCpus) => set({ dockerCpus })} />
                  </div>
                  <Text label={t("agent.dockerMounts")} value={draft.dockerMountsText} placeholder="host:container[:ro|rw]" multiline onChange={(dockerMountsText) => set({ dockerMountsText })} />
                  <Check label={t("agent.dockerReadOnlyRoot")} checked={draft.dockerReadOnlyRoot} onChange={(dockerReadOnlyRoot) => set({ dockerReadOnlyRoot })} />
                </div>
              </details>
            </>
          ) : null}
        </section>
      ) : null}

      {processUnsupported ? null : (
        <section className={styles.section}>
          <h4 className={styles.sectionTitle}>{t("agent.sectionEnv")}</h4>
          <Text label={t("agent.envVars")} value={draft.envText} placeholder="KEY=VALUE" hint={t("agent.envVarsHint")} multiline onChange={(envText) => set({ envText })} />
          <SecretChips
            keys={draft.secretKeys}
            onRemove={(key) => {
              setRemovedSecrets((prev) => (prev.includes(key) ? prev : [...prev, key]));
              set({ secretKeys: draft.secretKeys.filter((item) => item !== key) });
            }}
          />
          <details>
            <summary className={styles.detailsSummary}>{t("settings.more")}</summary>
            <div className={`${styles.form} ${styles.detailsBody}`}>
              <Text label={t("agent.envUnset")} value={draft.unsetText} placeholder={t("agent.envUnsetPlaceholder")} onChange={(unsetText) => set({ unsetText })} />
              <Text label={t("agent.envPath")} value={draft.prependPathText} placeholder={t("agent.envPathPlaceholder")} multiline onChange={(prependPathText) => set({ prependPathText })} />
              <Check label={t("agent.isolatedHome")} checked={draft.isolatedHome} onChange={(isolatedHome) => set({ isolatedHome })} />
            </div>
          </details>
        </section>
      )}

      {asking !== null ? (
        <div className={styles.confirm} role="alertdialog" aria-label={t("agent.sandboxReset")}>
          <span>{t(asking === "reset" ? "agent.sandboxResetWarning" : "agent.sandboxInheritWarning")}</span>
          <div className={styles.confirmActions}>
            <button type="button" className={styles.secondary} autoFocus disabled={saving} onClick={() => setAsking(null)}>{t("action.cancel")}</button>
            <button type="button" className={styles.danger} disabled={saving} onClick={asking === "reset" ? handleReset : handleInherit}>
              {t(asking === "reset" ? "agent.sandboxReset" : "agent.sandboxClearOverride")}
            </button>
          </div>
        </div>
      ) : changed ? (
        <div className={styles.removeRow}>
          <button type="button" className={styles.dangerText} onClick={() => setAsking("reset")}>{t("agent.sandboxReset")}</button>
        </div>
      ) : null}

      {dirty || justSaved ? (
        <div className={styles.saveBar}>
          <span role="status" className={localError === null ? styles.saveBarText : `${styles.saveBarText} ${styles.bad}`}>
            {localError ?? t(dirty ? "settings.unsaved" : "agent.sandboxSaved")}
          </span>
          {dirty ? (
            <>
              <button type="button" className={styles.secondary} disabled={saving} onClick={() => setRevision((n) => n + 1)}>{t("settings.discard")}</button>
              <button type="button" className={styles.primary} disabled={saving} onClick={handleSave}>{saving ? t("settings.saving") : t("action.save")}</button>
            </>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
