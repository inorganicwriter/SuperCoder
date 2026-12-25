/** 一个 Agent 的设置：模型与权限改了就生效；命令与沙箱要按保存。 */

import { useEffect, useState } from "react";
import type { CustomAgent } from "../../../shared/domain/custom-agent.js";
import type { ProviderModel, ProviderStatus } from "../../../shared/domain/provider.js";
import { t } from "../../locale/index.js";
import { useClientState, useStore } from "../../render/SessionProvider.js";
import { Select } from "../../render/Select.js";
import { RemoveRow, SubHead } from "../settings/parts.js";
import styles from "../settings/rows.module.css";
import { AgentSandboxEditor } from "./AgentSandboxEditor.js";
import { CustomAgentForm } from "./CustomAgentForm.js";
import { buildModelOptions } from "./model-options.js";

const VIA = { 1: "agent.via1", 2: "agent.via2", 3: "agent.via3", 4: "agent.via4" } as const;
/** 只有这几家能用 SuperCoder 里配置的模型（由宿主注入地址与密钥）。 */
const TAKES_PROFILES = ["opencode", "codex", "deepseek-harness"];

export function AgentDetail({ agent, custom, onBack }: {
  readonly agent: ProviderStatus | null;
  readonly custom: CustomAgent | null;
  readonly onBack: () => void;
}): JSX.Element {
  const store = useStore();
  const runnable = agent !== null && agent.installed && agent.level !== null && agent.level !== 4;
  const editable = agent !== null && (runnable || agent.sandboxCapabilities?.docker === true);
  return (
    <div className={styles.panel}>
      {custom === null ? (
        <SubHead title={agent?.label ?? ""} onBack={onBack}>
          {agent !== null && agent.level !== null ? <span className={styles.badge}>{t(VIA[agent.level])}</span> : null}
        </SubHead>
      ) : (
        <CustomAgentForm agent={custom} onBack={onBack} onSaved={() => undefined} />
      )}
      {agent !== null && !agent.installed && custom === null ? <p className={styles.notice}>{agent.reason ?? t("agent.missing")}</p> : null}
      {agent !== null && agent.installed && agent.reason !== undefined ? <p className={styles.hint}>{agent.reason}</p> : null}
      {runnable ? <AgentBasics agent={agent} /> : null}
      {editable ? <AgentSandboxEditor agent={agent} /> : null}
      {custom === null ? null : (
        <RemoveRow
          label={t("agent.customRemove")}
          warning={t("agent.customRemoveWarning")}
          onRemove={async () => { if (await store.removeCustomAgent(custom.id)) onBack(); }}
        />
      )}
    </div>
  );
}

function AgentBasics({ agent }: { readonly agent: ProviderStatus }): JSX.Element {
  const store = useStore();
  const state = useClientState();
  const [models, setModels] = useState<ProviderModel[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const workspaceId = state.activeWorkspaceId;
  const selected = agent.selectedModel ?? "";

  useEffect(() => {
    if (workspaceId === "") return;
    let current = true;
    setLoading(true);
    void store.listAgentModels(agent.id).then((items) => {
      if (!current) return;
      setLoading(false);
      if (items !== null) setModels(items);
    });
    return () => { current = false; };
  }, [agent.id, attempt, store, workspaceId]);

  const options = buildModelOptions({
    placeholder: t("agent.modelPlaceholder"),
    native: models ?? [],
    profiles: TAKES_PROFILES.includes(agent.id) ? state.models.filter((item) => item.kind === "openai-compatible" || item.kind === "deepseek") : [],
    selected,
    texts: {
      nativeGroup: t("agent.nativeModels"),
      profileGroup: t("agent.modelProfile"),
      inUse: t("agent.modelSelected"),
      saved: t("agent.modelSaved"),
    },
  });

  return (
    <section className={styles.section}>
      <div className={styles.field}>
        <span>{t("agent.modelLabel")}</span>
        <Select
          value={selected}
          ariaLabel={t("agent.modelLabel")}
          options={options}
          filterPlaceholder={t("agent.modelFilter")}
          onChange={(next) => void store.setAgentModel(agent.id, next === "" ? null : next)}
        />
        {workspaceId === "" ? <span className={styles.hint}>{t("agent.modelNeedsWorkspace")}</span> : (
          <span className={styles.sectionHead}>
            <span className={styles.hint}>
              {loading ? t("agent.modelLoading") : models?.length === 0 ? t("agent.modelNone") : t("agent.appliesNow")}
            </span>
            {loading ? null : <button type="button" className={styles.textButton} onClick={() => setAttempt((n) => n + 1)}>{t("agent.modelReload")}</button>}
          </span>
        )}
      </div>
      <div className={styles.field}>
        <span>{t("agent.permissionLabel")}</span>
        {agent.permissionPolicy === undefined ? <span className={styles.hint}>{t("agent.permissionByTask")}</span> : (
          <Select
            value={agent.permissionPolicy}
            ariaLabel={t("agent.permissionLabel")}
            options={[{ value: "allow", label: t("agent.permissionAllow") }, { value: "deny", label: t("agent.permissionDeny") }]}
            onChange={(next) => void store.setAgentPermission(agent.id, next as "allow" | "deny")}
          />
        )}
      </div>
    </section>
  );
}
