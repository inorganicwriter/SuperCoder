/**
 * 一次审批到底批准了什么：给人看的内容（detail），以及"不再询问"记住的范围（key）。
 *
 * 两者从同一份参数算出来。只按工具名记的话，放行一次 `pnpm test`，
 * 之后模型自拟的任何命令都不再询问。
 */

import { DispatchTaskParams, resolveDispatchMode } from "../../shared/domain/builtin-tools.js";

export interface ApprovalSubject {
  readonly key: string;
  readonly detail: string;
}

/** `args` 必须是已经通过校验的参数。 */
export function approvalSubject(toolName: string, args: unknown, verificationCommand: () => string): ApprovalSubject {
  if (toolName === "run_workspace_verification") {
    const command = (args as { custom_cmd?: string }).custom_cmd ?? verificationCommand();
    return { key: command, detail: command };
  }
  if (toolName === "dispatch_task") {
    // 指令每次都不同，按全文记等于没记；并行派发给多个 Agent 时也要能一次放行。
    // 会改变风险的是读写权限，所以只读的放行不能带出可写的。
    const task = DispatchTaskParams.parse(args);
    const mode = resolveDispatchMode(task.task_type, task.allow_write);
    return { key: mode, detail: `${task.agent_id} · ${mode}\n${task.instruction}` };
  }
  if (toolName === "manage_context_capsule") {
    // 只写本应用自己的日志；workspace 范围会带进别的对话，与 chat 范围分开记。
    const { action, scope } = args as { action: string; scope: string };
    return { key: `${action}:${scope}`, detail: JSON.stringify(args, null, 2) };
  }
  return { key: JSON.stringify(sortKeys(args)), detail: JSON.stringify(args, null, 2) };
}

/** 键顺序不同的同一份参数要算同一个 key。 */
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, item]) => [key, sortKeys(item)]),
  );
}
