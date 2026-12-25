/**
 * 工作区写锁。遵循并发与数据隔离设计：一个会话一个写入方，一个工作区一个写入型任务。
 *
 * 锁只在本次运行内有效（不落盘）：重启后没人持锁，历史里也没有"锁"这种东西。
 */

import { err, ok, type Result } from "../../shared/result.js";

export interface LockHolder {
  readonly taskId: string;
  readonly acquiredAt: string;
  readonly sessionId?: string;
}

function leadBusy(title: string): string {
  return `对话「${title}」正在由外部 Agent 修改这个工作区。这次操作没有执行，请等它结束或先中断它。`;
}

export class WorkspaceLocks {
  private readonly held = new Map<string, LockHolder>();
  /** 正在由外部 Agent 主导、可能随时改文件的对话。它自己分派出去的写任务不受它阻挡。 */
  private readonly leads = new Map<string, { readonly sessionId: string; readonly title: string }>();

  /** 拿到锁或说明谁拿着。写入型任务必须先拿到它。 */
  acquire(workspaceId: string, taskId: string, sessionId?: string): Result<LockHolder, string> {
    const lead = this.leads.get(workspaceId);
    if (lead !== undefined && lead.sessionId !== sessionId) return err(leadBusy(lead.title));
    const current = this.held.get(workspaceId);
    if (current !== undefined) {
      if (current.taskId === taskId) return ok(current);
      return err(
        `当前工作区已有正在执行的写入任务 ${current.taskId}，请等待其执行完成或取消。`,
      );
    }
    const holder: LockHolder = { taskId, acquiredAt: new Date().toISOString(), ...(sessionId === undefined ? {} : { sessionId }) };
    this.held.set(workspaceId, holder);
    return ok(holder);
  }

  release(workspaceId: string, taskId: string): void {
    const current = this.held.get(workspaceId);
    if (current !== undefined && current.taskId === taskId) this.held.delete(workspaceId);
  }

  /** 外部 Agent 开始主导一轮：别的对话正在写这个工作区时拒绝。 */
  acquireLead(workspaceId: string, sessionId: string, title: string): Result<null, string> {
    const lead = this.leads.get(workspaceId);
    if (lead !== undefined && lead.sessionId !== sessionId) return err(leadBusy(lead.title));
    const current = this.held.get(workspaceId);
    if (current !== undefined && current.sessionId !== sessionId) {
      return err("另一个对话的任务正在修改这个工作区。消息没有发出，请等它结束或先中断它。");
    }
    this.leads.set(workspaceId, { sessionId, title });
    return ok(null);
  }

  releaseLead(workspaceId: string, sessionId: string): void {
    if (this.leads.get(workspaceId)?.sessionId === sessionId) this.leads.delete(workspaceId);
  }

  holder(workspaceId: string): LockHolder | null {
    return this.held.get(workspaceId) ?? null;
  }

  /** 读任务不需要锁：只有写入型任务会占用。 */
  isWriteLocked(workspaceId: string): boolean {
    return this.held.has(workspaceId);
  }

  snapshot(): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [workspaceId, holder] of this.held) result[workspaceId] = holder.taskId;
    return result;
  }
}
