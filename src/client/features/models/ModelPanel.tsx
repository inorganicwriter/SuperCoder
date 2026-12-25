/**
 * 模型页：列表 → 点一行进表单。
 *
 * 保存后立刻测一次，结果写在那一行上：能不能用不必等到发消息才知道。
 * 密钥只发 `secret.set`，从不出现在回包与日志里；表单里只说"已保存"。
 */

import { useState } from "react";
import { userModels, type ModelProfileView, type ModelTestResult } from "../../../shared/domain/model.js";
import { t } from "../../locale/index.js";
import { Icon } from "../../render/Icon.js";
import { useClientState, useStore } from "../../render/SessionProvider.js";
import { PageHead } from "../settings/parts.js";
import styles from "../settings/rows.module.css";
import { ModelForm } from "./ModelForm.js";

export function ModelPanel(): JSX.Element {
  const state = useClientState();
  const store = useStore();
  // 侧栏徽标数的是同一个集合（见 shared/domain/model.ts 的 userModels）。
  const profiles = userModels(state.models);
  /** null = 列表；"" = 新增；其余是正在编辑的档案 id。 */
  const [editing, setEditing] = useState<string | null>(null);
  const [testing, setTesting] = useState<ReadonlySet<string>>(new Set());
  const [results, setResults] = useState<Readonly<Record<string, ModelTestResult>>>({});

  const test = (id: string): void => {
    setTesting((prev) => new Set(prev).add(id));
    void store.testModel(id).then((result) => {
      setResults((prev) => ({ ...prev, [id]: result }));
      setTesting((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    });
  };

  const target = profiles.find((profile) => profile.id === editing);
  if (editing === "" || target !== undefined) {
    return (
      <ModelForm
        key={editing}
        profile={target ?? null}
        onBack={() => setEditing(null)}
        onSaved={(id) => {
          setEditing(null);
          test(id);
        }}
      />
    );
  }

  const lead = state.superagent.kind === "agent" ? state.superagent.agentId : null;
  return (
    <div className={styles.panel}>
      <PageHead title={t("settings.models")} desc={t("settings.modelsDesc")}>
        <button type="button" className={styles.primary} onClick={() => setEditing("")}>{t("model.add")}</button>
      </PageHead>
      {lead !== null && profiles.length > 0 ? (
        <div className={styles.notice}>
          <span>{t("model.leadByAgent").replace("{agent}", state.agents.find((agent) => agent.id === lead)?.label ?? lead)}</span>
          <button type="button" className={styles.secondary} onClick={() => void store.setSuperagent({ kind: "model" })}>{t("model.useModel")}</button>
        </div>
      ) : null}
      {profiles.length === 0 ? <p className={styles.empty}>{t("model.emptyHint")}</p> : (
        <ul className={styles.list}>
          {profiles.map((profile) => (
            <li key={profile.id} className={styles.row}>
              <button type="button" className={styles.open} onClick={() => setEditing(profile.id)}>
                <span className={styles.titleLine}>
                  <span className={styles.name}>{profile.label}</span>
                  {profile.default ? <span className={styles.badge}>{t("model.default")}</span> : null}
                </span>
                <span className={styles.meta}>{profile.model} · {hostOf(profile.baseUrl)}</span>
                <ModelStatus profile={profile} testing={testing.has(profile.id)} result={results[profile.id]} />
              </button>
              <div className={styles.actions}>
                {profile.default ? null : (
                  <button type="button" className={styles.textButton} onClick={() => void store.saveModel({ ...profile, default: true })}>
                    {t("model.setDefault")}
                  </button>
                )}
                {profile.hasKey ? (
                  <button type="button" className={styles.textButton} disabled={testing.has(profile.id)} onClick={() => test(profile.id)}>
                    {t("action.test")}
                  </button>
                ) : null}
              </div>
              <span className={styles.chevron}><Icon name="forward" size={14} /></span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ModelStatus({ profile, testing, result }: {
  readonly profile: ModelProfileView;
  readonly testing: boolean;
  readonly result: ModelTestResult | undefined;
}): JSX.Element | null {
  if (testing) return <span className={styles.hint} role="status">{t("model.testing")}</span>;
  if (!profile.hasKey) return <span className={styles.warn}>{t("model.keyMissingHint")}</span>;
  if (result === undefined) return null;
  return <span role="status" className={`${styles.status} ${result.ok ? styles.ok : styles.bad}`}>{result.message}</span>;
}

function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}
