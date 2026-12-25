/** 谁主导对话、现在能不能用：首次引导、输入框和 Agent 页用同一套判断。 */

import { userModels } from "../../shared/domain/model.js";
import type { ProviderStatus } from "../../shared/domain/provider.js";
import type { ClientState } from "./store.js";

/** 能派任务的：装好了，且不是只能读历史。 */
export const isRunnable = (agent: ProviderStatus): boolean => agent.installed && agent.level !== null && agent.level !== 4;

/** `checking`：主导者是外部 Agent，而本机 Agent 还没查完，先不下结论。 */
export type LeadStatus = "ready" | "checking" | "noModel" | "noKey" | "agentUnavailable";

export function leadStatus(state: Pick<ClientState, "superagent" | "agents" | "agentsLoaded" | "models">): LeadStatus {
  const { superagent } = state;
  if (superagent.kind === "agent") {
    const agent = state.agents.find((item) => item.id === superagent.agentId);
    if (agent !== undefined && isRunnable(agent)) return "ready";
    return state.agentsLoaded ? "agentUnavailable" : "checking";
  }
  const profiles = userModels(state.models);
  if (profiles.length === 0) return "noModel";
  return profiles.find((profile) => profile.default)?.hasKey === false ? "noKey" : "ready";
}

/**
 * 要不要显示首次引导。只看实际缺什么，不记"已看过"：缺工作区就没法开始；
 * 已经有对话的人只是主导者失效，由输入框下面的提示带去设置，不把对话盖住。
 */
export function needsSetup(
  state: Pick<ClientState, "loaded" | "workspaces" | "activeWorkspaceId" | "allSessions" | "superagent" | "agents" | "agentsLoaded" | "models">,
): boolean {
  if (!state.loaded) return false;
  if (!state.workspaces.some((item) => item.id === state.activeWorkspaceId)) return true;
  const lead = leadStatus(state);
  return state.allSessions.length === 0 && lead !== "ready" && lead !== "checking";
}
