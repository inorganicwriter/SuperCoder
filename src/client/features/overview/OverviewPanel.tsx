/**
 * 右侧概览：当前对话在哪个环境里跑、工作区改了什么、派出去的任务到哪一步。
 * 每一行都是入口，点开对应的面板或设置。
 */

import type { ReactNode } from "react";
import { userModels } from "../../../shared/domain/model.js";
import { t } from "../../locale/index.js";
import { Icon, type IconName } from "../../render/Icon.js";
import { useClientState } from "../../render/SessionProvider.js";
import { TASK_STATE_KEY } from "../conversation/TaskCard.js";
import type { GitSummary } from "../explorer/git-status.js";
import styles from "./overview.module.css";

function Row({ icon, onClick, children, detail }: {
  readonly icon: IconName;
  readonly onClick: () => void;
  readonly children: ReactNode;
  readonly detail?: ReactNode;
}): JSX.Element {
  return (
    <button type="button" className={styles.row} onClick={onClick}>
      <Icon name={icon} />
      <span className={styles.main}>{children}</span>
      {detail === undefined ? null : <span className={styles.detail}>{detail}</span>}
    </button>
  );
}

export function OverviewPanel({
  git,
  onWorkspaces,
  onChanges,
  onCapsules,
  onTasks,
  onSettings,
}: {
  readonly git: GitSummary | null;
  readonly onWorkspaces: () => void;
  readonly onChanges: () => void;
  readonly onCapsules: () => void;
  readonly onTasks: () => void;
  readonly onSettings: (section: "agents" | "models" | "mcp") => void;
}): JSX.Element {
  const state = useClientState();
  const workspace = state.workspaces.find((item) => item.id === state.activeWorkspaceId);
  const agents = state.agents.filter((agent) => agent.installed && agent.level !== 4).length;

  return (
    <aside className={styles.panel} aria-label={t("overview.title")}>
      <section>
        <h2 className={styles.heading}>{t("overview.environment")}</h2>
        <Row icon="folder" onClick={onWorkspaces}>
          {workspace === undefined ? (
            t("workspace.none")
          ) : (
            <span title={workspace.path}>
              {workspace.name} <span className={styles.path}>· {workspace.path}</span>
            </span>
          )}
        </Row>
        {git?.isRepo === true && git.branch !== "" ? (
          <Row icon="branch" onClick={onChanges}>{git.branch}</Row>
        ) : null}
        <Row icon="layers" onClick={onCapsules} detail={state.capsules.length}>{t("nav.sharedContext")}</Row>
        <Row icon="agent" onClick={() => onSettings("agents")} detail={agents}>{t("nav.agents")}</Row>
        <Row icon="model" onClick={() => onSettings("models")} detail={userModels(state.models).length}>{t("nav.modelList")}</Row>
        <Row icon="plug" onClick={() => onSettings("mcp")} detail={state.servers.length}>{t("nav.mcpService")}</Row>
      </section>

      {workspace === undefined ? null : (
        <section>
          <h2 className={styles.heading}>{t("overview.changes")}</h2>
          {git === null || !git.isRepo ? (
            <p className={styles.note}>{git === null ? t("explorer.gitLoading") : t("explorer.notRepo")}</p>
          ) : git.changes.length === 0 ? (
            <p className={styles.note}>{git.error ?? t("explorer.noChanges")}</p>
          ) : (
            <Row icon="diff" onClick={onChanges} detail={t("overview.files").replace("{n}", String(git.changes.length))}>
              <span className={styles.added}>+{git.additions.toLocaleString()}</span>{" "}
              <span className={styles.deleted}>−{git.deletions.toLocaleString()}</span>
            </Row>
          )}
        </section>
      )}

      {state.tasks.length === 0 ? null : (
        <section>
          <h2 className={styles.heading}>{t("nav.tasks")}</h2>
          {state.tasks.map((task) => (
            <Row key={task.taskId} icon="tasks" onClick={onTasks} detail={t(TASK_STATE_KEY[task.state])}>
              {task.goal}
            </Row>
          ))}
        </section>
      )}
    </aside>
  );
}
