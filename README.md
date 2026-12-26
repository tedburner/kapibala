**English** | [简体中文](README.zh-CN.md)

<div align="center">

  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.png" />
    <img src="assets/logo.png" width="440" alt="Kapibala" />
  </picture>

  **Still waters, steady as ever — AI Agent Harness**

  <p>Bring Claude Code, Codex, Pi, Antigravity, OpenCode, and your own multi-protocol agents into one desktop workbench and terminal.</p>

  <p>
    <a href="https://github.com/tedburner/kapibala/releases/latest"><strong>Download Desktop App</strong></a> ·
    <a href="#core-desktop-experience">Core Experience</a> ·
    <a href="#supported-external-agents-and-model-ecosystem">Supported Agents</a> ·
    <a href="#installation-and-quick-start">Quick Start</a> ·
    <a href="#2-cli-and-daemon">CLI</a> ·
    <a href="#documentation-and-roadmap">Docs</a> ·
    <a href="https://github.com/tedburner/kapibala/releases">Changelog</a>
  </p>

  <p>
    <a href="https://github.com/tedburner/kapibala/actions/workflows/verify-main.yml"><img src="https://github.com/tedburner/kapibala/actions/workflows/verify-main.yml/badge.svg?branch=main" alt="Verify main" /></a>
    <a href="https://github.com/tedburner/kapibala/releases/latest"><img src="https://img.shields.io/github/v/release/tedburner/kapibala?label=release&color=0969da" alt="GitHub Release" /></a>
    <a href="https://www.npmjs.com/package/@kiturone/kapibala-cli"><img src="https://img.shields.io/npm/v/@kiturone/kapibala-cli?label=cli&color=0969da" alt="CLI Version" /></a>
    <a href="https://www.npmjs.com/package/@kiturone/kapibala"><img src="https://img.shields.io/npm/v/@kiturone/kapibala?label=core%20sdk&color=0969da" alt="Core SDK Version" /></a>
    <img src="https://img.shields.io/badge/macOS%20%7C%20Windows%20%7C%20Linux-2da44e" alt="Supported platforms: macOS, Windows, and Linux" />
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-8250df" alt="MIT License" /></a>
  </p>

</div>

---

**Kapibala** (CLI entry `kpbl`) is an open-source multi-agent coding workbench for desktop and terminal. In one window you can drive external coding agents already installed and signed in on your machine (Claude Code, Codex, Pi, Antigravity, OpenCode, and any ACP-compatible CLI), or run the built-in zero-dependency multi-protocol agent engine — streaming thoughts, tool calls, task lists, and change evidence, and approving risky actions in place.

External agents reuse your existing subscriptions and login state (for example `claude auth login`, `codex login`, or `agy acp --login`). Tokens are never resold, and the app never keeps a second copy of third-party plaintext keys. Use whichever agent you know best, and switch models or agents without leaving the current workspace.

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/workbench-dark.png" />
    <img src="assets/screenshots/workbench-light.png" width="100%" alt="Kapibala desktop workbench with live change diff preview" />
  </picture>
  <p><sub>UI 2.0 "Ink Atelier" desktop workbench: streaming thoughts, tool calls, live change diffs, and checkpoint rollback (follows light/dark theme automatically)</sub></p>
</div>

## Core desktop experience

### One window for all local agents

The host layer ships four native pipelines without external SDKs: `claude-cli`, `codex-app-server`, `pi-rpc`, and generic `acp`. New conversations and local/external history share a unified three-column picker: browse or search models by agent, filter effort and run mode for the selected model (changes take effect on the next send without interrupting an in-flight run; switching agents carries the current conversation context into a new session). Settings provides a fully graphical "External Agents" center with one-click handshake probes, manual refresh of the local model cache, parameter filling from official ACP templates, environment passthrough by variable name (`envFrom`), and a bounded, redacted read-only snapshot that survives idle reclamation or restarts so history never opens blank.

Since `v0.1.7` the desktop app can query usage through the built-in Antigravity preset. Select that agent and click the ring left of the send button to view the model group's 5-hour and weekly quotas with reset times. The first open queries the currently signed-in account of the local CLI, and the popover can be refreshed manually. See [external agent quotas](docs/design/017-ui-v2-workbench.md#外部代理额度).

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/external-agents-dark.png" />
    <img src="assets/screenshots/external-agents-light.png" width="100%" alt="Kapibala external agent management center" />
  </picture>
  <p><sub>External agent center: one-click enable/disable, connection probes, model cache fetching, and custom ACP template onboarding</sub></p>
</div>

### Six-tab engineering workbench, worktree isolation, and checkpoint rollback

The desktop app uses the UI 2.0 "Ink Atelier" architecture. When inspecting code changes, artifacts, commands, or context composition, open the resizable six-tab workbench on the right (**Changes** / **Preview** / **Files** / **Terminal** / **Details & Evidence** / **Context**, `Ctrl+6` / `⌘6`). HTML, SVG, images, and Markdown share **Preview**; open it from file references in the conversation or switch by filename on the right. The terminal keeps running across tab switches. The **Context** panel shows real-time 8-dimension token composition, latency and throughput, prompt cache hit rate, per-currency costs across parent/child squads, and a DNA/category content browser.

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/context-dark.png" />
    <img src="assets/screenshots/context-light.png" width="100%" alt="Kapibala context anatomy and cost ledger panel" />
  </picture>
  <p><sub>Right-side Context tab: 8-dimension token composition, prompt cache hit rate, latency distribution, and per-currency cost ledger</sub></p>
</div>

New local sessions, `/delegate`, and external agents can all create managed **Git Worktrees** to isolate multiple agents' changes in one repository, resolving merge conflicts inside the worktree first. **Shadow Git checkpoints** provide whole-turn file diffs for local and external agents, with rollback by attributed path.

### Delegation approval bubbling, `@` cross-session references, conditional watches, and stream self-healing

Beyond the background subagent task tree (`spawn_agent`) and resumable delegation sessions (`/delegate`), when a nested subagent triggers manual approval, the request bubbles into the parent conversation as an inline approval card carrying the innermost identity, and the approval timeout pauses. The composer's `@` supports dual-mode retrieval in one panel: workspace files (including raster image attachments) and same-space historical conversations/message snapshot capsules, paired with `/branch --summary` cross-branch summaries and a compaction provenance index so long conversations never lose context. Built-in session-level conditional watches (`watch_start` / `/watches`) wake and resume on file changes, local port readiness, and background process exit (`process_exit`). Model calls include bounded exponential backoff, `Retry-After` parsing, fast failure on quota exhaustion, and seamless `stream_reset` recovery on transient mid-stream disconnects (completed tool results are never re-executed).

### Desktop, terminal, and local daemon share one source

The Electron desktop app, interactive terminal `kpbl`, and local daemon `kpbl daemon` share the same private host layer and `~/.kapibala/` configuration. Every built-in session is stored as an independent Schema v2 JSONL causal tree, supporting lossless answer-level retries, forking at any historical node (`/branch` / `/fork`), `↑/↓` prompt recall, and cross-project full-text search. Thousand-message conversations stay smooth through a virtualized list.

### Risk-tiered permissions, declarative hooks, and cross-trust-domain isolation

The built-in engine provides four permission tiers (`Approval`, `Plan`, `Auto`, `FullAccess`) and three-level persisted rules (`session / project / global`) with `maxClass` preventing cross-class escalation, SHA-256 digest confirmation for project rules, and concurrent merging of low-risk identical requests. Shell commands are lexically analyzed into 7 risk classes (builds/tests in a clean workspace pass directly under `Auto`; untracked or modified local scripts are re-reviewed against a content digest). `.git/**`, `.env*`, `.envrc`, `.kapibala/**`, and `.agents/**` are hard-blocked from writes. Declarative lifecycle hooks support four events in both `~/.kapibala/hooks.json` and project `.kapibala/hooks.json`. When an external agent initiates a sensitive operation, a countdown inline approval card appears below the message stream; local `Auto` and `FullAccess` never auto-approve external agent requests across trust domains.

### Controlled MCP and cross-tool skill import

Built-in MCP client with both Stdio and Streamable HTTP transports: each server launch is bound to a full configuration digest and approved individually, and any configuration change requires re-approval. The GUI and CLI can scan Claude Desktop, Claude Code, Codex, Cursor, and OpenCode with redacted previews, importing existing skill packages (`SKILL.md`) and MCP server configurations into the app's own directories in one pass.

### Multi-agent collaboration, transparent privacy redaction, and external channels

- **Collaboration and history import**: `/btw <question>` runs a one-shot, tool-free side question without interrupting the running turn or polluting the session JSONL; `/advisor` brings in a read-only second opinion (preferring a different vendor model) with `--keep` / `--external`; `/handoff` distills the session into an 8-section briefing and dispatches a fresh independent session (optionally in a worktree); `/history import` scans local Claude Code / Codex JSONL history read-only and imports a one-time native copy with provenance.
- **Local transparent privacy redaction**: a global `privacy` policy in `settings.json` replaces high-confidence secrets and PII (API keys, PEM blocks, JWTs, connection-string passwords, `.env` secrets, emails, phones, ID cards, bank cards, private IPs, custom words and regexes) with deterministic per-session HMAC placeholders before requests leave the machine, restores them losslessly in streams and tool arguments, keeps raw values in memory only, and fails closed on scan errors or timeouts. Desktop Settings → Privacy Redaction includes an offline sandbox preview; the Context tab shows live hit counters.
- **Multi-account pools, balances, `models.dev`, and Vision Bridge**: same-vendor key pools with `priority` / `least_used` / `round_robin` selection and automatic failover on 401/402/429/5xx; `/balance` queries DeepSeek / Moonshot / OpenRouter balances with a 5-minute cache; on-demand `models.dev` refresh produces opt-in metadata suggestions without overwriting manual values; Vision Bridge describes images for text-only models behind a privacy-linked fail-closed gate.
- **Feishu / Slack channels and GitHub workbench**: outbound Feishu long-connection and Slack Socket Mode bots (no public URL, strict owner/group whitelist, self-message exclusion, 5-message bot streak breaker); the desktop GitHub tab uses the local `gh` CLI for read-only Issue/PR browsing and bounded PR diffs, while every write is drafted and explicitly confirmed twice.

See the dedicated guides for [collaboration](docs/collaboration.md), [privacy redaction](docs/privacy-redaction.md), [credential pools and Vision Bridge](docs/credential-pools.md), [IM channels](docs/channels.md), and the [GitHub workbench](docs/github-workbench.md).

### Cross-project references, restricted code review, and main-content extraction

- **Cross-project references**: `@` in the desktop composer opens one merged result list (files, sessions, skills, agents) with keyboard-switchable category tabs; typing a keyword searches sessions in every trusted project (current project first, showing only the title and project name until one is selected) and pins a selected session as a snapshot chip bound to its source project and cut-off record. Drag text or code files from the OS or the file tree into the composer, or select lines in the source view, to attach `@path#L10-L25` chips; cross-project files are read-only, redacted with the secrets known to both projects, and rejected outside trusted roots.
- **Restricted code review**: `@`-mention an eligible reviewer (an external agent that passed the no-tool isolation gate, currently Claude Code) to schedule a review after the turn, confirmed in a single-line bar with an adjustable scope, a 1–3 round limit, and optional automatic fix hand-back. The reviewer runs without tools, MCP servers, hooks, or skills, and any tool request aborts the round as a sandbox violation; findings appear as round cards in the timeline and as inline cards in the Diff tab, where they can be adopted (with a note) or dismissed and sent back for fixing. The CLI adds `/review`.
- **Main-content extraction**: `web_fetch` extracts the article body of an HTML page into Markdown or plain text (`extract_mode: auto | full`) through Core's single pinned dependency, `webxtract`.

Known limitations in v0.1.16: in the desktop app, the after-turn review with the default "current turn" scope and reviews scoped to a specific commit do not start (the timeline shows a "Review Failed" card with the reason), and "Delegate immediately" sends a normal prompt without delegating — see the [v0.1.16 release notes](docs/releases/v0.1.16.md).

**Details that work out of the box:**

- **Native multi-protocol, cached billing, and multimodal vision**: Built in **8 vendors / 20 models** (catalog v6 with official pricing and vision capability flags). Native Anthropic Messages (with automatic `cache_control` breakpoints), OpenAI Responses, and Chat Completions compatibility layers, plus role routing, one shared key per vendor, per-currency cached billing, and a `png/jpeg/gif/webp` paste/drag/`@image`/`read_file` vision loop (non-vision models degrade gracefully to a placeholder instead of erroring).
- **High-frequency coding and clarification tools**: Model-family-aware routing exposes `apply_patch` (V4A fuzzy patches) or `edit_file` + `multi_edit` on a shared atomic edit base, a zero-dependency SSRF-protected read-only `web_fetch`, an inline structured question card `ask_question` (`QuestionDeck`) available in every mode, and managed background process handles (`run_command(run_in_background)` / `process_output` / `process_kill`).
- **Full-stack logging and diagnostics console**: Redacted structured runtime logs across Core, Host, MCP, CLI, and the desktop's three processes plus `fsync` durable audit logs, with CLI `/logs` multi-dimensional filtering and real-time search plus redacted diagnostic bundle export in desktop "Settings → Diagnostics".
- **Composer `@` file completion, direct `/` skill runs, and per-turn metadata footer**: Type `@` in the desktop or terminal to search sandboxed files instantly, and run a skill by typing `/skill <name>` and pressing Enter. Completed task lists collapse automatically on the next turn, and every answer footer persistently shows the agent, model, effort, and token usage for that turn.
- **Deterministic transaction closure and two-stage context compaction**: `tool_use` and `tool_result` are always persisted in pairs; after a crash restart, only an `OUTCOME_UNKNOWN` placeholder is appended, never a replayed write. Long conversations first trim old read results (including image attachments), then apply incremental rolling summaries.
- **Shell-free secure unpacking and process tree reclamation on Windows**: `shell: false` throughout, automatically probing common GUI-restricted `PATH` directories and statically unpacking `.cmd` shims. On close or timeout cancellation, `stdin.end()` is tried first for graceful shutdown, then escalated to a process-tree force kill so no orphans remain.
- **Unfocused notifications and verified updates**: Background sessions send system notifications on completion, failure, or pending approval. Settings can check GitHub Releases for new versions and download after verifying `SHA256SUMS.txt`.

---

## Supported external agents and model ecosystem

Every coding agent that runs in your terminal can plug into Kapibala (built-in presets for tools you have not installed stay disabled by default and do not pollute the picker):

<p>
  <kbd>Claude Code</kbd> &nbsp;
  <kbd>Codex</kbd> &nbsp;
  <kbd>Pi Coding Agent</kbd> &nbsp;
  <kbd>Antigravity (agy)</kbd> &nbsp;
  <kbd>OpenCode</kbd> &nbsp;
  <kbd>DeepSeek Harness</kbd> &nbsp;
  <kbd>Oh My Pi (OMP)</kbd> &nbsp;
  <kbd>Gemini CLI</kbd> &nbsp;
  <kbd>Qwen Code</kbd> &nbsp;
  <kbd>Qoder / Qoder CN</kbd> &nbsp;
  <kbd>TRAE / TRAE CN</kbd> &nbsp;
  <kbd>GitHub Copilot CLI</kbd> &nbsp;
  <kbd>Cursor Agent</kbd> &nbsp;
  <kbd>Cline</kbd> &nbsp;
  <kbd>Kimi Code</kbd> &nbsp;
  <kbd>Goose</kbd> &nbsp;
  <kbd>Mistral Vibe</kbd> &nbsp;
  <kbd>Auggie</kbd> &nbsp;
  <kbd>+ any local ACP command</kbd>
</p>

The built-in harness natively supports **DeepSeek**, **OpenAI**, **Anthropic**, **Google Gemini**, **Qwen**, **Kimi**, **Zhipu GLM**, **local Ollama**, and any custom gateway.

---

## Installation and quick start

Runtime (CLI and SDK): Node.js 20+. The desktop app bundles its own runtime and works out of the box.

### 1. Desktop app (recommended)

Download the installer for your platform from [GitHub Releases](https://github.com/tedburner/kapibala/releases/latest) (macOS Apple Silicon / Intel, Windows x64, Linux AppImage). The host process starts automatically with the app.

> [!NOTE]
> **About prebuilt desktop test builds**: The default release pipeline builds unsigned test packages for four platforms; available platforms are determined by the attachments of each Release. On macOS, right-click to open on first launch or run `xattr -dr com.apple.quarantine`. On Windows, SmartScreen may appear on first run. See [Desktop release notes](docs/desktop-release.md) for verification and release boundaries.

### 2. CLI and daemon

Try it without installing, or install `kpbl` globally:

```bash
# Launch without installing (first run without available keys enters a two-step setup wizard)
npx @kiturone/kapibala-cli

# Or install globally and run in any project directory
npm install -g @kiturone/kapibala-cli
kpbl
```

Everything you can do in the desktop app also works in the terminal:

```bash
kpbl                                         # Start the interactive session terminal
kpbl -p "Map the module dependencies and entry points of this repo"  # One-shot non-interactive Q&A, then exit
kpbl --continue                              # Continue the most recent session in this project
kpbl -m claude-sonnet-5 --role planning      # Start with a specific model and scenario role
kpbl daemon start                            # Start the local managed daemon (connect with kpbl connect)
```

Inside the interactive terminal you can manage external agents, delegations, permission rules, hooks, and conditional watches (see the [CLI guide](docs/cli.md) for the full slash command set):

```text
/external harnesses                          # Show built-in and custom external agent status
/external harness test                       # Run a real handshake and version probe against enabled agents
/external start --model gpt-6.1-sol codex fix the failing unit tests
/external config <sessionId> mode plan       # Switch an idle external agent's mode or model
/delegate inspect docs/ link integrity --name doc-audit
/quote --search "permission decision"        # Search and mount redacted historical snippets across sessions
/watches                                     # View file-change, local-port, and background-process watches
/permissions list                            # View three-level permission rules and project digest review status
/hooks list                                  # View global/project lifecycle hooks and digest review status
/logs 50 --level warn --audit                # Multi-dimensional search over runtime and durable security audit logs
/btw where is this timeout configured?        # One-shot side question without touching the running session
/advisor --keep review this redaction design  # Read-only cross-vendor second opinion
/handoff --worktree finish the integration tests  # Structured handoff to a fresh session
/balance --refresh                           # Query provider account balance
/history import --source claude              # Import local Claude Code history read-only
```

### 3. Sign in external agents or configure model keys

- **Use external agents**: Make sure at least one agent CLI is installed and signed in to its own account (for example `claude auth login`, `codex login`, `/login` inside `pi`, or `agy acp --login`). Kapibala then offers it in the composer.
- **Use the built-in engine**: On first launch, follow the wizard and enter any vendor API key, or set environment variables directly (`DEEPSEEK_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, etc.).

---

## Headless SDK

The core package `@kiturone/kapibala` keeps runtime dependencies to a controlled allowlist (**one pinned dependency**, `webxtract`, used only by `web_fetch` for page content extraction) and is not tied to any terminal or GUI, so it can be embedded in evaluation pipelines, backend services, or custom front ends:

```bash
npm install @kiturone/kapibala          # Headless Core (one pinned runtime dependency)
npm install @kiturone/kapibala-mcp      # Optional: MCP protocol extension (already bundled in CLI and desktop)
```

```typescript
import {
  AgentSession,
  OpenAICompatibleProvider,
  builtinTools,
  type ModelProfile,
} from '@kiturone/kapibala';

const profile: ModelProfile = {
  id: 'deepseek-flash',
  name: 'DeepSeek Flash',
  provider: 'openai-compatible',
  baseURL: 'https://api.deepseek.com/v1',
  apiKeyEnv: 'DEEPSEEK_API_KEY',
  modelName: 'deepseek-flash',
  supportsThinking: true,
};

const session = new AgentSession({
  workspaceRoot: process.cwd(),
  defaultProfile: profile,
  defaultProvider: new OpenAICompatibleProvider({
    baseURL: profile.baseURL,
    apiKey: process.env.DEEPSEEK_API_KEY ?? '',
    modelName: profile.modelName,
  }),
});

for (const tool of builtinTools) session.tools.register(tool);

try {
  await session.init();
  for await (const event of session.run('Map the module entry points in this directory')) {
    if (event.type === 'text_delta') process.stdout.write(event.text);
  }
} finally {
  await session.destroy();
}
```

See the [SDK guide](docs/sdk.md) for custom tools (`defineTool`), lifecycle hooks (`HookRegistry`), and native multi-protocol integration, and [SDK compatibility](docs/sdk-compatibility.md) for public export guarantees.

---

## Architecture and local development

The repository is a pnpm workspace. Package boundaries, observability, and process isolation are statically enforced by gate scripts (`check-architecture`, `check-client-boundary`, `check-desktop`, `check-observability`, `check-protocol-contract`, `check-public-api`, `check-invariants`):

| Path | Package | Distribution | Responsibility boundary |
|---|---|---|---|
| `packages/desktop` | `@kiturone/kapibala-desktop` | GitHub Release | Electron desktop workbench: Main / Preload / Local Daemon (`utilityProcess`) / sandboxed Renderer isolation |
| `packages/cli` | [`@kiturone/kapibala-cli`](https://www.npmjs.com/package/@kiturone/kapibala-cli) | npm public package | CLI tool `kpbl`: interactive REPL, full slash command set, local daemon, and client subpath exports |
| `packages/host` | `@kiturone/kapibala-host` | Private shared layer | Cross-surface host source of truth: Wire v2 protocol, zero-Node-dependency pure `ViewModel`, managed session assembly, external agent orchestration, and watches |
| `packages/client` | `@kiturone/kapibala-client` | Private shared layer | Cross-platform zero-Node client runtime: `ClientRuntime`, incremental timeline subscription recovery, and multi-route failover/failback policy |
| `packages/protocol` | `@kiturone/kapibala-protocol` | Private shared layer | Remote access v2 wire contracts, Noise NK handshake/record framing, Relay v1 framing, and pairing/route validators |
| `packages/core` | [`@kiturone/kapibala`](https://www.npmjs.com/package/@kiturone/kapibala) | npm public package | Headless core: agent loop, tools and risk permission decisions, JSONL causal sessions, two-stage compaction, and multi-protocol providers (0 dependencies) |
| `packages/mcp` | [`@kiturone/kapibala-mcp`](https://www.npmjs.com/package/@kiturone/kapibala-mcp) | npm public package | MCP client plugin: Stdio / Streamable HTTP transports, process tree reclamation, and controlled prompts |

Start development from source or run the full gate:

```bash
git clone https://github.com/tedburner/kapibala.git
cd kapibala

pnpm dev:desktop     # Start the desktop app in development mode (hot reload)
pnpm try:desktop     # Build a test desktop app and launch it with an isolated temp directory (does not touch your ~/.kapibala)
pnpm dev             # Dependency self-heal → full build → gate checks → launch the CLI terminal
pnpm verify          # Full-repo gate: typecheck → build + vitest → architecture/protocol/observability/secrets/Biome checks
pnpm verify:desktop  # Full desktop gate: production build → type and artifact boundary checks → desktop unit tests → Playwright real-Electron E2E
```

---

## Documentation and roadmap

See the **[GitHub Releases changelog](https://github.com/tedburner/kapibala/releases)** for per-version feature highlights and grouped changes.

| Document | Contents |
|---|---|
| [Releases and roadmap](docs/RELEASES.md) | Version numbering rules, delivery and planning record through `v0.1.15` |
| [Desktop development guide](docs/desktop-development.md) | Desktop four-process boundaries, development debugging, and the [desktop release process](docs/desktop-release.md) |
| [CLI guide](docs/cli.md) | Command-line options, full slash command set, and terminal shortcuts |
| [Configuration](docs/configuration.md) | Configuration layers, `$schema` completion, built-in model catalog, and automatic migration |
| [Collaboration and history import](docs/collaboration.md) | `/btw`, `/advisor`, `/handoff`, `/review` isolated code review, cross-project references, and read-only Claude Code / Codex history import |
| [Privacy redaction](docs/privacy-redaction.md) | Local transparent pre-model redaction, placeholders, custom rules, and fail-closed boundaries |
| [Credential pools and Vision Bridge](docs/credential-pools.md) | Multi-account pools, `/balance`, `models.dev` suggestions, and Vision Bridge |
| [IM channels](docs/channels.md) | Feishu long-connection and Slack Socket Mode bots, whitelist and routing safety |
| [GitHub workbench](docs/github-workbench.md) | `gh` CLI Issue/PR browsing, bounded diffs, and two-step confirmed writes |
| [Local host and protocol](docs/local-host.md) | `daemon` / `connect` / `serve --stdio` and the [Wire v2 protocol spec](docs/local-protocol.md) |
| [MCP guide](docs/mcp.md) | MCP server configuration, per-server digest approval, and cross-tool import |
| [Skills](docs/skills.md) | `SKILL.md` spec, trust boundaries, on-demand loading, and cross-tool import diagnostics |
| [Architecture](docs/architecture.md) | Core six-domain layering, tool transaction closure invariants, and host reuse boundaries |
| [SDK guide](docs/sdk.md) | Headless integration, custom tools, hooks, and [SDK compatibility](docs/sdk-compatibility.md) |

## License

This project is open-sourced under the [MIT License](LICENSE).
