/**
 * Agent 页：先定谁主导对话，再是能用的 Agent；没装的收在最后。点一行进子页改设置。
 */

import { useState } from "react";
import type { ProviderStatus } from "../../../shared/domain/provider.js";
import { t } from "../../locale/index.js";
import { Icon } from "../../render/Icon.js";
import { useClientState, useStore } from "../../render/SessionProvider.js";
import { Select, type SelectOption } from "../../render/Select.js";
import { PageHead } from "../settings/parts.js";
import styles from "../settings/rows.module.css";
import { AgentDetail } from "./AgentDetail.js";
import { CustomAgentForm } from "./CustomAgentForm.js";
import { describeSelection } from "./model-options.js";

/** 能派任务的：装好了，且不是只能读历史。 */
export const isRunnable = (agent: ProviderStatus): boolean => agent.installed && agent.level !== null && agent.level !== 4;

const NETWORK_BADGE = { inherit: null, direct: "agent.badgeDirect", proxy: "agent.badgeProxy", offline: "agent.badgeOffline" } as const;

export function AgentPanel(): JSX.Element {
  const state = useClientState();
  const store = useStore();
  /** null = 列表；"" = 新增自定义 Agent；其余是 Agent id。 */
  const [open, setOpen] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  if (open === "") {
    return (
      <div className={styles.panel}>
        <CustomAgentForm agent={null} onBack={() => setOpen(null)} onSaved={() => setOpen(null)} />
      </div>
    );
  }
  const agent = state.agents.find((item) => item.id === open);
  const custom = state.customAgents.find((item) => item.id === open);
  if (agent !== undefined || custom !== undefined) {
    return <AgentDetail key={open} agent={agent ?? null} custom={custom ?? null} onBack={() => setOpen(null)} />;
  }

  const ready = state.agents.filter((item) => item.installed && item.level !== null);
  const missing = state.agents.filter((item) => !ready.includes(item) && !state.customAgents.some((own) => own.id === item.id));
  // 停用的或启动不了的自定义 Agent 也要看得见，否则没有地方把它改好。
  const idle = state.customAgents.filter((own) => !ready.some((item) => item.id === own.id));

  return (
    <div className={styles.panel}>
      <PageHead title={t("settings.agents")} desc={t("settings.agentsDesc")}>
        <button type="button" className={styles.secondary} disabled={refreshing} onClick={() => {
          setRefreshing(true);
          void store.refreshAgents().finally(() => setRefreshing(false));
        }}>{refreshing ? t("agent.refreshing") : t("agent.redetect")}</button>
        <button type="button" className={styles.primary} onClick={() => setOpen("")}>{t("agent.customAdd")}</button>
      </PageHead>
      <LeadPicker />
      {ready.length === 0 && idle.length === 0 ? <p className={styles.empty}>{t("agent.none")}</p> : (
        <ul className={styles.list}>
          {ready.map((item) => (
            <AgentRow key={item.id} label={item.label} dot={isRunnable(item) ? styles.dotOk : undefined} onOpen={() => setOpen(item.id)}>
              <AgentSummary agent={item} />
            </AgentRow>
          ))}
          {idle.map((own) => (
            <AgentRow key={own.id} label={own.label} onOpen={() => setOpen(own.id)}>
              <span className={styles.hint}>
                {own.enabled ? (state.agents.find((item) => item.id === own.id)?.reason ?? t("agent.missing")) : t("agent.customDisabled")}
              </span>
            </AgentRow>
          ))}
        </ul>
      )}
      {missing.length === 0 ? null : (
        <details>
          <summary className={styles.detailsSummary}>{t("agent.missingCount").replace("{n}", String(missing.length))}</summary>
          <ul className={`${styles.list} ${styles.missing}`}>
            {missing.map((item) => (
              <AgentRow key={item.id} label={item.label} onOpen={() => setOpen(item.id)}>
                {item.reason === undefined ? null : <span className={styles.hint}>{item.reason}</span>}
              </AgentRow>
            ))}
          </ul>
        </details>
      )}
      <Cleanup />
    </div>
  );
}

function AgentRow({ label, dot, onOpen, children }: {
  readonly label: string;
  readonly dot?: string | undefined;
  readonly onOpen: () => void;
  readonly children: React.ReactNode;
}): JSX.Element {
  return (
    <li className={styles.row}>
      <span className={dot === undefined ? styles.dot : `${styles.dot} ${dot}`} aria-hidden="true" />
      <button type="button" className={styles.open} onClick={onOpen}>
        <span className={styles.name}>{label}</span>
        {children}
      </button>
      <span className={styles.chevron}><Icon name="forward" size={14} /></span>
    </li>
  );
}

/** 一行说清现在的设置：用什么模型，网络与隔离有没有改过。 */
function AgentSummary({ agent }: { readonly agent: ProviderStatus }): JSX.Element {
  const { models } = useClientState();
  if (!isRunnable(agent)) return <span className={styles.meta}>{t("agent.historyOnly")}</span>;
  const selected = agent.selectedModel ?? "";
  const profile = models.find((model) => `profile:${model.id}` === selected);
  const badge = NETWORK_BADGE[agent.sandbox?.network.mode ?? "inherit"];
  const parts = [
    selected === "" ? t("agent.modelPlaceholder") : (profile?.label ?? describeSelection(selected)),
    ...(badge === null ? [] : [t(badge)]),
    ...(agent.sandbox?.workspace.isolation === "worktree" ? [t("agent.badgeWorktree")] : []),
    ...(agent.sandbox?.backend.kind === "docker" ? [t("agent.badgeDocker")] : []),
  ];
  return <span className={styles.meta}>{parts.join(" · ")}</span>;
}

function LeadPicker(): JSX.Element {
  const state = useClientState();
  const store = useStore();
  const lead = state.superagent.kind === "agent" ? state.superagent.agentId : "";
  const model = state.models.find((item) => item.default);
  const runnable = state.agents.filter(isRunnable);
  const options: SelectOption[] = [
    { value: "", label: t("agent.leadModel"), hint: model?.label ?? t("model.noModel") },
    ...runnable.map((agent) => ({ value: agent.id, label: agent.label, group: t("agent.leadAgents") })),
  ];
  if (lead !== "" && !runnable.some((agent) => agent.id === lead)) {
    options.push({ value: lead, label: state.agents.find((agent) => agent.id === lead)?.label ?? lead, hint: t("agent.leadUnavailable") });
  }
  return (
    <div className={styles.field}>
      <span>{t("agent.lead")}</span>
      <Select
        value={lead}
        ariaLabel={t("agent.lead")}
        options={options}
        onChange={(next) => void store.setSuperagent(next === "" ? { kind: "model" } : { kind: "agent", agentId: next })}
      />
      <span className={styles.hint}>{t("agent.superagentHint")}</span>
    </div>
  );
}

function Cleanup(): JSX.Element {
  const store = useStore();
  const [cleaning, setCleaning] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const clean = async (): Promise<void> => {
    setCleaning(true);
    setMessage(null);
    const result = await store.cleanupSandboxes(false);
    setCleaning(false);
    if (result === null) return;
    setMessage(
      result.worktreesRemoved + result.containersRemoved + result.tempDirsRemoved === 0
        ? t("agent.cleanupNone")
        : t("agent.cleanupResult")
            .replace("{worktrees}", String(result.worktreesRemoved))
            .replace("{containers}", String(result.containersRemoved))
            .replace("{dirs}", String(result.tempDirsRemoved)),
    );
  };
  return (
    <div className={styles.section}>
      <div className={styles.sectionHead}>
        <span className={styles.hint} role="status">{message ?? t("agent.cleanupHint")}</span>
        <button type="button" className={styles.textButton} disabled={cleaning} onClick={() => void clean()}>
          {cleaning ? t("agent.cleanupRunning") : t("agent.cleanupBtn")}
        </button>
      </div>
    </div>
  );
}
