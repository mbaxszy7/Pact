# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Electron renderer using React, TypeScript, Vite and Tailwind CSS. The product runs on macOS and Windows, retaining native window controls, menus, keyboard conventions and filesystem behavior. `web` describes the browser-only Renderer surface; this is not a hosted web service.

## Users

Independent developers and small engineering teams who use Claude Code, Codex, and/or Antigravity (`agy`) and want one Lead Agent backed by customizable specialist roles per Session without copying conversation between terminals.

## Product Purpose

Pact is a local-first coding workspace built around **1 Lead Agent + Custom Roles** across three built-in native CLIs (`Claude Code`, `Codex`, `Antigravity`). Each Session runs one persistent Lead Agent that owns the conversation, implementation, and task delegation, alongside built-in read-only **Chief Advisor** (`@advisor`) and optional user-defined specialist roles (read-only or file-editing), keeping task state, approvals, recorded changes, review findings, and recovery clear without reconstructing raw terminal output.

## Positioning

The user controls routing, writing authorization, and delegation policy. Ordinary messages go to the Lead Agent, `@<role_slug>` addresses a specific role directly, and explicit `/plan` and `/review` use native planning, complete natural reports, and deterministic read-only review by `@advisor` (or an explicit read-only `@<role_slug>`). All delegation authorization, quota limits, and recovery remain host-owned in Pact.

Forward execution preserves native tools and user permissions. Recorded Changes support guarded whole-round Undo where evidence is reliable. Pact does not provide a hard filesystem Writer Lease against external editors/native tools or full Session/workspace Checkpoints.

## Operating Context

- A resizable desktop workspace with Project/Session navigation, shared Transcript/Composer and a contextual right pane.
- The contextual pane presents the sole current Plan, files (including sandboxed `.html` live preview alongside source), historical Changes, live uncommitted Git working-tree Diff, Session settings, and parent-scoped Side chats. It can be closed/reopened without making a second full plan in Chat.
- Main Sessions support **Ask in side chat** from message selections and `/btw` Composer draft handoffs (`pact:btw` chip, seeding remaining text, `@<role_slug>` route and native `/skill` tokens into the new side chat without auto-sending), plus a continuous virtualized **Side chats** list (84px rows) in the contextual pane. Side chats lock their inherited Lead Agent and custom-roles settings snapshot, hide settings/permission/speed/project controls, forbid `/plan`, `/review`, `/btw`, and **Fork**, place `@Main` (**Send to main**) below the side chat's active role mentions for sync-back tagged **From side chat**, and return from pushed File/Changes/Skill previews via **‹ Back to side chat**.
- The Composer combines text, route (`@<role_slug>`), `@file` workspace mentions, native Skill selections, static images and persistent Comment drafts in one Send, topped by a single-line role summary strip (`+N` overflow) for quick inspection and settings access. Native question answers use their live forms.
- **Implement plan**, **Review plan**, **Review code**, **Update plan**, **Fix issues**, and **Retry** explicitly authorize their displayed transition. Only Phase 1 `/plan` <-> `plan_review` advances automatically; Open Mode (`Implement plan`, `/review`) always waits for an explicit user action. Native completion, independent review acceptance and dispatch readiness remain separate facts.
- Preserve deliberate reading position, selection and focus while streaming, expanding details, paging, navigating Comments or loading historical sources.
- Native approvals, questions, MCP forms and OAuth keep their own actual lifecycle. Recovery retains readable history and existing drafts.

## Capabilities and Constraints

- Projects, history, managed images and diagnostics are local. Native Agents/tools can communicate with the services configured by the user; local-first does not imply offline execution.
- Claude Code, Codex, and Antigravity (`agy >= 1.5.9`) are the three built-in CLIs, each keeping independent native configuration, credentials, Skills, MCP, Plugins, and role-keyed native contexts. Any single Ready CLI unlocks first-use Runtime Preparation (`1 of 3 ready · Minimum 1 required`); roles can share the same CLI with different models or span multiple CLIs. Daily workspace readiness evaluates only the viewed Session's configured CLIs plus unsettled historical bindings.
- App Settings (**Default session**) and in-session **Session settings** share one symmetric structure: **Lead Agent** (`Agent CLI`, `Model`, `Effort`) and **Custom roles** (including non-deletable read-only **Chief Advisor** `@advisor`). New sessions, Forks, and Side chats inherit an atomic snapshot of roles without inheriting session-wide delegation auto-approvals or limit overrides. Editing or retiring a role revokes its pending write approvals and write grants. Compatible read-only edits apply to new delegations, including those issued later in the same Lead turn. Existing read-only tasks keep their original settings unless the user chooses to stop them on save. Locked Side chats stay unchanged.
- Explicit `/plan` drafts with the Lead Agent (which may consult read-only roles before submitting the Plan) and automatically routes review to `@advisor` (or an explicit read-only `/plan @<role_slug>`), pausing after 3 rounds with explicit **Continue review** and requiring an `accepted` verdict before **Implement plan** unlocks. Retiring or upgrading an explicit custom plan reviewer pauses review and offers one-click rebind to `@advisor`. Explicit `/review` (and `/review @<role_slug>`, always forced cold read-only) enters Open Mode without automatic repair chaining; historical `/build` records remain readable while `/build` and `@all` are retired for new sends.
- Lead delegates substantive work to matching roles by default and remains responsible for the final answer. Each Lead turn can issue up to 16 independent read-only consultations or one exclusive file-editing task. Pact runs up to six background consultations across the app and reserves two of eight slots for foreground work. Read-only batches can continue without a cumulative approval threshold.
- Role context and thread continuity follow one unified, capability-driven policy: writable roles always continue their persistent session thread with incremental handoff (no Composer context toggle, never downgraded to `clean_brief`). Main-Session read-only roles (both direct `@<role_slug>` turns outside Side chats, standalone `/review`, and frozen workflows, and Lead-delegated read-only checks) persist their native review thread on disk without touching persistent `native_agent_contexts`, enabling bidirectional User ↔ Lead thread continuation: users can pick a prior thread from the floating Composer pill (which marks unavailable threads with a generic **Unavailable** label) or click **Follow up with `@{slug}`** in `SpecialistDetailPanel` to continue either a direct or Lead-delegated review, and Lead receives quoted `resume_id` metadata on handoff turns to continue either kind via `delegate_role(..., resumeDelegationId)`. Read-only thread resumption enforces single-writer exclusivity across active/queued runs, delegations, and queued direct inputs; when a direct read-only resumption hits an occupied thread before dispatch, Pact automatically continues once in a fresh read-only thread carrying prior context with a quiet inline **Continued in a new thread** note, while other unavailable threads fail closed (`context_resume_failed`) and offer one-click full-fidelity **Resend in a fresh thread**. Direct read-only sends default to a fresh thread with prior chat, reserving the per-message **No prior chat** toggle strictly for text-selection independent quote checks.
- Write approvals follow the parent turn and current Session permissions through one unified approval prompt. Git edits use checkpoints and require a new decision after six starts per user message unless the user disabled the limit or both permissions are Full access. Outside Git, require explicit allow-once without Undo unless both permissions are Full access. When a role's prior write task was interrupted with unconfirmed state, require explicit one-shot confirmation (**Continue once** / **Decline**) without bypassing write-risk guards. During live background work on Lead, concurrent read-only consultations run immediately while exclusive write delegations wait; sending a new user message supersedes waiting write delegations, and **Stop background** stops background work and cancels waiting write delegations while keeping active read-only consultations running. Ordinary Stop cancels active and queued delegations without automatically resuming Lead.
- Sending workflow feedback blocks later handoffs and prioritizes a reply after current native work settles. Once the latest reply and plan are confirmed complete, authorized planning and review continue automatically. Stop, failure, restart, exhausted limits and historical pauses still require explicit continuation; replying or answering a native form does not clear those pauses or authorize new implementation/repair.
- A new Pact command on an unfinished task requires an explicit replacement confirmation at Send; queueing alone does not end the old task, and editing or removing the queued command discards that confirmation. Replacement is terminal for the old task, keeps its plans/reports/history readable, and does not cancel running native work or clear recovery barriers.
- Default Session settings are mandatory during onboarding and include an optional default write permission mode (`Native`, `Ask`, `Auto`, or explicitly confirmed `Full access`) inherited by new Sessions. Projects may optionally save per-Project Session Defaults (Lead Agent, capability, permission mode, and Custom Roles) either from the Project menu or via **Save as project defaults** during session creation; once configured, clicking a Project's quick-create button creates a Session immediately using those defaults, while the Project menu keeps **New Session with options…** for per-session customization. Runs freeze their own settings, role definition revision, and permission revision.
- Each Project's sidebar supports pinning up to 12 root Sessions into a dedicated top pinned section (preserving underlying group membership when unpinned and clearing automatically on archive). Global `Cmd+K` / `Ctrl+K` search queries Sessions, Worktrees, Messages, Comments, Plans, Review Findings, and workspace files across Projects via SQLite FTS5.
- Workspace productivity tools include `@file` Composer mention autocomplete (highlighting modified Git files), live uncommitted working-tree Diff inspection, an external editor split launcher (Cursor, VS Code, VS Code Insiders, Antigravity, Zed, Windsurf, IntelliJ IDEA, WebStorm, and native file manager with line/column navigation), per-Project quick verification scripts in the Terminal panel (user-triggered only, supporting batch import from `package.json` and one-click failed-output draft handoff into Composer without auto-sending), real-time session context & per-role token/cache usage inspection, and a per-Session two-tier loop breaker bar detecting repeated tool calls, tool errors, or role delegation failures (keeping routine exploratory failures silent, showing a quiet single-dismiss mild strip that self-clears on recovery, and reserving the escalated warning / opt-in **Auto-pause** bar with **Auto-pause**, **Stop**, and dismiss for genuine loops).
- Rich assistant media renders safely inline and in the Inspector: isolated `pact-sandbox://preview/frame` HTML previews (zero network/WebRTC egress, clamped height, bounded inline viewport pool), standalone `image/svg+xml` `<img>` rendering for sanitized SVG and Mermaid diagrams, offline KaTeX math, declarative React SVG charts, colored `diff` code blocks, GitHub Alerts, and workspace-anchored local raster image previews with lightbox viewing.
- The Renderer is browser-only and uses the typed DesktopBridge. It cannot import native/filesystem/persistence/runtime APIs.
- Recovery retains manual inspection and user-confirmed Rebuild. Fork uses the Lead Agent's genuine native boundary history and clones the Session's active roles cleanly.
- Composer supports one complete queued input per Session and explicit Lead-only native Steer where the current CLI supports its lifecycle; complete recovery and unknown-delivery facts remain authoritative. Steer preserves full output snapshots in one Run, collapses Work Log in the final answer on completion and collapses earlier responses after normal settled completion without changing Comment sources or canonical native history.
- Agent provenance, workflow state, Diff meaning, warnings and consequential actions never depend on color alone.
- A pure question at a settled task checkpoint uses ordinary Send: the replying Agent may classify it as a proven read-only explanation, leaving the task checkpoint, Plan, review and counts unchanged, and Pact restores that checkpoint only after the reply completes.
- Revise plan opens a confirmation on a settled `/plan` result, then re-runs the fixed planner and reviewer; a fresh Implement approval is required even when the Plan text is unchanged. Keep current plan dismisses only the exact recorded revision request without starting work; the task stays paused on its original scope.
- macOS and Windows share functional requirements; each platform's actual native effects and release verification must be established separately.

- Accessibility & Inclusion work covers keyboard-only operation, reduced motion, contrast and live Light/Dark/Translucent themes cleanly.
- Multi-language UI ships synchronously in English (`en`, default) and Simplified Chinese (`zh-Hans`), auto-detecting explicit Simplified Chinese primary OS locales (`zh-Hans`, `zh-CN`, `zh-SG`) and exposing a live **Language** dropdown in **Settings → Appearance** that persists across cold starts and updates Renderer surfaces, native menus, and fixed OS notifications immediately. Every future user-visible feature must ship localized across all bundled locales while keeping user content, file paths, Git refs, and raw CLI/Git diagnostics verbatim.
- Integrated Project terminals (`Ctrl+\`` or the header toggle) run real native shells inside the Project's directory without disturbing Agent Sessions, blocking Project Archive until open terminals are closed, confirming before stopping active commands on tab close, and terminating gracefully during App Quit without blocking exit with a confirmation dialog.
- Optional per-Session Git worktree isolation lets root Sessions on Git Projects work on independent Pact-managed branches and checkouts (inherited by Side chats and integrated terminals, with safe regular-file `.env*` copy and explicit missing-worktree recreation). Active isolated worktree Sessions expose a purely local, offline delivery loop in the Diff panel and Composer worktree menu: **Commit** (isolated index preserving user partial staging), zero-write **Squash merge into `<baseRef>`** (dynamically targeting the worktree's recorded base branch while protecting gitignored files and failing closed on conflicts, `working-tree-encoding`, LFS filters, or submodules), **Undo merge**, and **Archive & clean** (pre-selecting worktree removal only when cleanly squash-merged and falling back safely to Keep otherwise). Isolated worktree Sessions disallow **Fork** / **Restore & Fork** to preserve single-Session ownership per worktree, and hand off conflict resolution, rebasing, and remote pushes to the Worktree Terminal.

## Brand Commitments

- Name: Pact.
- Voice: calm, direct, precise and operational.
- Quiet desktop controls, readable message provenance and progressive disclosure.
- Explain the current action and consequence with calm, generic user-facing copy without exposing internal wait mechanics, lock retries, or error-code branches; record concrete wait stages, lock conflicts, and diagnostic codes strictly in local structured diagnostics logs.

## Evidence on Hand

- [Product specification](../../docs/product/requirements.md) is the behavior source, including the current/future distinction.
- [Architecture](../../docs/technical-foundation.md) defines accepted process, state and interface ownership.
- [Architecture resource requirements](../../docs/technical-foundation.md#performance-and-resource-requirements) owns resource bounds; [Contributing](../../CONTRIBUTING.md#testing) states verification methods and limitations.
- [Design](DESIGN.md) and its four main-workspace reference images define visual hierarchy. Sample content in those images is illustrative, not a current product fixture or production screenshot.
- The Renderer contains actual Project/Session conversation, collaboration and recovery UI. Do not call it a foundation-only health screen.
- Do not invent customer claims, usage benchmarks, testimonials, release maturity or unverified platform effects.

## Product Principles

- Make receiving Agent, authority, current state and next available action visible.
- Retain original sources and user decisions rather than relying on transcript summaries.
- A settled answer is not automatically an accepted plan, handled later input or verified code change.
- Implementation and review reports state confirmed checks with their evidence and label unknown results Unverified in the user's language. Author-reported results remain distinct from independent checks; existing reports carry these limits without a separate execution-proof system.
- Keep native capabilities and credentials inside their provider boundaries.
- Preserve drafts, recoverable facts and unknown outcomes through failure/restart; never fabricate success to simplify a screen.
- Bound UI work and disclose more progressively without silently hiding required opinions or user input.

## Accessibility & Inclusion

Target WCAG 2.2 AA for Renderer surfaces: keyboard-only operation, visible focus, reduced motion, scalable text, screen-reader semantics, non-color state cues and equivalent light/dark behavior. Transparent surfaces remain optional; text, icons, code and focus stay opaque and the Solid theme remains complete.
