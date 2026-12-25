/** 新增 / 编辑一个自定义 Agent：一行启动命令、一个名字，标识自动生成。 */

import { useEffect, useState } from "react";
import type { CustomAgent } from "../../../shared/domain/custom-agent.js";
import { t } from "../../locale/index.js";
import { useClientState, useStore } from "../../render/SessionProvider.js";
import { useUnsaved } from "../settings/guard.js";
import { SubHead } from "../settings/parts.js";
import styles from "../settings/rows.module.css";
import { deriveId, joinCommand, splitCommand } from "../settings/text.js";

interface Draft {
  readonly label: string;
  readonly protocol: CustomAgent["protocol"];
  readonly command: string;
  readonly enabled: boolean;
}

const toDraft = (agent: CustomAgent | null): Draft =>
  agent === null
    ? { label: "", protocol: "acp", command: "", enabled: true }
    : { label: agent.label, protocol: agent.protocol, command: joinCommand([agent.binary, ...agent.args]), enabled: agent.enabled };

export function CustomAgentForm({ agent, onBack, onSaved }: {
  /** null = 新增。 */
  readonly agent: CustomAgent | null;
  readonly onBack: () => void;
  readonly onSaved: () => void;
}): JSX.Element {
  const state = useClientState();
  const store = useStore();
  const savedKey = JSON.stringify(toDraft(agent));
  const [draft, setDraft] = useState<Draft>(() => toDraft(agent));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty = JSON.stringify(draft) !== savedKey;
  useUnsaved(dirty);
  useEffect(() => setDraft(JSON.parse(savedKey) as Draft), [savedKey]);

  const set = (part: Partial<Draft>): void => {
    setError(null);
    setDraft((prev) => ({ ...prev, ...part }));
  };

  const save = async (): Promise<void> => {
    if (saving) return;
    const [binary, ...args] = splitCommand(draft.command) ?? [];
    if (binary === undefined || binary === "") return setError(t("settings.commandInvalid"));
    const taken = new Set([...state.agents, ...state.customAgents].map((item) => item.id));
    const label = draft.label.trim() === "" ? binary : draft.label.trim();
    setSaving(true);
    const saved = await store.saveCustomAgent({
      id: agent?.id ?? deriveId(label, taken, "agent"),
      label,
      protocol: draft.protocol,
      binary,
      args,
      enabled: draft.enabled,
    });
    setSaving(false);
    if (saved) onSaved();
  };

  return (
    <>
      <SubHead title={agent === null ? t("agent.customAdd") : agent.label} onBack={onBack} />
      <form className={styles.form} onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <label className={styles.field}>
          <span>{t("agent.customCommand")}</span>
          <input value={draft.command} autoFocus={agent === null} spellCheck={false} placeholder="my-agent --acp" onChange={(event) => set({ command: event.target.value })} />
          <span className={styles.hint}>{t("agent.customCommandHint")}</span>
        </label>
        <label className={styles.field}>
          <span>{t("agent.customLabel")}</span>
          <input value={draft.label} placeholder={splitCommand(draft.command)?.[0] ?? ""} onChange={(event) => set({ label: event.target.value })} />
        </label>
        <div className={styles.field}>
          <span>{t("agent.customProtocol")}</span>
          <div className={styles.choices} role="radiogroup" aria-label={t("agent.customProtocol")}>
            {([["acp", t("agent.customProtocolAcp")], ["command", t("agent.customProtocolCommand")]] as const).map(([value, label]) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={draft.protocol === value}
                className={draft.protocol === value ? `${styles.choice} ${styles.choiceOn}` : styles.choice}
                onClick={() => set({ protocol: value })}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        {agent === null ? null : (
          <label className={styles.checkbox}>
            <input type="checkbox" checked={draft.enabled} onChange={(event) => set({ enabled: event.target.checked })} />
            <span>{t("agent.customEnabled")}</span>
          </label>
        )}
        {error === null ? null : <p role="alert" className={`${styles.hint} ${styles.bad}`}>{error}</p>}
        {agent === null || dirty ? (
          <div className={styles.formActions}>
            <button type="submit" className={styles.primary} disabled={saving || draft.command.trim() === ""}>{saving ? t("settings.saving") : t("action.save")}</button>
          </div>
        ) : null}
      </form>
    </>
  );
}
