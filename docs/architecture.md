# SuperCoder Architecture & System Design

SuperCoder is a local Windows desktop orchestrator designed to dispatch, supervise, and coordinate multiple AI coding agents across user workspaces with full observability, concurrency control, and transactional rollback capabilities.

---

## 1. High-Level Architecture

The system is organized into four strictly isolated layers:

```mermaid
graph TD
    subgraph Electron ["Electron Host"]
        Main["Main Process (main.cts)"]
        Secrets["OS Secret Storage (DPAPI)"]
    end

    subgraph Host ["Core Host Service (Node.js)"]
        RPC["RPC Server (WebSocket 127.0.0.1)"]
        SessionStore["Session Store (Append-only Log)"]
        DelegationEngine["Delegation Engine"]
        WorkspaceManager["Workspace & Git Rewind"]
        ToolPipeline["Tool Registry & Approvals"]
    end

    subgraph Client ["Renderer Process (React)"]
        ClientTransport["Client Transport (WS)"]
        ClientStore["Client Store (Event Projection)"]
        UI["UI Components & Features"]
    end

    subgraph Agents ["External Coding Agents"]
        Codex["Codex (app-server / CLI)"]
        OpenCode["OpenCode (ACP / Local Service)"]
        Antigravity["Antigravity (ACP)"]
        DeepSeekHarness["DeepSeek Harness (Built-in ACP)"]
        ClaudeCode["Claude Code (CLI Stream)"]
        Qoder["Qoder / Qoder CN (CLI / Worker Stream)"]
        KimiCode["Kimi Code (Local Service)"]
        Custom["Custom Agents (ACP / CLI)"]
    end

    Main -->|Launches| Host
    Main -->|Provides DPAPI| Secrets
    Host -->|Encrypted via| Secrets
    ClientTransport -->|Token Auth WS| RPC
    RPC --> SessionStore
    RPC --> DelegationEngine
    RPC --> WorkspaceManager
    RPC --> ToolPipeline
    ClientStore -->|Derives State| UI
    ClientTransport -->|Feeds Events| ClientStore
    DelegationEngine -->|Dispatches Tasks| Agents
    WorkspaceManager -->|Snapshot & Revert| Agents
```

### Module Responsibilities

1. **Contracts (`src/shared/`)**:
   - Pure TypeScript definitions and Zod validation schemas.
   - Houses domain models, RPC method definitions, event structures, and error codes.
   - **Boundary Invariant**: Completely platform-agnostic with zero runtime dependencies on Node.js core modules or React.

2. **Host Engine (`src/host/`)**:
   - Manages the local Node.js service daemon.
   - Implements event-sourced append-only storage (`log.jsonl`) with resilient crash recovery.
   - Coordinates agent discovery, provider cascades, and execution pipelines.
   - Enforces workspace exclusive write locks and Git snapshots.

3. **Client Renderer (`src/client/`)**:
   - A modern React application styled with CSS Modules and customizable CSS custom properties.
   - State management is separated into a headless, framework-agnostic `ClientStore` that deterministically derives UI projections from incoming event streams.
   - Multi-language support (`en` and `zh-CN`) verified at build time.

4. **Desktop Shell (`electron/`)**:
   - Manages window lifecycle and native integrations.
   - Interacts with Windows DPAPI (`safeStorage`) for secure credential encryption without storing plain-text API keys.

---

## 2. Event-Sourced Storage Model

Every session is maintained as an append-only JSON Lines ledger:

```text
%APPDATA%/SuperCoder/sessions/<sessionId>/
├── log.jsonl        # The single source of truth (append-only events)
├── index.json       # Cached projection metadata (can be rebuilt anytime)
└── artifacts/       # Large file payloads and execution diffs
```

### Event Lifecycle

1. **Deterministic Appending**:
   Events are sequentially written with strictly monotonically increasing sequence IDs (`seq`).
2. **Crash Resilience**:
   If an unexpected process termination occurs during a write, the recovery logic truncates corrupted trailing bytes, validates line integrity, and appends a recovery event (`session/repaired`) without altering preceding history.
3. **Cache Invalidation**:
   `index.json` acts purely as a fast lookup cache. If missing or damaged, it is transparently reconstructed from `log.jsonl`.

---

## 3. Delegation & Multi-Agent Cascade

SuperCoder supports diverse agent runtimes through an extensible provider ladder:

| Agent | Integration Mechanism | Concurrency / Capabilities |
| :--- | :--- | :--- |
| **Codex** | app-server JSON-RPC / CLI fallback | Native streaming, tool approvals, read/write/worktree/Docker sandboxing |
| **OpenCode** | Agent Control Protocol (ACP) / Desktop HTTP | Task dispatching, model inspection, execution monitoring |
| **Antigravity** | ACP protocol (`agy acp`) | Native model discovery, structured delegation |
| **DeepSeek Harness** | Built-in ACP worker (`ELECTRON_RUN_AS_NODE`) | Native & custom model profiles, tool permissions, sandboxing |
| **Claude Code** | CLI stream-json pipe | Read-only planning mode, session resume, Superagent MCP bridge |
| **Qoder / Qoder CN** | CLI stream-json / Launcher desktop worker | Launcher (`state.ini`) & standalone CLI discovery, read-only tool scoping, session resume, Superagent MCP bridge |
| **Kimi Code** | Local HTTP service | Background worker lifecycle, automated local service startup |
| **Custom Agents** | User-defined ACP or stdio CLI | Configurable binary/args, per-agent sandbox & worktree isolation |

In addition to built-in LLM model orchestration, any ready external agent can be designated as the **Superagent**, connecting back into SuperCoder's ToolRegistry through an ephemeral loopback HTTP MCP bridge (`SuperagentMcpBridge`) with per-turn bearer authentication and recursion prevention.

### Task Dispatching & Safety

- **Task States**: `spawned` &rarr; `queued` &rarr; `submitted` &rarr; `received` &rarr; `returned` (or `failed` / `aborted`).
- **Uncertain Outcomes**: If a connection drops while a mutating task is in flight, the task transitions to an `unknown` state. The user must manually review and confirm side-effects before any subsequent retry.
- **`unknown` means "may have touched the workspace", nothing else.** A turn that produced neither a model chunk nor a tool-call notification cannot have had side effects, so a recognised failure there (auth, gateway, transport) is reported as `failed` with an actionable next step instead of asking the user to review side effects.
- **Model selection mirrors the agent, it does not invent it.** ACP agents report their own catalog, which SuperCoder never stores; model profiles from *Models* are injected per dispatch. The panel lists both, grouped by origin, with provider-qualified labels (agents commonly repeat a name across routes). The "in use" hint follows the saved selection, not the value the agent happens to report as current, because the latter has no effect on what runs.

---

## 4. Workspace Management & Transactional Rollback

To prevent data corruption when allowing AI agents to edit local codebases:

```mermaid
sequenceDiagram
    participant User
    participant Host
    participant Workspace as Local Git Workspace
    participant Agent

    User->>Host: Dispatch task requiring edits
    Host->>Workspace: Acquire exclusive write lock
    Host->>Workspace: Record file snapshot & full Git baseline (refs/supercoder/baselines)
    Host->>Agent: Execute mutation task
    Agent->>Workspace: Modify source files
    Agent-->>Host: Execution completed
    Host->>Workspace: Release write lock
    Note over User,Host: If results are unsatisfactory:
    User->>Host: Request rewind preview
    Host->>Workspace: Compare current files with the baseline
    Host-->>User: Files to restore, delete, or leave as is
    User->>Host: Confirm
    Host->>Workspace: Restore from the baseline & delete added files
```

1. **Exclusive Write Locks**: Prevents concurrent write jobs from overlapping in the same directory.
2. **Fast Snapshots**: Records filesystem stat metadata (`mtime` + `size`) across thousands of files in sub-second timeframes without blocking the host. The compressed file list lives beside the session log, which keeps only a reference and checksum.
3. **Git-Powered Rollback**: Before each write task, the full working tree (including uncommitted and untracked files) is stored as a Git commit under `refs/supercoder/baselines/`, without touching the user's index, stash, or branches. Rewind restores from that baseline after the user confirms the file list. It is refused while a turn or task is running in the workspace, or when the baseline is missing. Git-ignored files and existing commits are left as they are.

---

## 5. Security & Isolation

- **Zero Remote Exposure**: The RPC WebSocket listens exclusively on loopback (`127.0.0.1`) and mandates a high-entropy 256-bit authentication token per session.
- **Credential Protection**: All LLM provider API keys are encrypted at rest using the operating system's native cryptographic subsystem (`DPAPI` via Electron `safeStorage`).
- **Command Sanitization**: Shell execution avoids shell wrappers (`shell: false`) and rejects shell metacharacters to eliminate command injection surfaces.
- **Dependency Hygiene**: Zero native C++ compilation dependencies in production runtime; all packages are pure JavaScript or WebAssembly.
