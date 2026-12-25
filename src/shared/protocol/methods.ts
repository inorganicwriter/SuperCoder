/**
 * RPC 方法表。含 Agent 原生模型配置扩展。
 *
 * 参数与返回值都在这里用 zod 定义：host 侧按它校验入参，client 侧按它校验回包。
 * 一个方法一行，数量与  逐行对上。
 */

import { z } from "zod";
import { CapsuleSchema } from "../domain/capsule.js";
import { ContextUsageSchema } from "../domain/context-usage.js";
import { CustomAgentSchema } from "../domain/custom-agent.js";
import { McpServerInputSchema, McpServerSchema } from "../domain/mcp.js";
import { ModelProfileSchema, ModelProfileViewSchema, AvailableModelsSchema, ModelProviderKindSchema, ModelTestResultSchema } from "../domain/model.js";
import { ProviderModelSchema, ProviderStatusSchema } from "../domain/provider.js";
import { SuperagentConfigSchema } from "../domain/superagent.js";
import {
  AgentSandboxProfileSchema,
  SandboxTestResultSchema,
  TaskWorktreeStateSchema,
} from "../domain/sandbox.js";
import { TaskViewSchema } from "../domain/task.js";
import { WorkspaceSchema } from "../domain/workspace.js";
import { SessionSummarySchema } from "../session/derive.js";

const Empty = z.object({});

export const METHODS = {
  "system.info": {
    params: Empty,
    result: z.object({
      home: z.string(),
      platform: z.literal("win32"),
      /** 会话与索引的存放位置，诊断用。 */
      dbPath: z.string(),
    }),
  },

  "workspace.list": {
    params: Empty,
    result: z.object({ activeId: z.string(), items: z.array(WorkspaceSchema) }),
  },
  "workspace.add": {
    params: z.object({ path: z.string().min(1), name: z.string().optional() }),
    result: WorkspaceSchema,
  },
  "workspace.remove": {
    params: z.object({ id: z.string() }),
    result: Empty,
  },
  "workspace.activate": {
    params: z.object({ id: z.string() }),
    result: Empty,
  },

  "session.list": {
    params: z.object({ workspaceId: z.string() }),
    result: z.array(SessionSummarySchema),
  },
  "session.create": {
    params: z.object({ workspaceId: z.string(), title: z.string().optional() }),
    result: z.object({ sessionId: z.string() }),
  },
  /** 由外部 Agent 主导或没有可用模型时是 null：上下文不归这里管。 */
  "session.context": {
    params: z.object({ sessionId: z.string() }),
    result: ContextUsageSchema.nullable(),
  },
  "session.rename": {
    params: z.object({ sessionId: z.string(), title: z.string().min(1) }),
    result: Empty,
  },
  "session.delete": {
    params: z.object({ sessionId: z.string() }),
    result: Empty,
  },
  "session.rebuild": {
    params: z.object({ sessionId: z.string() }),
    result: Empty,
  },

  "message.send": {
    params: z.object({
      sessionId: z.string(),
      text: z.string(),
      attachments: z.array(z.string()).optional(),
    }),
    result: z.object({ turnId: z.string() }),
  },
  "turn.interrupt": {
    params: z.object({ sessionId: z.string(), turnId: z.string() }),
    result: Empty,
  },
  "message.rewind": {
    params: z.object({
      sessionId: z.string(),
      toSeq: z.number().int().nonnegative(),
      /** 预览返回的 token。会动到文件时必须带上，且工作区从预览后没再变过。 */
      confirmToken: z.string().optional(),
    }),
    result: z.object({ restoredFiles: z.array(z.string()) }),
  },
  /** 只读：列出回撤会动哪些文件，供用户确认。 */
  "message.rewind.preview": {
    params: z.object({ sessionId: z.string(), toSeq: z.number().int().nonnegative() }),
    result: z.object({
      token: z.string(),
      restore: z.array(z.string()),
      remove: z.array(z.string()),
      unrecoverable: z.array(z.string()),
    }),
  },
  "approval.respond": {
    params: z.object({
      sessionId: z.string(),
      callId: z.string(),
      decision: z.enum(["allow", "deny"]),
      remember: z.enum(["none", "turn", "workspace"]),
    }),
    result: Empty,
  },
  "question.answer": {
    params: z.object({
      sessionId: z.string(),
      questionId: z.string(),
      answer: z.string(),
    }),
    result: Empty,
  },

  "task.list": {
    params: z.object({ sessionId: z.string() }),
    result: z.array(TaskViewSchema),
  },
  "task.get": {
    params: z.object({ sessionId: z.string(), taskId: z.string() }),
    result: TaskViewSchema,
  },
  "task.cancel": {
    params: z.object({ sessionId: z.string(), taskId: z.string() }),
    result: Empty,
  },
  "task.retry": {
    params: z.object({
      sessionId: z.string(),
      taskId: z.string(),
      /** 必须显式为 true；否则返回 denied。 */
      confirmSideEffects: z.boolean(),
    }),
    result: Empty,
  },
  "task.worktree.diff": {
    params: z.object({ sessionId: z.string().min(1), taskId: z.string().min(1) }),
    result: z.object({
      state: TaskWorktreeStateSchema,
      branch: z.string().optional(),
      files: z.array(z.string()),
      stat: z.string(),
      patch: z.string(),
      message: z.string().optional(),
    }),
  },
  "task.worktree.apply": {
    params: z.object({ sessionId: z.string().min(1), taskId: z.string().min(1) }),
    result: z.object({
      applied: z.boolean(),
      files: z.array(z.string()),
      message: z.string(),
    }),
  },
  "task.worktree.discard": {
    params: z.object({ sessionId: z.string().min(1), taskId: z.string().min(1) }),
    result: Empty,
  },

  "agent.list": {
    params: z.object({ workspaceId: z.string().min(1).optional() }),
    result: z.array(ProviderStatusSchema),
  },
  "agent.refresh": {
    params: z.object({ workspaceId: z.string().min(1).optional() }),
    result: z.array(ProviderStatusSchema),
  },
  "agent.model.set": {
    params: z.object({ agentId: z.string().min(1), model: z.string().max(256).nullable() }),
    result: Empty,
  },
  "agent.permission.set": {
    params: z.object({ agentId: z.string().min(1), policy: z.enum(["allow", "deny"]) }),
    result: Empty,
  },
  "agent.models": {
    params: z.object({ agentId: z.string().min(1), workspaceId: z.string().min(1) }),
    result: z.array(ProviderModelSchema),
  },
  "agent.sandbox.set": {
    params: z.object({
      agentId: z.string().min(1),
      workspaceId: z.string().min(1).optional(),
      clearWorkspaceOverride: z.boolean().optional(),
      sandbox: AgentSandboxProfileSchema,
      secretValues: z.record(z.string(), z.string()).optional(),
    }),
    result: AgentSandboxProfileSchema,
  },
  "agent.sandbox.test": {
    params: z.object({
      agentId: z.string().min(1),
      workspaceId: z.string().min(1).optional(),
      targetUrl: z.string().trim().min(1).max(2048),
      sandbox: AgentSandboxProfileSchema.optional(),
    }),
    result: SandboxTestResultSchema,
  },
  "agent.sandbox.allowHost": {
    params: z.object({
      agentId: z.string().min(1),
      workspaceId: z.string().min(1).optional(),
      host: z.string().trim().min(1).max(256),
    }),
    result: AgentSandboxProfileSchema,
  },
  "agent.sandbox.lockAllowlist": {
    params: z.object({
      agentId: z.string().min(1),
      workspaceId: z.string().min(1).optional(),
      hosts: z.array(z.string().trim().min(1).max(256)).min(1).max(200),
      merge: z.boolean().optional(),
    }),
    result: AgentSandboxProfileSchema,
  },
  "agent.custom.list": {
    params: Empty,
    result: z.array(CustomAgentSchema),
  },
  "agent.custom.upsert": {
    params: z.object({ agent: CustomAgentSchema }),
    result: CustomAgentSchema,
  },
  "agent.custom.remove": {
    params: z.object({ id: z.string().min(1) }),
    result: Empty,
  },

  "superagent.get": {
    params: Empty,
    result: SuperagentConfigSchema,
  },
  "superagent.set": {
    params: SuperagentConfigSchema,
    result: SuperagentConfigSchema,
  },

  "model.list": {
    params: Empty,
    result: z.array(ModelProfileViewSchema),
  },
  "model.upsert": {
    params: z.object({ profile: ModelProfileSchema }),
    result: Empty,
  },
  "model.remove": {
    params: z.object({ id: z.string() }),
    result: Empty,
  },
  "model.test": {
    params: z.object({ id: z.string() }),
    result: ModelTestResultSchema,
  },
  "model.available": {
    params: z.object({
      baseUrl: z.string().min(1).max(2048),
      kind: ModelProviderKindSchema,
      key: z.string().max(8192).optional(),
      id: z.string().optional(),
    }),
    result: AvailableModelsSchema,
  },

  "capsule.list": {
    params: z.object({
      workspaceId: z.string(),
      sessionId: z.string().optional(),
    }),
    result: z.array(CapsuleSchema),
  },
  "capsule.update": {
    params: z.object({
      sessionId: z.string().min(1),
      capsuleId: z.string().min(1),
      title: z.string().trim().min(1).max(200),
      humanSummary: z.string().max(20_000),
      technicalHandoff: z.string().max(20_000),
      scope: z.enum(["chat", "workspace"]),
    }),
    result: Empty,
  },
  "capsule.remove": {
    params: z.object({ sessionId: z.string().min(1), capsuleId: z.string().min(1) }),
    result: Empty,
  },

  "mcp.list": {
    params: Empty,
    result: z.array(McpServerSchema),
  },
  "mcp.add": {
    params: z.object({ server: McpServerInputSchema, token: z.string().max(8192).optional() }),
    result: Empty,
  },
  /** 按 id 替换配置。`token`：不带 = 保留原来的，null = 清除，字符串 = 换成新的。 */
  "mcp.update": {
    params: z.object({ server: McpServerInputSchema, token: z.string().max(8192).nullable().optional() }),
    result: Empty,
  },
  /** 开始连接（或重新连接）并立刻返回：首次启动可能要下载，不能占着调用。结果看 `mcp.list`。 */
  "mcp.connect": {
    params: z.object({ id: z.string() }),
    result: McpServerSchema,
  },
  "mcp.remove": {
    params: z.object({ id: z.string() }),
    result: Empty,
  },
  "mcp.auth": {
    params: z.object({ id: z.string() }),
    result: z.object({ url: z.string() }),
  },

  "secret.set": {
    params: z.object({ key: z.string().min(1), value: z.string() }),
    result: Empty,
  },
  "secret.has": {
    params: z.object({ key: z.string().min(1) }),
    result: z.object({ has: z.boolean() }),
  },
  "secret.clear": {
    params: z.object({ key: z.string().min(1) }),
    result: Empty,
  },

  "diagnostics.export": {
    params: z.object({ sessionId: z.string().optional() }),
    result: z.object({ path: z.string() }),
  },
  "system.sandbox.cleanup": {
    params: z.object({
      includeKeptWorktrees: z.boolean().optional(),
    }),
    result: z.object({
      worktreesRemoved: z.number().int().nonnegative(),
      containersRemoved: z.number().int().nonnegative(),
      tempDirsRemoved: z.number().int().nonnegative(),
    }),
  },
} as const;

export type MethodName = keyof typeof METHODS;

export const METHOD_NAMES = Object.keys(METHODS) as MethodName[];

export type MethodParams<M extends MethodName> = z.infer<(typeof METHODS)[M]["params"]>;
export type MethodResult<M extends MethodName> = z.infer<(typeof METHODS)[M]["result"]>;

export function isMethodName(value: string): value is MethodName {
  return Object.prototype.hasOwnProperty.call(METHODS, value);
}
