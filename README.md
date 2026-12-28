<p align="center">
  <img src="apps/desktop/resources/icon.svg" width="92" height="92" alt="Pact logo">
</p>

<h1 align="center">Pact</h1>

<p align="center">
  <strong>One workspace. Your CLIs. Your specialist team.</strong>
</p>

<p align="center">
  A local-first desktop workspace that unites your native coding CLIs — starting with <strong>Claude Code</strong>, <strong>Codex</strong>, and <strong>Antigravity</strong>, with more on the way —<br>
  into one shared desk, keeping your native tools, credentials, and control on your machine.
</p>

<p align="center">
  <a href="#contributing"><img height="20" src="https://img.shields.io/badge/license-MIT-a9dfc3?style=flat-square&amp;labelColor=26333f" alt="MIT license"></a>&nbsp;
  <a href="#get-started"><img height="20" src="https://img.shields.io/badge/platforms-macOS%20%C2%B7%20Windows-ebf5ff?style=flat-square&amp;labelColor=26333f" alt="macOS and Windows"></a>&nbsp;
  <a href="#crafted-for-focus"><img height="20" src="https://img.shields.io/badge/i18n-English%20%C2%B7%20zh--Hans-d8e6f6?style=flat-square&amp;labelColor=26333f" alt="English and zh-Hans"></a>
</p>

<p align="center">
  <a href="#tour">Tour</a> ·
  <a href="#why-pact">Why Pact</a> ·
  <a href="#crafted-for-focus">Craft</a> ·
  <a href="#remote-control">Remote control</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#get-started">Get started</a> ·
  <a href="#supported-clis">CLIs</a> ·
  <a href="#contributing">Contribute</a>
</p>

<p align="center">
  <img src="docs/assets/workspace-dark.png" alt="Pact desktop workspace showing color-coded session groups, pinned sessions, sandboxed interactive HTML preview, declarative SVG bar chart, multi-agent role strip, and live context meter." width="100%">
</p>

<p align="center">
  <sub>Actual macOS desktop capture in Midnight Slate (dark) with staged demo content. Zero UI mockups.</sub>
</p>

<details>
<summary><strong>Preview Warm Porcelain (light theme)</strong></summary>

<p align="center">
  <img src="docs/assets/workspace-light.png" alt="Pact desktop workspace in Warm Porcelain light theme showing Mermaid diagram, interactive sandboxed HTML preview, color-coded session groups, and live context meter." width="100%">
</p>

</details>

---

## Tour

<p align="center">
  <img src="docs/assets/pact-highlights.gif" alt="Animated highlights of Pact: color-coded session groups, multi-agent role roster popover, interactive sandboxed HTML previews, and the live context usage popover." width="94%">
</p>

<p align="center">
  <sub>14-second visual highlight loop — color-coded groups &amp; pinning, live <code>Lead → @coder</code> write-approval delegation, sandboxed interactive previews, and context &amp; cache telemetry.</sub>
</p>

<!-- Tip: Drag pact-launch-video-2min.mp4 into a GitHub issue/PR comment to obtain a hosted https://github.com/user-attachments/assets/... URL and embed the full 2-minute 60fps launch film directly above. -->

---

## Why Pact

Stop playing courier between coding CLI terminals.

Pact brings your installed coding CLIs — and **you** — onto one local desktop desk. Put a **Lead** in charge of the thread, call in specialist roles (`@advisor`, `@coder`, `@security`, `@perf`) across any mix of your CLIs, and move from plan to code, preview, and review without copy-pasting context around.

- **Keep your native setup.** Every CLI keeps its own login, models, quotas, Skills, MCP servers, Plugins, Hooks, and local tools. Pact runs your installed executables directly — no cloud proxy, no wrapper keys, no telemetry.
- **Write skills once, use across every CLI.** Author or import open-standard `SKILL.md` skills (`<repo>/.agents/skills/` for shared project skills or Pact global skills from local folders, blank templates, or commit-pinned GitHub / `skills.sh` URLs), pin them per specialist role, and review Agent skill proposals with inline diffs — without ever writing into native CLI config folders.
- **Give every project its own team.** Save **Project Session Defaults** (Lead, specialist roster, default write permissions), organize threads into **color-coded groups**, **pin** active sessions, and start ready-to-run sessions in one click.
- **Parallel work, calm control.** Dispatch up to 16 read-only specialists in parallel while still chatting with Lead, steer mid-flight without losing earlier output, and keep edits predictable with `/plan` gates, single-writer checkout queuing, a loop circuit breaker, and live context &amp; quota telemetry.

### Local data. Native connections.

Projects, SQLite WAL + FTS5 journals, managed images, and diagnostics live on your machine. Each CLI keeps its own native history and credentials; Pact brokers bounded conversation sources across roles without merging private configs.

**Local storage does not mean offline inference.** Agent requests and native tools send prompts, files, attachments, and tool results to your configured providers under your existing accounts, limits, and pricing.

---

## Crafted for focus

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/assets/feat-role-popover.png" alt="Multi-agent Composer Role Strip with 3-column aligned roster popover showing Lead, @advisor, @coder, @security, and @perf across installed CLIs." width="100%">
      <br><br>
      <strong>Concurrent Specialist Team</strong><br>
      A quiet team bar above the composer expands into your role roster across any mix of installed CLIs. Run up to 16 read-only specialists in parallel (while you keep chatting with Lead), delegate scoped edits with explicit write approval, and continue prior review threads bidirectionally.
    </td>
    <td width="50%" valign="top">
      <img src="docs/assets/feat-rich-preview.png" alt="Sandboxed interactive HTML preview expanded into the right preview workbench alongside a declarative SVG bar chart and synced side chat badge." width="100%">
      <br><br>
      <strong>Multi-Tab Preview Workbench &amp; Side Chats</strong><br>
      Inspect sandboxed HTML mockups (zero network, up to 4 MiB files), Mermaid diagrams, declarative SVG charts, KaTeX math, Markdown, images, and diffs inline or in a multi-tab right-side workbench — with on-demand native vision for agents. Spin off tangents via <code>/btw</code> or text selection without cluttering Lead.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/assets/feat-changes-terminal.png" alt="Live Uncommitted Changes diff inspector with Open in VS Code split button above an integrated MessagePort terminal displaying a TypeScript error and one-click Fix error button." width="100%">
      <br><br>
      <strong>Tight Local Code Loop</strong><br>
      Mention workspace files with <code>@</code> and pull live terminal output straight into chat with <code>@terminal</code>. Review edits in the full-workspace <strong>Code Lens</strong> workbench (per-hunk/file Accept &amp; Reject, inline comments, <code>⌘/Ctrl+Click</code> symbol jump) or follow agent-guided <strong>Code Trail</strong> walkthroughs, jump into Cursor / VS Code / Zed / Antigravity / JetBrains, and run one-click Project Quick Scripts in the integrated terminal — with instant <strong>Fix error</strong> handoff.
    </td>
    <td width="50%" valign="top">
      <img src="docs/assets/feat-usage-popover.png" alt="Context and usage popover displaying 148k / 200k 74% hairline progress bar with 80% threshold marker, 176k session total, multi-role proportional color bar, and cache hit percentages." width="100%">
      <br><br>
      <strong>Context, Quotas &amp; Git Safeguards</strong><br>
      Track Lead context headroom, per-role cache hits, and each provider's <code>5h</code>/<code>7d</code> remaining quota at a glance. Isolate parallel sessions in <strong>Git worktrees</strong> (including monorepo subdirectories) with Commit, Squash Merge, Undo Merge, hidden checkpoints, <code>⌘K</code> FTS5 search, and a turn timeline rail.
    </td>
  </tr>
</table>

<details>
<summary><strong>Complete feature breakdown</strong></summary>

| Area                               | Capabilities                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Workspace organization**         | Color-coded collapsible session groups, session pinning (`📌`) returning to original group on unpin, per-project session defaults, 1-click session creation, fast cached CLI cold start, and **Agent CLIs** toggles.                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **Multi-agent collaboration**      | Mix any installed CLIs across 1 Lead + custom specialist roles (`@advisor` + read-only or file-editing roles); up to 16 parallel read-only consultations per turn while chatting with Lead; bidirectional review-thread resume; Lead live progress checklist; permanent segmented Steer &amp; Calm Work Log; cross-session orchestration; `/plan` &amp; `/review` with explicit **Implement plan** approval, Plan inspector, Review Findings, and Anchored Comments.                                                                                                                                                                                              |
| **Universal skills**               | Open-standard `SKILL.md` skills shared in `<repo>/.agents/skills/` (worktree-aware) or Pact global storage with `Project > Global > Native` precedence and zero native CLI config pollution; local folder, blank template, and commit-pinned GitHub / `skills.sh` import with static safety review; per-role **Pinned Skills**; Composer `/` 3-group picker &amp; `ContextInspector` document preview; progressive-disclosure MCP tools (`list_pact_skills`, `read_pact_skill`, `check_pact_skill`) with clickable `Loaded skill` Work Log rows; and local-user-confirmed Agent skill proposals (`save_pact_skill`, `delete_pact_skill`) with inline diff review. |
| **Multi-tab preview &amp; vision** | Multi-tab right-side preview workbench (local &amp; remote) for sandboxed HTML (up to 4 MiB files, zero network, theme sync), Markdown, SVG, Mermaid diagrams, declarative SVG charts, KaTeX math, colored `diff`, GitHub Alerts, and local images — plus on-demand MCP native vision for agents.                                                                                                                                                                                                                                                                                                                                                                 |
| **Side chats**                     | Selection-anchored, `/btw`, or blank `+` side threads backed by immutable conversation cutoffs, with explicit `@Main` sync-back pills.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| **Local engineering loop**         | `@` fuzzy file mentions with Git badges, `@terminal` context attachments, live Uncommitted Changes diff + Undo, Open-in-Editor split button (Cursor, VS Code, Zed, Windsurf, Antigravity, IntelliJ IDEA, WebStorm, Finder/Explorer), MessagePort integrated terminal, and Project Quick Scripts with `Fix error` handoff.                                                                                                                                                                                                                                                                                                                                         |
| **Code Lens &amp; Code Trail**     | Full-project Code Lens review workbench with file explorer, Quick Open, per-hunk and whole-file Accept / Reject on disk, inline line-range draft comments with decoupled review feedback, `⌘/Ctrl+Click` cross-file symbol jump, 70+ language syntax highlighting, and built-in MCP `present_code_trail` step-by-step interactive walkthroughs with persistent Q&amp;A threads (local &amp; remote).                                                                                                                                                                                                                                                              |
| **Git worktrees &amp; safeguards** | Isolated per-session Git worktrees (including monorepo subdirectories with cone sparse checkout), offline `Commit` / `Squash merge` / `Undo merge` / `Archive & clean`, automatic hidden Git checkpoints, single-writer checkout queuing, session context &amp; provider `5h`/`7d` quota popovers, and a loop circuit breaker.                                                                                                                                                                                                                                                                                                                                    |
| **Remote control**                 | Desktop-to-Desktop and browser-to-Desktop end-to-end encrypted control over your own self-hosted relay — plus an independent self-hosted **Pact Web** package (`@pact/web` in [`apps/web`](apps/web/README.md), zero database, PWA-ready, up to 8 concurrent paired hosts, responsive desktop &amp; mobile UI): full remote sidebar parity, Code Lens &amp; Code Trail, multi-tab previews, diffs, approvals, and 3-tier remote terminal sharing (`Off` / `Read-only` / `Interactive`).                                                                                                                                                                           |
| **Navigation, themes &amp; i18n**  | Instant `⌘K` SQLite FTS5 global search (including read-only archived sessions &amp; worktree restore), turn timeline rail for jumping across long threads, configurable text size &amp; conversation width, **English** &amp; **Simplified Chinese** (`zh-Hans`), and **Midnight Slate** / **Warm Porcelain** themes.                                                                                                                                                                                                                                                                                                                                             |

</details>

---

## Remote control

Leave your heavy workstation humming at home or the office, and drive it from your laptop — or from any desktop or mobile browser via your own self-hosted **Pact Web** instance — with no repo syncing, no moving CLI logins, and no cloud service reading your code.

Pact links paired desktop and browser clients through **your own self-hosted relay** with **end-to-end encryption** between devices. The relay only forwards sealed traffic and never sees your prompts, files, diffs, or images. Once paired, your remote machines show up right in the sidebar as **`Remote control - <Name>`** — ready for chat, **Code Lens &amp; Code Trail**, multi-tab previews, diffs, edit approvals, and optional terminal sharing (**Off**, **Read-only**, or **Interactive**).

### How to use it

1. **Start your relay** — Run the included lightweight relay in [`packages/remote-relay`](packages/remote-relay/README.md) (Docker Compose with automatic HTTPS, or Tailscale on your private network).
2. **Connect both computers** — On each computer, open **Settings → Remote control**, enter your **Relay URL** and **Access token**, and click **Test &amp; save**.
3. **Turn on hosting on your workstation** — Enable **Allow remote connections to this computer**, pick your **Remote terminal access** level (**Off**, **Read-only**, or **Interactive**), and click **Show pairing code**.
4. **Pair from your other computer** — Click **Add remote device**, enter the one-time code, and confirm the matching 6-digit number on the host. Your workstation appears in the sidebar immediately — switch hosting off or quit Pact anytime to disconnect on the spot.

### Self-hosted Pact Web (`apps/web`)

Pact does **not** operate a public hosted web service. Instead, the repository ships **`@pact/web`** ([`apps/web`](apps/web/README.md)) as a standalone, self-hosted browser client and zero-database authentication server that is completely decoupled from [`packages/remote-relay`](packages/remote-relay/README.md) and Pact Desktop — so you can deploy your own web entrypoint independently (on the same host or a separate host).

- **Same workspace UI &amp; E2EE protocol**: Reuses the shared `@pact/renderer` workspace UI (including multi-host concurrent sidebar for up to 8 paired computers, Code Lens &amp; Code Trail, sandboxed previews, and responsive mobile layout) while running SPAKE2 pairing, Ed25519 identity verification, X25519 key agreement, and AES-256-GCM encryption inside a browser Dedicated Web Worker (`@pact/remote-client`).
- **Independent, zero-database deployment**: Deploy with `docker compose -f apps/web/docker-compose.yml up -d --build` or `node apps/web/dist/server/cli.js start` behind your own HTTPS reverse proxy or Tailscale, protected by stateless `scrypt` password authentication (`HttpOnly` cookies) or trusted-proxy headers, with full Progressive Web App (PWA) installation support. See [`apps/web/README.md`](apps/web/README.md) for quick start and security configuration.

---

## Architecture

<p align="center">
  <img src="docs/assets/architecture-dark.svg" alt="Pact multi-process Electron architecture: browser-only Renderer communicating via typed DesktopBridge Preload and Main control plane (including optional E2EE remote routing) to an isolated Utility Process owning SQLite WAL, FTS5, multi-agent scheduling, MCP context/vision bridge, Git worktrees, and native coding CLIs." width="100%">
</p>

- **Renderer** (`@pact/renderer`) is strictly browser-only (React 19, virtualized stream, zero-network sandboxed multi-tab previews, `@pact/i18n`) with zero Node or filesystem access — shared verbatim between Electron Desktop and the optional self-hosted **Pact Web** client ([`apps/web`](apps/web/README.md)), which runs E2EE transport inside a Dedicated Web Worker (`@pact/remote-client`).
- **Preload &amp; Main** expose only named, contract-validated `DesktopBridge` operations (`@pact/contracts`) and direct `MessagePort` PTY streams — and transparently route requests between your local Utility Process and paired E2EE remote hosts without exposing keys or sockets to the Renderer.
- **Utility Process** owns durable SQLite WAL + FTS5 storage, foreground-reserved concurrent multi-agent scheduling, checkout-scoped single-writer queuing, Universal Skills discovery &amp; progressive MCP tools alongside the host-authenticated local MCP context, vision &amp; Code Trail bridge, Git worktrees &amp; hidden checkpoints, loop protection, and `shell: false` native CLI supervision.
- **Isolated Workers &amp; Native Helpers** keep image transcoding/tiling, directory previews, PTY shells, and OS process-group ownership in bounded helper processes so heavy I/O never stalls streaming or leaks privileges. See [docs/technical-foundation.md](docs/technical-foundation.md) for module owners, trust boundaries, and resource budgets.

---

## Get started

Supported desktop targets are **macOS Apple silicon**, **Windows x64**, and **Windows arm64**.

### Run from source

Prerequisites: Node.js **24.18.1**, Corepack, pnpm **12.11.2**, and at least one supported CLI installed and signed in locally. On Windows, install Python 3 and Visual Studio Build Tools with **Desktop development with C++** for native dependencies.

```sh
git clone https://github.com/mbaxszy7/Pact.git
cd Pact
corepack enable
pnpm install --frozen-lockfile
pnpm dev
```

On first launch, Pact detects your installed CLIs (any single ready CLI unlocks setup) and helps you save default session settings; returning launches start straight from cached readiness checks. Add a local Git repository (or monorepo subdirectory), optionally tailor its **Project defaults**, and start a session in one click. Existing session history remains readable even while a CLI is offline.

Development builds are published as **Pact Dev** via [GitHub Actions](https://github.com/mbaxszy7/Pact/actions/workflows/ci-native.yml); stable builds appear under [Releases](https://github.com/mbaxszy7/Pact/releases).

### Supported CLIs

Pact is built for a growing lineup of native coding CLIs. Start with these minimum CI-verified baselines:

| CLI             | Protocol            | Minimum & CI-pinned version | Check your installation |
| --------------- | ------------------- | --------------------------- | ----------------------- |
| **Claude Code** | Agent SDK           | **2.1.358**                 | `claude --version`      |
| **Codex**       | App-Server JSON-RPC | **0.180.0**                 | `codex --version`       |
| **Antigravity** | ACP (`agy acp`)     | **1.6.4**                   | `agy --version`         |

Only **one** ready CLI is needed to get started — enable or disable individual CLIs anytime in **Settings → Agent CLIs**. Pact checks each installed CLI against these minimum versions before authentication or execution and shows an **Upgrade required** warning (with the detected and required version) whenever an older CLI is found. These versions are reproducible CI baselines, not a guarantee across arbitrary future CLI releases. Pact probes each executable, authentication status, and model catalog independently and explains clearly if a native feature (such as per-turn speed or reasoning effort) is unavailable on your installed version.

Pact never installs or logs into CLIs on your behalf — keep provider credentials and configuration in the native tools. See [docs/product/requirements.md](docs/product/requirements.md) and [docs/technical-foundation.md](docs/technical-foundation.md) for detailed boundaries and resource budgets.

---

## Quality you can inspect

<p>
  <a href="https://github.com/mbaxszy7/Pact/actions/workflows/ci-native.yml?query=branch%3Adev"><img height="20" src="https://img.shields.io/github/actions/workflow/status/mbaxszy7/Pact/ci-native.yml?branch=dev&amp;style=flat-square&amp;label=CI%20%C2%B7%20dev" alt="Live development CI status"></a>
</p>

The live CI badge links directly to the **dev** workflow:

| Layer                      | Coverage                                                                                                                                                                            |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Static &amp; contracts** | Publication allowlist (`pnpm docs:check`), architecture budgets (`pnpm arch:check`), i18n parity (`pnpm i18n:check`), Oxfmt, Oxlint, TypeScript, SQLite migrations, and unit tests. |
| **Native integration**     | Protocol and deterministic load fixtures across all supported CLIs; manual maintainer real-CLI verification on trusted builds.                                                      |
| **Desktop delivery**       | Separate quality, Golden Electron E2E, native protocol, packaging, and installed-package verification across macOS arm64, Windows x64, and Windows arm64.                           |
| **Integrity**              | Secret scanning, strict no-credential and real E2E verdict gates, and exact artifact-digest verification.                                                                           |

<details>
<summary><strong>Build and verification commands</strong></summary>

```sh
pnpm check                  # Docs, arch budgets, i18n, formatting, lint, migrations, types, and unit tests
pnpm build                  # Production Electron + Renderer + Utility bundle
pnpm start                  # Launch production bundle with development Electron
pnpm test:e2e:golden         # Fast Golden Electron E2E suite (no provider credentials)
pnpm test:e2e:extended       # Extended stress, performance & native-shell E2E (no credentials)
pnpm test:e2e:uncredentialed # Golden + Extended Electron E2E in a single build
pnpm verify:package --manifest MANIFEST # Exact distribution verification
pnpm dist:mac               # Build macOS installers on macOS
pnpm dist:win               # Build Windows installer on Windows
pnpm --filter @pact/web build # Standalone self-hosted Pact Web client + server bundle
pnpm web:isolation          # Verify zero Electron/native/persistence imports in @pact/web
pnpm test:e2e:web           # Real Chrome E2EE Web + Relay + Host verification
```

Windows E2E additionally requires PowerShell 7 (`pwsh.exe`) and the Windows .NET Framework C# compiler. Current signing settings produce development artifacts rather than notarized public releases.

</details>

---

## Contributing

Bug reports, thoughtful proposals, and focused PRs are welcome. Please include reproduction steps, your OS, and your installed CLI versions, and keep credentials or private transcripts out of public reports. See [CONTRIBUTING.md](CONTRIBUTING.md) for repository checks and conventions.

---

<p align="center">
  <strong>One workspace. Your CLIs. Your specialist team.</strong><br>
  Open source under the <a href="LICENSE">MIT License</a>. Bundled dependencies retain their own licenses.
</p>
