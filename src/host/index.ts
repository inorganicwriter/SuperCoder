/**
 * Host 组合根。遵循架构设计规范。
 *
 * 这里是唯一把所有部件接线的地方：路径、日志、存储、通道、工具、任务分派、模型、MCP。
 * RPC 方法在这里逐行注册，少一个 `assertFullCoverage` 就会在启动时报错。
 */

import { copyFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { METHODS, type MethodName } from "../shared/protocol/methods.js";
import { resultErr, type RpcResponse } from "../shared/protocol/rpc.js";
import type { SessionEvent } from "../shared/session/events.js";
import { ensureDir, writeJsonAtomic } from "./boot/atomic.js";
import { DEFAULT_SETTINGS, SettingsStore, WorkspacesStore } from "./boot/config.js";
import { cleanupStaleDockerEnvDirs } from "./boot/docker-runtime.js";
import { cleanupOrphanDockerContainers, detectDocker, inspectDockerImage, warmUninstallCache } from "./boot/exec.js";
import { fail, messageOf } from "./boot/failure.js";
import { createLogger, type Logger } from "./boot/logger.js";
import { acquireInstanceLock, type LockOutcome } from "./boot/lock.js";
import type { LogIo } from "./session/log.js";
import { isSafeId, resolveAppPaths, sessionLogFile, type AppPaths } from "./boot/paths.js";
import { createEphemeralBackend, SecretStore, type SecretBackend } from "./boot/secrets.js";
import { createToken } from "./channel/auth.js";
import { SubscriptionHub } from "./channel/events.js";
import { RpcRouter, assertFullCoverage } from "./channel/rpc.js";
import { startChannel, type RunningChannel } from "./channel/server.js";
import type { SessionHandle } from "./session/handle.js";
import { SessionStore } from "./session/store.js";
import { AgentHub } from "./agent/hub.js";
import { ExternalTurnRunner } from "./agent/external-turn.js";
import { QuestionBroker } from "./agent/questions.js";
import { SuperagentMcpBridge } from "./agent/superagent-mcp.js";
import { SuperagentPreferences } from "./agent/superagent-preferences.js";
import { ToolRegistry } from "./tools/registry.js";
import { ApprovalBroker } from "./tools/approval.js";
import { ToolPipeline } from "./tools/pipeline.js";
import { registerBuiltinTools, type BuiltinToolServices } from "./tools/builtin/index.js";
import { DelegationRunner } from "./delegation/run.js";
import { CustomAgentsStore } from "./delegation/custom-agents.js";
import { AgentNetworkProxy } from "./delegation/network-proxy.js";
import { ProviderSelect } from "./delegation/provider-select.js";
import { BUILTIN_AGENT_IDS, createProviderFamilies } from "./delegation/registry.js";
import { AgentPermissionPreferences } from "./delegation/permission-preferences.js";
import { AgentSandboxPreferences } from "./delegation/sandbox-preferences.js";
import { AcpProvider } from "./delegation/providers/acp.js";
import { CodexAppServerProvider } from "./delegation/providers/codex-appserver.js";
import { AgentModelPreferences } from "./delegation/model-preferences.js";
import { ModelCatalog } from "./models/catalog.js";
import { agentModelConfig, checkAgentModel } from "./models/agent-model.js";
import type { AgentModelConfig } from "../shared/domain/delegation.js";
import type { Capsule } from "../shared/domain/capsule.js";
import { createMcpToolSource } from "./mcp/bridge.js";
import { McpRegistry } from "./mcp/registry.js";
import { WorkspaceRegistry } from "./workspace/entity.js";
import { WorkspaceLocks } from "./workspace/locks.js";
import { collectBaselineRefs, recordBaseline } from "./workspace/baseline.js";
import { restoreFiles } from "./workspace/git.js";
import { planRewind, removeAddedFiles, restoreLineEndings, type RewindPlan } from "./workspace/rewind.js";
import { snapshotWorkspace } from "./workspace/snapshot.js";
import {
  applyTaskWorktree,
  diffTaskWorktree,
  pruneFinishedWorktrees,
  readWorktreeMeta,
  recoverOrphanedWorktrees,
  removeTaskWorktree,
} from "./workspace/worktree.js";

export interface HostOptions {
  /** 覆盖数据目录（测试与便携模式）。 */
  readonly home?: string;
  readonly rendererDir?: string | null;
  readonly port?: number;
  readonly token?: string;
  readonly logger?: Logger;
  readonly secretBackend?: SecretBackend;
  readonly fetchImpl?: typeof fetch;
  /** 拿不到实例锁时是否继续（只有测试与 bench 会这么做）。 */
  readonly skipInstanceLock?: boolean;
  /** 注入日志文件操作（测试用：模拟写失败）。默认走 node:fs。 */
  readonly logIo?: LogIo;
}

export interface RunningHost {
  readonly port: number;
  readonly url: string;
  readonly token: string;
  readonly paths: AppPaths;
  readonly router: RpcRouter;
  /** 直接调 RPC（测试用；生产走 WebSocket，同一条分发路径）。 */
  rpc(method: MethodName, params?: unknown): Promise<RpcResponse>;
  close(): Promise<void>;
}

export async function startHost(options: HostOptions = {}): Promise<RunningHost> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (options.home !== undefined) env["SUPERCODER_HOME"] = options.home;
  const paths = resolveAppPaths(env);
  ensureDir(paths.home);
  ensureDir(paths.sessionsDir);
  ensureDir(paths.diagnosticsDir);
  ensureDir(paths.worktreesDir);
  ensureDir(paths.sandboxesDir);

  const logger = options.logger ?? createLogger({ bindings: { app: "supercoder" } });
  let lock: LockOutcome | null = null;
  if (options.skipInstanceLock !== true) {
    const acquired = acquireInstanceLock(paths);
    if (!acquired.ok) fail("denied", acquired.reason);
    lock = acquired;
  }

  const settingsStore = new SettingsStore(paths);
  const loadedSettings = settingsStore.load();
  if (!loadedSettings.ok) {
    logger.warn({ error: loadedSettings.error.message }, "设置不可用，按默认值启动");
  }
  const workspaces = new WorkspaceRegistry(new WorkspacesStore(paths));
  const secrets = new SecretStore(
    paths.secretsFile,
    options.secretBackend ?? createEphemeralBackend(),
  );

  const sessions = new SessionStore({
    paths,
    logger,
    ...(options.logIo === undefined ? {} : { logIo: options.logIo }),
  });
  const scan = sessions.scanAll();
  if (scan.rejected.length > 0) logger.warn({ rejected: scan.rejected }, "有会话加载失败");

  const locks = new WorkspaceLocks();
  const networkProxy = new AgentNetworkProxy();
  const dockerOwnerTag = createHash("sha256").update(paths.home).digest("hex").slice(0, 12);
  const customAgents = new CustomAgentsStore(join(paths.home, "agents.json"));
  const agentPermissions = new AgentPermissionPreferences(join(paths.home, "agent-permissions.json"));
  const agentSandboxes = new AgentSandboxPreferences({
    file: join(paths.home, "agent-sandboxes.json"),
    secrets,
    sandboxesDir: paths.sandboxesDir,
    dockerOwnerTag,
  });
  const select = new ProviderSelect(
    () =>
      createProviderFamilies({
        homeDir: homedir(),
        configFile: join(paths.home, "agents.json"),
        allowPermissions: (id) => agentPermissions.get(id) === "allow",
        compileEnv: (id) => agentSandboxes.compileEnv(id, { proxy: networkProxy }),
      }),
    {
      prepare: (force) =>
        warmUninstallCache(
          [
            ["DeepSeek Harness", "DeepSeek Harness.exe"],
            ["OpenCode", "opencode-acp.exe"],
            ["Antigravity", "agy.exe"],
            ["Kimi Code", "Kimi Code.exe"],
            ["Qoder CN", "Qoder CN.exe"],
            ["Qoder", "Qoder.exe"],
          ],
          force,
        ),
    },
  );
  const agentModels = new AgentModelPreferences(join(paths.home, "agent-models.json"));
  const agentStatuses = async (force = false, workspaceId?: string) => {
    const docker = await detectDocker(force);
    return (await select.statuses(force)).map((agent) => {
      const selectedModel = agentModels.get(agent.id);
      const family = select.family(agent.id);
      const supportsPolicy = family.entries.some((entry) => entry.provider instanceof AcpProvider || entry.provider instanceof CodexAppServerProvider);
      const sandbox = agentSandboxes.get(agent.id, workspaceId);
      const sandboxScope: "global" | "workspace" =
        workspaceId !== undefined && agentSandboxes.hasWorkspaceOverride(agent.id, workspaceId)
          ? "workspace"
          : "global";
      const sandboxCapabilities = select.sandboxCapabilitiesOf(agent.id, { dockerAvailable: docker.available });
      let effectiveAgent = agent;
      if (sandbox.backend.kind === "docker" && sandboxCapabilities.docker === true && (!agent.installed || agent.level === 4)) {
        const dockerEntry = family.entries.find(
          (entry) =>
            entry.provider.supportsSandbox?.network !== false &&
            entry.provider.supportsSandbox?.env !== false,
        );
        if (dockerEntry !== undefined) {
          const { reason: _ignoredReason, ...rest } = agent;
          effectiveAgent = {
            ...rest,
            installed: true,
            level: dockerEntry.level,
            fragility: dockerEntry.provider.capabilities.fragility,
            compat: dockerEntry.provider.capabilities.fragility !== "official",
            capabilities: dockerEntry.provider.capabilities,
            binaryPath: `docker://${sandbox.backend.docker?.image ?? ""}`,
          };
        }
      }
      return {
        ...effectiveAgent,
        ...(selectedModel === undefined ? {} : { selectedModel }),
        ...(supportsPolicy ? { permissionPolicy: agentPermissions.get(agent.id) } : {}),
        sandbox,
        sandboxScope,
        sandboxCapabilities,
      };
    });
  };
  const runner = new DelegationRunner({
    select,
    locks,
    logger,
    sandboxes: agentSandboxes,
    networkProxy,
    worktreesDir: paths.worktreesDir,
    detectDocker: () => detectDocker(false),
  });
  const models = new ModelCatalog({
    settings: settingsStore,
    secrets,
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
  const agentModelDeps = { models, secrets };
  const modelConfigFor = (agentId: string, selection: string | undefined): AgentModelConfig | undefined =>
    agentModelConfig(agentId, selection, agentModelDeps);
  const questions = new QuestionBroker(logger);
  const approvals = new ApprovalBroker(logger);
  const registry = new ToolRegistry();

  const language = (): "zh-CN" | "en" => {
    const settings = settingsStore.load();
    return settings.ok ? settings.value.language : DEFAULT_SETTINGS.language;
  };
  const approvalPolicy = () => {
    const settings = settingsStore.load();
    return settings.ok ? settings.value.approvalPolicy : DEFAULT_SETTINGS.approvalPolicy;
  };
  const workspacePathOf = (workspaceId: string): string => {
    try {
      return workspaces.resolveRoot(workspaceId);
    } catch {
      return "";
    }
  };
  /** 工作区目录不存在时拒绝执行，避免在无效路径上执行文件与进程操作。 */
  const requireWorkspacePath = (workspaceId: string): string => {
    const root = workspacePathOf(workspaceId);
    if (root === "") {
      fail("not_found", "当前会话关联的工作区已不存在，请重新添加工作区。");
    }
    return root;
  };

  const builtinServices: BuiltinToolServices = {
    listAgents: () => agentStatuses(),
    // 模型配置在开跑之前校验：配置错误不该被 pipeline 记成"执行状态未知"。
    checkAgentModel: (agentId) => checkAgentModel(agentId, agentModels.get(agentId), agentModelDeps),
    dispatch: (input) => {
      const workspacePath = requireWorkspacePath(input.workspaceId);
      const selectedModel = agentModels.get(input.agentId);
      const modelConfig = modelConfigFor(input.agentId, selectedModel);
      return runner.dispatch({
        session: input.session,
        workspaceId: input.workspaceId,
        workspacePath,
        agentId: input.agentId,
        ...(selectedModel === undefined ? {} : { model: selectedModel }),
        ...(modelConfig === undefined ? {} : { modelConfig }),
        goal: input.goal,
        instruction: input.instruction,
        mode: input.mode,
        taskType: input.taskType,
        ...(input.resumeSessionId === undefined ? {} : { resumeSessionId: input.resumeSessionId }),
        ...(input.parentTaskId === undefined ? {} : { parentTaskId: input.parentTaskId }),
        ...(input.onActivity === undefined ? {} : { onActivity: input.onActivity }),
        signal: input.signal,
      });
    },
    task: (sessionId, taskId) => {
      const session = sessions.maybe(sessionId);
      if (session === null) return null;
      return session.view().tasks.find((task) => task.taskId === taskId) ?? null;
    },
    listProviderSessions: (agentId, page) => select.listSessions(agentId, "", page),
    readProviderSession: (agentId, sessionId, page) => select.readSession(agentId, sessionId, page),
    capsules: (workspaceId, sessionId) => sessions.capsules(workspaceId, sessionId),
    verificationCommand: () => {
      const settings = settingsStore.load();
      return settings.ok
        ? settings.value.verificationCommand
        : DEFAULT_SETTINGS.verificationCommand;
    },
    askUser: (input) => questions.ask(input),
  };
  registerBuiltinTools(registry, builtinServices);

  const mcp = new McpRegistry({
    settings: settingsStore,
    secrets,
    logger,
    networkProxy,
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
  const externalTools = createMcpToolSource(mcp, logger);

  const pipeline = new ToolPipeline({
    registry,
    approvals,
    policy: approvalPolicy,
    externalTools,
    logger,
    verificationCommand: builtinServices.verificationCommand,
  });
  const superagentPrefs = new SuperagentPreferences(paths.home);
  const superagentMcp = new SuperagentMcpBridge({ registry, pipeline, logger });
  const externalRunner = new ExternalTurnRunner({
    select,
    sandboxes: agentSandboxes,
    networkProxy,
    detectDocker: () => detectDocker(false),
    superagentPrefs,
    superagentMcp,
    registry,
    approvals,
    logger,
    language,
    workspacePath: (session) => workspacePathOf(session.meta.workspace),
    checkAgentModel: (agentId) => checkAgentModel(agentId, agentModels.get(agentId), agentModelDeps),
    modelConfigFor,
    selectedModelOf: (agentId) => agentModels.get(agentId),
    sharedContext: (session) => sharedContextFor(sessions.capsules(session.meta.workspace), session.sessionId, session.meta.createdAt),
  });
  const hub = new AgentHub({
    locks,
    models,
    tools: pipeline,
    registry,
    externalTools,
    approvals,
    questions,
    logger,
    language,
    workspacePathOf: (session) => workspacePathOf(session.meta.workspace),
    canParallelDispatch: (agentId, mode, workspaceId) =>
      mode === "read-only" || agentSandboxes.get(agentId, workspaceId).workspace.isolation === "worktree",
    sharedContext: (session) => sharedContextFor(sessions.capsules(session.meta.workspace), session.sessionId, session.meta.createdAt),
    superagent: () => superagentPrefs.get(),
    validateSuperagentAgent: (agentId) => {
      select.family(agentId);
    },
    externalRunner,
  });

  const router = new RpcRouter(logger);

  // —— system ——
  router.register("system.info", () => ({
    home: paths.home,
    platform: "win32" as const,
    dbPath: paths.sessionsDir,
  }));

  // —— workspace ——
  router.register("workspace.list", () => {
    const state = workspaces.list();
    return { activeId: state.activeId, items: [...state.items] };
  });
  router.register("workspace.add", (params) => workspaces.add(params.path, params.name));
  router.register("workspace.remove", (params) => {
    workspaces.remove(params.id);
    return {};
  });
  router.register("workspace.activate", (params) => {
    workspaces.activate(params.id);
    return {};
  });

  // —— session ——
  router.register("session.list", (params) => sessions.list(params.workspaceId));
  router.register("session.create", (params) => sessions.create(params.workspaceId, params.title));
  router.register("session.context", (params) => hub.contextUsage(sessions.get(params.sessionId)));
  router.register("session.rename", (params) => {
    sessions.rename(params.sessionId, params.title);
    return {};
  });
  router.register("session.delete", async (params) => {
    const releaseBaselines = isSafeId(params.sessionId)
      ? collectBaselineRefs(sessionLogFile(paths, params.sessionId))
      : async () => undefined;
    sessions.remove(params.sessionId);
    superagentPrefs.clearSessionThread(params.sessionId);
    await releaseBaselines();
    return {};
  });
  router.register("session.rebuild", (params) => {
    sessions.rebuild(params.sessionId);
    return {};
  });

  // —— message / turn ——
  router.register("message.send", (params) => {
    const session = sessions.get(params.sessionId);
    return hub.send({ session, text: params.text, attachments: params.attachments ?? [] });
  });
  router.register("turn.interrupt", (params) => {
    const session = sessions.get(params.sessionId);
    hub.interrupt(session, params.turnId);
    return {};
  });
  /**
   * 回撤期间独占会话与工作区：正在写文件的任务会和恢复互相覆盖，
   * 而外部 Superagent 的回合不拿写锁，所以同一工作区里有回合在跑也要拒绝。
   */
  const withRewindPlan = async <T>(
    params: { readonly sessionId: string; readonly toSeq: number },
    use: (session: SessionHandle, root: string, plan: RewindPlan) => Promise<T> | T,
  ): Promise<T> => {
    const session = sessions.get(params.sessionId);
    if (params.toSeq > session.lastSeq) {
      fail(
        "invalid_params",
        `回撤目标序号超出范围（最大为 ${session.lastSeq}）。`,
      );
    }
    const workspaceId = session.meta.workspace;
    const root = requireWorkspacePath(workspaceId);
    const inflight = new Set(runner.inflightIds());
    if (sessions.hasBusyTurn(workspaceId) || session.view().tasks.some((task) => inflight.has(task.taskId))) {
      fail("busy", "当前工作区还有对话或任务正在执行，请等它结束或先中断，再回撤。");
    }
    const lockId = `rewind_${randomUUID()}`;
    const acquired = locks.acquire(workspaceId, lockId, params.sessionId);
    if (!acquired.ok) fail("busy", acquired.error);
    try {
      session.beginTurn(lockId);
      try {
        return await use(session, root, await planRewind({ events: session.allEvents(), toSeq: params.toSeq, root, logPath: session.logPath }));
      } finally {
        session.endTurn();
      }
    } finally {
      locks.release(workspaceId, lockId);
    }
  };
  router.register("message.rewind.preview", (params) =>
    withRewindPlan(params, (_session, _root, { token, restore, remove, unrecoverable }) => ({
      token,
      restore,
      remove,
      unrecoverable,
    })),
  );
  router.register("message.rewind", (params) =>
    withRewindPlan(params, async (session, root, plan) => {
      const touchesFiles = plan.restore.length + plan.remove.length + plan.unrecoverable.length > 0;
      if (touchesFiles && params.confirmToken !== plan.token) {
        fail(
          "conflict",
          params.confirmToken === undefined
            ? "这次回撤会改动工作区文件，请先确认文件清单。"
            : "确认之后工作区又有变化，回撤已取消，没有改动任何文件。请重新查看清单后再确认。",
        );
      }
      // 先把文件恢复到位，再落盘两条事件（P2-5）：
      // 反过来会留下"用户要回撤"的悬空意图 —— 文件没恢复，也没有 rewind/completed。
      const restored = await restoreFiles(root, plan.restore, plan.gitRef ?? undefined);
      if (!restored.ok) {
        // 一条事件都不写：让状态停留在"没回撤过"，并且坦白可能已经有文件被动了。
        fail(
          "storage_failed",
          `回撤操作已中止：${restored.error}。部分文件可能已被恢复，请自行核对工作区状态。`,
        );
      }
      await restoreLineEndings(root, plan);
      const { removed, failed } = removeAddedFiles(root, plan.remove);
      if (failed.length > 0) {
        fail(
          "storage_failed",
          `回撤操作已中止：无法删除 ${failed.join("、")}（可能被其他程序占用）。其余文件已恢复，请自行核对工作区状态后重试。`,
        );
      }
      const restoredFiles = [...restored.value.restored, ...removed];
      session.append("user/rewind", { toSeq: params.toSeq });
      session.append("rewind/completed", { toSeq: params.toSeq, restoredFiles });
      return { restoredFiles };
    }),
  );
  router.register("approval.respond", (params) => {
    sessions.get(params.sessionId);
    hub.respondApproval(params.callId, params.decision, params.remember);
    return {};
  });
  router.register("question.answer", (params) => {
    sessions.get(params.sessionId);
    hub.answerQuestion(params.questionId, params.answer);
    return {};
  });

  // —— task ——
  router.register("task.list", (params) => [...sessions.get(params.sessionId).view().tasks]);
  router.register("task.get", (params) => {
    const session = sessions.get(params.sessionId);
    const task = session.view().tasks.find((candidate) => candidate.taskId === params.taskId);
    if (task === undefined) {
      fail("not_found", `未找到指定任务：${params.taskId}。`);
    }
    return task;
  });
  router.register("task.cancel", (params) => {
    sessions.get(params.sessionId);
    if (!runner.interrupt(params.sessionId, params.taskId)) {
      fail(
        "not_found",
        `任务 ${params.taskId} 没有在运行，无需取消。`,
      );
    }
    return {};
  });
  router.register("task.retry", (params) => {
    const session = sessions.get(params.sessionId);
    const root = requireWorkspacePath(session.meta.workspace);
    // 同步校验先做：拒绝原因必须让调用方看见。
    // 通过之后就返回，任务分派在后台跑 —— 整次任务分派可能几分钟，不能同步等（会撞 120 秒超时）。
    const task = runner.assertRetryAllowed(session, params.taskId, params.confirmSideEffects);
    const modelConfig = modelConfigFor(task.agentId, task.selectedModel);
    const controller = new AbortController();
    void runner
      .retry({
        session,
        workspacePath: root,
        taskId: params.taskId,
        confirmSideEffects: params.confirmSideEffects,
        ...(modelConfig === undefined ? {} : { modelConfig }),
        signal: controller.signal,
      })
      .catch((error: unknown) => {
        logger.error({ error: messageOf(error), taskId: params.taskId }, "重试任务分派失败");
      });
    return {};
  });
  router.register("task.worktree.diff", async (params) => {
    const session = sessions.get(params.sessionId);
    const meta = readWorktreeMeta(paths.worktreesDir, session.meta.workspace, params.taskId);
    if (meta === null || meta.sessionId !== params.sessionId) {
      fail("not_found", `未找到任务 ${params.taskId} 的隔离工作区记录。`);
    }
    const diff = await diffTaskWorktree(paths.worktreesDir, session.meta.workspace, params.taskId);
    if (!diff.ok) fail("not_found", diff.error);
    return diff.value;
  });
  router.register("task.worktree.apply", async (params) => {
    const session = sessions.get(params.sessionId);
    const workspaceId = session.meta.workspace;
    const meta = readWorktreeMeta(paths.worktreesDir, workspaceId, params.taskId);
    if (meta === null || meta.sessionId !== params.sessionId) {
      fail("not_found", `未找到任务 ${params.taskId} 的隔离工作区记录。`);
    }
    if (meta.state === "active") {
      fail("busy", "任务仍在隔离工作区执行中，请等待任务结束后再合入。");
    }
    if (meta.state !== "conflict" && meta.state !== "kept") {
      fail("denied", "该任务的隔离工作区已合入或已丢弃，无需重复操作。");
    }
    const root = requireWorkspacePath(workspaceId);
    return runner.withMergeLock(workspaceId, async () => {
      const mergeLockId = `manual-merge:${params.taskId}`;
      const acquired = locks.acquire(workspaceId, mergeLockId, params.sessionId);
      if (!acquired.ok) fail("busy", acquired.error);
      try {
        const snapshot = snapshotWorkspace(root);
        const { seq: snapshotSeq } = session.append("snapshot/taken", {
          taskId: params.taskId,
          files: snapshot.files.map((file) => ({ path: file.path, mtimeMs: file.mtimeMs, size: file.size })),
        });
        await recordBaseline({ root, logPath: session.logPath, taskId: params.taskId, snapshotSeq }).catch((error: unknown) => {
          logger.warn({ taskId: params.taskId, error: messageOf(error) }, "记录 Git 基线失败，本次合入将无法回撤文件");
        });
        const outcome = await applyTaskWorktree(paths.worktreesDir, meta, { removeOnSuccess: true });
        if (outcome.applied) {
          session.append("delegation/progress", {
            childId: params.taskId,
            event: { type: "trace", summary: `worktree:merged:${JSON.stringify(outcome.files)}` },
          });
        } else {
          const prefix = outcome.conflict ? "worktree:conflict:" : "worktree:kept:";
          session.append("delegation/progress", {
            childId: params.taskId,
            event: { type: "trace", summary: `${prefix}${outcome.message}` },
          });
        }
        return { applied: outcome.applied, files: outcome.files, message: outcome.message };
      } finally {
        locks.release(workspaceId, mergeLockId);
      }
    });
  });
  router.register("task.worktree.discard", async (params) => {
    const session = sessions.get(params.sessionId);
    const meta = readWorktreeMeta(paths.worktreesDir, session.meta.workspace, params.taskId);
    if (meta === null || meta.sessionId !== params.sessionId) {
      fail("not_found", `未找到任务 ${params.taskId} 的隔离工作区记录。`);
    }
    if (meta.state === "active") {
      fail("busy", "任务仍在隔离工作区执行中，无法丢弃。");
    }
    if (meta.state === "merged" || meta.state === "discarded") {
      fail("denied", "该任务的隔离工作区已结束，无需重复丢弃。");
    }
    await removeTaskWorktree(paths.worktreesDir, meta, "discarded");
    session.append("delegation/progress", {
      childId: params.taskId,
      event: { type: "trace", summary: "worktree:discarded" },
    });
    return {};
  });

  // —— agent ——
  router.register("agent.list", (params) => agentStatuses(false, params.workspaceId));
  router.register("agent.refresh", async (params) => {
    select.invalidate();
    return agentStatuses(true, params.workspaceId);
  });
  router.register("agent.model.set", (params) => {
    select.family(params.agentId);
    if (params.model?.startsWith("profile:")) modelConfigFor(params.agentId, params.model);
    agentModels.set(params.agentId, params.model);
    return {};
  });
  router.register("agent.permission.set", (params) => {
    const family = select.family(params.agentId);
    if (!family.entries.some((entry) => entry.provider instanceof AcpProvider || entry.provider instanceof CodexAppServerProvider)) fail("denied", "该 Agent 没有可管理的权限策略。");
    agentPermissions.set(params.agentId, params.policy);
    return {};
  });
  router.register("agent.models", (params) => select.listModels(params.agentId, requireWorkspacePath(params.workspaceId)));
  router.register("agent.sandbox.set", (params) => {
    select.family(params.agentId);
    try {
      if (params.clearWorkspaceOverride === true && params.workspaceId !== undefined) {
        const fallback = agentSandboxes.clearWorkspaceOverride(params.agentId, params.workspaceId);
        select.invalidate();
        return fallback;
      }
      const saved = agentSandboxes.set(
        params.agentId,
        params.sandbox,
        params.secretValues,
        params.workspaceId === undefined ? undefined : { workspaceId: params.workspaceId },
      );
      select.invalidate();
      return saved;
    } catch (error) {
      fail("storage_failed", messageOf(error));
    }
  });
  router.register("agent.sandbox.test", async (params) => {
    select.family(params.agentId);
    const profile = params.sandbox ?? agentSandboxes.get(params.agentId, params.workspaceId);
    if (profile.backend.kind === "docker" && profile.backend.docker !== undefined) {
      const docker = await detectDocker(true);
      if (!docker.available) {
        return {
          ok: false,
          target: params.targetUrl,
          mode: profile.network.mode,
          message: `Docker 未就绪：${docker.reason ?? "请先启动 Docker 服务"}`,
        };
      }
      const image = profile.backend.docker.image.trim();
      const inspected = await inspectDockerImage(image);
      if (!inspected.exists) {
        return {
          ok: false,
          target: params.targetUrl,
          mode: profile.network.mode,
          message: `本地未找到 Docker 镜像 ${image}，请先拉取或构建：${inspected.reason ?? ""}`.trim(),
        };
      }
      if (profile.backend.docker.networkIsolation === "none" || profile.network.mode === "offline") {
        return {
          ok: false,
          target: params.targetUrl,
          mode: profile.network.mode,
          blockedByRule: true,
          message: `Docker 镜像已就绪（${image}）；当前已启用完全断网（--network none），所有出网请求将被内核阻断`,
        };
      }
      const netResult = await networkProxy.testNetwork(profile, params.targetUrl);
      return {
        ...netResult,
        message: `Docker 镜像已就绪（${image}）；${netResult.message}`,
      };
    }
    return networkProxy.testNetwork(profile, params.targetUrl);
  });
  router.register("agent.sandbox.allowHost", (params) => {
    select.family(params.agentId);
    const updated = agentSandboxes.allowHost(params.agentId, params.host, params.workspaceId);
    select.invalidate();
    return updated;
  });
  router.register("agent.sandbox.lockAllowlist", (params) => {
    select.family(params.agentId);
    const updated = agentSandboxes.lockAllowlist(
      params.agentId,
      params.hosts,
      params.merge ?? true,
      params.workspaceId,
    );
    select.invalidate();
    return updated;
  });
  router.register("agent.custom.list", () => customAgents.list());
  router.register("agent.custom.upsert", (params) => {
    const saved = customAgents.upsert(params.agent, BUILTIN_AGENT_IDS);
    if (!saved.enabled) {
      const activeSuperagent = superagentPrefs.get();
      if (activeSuperagent.kind === "agent" && activeSuperagent.agentId === saved.id) {
        superagentPrefs.set({ kind: "model" });
      }
    }
    select.invalidate();
    return saved;
  });
  router.register("agent.custom.remove", (params) => {
    if (!customAgents.remove(params.id)) {
      fail("not_found", `未找到自定义 Agent：${params.id}。`);
    }
    const activeSuperagent = superagentPrefs.get();
    if (activeSuperagent.kind === "agent" && activeSuperagent.agentId === params.id) {
      superagentPrefs.set({ kind: "model" });
    }
    select.invalidate();
    return {};
  });

  // —— superagent ——
  router.register("superagent.get", () => superagentPrefs.get());
  router.register("superagent.set", async (params) => {
    if (params.kind === "agent") {
      select.family(params.agentId);
      const statuses = await agentStatuses(false);
      const match = statuses.find((agent) => agent.id === params.agentId);
      if (match === undefined || !match.installed || match.level === null || match.level === 4) {
        fail("denied", `外部 Agent ${params.agentId} 当前不可用或仅支持只读历史，无法设为 Superagent。`);
      }
    }
    return superagentPrefs.set(params);
  });

  // —— model ——
  router.register("model.list", () => models.list());
  router.register("model.upsert", (params) => {
    models.upsert(params.profile);
    return {};
  });
  router.register("model.remove", (params) => {
    models.remove(params.id);
    return {};
  });
  router.register("model.test", (params) => models.test(params.id));
  router.register("model.available", (params) => models.available(params));

  // —— capsule ——
  router.register("capsule.list", (params) =>
    sessions.capsules(params.workspaceId, params.sessionId),
  );
  // 上下文胶囊的变更与移除通过向所属会话追加 capsule/saved 事件实现版本追踪。
  const capsuleIn = (sessionId: string, capsuleId: string) => {
    const session = sessions.get(sessionId);
    const capsule = session.view().capsules.find((item) => item.capsuleId === capsuleId);
    if (capsule === undefined) fail("not_found", `未找到指定的上下文胶囊：${capsuleId}。`);
    return { session, capsule };
  };
  router.register("capsule.update", (params) => {
    const { session, capsule } = capsuleIn(params.sessionId, params.capsuleId);
    session.append("capsule/saved", {
      capsuleId: capsule.capsuleId,
      action: "update",
      title: params.title,
      humanSummary: params.humanSummary,
      technicalHandoff: params.technicalHandoff,
      touchedFiles: [...capsule.touchedFiles],
      scope: params.scope,
    });
    return {};
  });
  router.register("capsule.remove", (params) => {
    const { session, capsule } = capsuleIn(params.sessionId, params.capsuleId);
    session.append("capsule/saved", {
      capsuleId: capsule.capsuleId,
      action: "remove",
      title: capsule.title,
      humanSummary: capsule.humanSummary,
      technicalHandoff: capsule.technicalHandoff,
      touchedFiles: [...capsule.touchedFiles],
      scope: capsule.scope,
    });
    return {};
  });

  // —— mcp ——
  router.register("mcp.list", () => mcp.list());
  router.register("mcp.add", (params) => {
    mcp.add(params.server, params.token);
    return {};
  });
  router.register("mcp.update", async (params) => {
    await mcp.update(params.server, params.token);
    return {};
  });
  router.register("mcp.connect", (params) => mcp.startConnect(params.id));
  router.register("mcp.remove", async (params) => {
    await mcp.remove(params.id);
    return {};
  });
  router.register("mcp.auth", async (params) => {
    try {
      return { url: await mcp.authorizationUrl(params.id) };
    } catch (error) {
      // 拿不到授权元数据是对方服务器的问题，不是我们的内部错误：给 provider_failed 与可执行提示。
      fail("provider_failed", messageOf(error));
    }
  });

  // —— secret ——
  router.register("secret.set", (params) => {
    const saved = secrets.set(params.key, params.value);
    if (!saved.ok) fail("storage_failed", saved.error);
    return {};
  });
  router.register("secret.has", (params) => ({ has: secrets.has(params.key) }));
  router.register("secret.clear", (params) => {
    const cleared = secrets.clear(params.key);
    if (!cleared.ok) fail("storage_failed", cleared.error);
    return {};
  });

  // —— diagnostics ——
  router.register("diagnostics.export", (params) => ({
    path: exportDiagnostics(paths, params.sessionId, logger),
  }));
  router.register("system.sandbox.cleanup", async (params) => {
    const wt = await pruneFinishedWorktrees(
      paths.worktreesDir,
      params.includeKeptWorktrees === undefined ? undefined : { includeKept: params.includeKeptWorktrees },
    );
    const tempDirsRemoved = cleanupStaleDockerEnvDirs();
    const containersRemoved =
      runner.inflightIds().length === 0 ? await cleanupOrphanDockerContainers(dockerOwnerTag) : 0;
    return {
      worktreesRemoved: wt.removed,
      containersRemoved,
      tempDirsRemoved,
    };
  });

  assertFullCoverage(router);
  assertMethodCount();

  const hubEvents = new SubscriptionHub(logger);
  const token = options.token ?? createToken();
  const subscriptions = new Map<string, () => void>();
  /** 老前端没有"会话"概念：服务端记住最近打开的那个，写操作默认落在它上面。 */
  const channel: RunningChannel = await startChannel({
    router,
    hub: hubEvents,
    token,
    rendererDir: options.rendererDir ?? null,
    workspaceRoot: (workspaceId: string) => workspaces.resolveRoot(workspaceId),
    logger,
    ...(options.port === undefined ? {} : { port: options.port }),
    onSubscribe: async (sessionId, sinceSeq): Promise<SessionEvent[]> => {
      // 这里必须走 load：重启后第一次订阅时会话还没进内存，用 maybe 会既无补发也无增量。
      const session = sessions.load(sessionId);
      if (session === null) return [];
      const previous = subscriptions.get(sessionId);
      if (previous !== undefined) previous();
      const unsubscribe = session.subscribe((events) => hubEvents.publish(sessionId, events));
      subscriptions.set(sessionId, unsubscribe);
      return session.since(sinceSeq);
    },
    onUnsubscribe: (sessionId) => {
      const previous = subscriptions.get(sessionId);
      if (previous !== undefined) {
        previous();
        subscriptions.delete(sessionId);
      }
    },
  });

  void mcp.connectEnabled().catch((error: unknown) => {
    logger.warn({ error: messageOf(error) }, "MCP 自动连接失败");
  });

  void (async () => {
    try {
      const activeIds = new Set(runner.inflightIds());
      const [wt, tempDirs] = await Promise.all([
        recoverOrphanedWorktrees(paths.worktreesDir, { activeTaskIds: activeIds }),
        Promise.resolve(cleanupStaleDockerEnvDirs()),
      ]);
      const containers =
        options.skipInstanceLock !== true && runner.inflightIds().length === 0
          ? await cleanupOrphanDockerContainers(dockerOwnerTag)
          : 0;
      if (wt.recovered > 0 || wt.discarded > 0 || tempDirs > 0 || containers > 0) {
        logger.info(
          { recoveredWorktrees: wt.recovered, discardedWorktrees: wt.discarded, tempDirs, containers },
          "启动时自愈清理孤儿沙箱资源",
        );
      }
    } catch (error) {
      logger.warn({ error: messageOf(error) }, "启动自愈清理孤儿沙箱资源失败");
    }
  })();

  return {
    port: channel.port,
    url: channel.url,
    token,
    paths,
    router,
    async rpc(method, params = {}) {
      const parsed = METHODS[method].params.safeParse(params);
      if (!parsed.success) {
        return resultErr(`local-${randomUUID()}`, "invalid_params", `${method} 参数不符`);
      }
      return router.dispatch({ kind: "rpc", rpcId: `local-${randomUUID()}`, method, params });
    },
    async close() {
      for (const unsubscribe of subscriptions.values()) unsubscribe();
      subscriptions.clear();
      hub.shutdown();
      await superagentMcp.close();
      await mcp.close();
      await networkProxy.close();
      await channel.close();
      sessions.closeAll();
      if (lock !== null && lock.ok) lock.release();
    },
  };
}

/** 方法数量变化时同步检查协议与注册面。 */
function assertMethodCount(): void {
  const count = Object.keys(METHODS).length;
  if (count !== 57) throw new Error(`RPC 方法数量应为 57，实际 ${count}`);
}

/** 诊断包：脱敏设置 + 会话日志 + 说明；不含任何密钥。 */
function exportDiagnostics(paths: AppPaths, sessionId: string | undefined, logger: Logger): string {
  const dir = join(paths.diagnosticsDir, `${Date.now()}-${randomUUID().slice(0, 8)}`);
  ensureDir(dir);
  const settings = readIfPresent(paths.settingsFile);
  writeJsonAtomic(join(dir, "report.json"), {
    createdAt: new Date().toISOString(),
    app: "supercoder",
    sessionId: sessionId ?? null,
    platform: process.platform,
    versions: process.versions,
    settings: settings === null ? null : redactSettings(settings),
    sessionLog: sessionId === undefined ? null : "session-log.jsonl",
  });
  if (sessionId !== undefined) {
    const log = sessionLogFile(paths, sessionId);
    if (existsSync(log)) copyFileSync(log, join(dir, "session-log.jsonl"));
  }
  writeJsonAtomic(join(dir, "README.json"), {
    note: "诊断包只包含设置与日志；密钥存放在 secrets.bin，已加密且不在本包内。",
  });
  logger.info({ dir }, "导出诊断包");
  void pruneDiagnostics(paths, 10).catch((error: unknown) => {
    logger.warn({ error: messageOf(error) }, "清理旧诊断包失败");
  });
  return dir;
}

function readIfPresent(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function redactValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactValue);
  if (typeof value !== "object" || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = /secret|token|key|password|authorization/i.test(key) ? "[redacted]" : redactValue(item);
  }
  return out;
}

function redactSettings(raw: string): unknown {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    return redactValue(parsed);
  } catch {
    return null;
  }
}

/** 只保留最近若干个诊断包，避免无限增长。 */
export async function pruneDiagnostics(paths: AppPaths, keep = 10): Promise<void> {
  const entries = readdirSync(paths.diagnosticsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const name of entries.slice(0, Math.max(0, entries.length - keep))) {
    await rm(join(paths.diagnosticsDir, name), { recursive: true, force: true });
  }
}

/**
 * 新对话带入的共享上下文：本工作区其它对话里保存的工作区级胶囊，且是本对话开始前就有的。
 * 同一对话里的内容本来就在历史里，不重复带入；对话中途别处新存的胶囊也不会突然冒出来。
 * 按胶囊的创建时间判断：已经带入的胶囊被编辑后，带入的是编辑后的内容，而不是从此消失。
 */
export function sharedContextFor(capsules: readonly Capsule[], sessionId: string, createdAt: string, limit = 8_000): string {
  const blocks: string[] = [];
  let used = 0;
  for (const capsule of capsules) {
    if (capsule.scope !== "workspace" || capsule.sessionId === sessionId || capsule.createdAt > createdAt) continue;
    const files = capsule.touchedFiles.length > 0 ? `Files: ${capsule.touchedFiles.join(", ")}` : "";
    const block = [`## ${capsule.title}`, capsule.humanSummary, capsule.technicalHandoff, files]
      .filter((part) => part.trim() !== "")
      .join("\n");
    if (used + block.length > limit) break;
    blocks.push(block);
    used += block.length;
  }
  return blocks.join("\n\n");
}
