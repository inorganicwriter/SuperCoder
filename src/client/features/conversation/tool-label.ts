/** 工具在界面上的名字、这次调用的关键参数，以及可读的输出。 */

import { t } from "../../locale/index.js";

const LABEL_KEY = {
  list_available_agents: "tool.listAgents",
  dispatch_task: "tool.dispatch",
  query_task_status: "tool.taskStatus",
  list_agent_sessions: "tool.agentSessions",
  read_agent_session: "tool.readSession",
  manage_context_capsule: "tool.capsule",
  run_workspace_verification: "tool.command",
  ask_user_decision: "tool.ask",
} as const;

export function toolLabel(name: string): string {
  const key = (LABEL_KEY as Readonly<Record<string, (typeof LABEL_KEY)[keyof typeof LABEL_KEY] | undefined>>)[name];
  if (key !== undefined) return t(key);
  // 外部工具叫 mcp__服务__工具。
  return name.startsWith("mcp__") ? name.slice(5).split("__").join(" · ") : name;
}

/** 一眼能认出这次调用在干什么的那个参数；没有就返回空串。 */
export function toolSubject(args: unknown): string {
  if (typeof args !== "object" || args === null) return "";
  const record = args as Record<string, unknown>;
  for (const key of ["custom_cmd", "command", "path", "file_path", "query", "url", "title", "task_id", "agent_id"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return "";
}

const MAX_OUTPUT = 8_000;

export function toolOutput(value: unknown): string {
  let text: string;
  if (typeof value === "string") text = value;
  else if (typeof value === "object" && value !== null && ("stdout" in value || "stderr" in value)) {
    const { stdout, stderr } = value as { stdout?: unknown; stderr?: unknown };
    text = [stdout, stderr].filter((part): part is string => typeof part === "string" && part.trim() !== "").join("\n");
  } else {
    text = value === undefined || value === null || JSON.stringify(value) === "{}" ? "" : JSON.stringify(value, null, 2);
  }
  // 命令的结论在末尾，所以留尾部。
  return text.length > MAX_OUTPUT ? `…\n${text.slice(-MAX_OUTPUT)}` : text.trimEnd();
}
