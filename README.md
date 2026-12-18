<p align="center">
  <img src="apps/desktop/resources/icon.svg" width="92" height="92" alt="Pact logo">
</p>

<h1 align="center">Pact</h1>

<p align="center">
  <strong>One workspace. Your CLIs. Your specialist team.</strong>
</p>

<p align="center">
  A local-first desktop workspace that unites your native coding CLIs — starting with <strong>Claude Code</strong>, <strong>Codex</strong>, and <strong>Antigravity</strong> —<br>
  in one shared conversation, keeping your native tools, credentials, and control intact.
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
  <a href="#architecture">Architecture</a> ·
  <a href="#get-started">Get started</a> ·
  <a href="#cli-compatibility">CLIs</a> ·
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

Good engineering ideas should travel across models without you copying context from terminal to terminal.

Pact brings your native coding CLIs (**Claude Code, Codex, Antigravity**, with more runtimes planned) and **you** into one local desktop workspace. Assign a **Lead** to own the thread, bring in specialist roles (`@advisor`, `@coder`, `@security`, `@perf`) backed by any of your installed CLIs, and move from plan to implementation, preview, and review in one place.

- **Keep your native setup.** Every CLI retains its own login, models, quotas, Skills, MCP servers, Plugins, Hooks, and local tools. Pact coordinates your installed executables directly — no cloud proxy, no wrapper keys, no telemetry.
- **Give every project its own team.** Configure **Project Session Defaults** (Lead model, specialist roster, default write permissions), organize threads into **color-coded groups**, **pin** active sessions, and create ready-to-run sessions in one click.
- **Stay in deliberate control.** Explicit role routing, session-scoped write permissions, optional `/plan` gates, a bounded loop circuit breaker, and real-time context &amp; cache telemetry keep multi-agent work predictable.

### Local data. Native connections.

Projects, SQLite WAL + FTS5 journals, managed images, and diagnostics live on your machine. Claude Code, Codex, and Antigravity keep separate native histories and credentials; Pact brokers bounded conversation sources across roles without merging private configs.

**Local storage does not mean offline inference.** Agent requests and native tools send prompts, files, attachments, and tool results to your configured providers under your existing accounts, limits, and pricing.

---

## Crafted for focus

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/assets/feat-role-popover.png" alt="Multi-agent Composer Role Strip with 3-column aligned roster popover showing Lead Claude, @advisor Codex, @coder Antigravity, @security, and @perf." width="100%">
      <br><br>
      <strong>Multi-Agent Role Strip &amp; Live Delegation</strong><br>
      A quiet single-line team bar above the composer expands into a 3-column aligned roster across your installed CLIs. Lead can delegate scoped edits to writable roles like <code>@coder</code> (with explicit write-scope approval) and auto-consult read-only specialists like <code>@advisor</code> before synthesizing.
    </td>
    <td width="50%" valign="top">
      <img src="docs/assets/feat-rich-preview.png" alt="Sandboxed interactive HTML preview expanded into the right ContextInspector alongside a declarative SVG bar chart and synced side chat badge." width="100%">
      <br><br>
      <strong>Sandboxed Rich Previews &amp; Side Chats</strong><br>
      Render interactive HTML mockups (opaque <code>null</code> origin, <code>connect-src 'none'</code>), Mermaid diagrams, declarative SVG charts, KaTeX math, colored diffs, and GitHub alerts right in chat — or expand full-height into the side inspector. Branch side questions via <code>/btw</code> or text selection without polluting Lead context.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/assets/feat-changes-terminal.png" alt="Live Uncommitted Changes diff inspector with Open in VS Code split button above an integrated MessagePort terminal displaying a TypeScript error and one-click Fix error button." width="100%">
      <br><br>
      <strong>Tight Local Code Loop</strong><br>
      Mention workspace files with <code>@</code> and live Git status badges, inspect uncommitted diffs side-by-side, jump straight into Cursor / VS Code / Zed, and run one-click Project Quick Scripts in the integrated MessagePort terminal — with instant <strong>Fix error</strong> draft handoff when a check fails.
    </td>
    <td width="50%" valign="top">
      <img src="docs/assets/feat-usage-popover.png" alt="Context and usage popover displaying 148k / 200k 74% hairline progress bar with 80% threshold marker, 176k session total, multi-role proportional color bar, and cache hit percentages." width="100%">
      <br><br>
      <strong>Live Context, Cache &amp; Worktree Safeguards</strong><br>
      Track Lead context headroom, multi-role token share, and prompt cache hit rates in one compact popover. Run parallel sessions in isolated <strong>Git worktrees</strong> with Commit, Squash Merge, and Undo Merge, plus instant <code>⌘K</code> FTS5 search, live English / Simplified Chinese switching, and Light / Dark themes.
    </td>
  </tr>
</table>

<details>
<summary><strong>Complete feature breakdown</strong></summary>

| Area                               | Capabilities                                                                                                                                                                                                                                                                                |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Workspace organization**         | Color-coded collapsible session groups, session pinning (`📌`) returning to original group on unpin, per-project session defaults, 1-click direct session creation.                                                                                                                         |
| **Multi-agent collaboration**      | Built-in **Claude Code**, **Codex**, and **Antigravity** runtimes; configurable Lead + specialist roles (`@advisor`, custom write-scoped or read-only roles); `delegate_role`; `/plan`, `/build`, `/review` with persistent Plan inspector, Review Findings cards, and Anchored Comments.   |
| **Rich message media**             | Offline sandboxed `html preview` iframes (`sandbox="allow-scripts"`, zero network, automatic theme sync, offscreen hibernation), Mermaid diagrams, declarative SVG charts (`bar`, `line`, `area`, `pie`, `donut`), KaTeX math, colored `diff`, GitHub Alerts, and workspace image lightbox. |
| **Side chats**                     | Selection-anchored or `/btw` side threads backed by immutable conversation cutoffs, with explicit `@Main` sync-back pills.                                                                                                                                                                  |
| **Local engineering loop**         | `@` fuzzy file mentions with Git badges, live Uncommitted Changes diff + Undo, Open-in-Editor split button (VS Code, Cursor, Zed, Windsurf, Finder/Explorer), MessagePort integrated terminal, Project Quick Scripts with exit-code badges &amp; `Fix error` handoff.                       |
| **Git worktrees &amp; safeguards** | Isolated per-session Git worktrees (`Commit`, zero-write `Squash merge`, `Undo merge`, `Archive & clean`), real-time context &amp; cache usage popover, Usage dashboard, and automatic runaway-loop circuit breaker.                                                                        |
| **Search, themes &amp; i18n**      | Instant `⌘K` SQLite FTS5 global search, full **English** and **Simplified Chinese** (`zh-Hans`) localization, **Midnight Slate** (dark) and **Warm Porcelain** (light) themes with optional platform translucency.                                                                          |

</details>

---

## Architecture

<p align="center">
  <img src="docs/assets/architecture-dark.svg" alt="Pact multi-process Electron architecture: browser-only Renderer communicating via typed DesktopBridge Preload and Main control plane to an isolated Utility Process owning SQLite WAL, FTS5, Git worktrees, and native coding CLIs." width="100%">
</p>

- **Renderer** is strictly browser-only (React 19, virtualized stream, sandboxed previews, `@pact/i18n`) with zero Node or filesystem access.
- **Preload &amp; Main** expose only named, contract-validated `DesktopBridge` operations (`@pact/contracts`) and direct `MessagePort` streams for terminal PTYs.
- **Utility Process** owns durable SQLite WAL + FTS5 storage, Git worktree isolation, role brokering, loop protection, and `shell: false` child-process orchestration for Claude Code, Codex, and Antigravity.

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

On first launch, Pact detects your installed CLIs and helps you save default session settings. Add a local Git repository, optionally tailor its **Project defaults**, and start a session in one click. Existing session history remains readable even while a CLI is offline.

Development builds are published as **Pact Dev** via [GitHub Actions](https://github.com/mbaxszy7/Pact/actions/workflows/ci-native.yml); stable builds appear under [Releases](https://github.com/mbaxszy7/Pact/releases).

### CLI compatibility

Start with the reproducible baseline versions verified in Pact's CI:

| CLI             | Protocol            | CI-pinned version | Check your installation |
| --------------- | ------------------- | ----------------- | ----------------------- |
| **Claude Code** | Agent SDK           | **2.1.272**       | `claude --version`      |
| **Codex**       | App-Server JSON-RPC | **0.163.0**       | `codex --version`       |
| **Antigravity** | ACP (`agy acp`)     | **1.5.11**        | `agy --version`         |

These are reproducible CI baselines, not a guarantee across arbitrary future CLI releases. Pact probes each executable, authentication status, and model catalog independently and explains clearly if a native feature (such as per-turn speed or reasoning effort) is unavailable on your installed version.

Pact never installs or logs into CLIs on your behalf — keep provider credentials and configuration in the native tools. See [docs/product/requirements.md](docs/product/requirements.md) and [docs/technical-foundation.md](docs/technical-foundation.md) for detailed boundaries and resource budgets.

---

## Quality you can inspect

<p>
  <a href="https://github.com/mbaxszy7/Pact/actions/workflows/ci-native.yml?query=branch%3Adev"><img height="20" src="https://img.shields.io/github/actions/workflow/status/mbaxszy7/Pact/ci-native.yml?branch=dev&amp;style=flat-square&amp;label=CI%20%C2%B7%20dev" alt="Live development CI status"></a>
</p>

The live CI badge links directly to the **dev** workflow:

| Layer                      | Coverage                                                                                                                                                  |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Static &amp; contracts** | Publication allowlist (`pnpm docs:check`), i18n parity (`pnpm i18n:check`), Oxfmt, Oxlint, TypeScript, SQLite migrations, and unit tests.                 |
| **Native integration**     | Protocol and deterministic load fixtures across Claude Code, Codex, and Antigravity; manual maintainer real-CLI verification on trusted builds.           |
| **Desktop delivery**       | Separate quality, Golden Electron E2E, native protocol, packaging, and installed-package verification across macOS arm64, Windows x64, and Windows arm64. |
| **Integrity**              | Secret scanning, strict no-credential and real E2E verdict gates, and exact artifact-digest verification.                                                 |

<details>
<summary><strong>Build and verification commands</strong></summary>

```sh
pnpm check                  # Docs, i18n, formatting, lint, migrations, types, and unit tests
pnpm build                  # Production Electron + Renderer + Utility bundle
pnpm start                  # Launch production bundle with development Electron
pnpm test:e2e:golden         # Fast Golden Electron E2E suite (no provider credentials)
pnpm test:e2e:extended       # Extended stress, performance & native-shell E2E (no credentials)
pnpm test:e2e:uncredentialed # Golden + Extended Electron E2E in a single build
pnpm verify:package --manifest MANIFEST # Exact distribution verification
pnpm dist:mac               # Build macOS installers on macOS
pnpm dist:win               # Build Windows installer on Windows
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
