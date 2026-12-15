/**
 * Qoder / Qoder CN 接入。
 *
 * 兼容两类安装形态：
 * 1. 独立 CLI（`qoderclicn` / `qodercli`）；
 * 2. Qoder CN / Qoder 桌面端（支持通过 `Qoder CN Launcher` 的 `state.ini` / `install.ini`、
 *    Windows 卸载注册表或默认安装目录定位 `Qoder CN.exe` + 解包后的 `qoder-worker-runtime.obf.mjs`，
 *    并以 `ELECTRON_RUN_AS_NODE=1` 启动非交互 `stream-json` 会话）。
 *
 * 与 Claude Code CLI 的关键差异：
 * - 不支持 `--verbose`；使用 `-p --output-format stream-json --include-partial-messages`。
 * - 只读模式使用 `--permission-mode dont_ask --tools Read,Glob,Grep,WebFetch,WebSearch`，
 *   并通过 stdin 传入提示词，避免 `<tools...>` 可变参数吞掉位置参数。
 */

import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  DelegationEvent,
  DelegationRequest,
  DelegationResult,
  SafeDiagnostic,
} from "../../../shared/domain/delegation.js";
import type {
  DelegationHandle,
  DelegationProvider,
  ProviderCapabilities,
  ProviderInstallation,
  ProviderModel,
  ProviderPage,
  ProviderSessionSummary,
} from "../../../shared/domain/provider.js";
import type { DockerRunSpec } from "../../boot/docker-runtime.js";
import { runProcess, sanitizedEnv, whichBinary, type RunResult } from "../../boot/exec.js";
import { messageOf } from "../../boot/failure.js";
import type { CompiledSandboxEnv } from "../sandbox-preferences.js";
import { buildDelegationPrompt } from "../prompt.js";
import {
  collectStreamJsonResult,
  createStreamParser,
  stageSuperagentMcpConfig,
} from "./claude-code.js";
import { classify, diagnostic } from "./codex-appserver.js";

export const QODER_ID = "qoder";

export const QODER_CAPABILITIES: ProviderCapabilities = {
  readOnly: true,
  resume: true,
  effort: false,
  streaming: true,
  receiptStates: ["queued", "submitted", "returned"],
  fragility: "documented",
};

const READ_ONLY_TOOLS = "Read,Glob,Grep,WebFetch,WebSearch";
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const LIST_MODELS_TIMEOUT_MS = 5000;

const WORKER_RUNTIME_SUFFIXES = [
  join("resources", "app.asar.unpacked", "node_modules", "@qoder-ai", "qoder-cn-agent-sdk", "dist", "_worker", "qoder-worker-runtime.obf.mjs"),
  join("resources", "app.asar.unpacked", "node_modules", "@qoder-ai", "qoder-agent-sdk", "dist", "_worker", "qoder-worker-runtime.obf.mjs"),
] as const;

export interface QoderLaunch {
  readonly binary: string;
  readonly prefixArgs: readonly string[];
  readonly electronRunAsNode: boolean;
}

export interface ResolveQoderOptions {
  readonly binary?: string;
  readonly homeDir?: string;
  readonly localAppData?: string;
  readonly findInstalled?: (displayName: string, exeName: string) => string | null;
  readonly which?: (cmd: string, cwd: string) => Promise<string | null>;
}

export interface QoderDeps extends ResolveQoderOptions {
  readonly compileEnv?: () => Promise<CompiledSandboxEnv>;
  readonly run?: (
    args: readonly string[],
    stdin: string,
    onStdout?: (chunk: string) => void,
    env?: NodeJS.ProcessEnv,
  ) => Promise<RunResult>;
  readonly detect?: () => Promise<ProviderInstallation>;
  readonly timeoutMs?: number;
}

interface LauncherCandidate {
  readonly installDir: string;
  readonly appExecutable: string;
}

function parseLauncherIni(file: string): LauncherCandidate | null {
  if (!existsSync(file)) return null;
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  let installDir = "";
  let appExecutable = "";
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";") || line.startsWith("[")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (key === "installDir") installDir = value;
    else if (key === "appExecutable") appExecutable = value;
  }
  if (installDir === "" || appExecutable === "") return null;
  return { installDir, appExecutable };
}

function desktopWorkerFromRoot(installDir: string, appExecutable: string): QoderLaunch | null {
  const exePath = join(installDir, appExecutable);
  if (!existsSync(exePath)) return null;
  for (const suffix of WORKER_RUNTIME_SUFFIXES) {
    const workerPath = join(installDir, suffix);
    if (existsSync(workerPath)) {
      return {
        binary: exePath,
        prefixArgs: [workerPath],
        electronRunAsNode: true,
      };
    }
  }
  return null;
}

function standaloneCliPaths(homeDir: string): readonly string[] {
  const ext = process.platform === "win32" ? ".exe" : "";
  return [
    join(homeDir, ".qoder-cn", "bin", "qoderclicn", `qoderclicn${ext}`),
    join(homeDir, ".qoder-cn", "local", `qoderclicn${ext}`),
    join(homeDir, ".qoder", "bin", "qodercli", `qodercli${ext}`),
    join(homeDir, ".qoder", "local", `qodercli${ext}`),
  ];
}

function desktopCandidates(
  localAppData: string,
  findInstalled?: (displayName: string, exeName: string) => string | null,
): LauncherCandidate[] {
  const candidates: LauncherCandidate[] = [];
  const launcherDirs = [
    join(localAppData, "Qoder CN", "Qoder CN Launcher"),
    join(localAppData, "Qoder", "Qoder Launcher"),
  ];
  for (const dir of launcherDirs) {
    for (const fileName of ["state.ini", "install.ini"]) {
      const parsed = parseLauncherIni(join(dir, fileName));
      if (parsed !== null) candidates.push(parsed);
    }
  }
  if (findInstalled !== undefined) {
    const cnExe = findInstalled("Qoder CN", "Qoder CN.exe");
    if (cnExe !== null) candidates.push({ installDir: dirname(cnExe), appExecutable: "Qoder CN.exe" });
    const intlExe = findInstalled("Qoder", "Qoder.exe");
    if (intlExe !== null) candidates.push({ installDir: dirname(intlExe), appExecutable: "Qoder.exe" });
  }
  candidates.push(
    { installDir: join(localAppData, "Programs", "Qoder CN"), appExecutable: "Qoder CN.exe" },
    { installDir: join(localAppData, "Programs", "Qoder"), appExecutable: "Qoder.exe" },
  );
  return candidates;
}

/** 按“显式指定 → 独立 CLI → Qoder Launcher/桌面安装”的顺序解析可执行入口。 */
export async function resolveQoderLaunch(options: ResolveQoderOptions = {}): Promise<QoderLaunch | null> {
  const which = options.which ?? whichBinary;
  if (options.binary !== undefined) {
    const found = await which(options.binary, process.cwd());
    if (found === null) return null;
    const workerSuffix = WORKER_RUNTIME_SUFFIXES.find((suffix) => existsSync(join(dirname(found), suffix)));
    if (workerSuffix !== undefined) {
      return {
        binary: found,
        prefixArgs: [join(dirname(found), workerSuffix)],
        electronRunAsNode: true,
      };
    }
    return { binary: found, prefixArgs: [], electronRunAsNode: false };
  }

  for (const name of ["qoderclicn", "qodercli"]) {
    const found = await which(name, process.cwd());
    if (found !== null) return { binary: found, prefixArgs: [], electronRunAsNode: false };
  }

  const homeDir = options.homeDir ?? homedir();
  for (const candidate of standaloneCliPaths(homeDir)) {
    if (existsSync(candidate)) {
      return { binary: candidate, prefixArgs: [], electronRunAsNode: false };
    }
  }

  const localAppData = options.localAppData ?? process.env["LOCALAPPDATA"] ?? join(homeDir, "AppData", "Local");
  const seen = new Set<string>();
  for (const candidate of desktopCandidates(localAppData, options.findInstalled)) {
    const key = `${candidate.installDir}\0${candidate.appExecutable}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const launch = desktopWorkerFromRoot(candidate.installDir, candidate.appExecutable);
    if (launch !== null) return launch;
  }

  return null;
}

/** 解析 `qoderclicn --list-models` 输出（支持 JSON 与纯文本行格式）。 */
export function parseQoderModelList(stdout: string): ProviderModel[] {
  const trimmed = stdout.trim();
  if (trimmed === "") return [];
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const items = Array.isArray(parsed)
      ? parsed
      : typeof parsed === "object" && parsed !== null && Array.isArray((parsed as Record<string, unknown>)["models"])
        ? ((parsed as Record<string, unknown>)["models"] as unknown[])
        : [];
    const models: ProviderModel[] = [];
    for (const item of items) {
      if (typeof item === "string" && item.trim() !== "") {
        models.push({ id: item.trim(), label: item.trim(), provider: "Qoder" });
        continue;
      }
      if (typeof item !== "object" || item === null) continue;
      const rec = item as Record<string, unknown>;
      const id = typeof rec["id"] === "string"
        ? rec["id"]
        : typeof rec["model"] === "string"
          ? rec["model"]
          : typeof rec["name"] === "string"
            ? rec["name"]
            : "";
      if (id === "") continue;
      const label = typeof rec["displayName"] === "string"
        ? rec["displayName"]
        : typeof rec["label"] === "string"
          ? rec["label"]
          : id;
      models.push({ id, label, provider: "Qoder" });
    }
    if (models.length > 0) return models;
  } catch {
    // 非 JSON 时按文本行解析。
  }

  const models: ProviderModel[] = [];
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (
      line === "" ||
      /^model$/i.test(line) ||
      /^available models/i.test(line) ||
      /^not logged in/i.test(line) ||
      /^[-=]+$/.test(line)
    ) {
      continue;
    }
    const id = line.split(/\s+/)[0]?.replace(/[,:;]$/, "") ?? "";
    if (id !== "") models.push({ id, label: line, provider: "Qoder" });
  }
  return models;
}

function formatQoderErrorDetail(rawDetail: string): string {
  if (/not logged in|\/login|authentication_failed/i.test(rawDetail)) {
    return `Qoder CLI 未登录（${rawDetail}）；请先执行 qoderclicn login（或 qodercli login），或在沙箱环境变量中配置 QODERCN_PERSONAL_ACCESS_TOKEN`;
  }
  return rawDetail;
}

export class QoderProvider implements DelegationProvider {
  readonly id = QODER_ID;
  readonly capabilities = QODER_CAPABILITIES;
  readonly supportsSandbox = { env: true, network: true, worktree: true } as const;

  constructor(private readonly deps: QoderDeps = {}) {}

  private async resolveLaunch(): Promise<QoderLaunch | null> {
    return resolveQoderLaunch(this.deps);
  }

  async detect(): Promise<ProviderInstallation> {
    if (this.deps.detect !== undefined) return this.deps.detect();
    const launch = await this.resolveLaunch();
    if (launch === null) {
      return {
        installed: false,
        reason: "未找到 Qoder CLI（qoderclicn / qodercli）或 Qoder 桌面端，请安装后重新探测。",
      };
    }
    return { installed: true, binaryPath: launch.binary };
  }

  async listModels(_workspace: string): Promise<ProviderModel[]> {
    const fallback: ProviderModel[] = [{ id: "auto", label: "Auto", provider: "Qoder" }];
    const launch = await this.resolveLaunch();
    if (launch === null && this.deps.run === undefined) return fallback;
    let compiled: CompiledSandboxEnv | undefined;
    try {
      compiled = this.deps.run === undefined && this.deps.compileEnv ? await this.deps.compileEnv() : undefined;
      const args = [...(launch?.prefixArgs ?? []), "--list-models"];
      const env = launch?.electronRunAsNode
        ? compiled?.env
          ? { ...compiled.env, ELECTRON_RUN_AS_NODE: "1" }
          : sanitizedEnv({ ELECTRON_RUN_AS_NODE: "1" })
        : compiled?.env;
      const res = this.deps.run !== undefined
        ? await this.deps.run(args, "", undefined, env)
        : await runProcess(launch!.binary, args, {
            cwd: process.cwd(),
            timeoutMs: LIST_MODELS_TIMEOUT_MS,
            ...(env === undefined ? {} : { env }),
          });
      if (res.code !== 0 || res.timedOut) return fallback;
      const models = parseQoderModelList(res.stdout);
      return models.length > 0 ? models : fallback;
    } catch {
      return fallback;
    } finally {
      compiled?.dispose();
    }
  }

  async listSessions(_workspace: string, _page: ProviderPage): Promise<ProviderSessionSummary[]> {
    return [];
  }

  async readSession(_sessionId: string, _page: ProviderPage): Promise<DelegationEvent[]> {
    return [];
  }

  async delegate(request: DelegationRequest): Promise<DelegationResult> {
    const startedAt = Date.now();
    if (request.modelConfig) {
      return {
        status: "failed",
        diagnostic: diagnostic("handshake", "protocol", "Qoder 暂不支持注入 SuperCoder 模型档案，请使用 Qoder 原生模型或自带凭据"),
        durationMs: 0,
      };
    }
    if (request.signal.aborted) return { status: "aborted", durationMs: 0 };

    const launch =
      this.deps.run !== undefined
        ? { binary: this.deps.binary ?? "qoderclicn", prefixArgs: [] as readonly string[], electronRunAsNode: false }
        : await this.resolveLaunch();
    if (launch === null) {
      return {
        status: "failed",
        diagnostic: diagnostic("spawn", "process", "未找到 Qoder CLI 或 Qoder 桌面端运行环境"),
        durationMs: Date.now() - startedAt,
      };
    }

    let dockerSpec: DockerRunSpec | undefined =
      request.docker === undefined
        ? undefined
        : { ...request.docker, workspaceReadOnly: request.mode === "read-only" };
    // Linux Docker 容器内无法执行宿主 Windows `.exe`，容器模式下改调容器内 `qoderclicn`。
    const inDockerWithHostElectron = dockerSpec !== undefined && launch.electronRunAsNode;
    const commandBinary = inDockerWithHostElectron ? "qoderclicn" : launch.binary;
    const prefixArgs = inDockerWithHostElectron ? [] : launch.prefixArgs;
    const needsElectronNode = launch.electronRunAsNode && dockerSpec === undefined;

    const args: string[] = [
      ...prefixArgs,
      "-p",
      "--output-format",
      "stream-json",
      "--include-partial-messages",
    ];
    if (request.mode === "read-only") {
      args.push("--permission-mode", "dont_ask", "--tools", READ_ONLY_TOOLS);
    } else {
      args.push("--permission-mode", "accept_edits");
    }
    if (request.model) args.push("--model", request.model);
    if (request.resumeSessionId !== undefined && request.resumeSessionId !== "") {
      args.push("--resume", request.resumeSessionId);
    }

    let mcpDir: string | undefined;
    const stdin = buildDelegationPrompt(request);
    const emitDelivery = (state: string): void =>
      request.onEvent({ type: "trace", summary: `delivery:${state}` });

    let submitted = false;
    const stream = createStreamParser((text) => request.onEvent({ type: "output", text }));
    const onStdout = (chunk: string): void => {
      if (!submitted) {
        submitted = true;
        emitDelivery("submitted");
      }
      request.onEvent({ type: "trace", summary: "heartbeat" });
      stream.push(chunk);
    };

    try {
      if (request.superagentMcp !== undefined) {
        const staged = stageSuperagentMcpConfig("supercoder-qoder-mcp-", request.superagentMcp, dockerSpec);
        mcpDir = staged.dir;
        dockerSpec = staged.docker;
        args.push("--mcp-config", staged.mcpArg, "--allowed-tools", `mcp__${request.superagentMcp.name}__*`);
      }

      const env: NodeJS.ProcessEnv | undefined = needsElectronNode
        ? request.env !== undefined
          ? { ...request.env, ELECTRON_RUN_AS_NODE: "1" }
          : sanitizedEnv({ ELECTRON_RUN_AS_NODE: "1" })
        : (request.env as NodeJS.ProcessEnv | undefined);

      request.onEvent({ type: "phase", phase: "spawn" });
      emitDelivery("queued");

      const result =
        this.deps.run !== undefined
          ? await this.deps.run(args, stdin, onStdout, env)
          : await runProcess(commandBinary, args, {
              cwd: request.workspace,
              input: stdin,
              ...(env === undefined ? {} : { env }),
              ...(dockerSpec === undefined ? {} : { docker: dockerSpec }),
              ...(this.deps.timeoutMs !== undefined
                ? { timeoutMs: this.deps.timeoutMs }
                : { idleTimeoutMs: DEFAULT_TIMEOUT_MS }),
              signal: request.signal,
              onStdout,
            });
      stream.end();
      if (!submitted) emitDelivery("submitted");

      return collectStreamJsonResult({
        agentName: "Qoder",
        result,
        aborted: request.signal.aborted,
        timeoutMs: this.deps.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        startedAt,
        onEvent: request.onEvent,
        formatErrorDetail: formatQoderErrorDetail,
      });
    } catch (error) {
      const message = messageOf(error);
      if (request.signal.aborted) return { status: "aborted", durationMs: Date.now() - startedAt };
      return {
        status: "failed",
        diagnostic: diagnostic("spawn", classify(message), message) as SafeDiagnostic,
        durationMs: Date.now() - startedAt,
      };
    } finally {
      if (mcpDir !== undefined) rmSync(mcpDir, { recursive: true, force: true });
    }
  }

  async cancel(_handle: DelegationHandle): Promise<void> {}
}
