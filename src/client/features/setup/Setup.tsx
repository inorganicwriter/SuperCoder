/**
 * 首次引导：定好谁主导对话、选好项目文件夹，就能开始。
 *
 * 占用对话区而不是弹窗，侧栏和设置照常可用；两步不分先后，做完的收成一行。
 * 两步都好了由 App 换成输入框，这里没有"完成"按钮。
 */

import { useEffect, useState, type ReactNode } from "react";
import { userModels, type ModelTestResult } from "../../../shared/domain/model.js";
import { getLocale, t, type Locale } from "../../locale/index.js";
import { isRunnable, leadStatus } from "../../object/lead.js";
import { Icon } from "../../render/Icon.js";
import { useClientState, useStore } from "../../render/SessionProvider.js";
import { ModelForm } from "../models/ModelForm.js";
import rows from "../settings/rows.module.css";
import { FolderPicker } from "../workspaces/FolderPicker.js";
import styles from "./setup.module.css";

export function Setup({ onHold, onLocale, onOpenWorkspaces }: {
  /** 正在填模型、看测试结果或重新选：这时即使两步都已满足，也先别把页面换掉。 */
  readonly onHold: (hold: boolean) => void;
  readonly onLocale: (locale: Locale) => void;
  readonly onOpenWorkspaces: () => void;
}): JSX.Element {
  const state = useClientState();
  const workspace = state.workspaces.find((item) => item.id === state.activeWorkspaceId);
  const other: Locale = getLocale() === "zh-CN" ? "en" : "zh-CN";

  return (
    <div className={styles.page}>
      <div className={styles.head}>
        <h2 className={styles.title}>{t("setup.title")}</h2>
        <button type="button" className={rows.textButton} lang={other} onClick={() => onLocale(other)}>
          {t(other === "en" ? "settings.langEn" : "settings.langZh")}
        </button>
      </div>
      <p className={styles.desc}>{t("setup.desc")}</p>
      <ol className={styles.steps}>
        <LeadStep onHold={onHold} />
        <Step
          number={2}
          title={t("setup.folder")}
          desc={t("setup.folderDesc")}
          summary={workspace === undefined ? null : <span title={workspace.path}>{workspace.path}</span>}
          onChange={onOpenWorkspaces}
        >
          <FolderPicker primary />
        </Step>
      </ol>
    </div>
  );
}

function Step({ number, title, desc, summary, onChange, children }: {
  readonly number: number;
  readonly title: string;
  readonly desc: string;
  /** 非空 = 这一步已完成，收成一行。 */
  readonly summary: ReactNode;
  readonly onChange: () => void;
  readonly children: ReactNode;
}): JSX.Element {
  const done = summary !== null;
  return (
    <li className={styles.step}>
      <span className={done ? `${styles.number} ${styles.numberDone}` : styles.number} aria-hidden="true">
        {done ? <Icon name="check" size={14} /> : number}
      </span>
      <div className={styles.body}>
        <h3 className={styles.stepTitle}>{title}</h3>
        {done ? (
          <div className={styles.summary}>
            {summary}
            <button type="button" className={rows.textButton} onClick={onChange}>{t("setup.change")}</button>
          </div>
        ) : (
          <>
            <p className={styles.stepDesc}>{desc}</p>
            {children}
          </>
        )}
      </div>
    </li>
  );
}

/** `form`：填模型；`testing` / `failed`：保存后马上试一次，密钥填错当场就知道。 */
type Stage =
  | { readonly name: "choose" }
  | { readonly name: "form"; readonly id: string | null }
  | { readonly name: "testing"; readonly id: string }
  | { readonly name: "failed"; readonly id: string; readonly result: ModelTestResult };

function LeadStep({ onHold }: { readonly onHold: (hold: boolean) => void }): JSX.Element {
  const state = useClientState();
  const store = useStore();
  const [stage, setStage] = useState<Stage>({ name: "choose" });
  /** 已经选好、又点了"更改"。 */
  const [changing, setChanging] = useState(false);
  const [busy, setBusy] = useState(false);

  const holding = stage.name !== "choose" || changing;
  useEffect(() => {
    onHold(holding);
    return () => onHold(false);
  }, [holding, onHold]);

  const profiles = userModels(state.models);
  const model = profiles.find((item) => item.default) ?? profiles[0];
  const ready = leadStatus(state) === "ready";
  const leadId = state.superagent.kind === "agent" ? state.superagent.agentId : null;
  const leadName = leadId === null ? model?.label : (state.agents.find((agent) => agent.id === leadId)?.label ?? leadId);
  const runnable = state.agents.filter(isRunnable);

  const choose = async (action: () => Promise<boolean>): Promise<void> => {
    if (busy) return;
    setBusy(true);
    if (await action()) setChanging(false);
    setBusy(false);
  };

  const saved = async (id: string): Promise<void> => {
    setStage({ name: "testing", id });
    if (store.snapshot().superagent.kind === "agent") await store.setSuperagent({ kind: "model" });
    const result = await store.testModel(id);
    // 没通过时，从表单返回要回到选择列表，而不是带着坏的设置进对话。
    setChanging(!result.ok);
    setStage(result.ok ? { name: "choose" } : { name: "failed", id, result });
  };

  const pickModel = (): void => {
    if (model?.hasKey === true) void choose(() => store.setSuperagent({ kind: "model" }));
    // 加过但缺密钥的，接着把那一个填完。
    else setStage({ name: "form", id: model?.id ?? null });
  };

  const settled = stage.name === "choose" && ready && !changing;
  return (
    <Step
      number={1}
      title={t("setup.lead")}
      desc={t("setup.leadDesc")}
      summary={settled ? <span>{leadName}</span> : null}
      onChange={() => setChanging(true)}
    >
      {stage.name === "form" ? (
        <div className={styles.card}>
          <ModelForm
            profile={stage.id === null ? null : (profiles.find((item) => item.id === stage.id) ?? null)}
            onBack={() => setStage({ name: "choose" })}
            onSaved={(id) => void saved(id)}
          />
        </div>
      ) : stage.name === "testing" ? (
        <p className={rows.hint} role="status">{t("model.testing")}</p>
      ) : stage.name === "failed" ? (
        <div className={styles.failed} role="alert">
          <span>{stage.result.message}</span>
          <div className={styles.failedActions}>
            <button type="button" className={rows.primary} onClick={() => setStage({ name: "form", id: stage.id })}>{t("setup.fixModel")}</button>
            <button type="button" className={rows.secondary} onClick={() => { setChanging(false); setStage({ name: "choose" }); }}>{t("setup.keepModel")}</button>
          </div>
        </div>
      ) : (
        <>
          <ul className={rows.list}>
            {runnable.map((agent) => (
              <Choice
                key={agent.id}
                name={agent.label}
                note={t("setup.agentNote")}
                disabled={busy}
                onPick={() => void choose(() => store.setSuperagent({ kind: "agent", agentId: agent.id }))}
              />
            ))}
            <Choice
              name={model?.hasKey === true ? model.label : t("setup.model")}
              note={model?.hasKey === true ? model.model : t(runnable.length === 0 && state.agentsLoaded ? "setup.modelOnlyNote" : "setup.modelNote")}
              disabled={busy}
              onPick={pickModel}
            />
          </ul>
          <Detection found={runnable.length} />
        </>
      )}
    </Step>
  );
}

function Choice({ name, note, disabled, onPick }: {
  readonly name: string;
  readonly note: string;
  readonly disabled: boolean;
  readonly onPick: () => void;
}): JSX.Element {
  return (
    <li className={rows.row}>
      <button type="button" className={rows.open} disabled={disabled} onClick={onPick}>
        <span className={rows.name}>{name}</span>
        <span className={rows.hint}>{note}</span>
      </button>
      <span className={rows.chevron}><Icon name="forward" size={14} /></span>
    </li>
  );
}

/** 本机 Agent 的查找情况：在查、没找到，或装好后再查一次。 */
function Detection({ found }: { readonly found: number }): JSX.Element {
  const { agentsLoaded } = useClientState();
  const store = useStore();
  const [refreshing, setRefreshing] = useState(false);
  const looking = !agentsLoaded || refreshing;
  return (
    <div className={styles.detection}>
      <span className={rows.hint} role="status">
        {looking ? t("setup.looking") : found === 0 ? t("setup.noAgent") : t("setup.moreAgents")}
      </span>
      {looking ? null : (
        <button
          type="button"
          className={rows.textButton}
          onClick={() => {
            setRefreshing(true);
            void store.refreshAgents().finally(() => setRefreshing(false));
          }}
        >
          {t("agent.redetect")}
        </button>
      )}
    </div>
  );
}
