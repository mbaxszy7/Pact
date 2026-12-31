# Product specification

Pact is a local desktop workspace built around **1 Lead Agent + Custom Roles** across Claude Code, Codex and Antigravity (`agy`) in one shared conversation. Users bring their own installed and authenticated CLIs. Pact routes requests, retains visible conversation, delegation and collaboration facts, presents native interactions, rich previews and recorded file changes, and provides explicit recovery actions.

This document separates current behavior from **Planned scope**. A future requirement is neither an implemented capability nor authorization to build it. Process boundaries, persistence, resource limits and measurement belong to [Architecture](../technical-foundation.md), verification to [Contributing](../../CONTRIBUTING.md#testing), appearance to [Design](../../apps/desktop/DESIGN.md), and terminology to the [glossary below](#terminology).

## Terminology

Use these terms consistently in code, UI and documentation.

| Term                      | Meaning                                                                                                                                                                                                   |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Project                   | A canonical user-added local directory reference, classified as Git or directory. Rename/archive changes Pact metadata, not files.                                                                        |
| Session                   | One shared visible conversation belonging to a Project, with its own settings, roles, native bindings, history, Comments and collaboration tasks.                                                         |
| Lead Agent                | A Session's persistent primary Agent (`claude`, `codex`, or `agy`) with `write` or `read_only` capability, owning ordinary replies, planning, implementation and specialist delegation.                   |
| Custom Roles              | Session-scoped specialist roles (up to 32 per scope): built-in non-deletable read-only Chief Advisor (`@advisor`) plus user-defined read-only or file-editing roles (`@<role_slug>`).                     |
| Role Delegation           | Host-mediated `delegate_role` call (up to 16 read-only consultations or at most 1 exclusive file-editing sub-task per Lead turn) routing scoped work to active roles under explicit approval/limit gates. |
| CLI Ready                 | The selected native CLI is discoverable, accepts its own effective authentication and can start its control/probe operation. This does not guarantee model quota or future task success.                  |
| Runtime Preparation       | First-use setup before defaults are saved. Probes all three CLIs in parallel; any single Ready CLI (`>= 1`) unlocks setup without model tasks.                                                            |
| Runtime Degraded          | Readable workspace with start/continue disabled when a CLI configured on the viewed Session (Lead, active roles, or unsettled binding) is unavailable, ignoring unconfigured CLIs.                        |
| Default Session Settings  | The singleton App template (Lead Agent, optional default write permission, and Custom Roles) copied when a Session is created unless overridden by per-Project Session Defaults.                          |
| Project Session Defaults  | Optional per-Project Lead Agent, capability, permission mode and Custom Roles override (`inherit` or `custom`). When saved, quick-create starts a Session directly using these defaults.                  |
| Session Settings Revision | An immutable whole Session configuration. A Run keeps the revision and role definition revision frozen at admission; later tasks use later saved revisions.                                               |
| Agent Run / root Turn     | One explicitly authorized execution owned by a concrete Agent/role, with native identity, completion and delivery evidence. Root Turn does not mean exactly one provider API request.                     |
| Native Agent Context      | One provider/role's own conversation identity and private history. Lead and writable roles keep persistent contexts; read-only roles use isolated threads (optionally resumed per delegation).            |
| Binding generation        | The identity epoch tying one role's native context and executor to the Pact Session. Retired callbacks cannot mutate the current binding.                                                                 |
| Durable Session Context   | Pact-owned original messages, sent Comments, images, delegations and collaboration facts preserved independently of native private context.                                                               |
| Event Journal             | Ordered durable facts about execution, messages, decisions and recovery. It is not a raw token stream, diagnostic log or complete provider transcript.                                                    |
| Message Projection        | A bounded/readable representation of an immutable or streaming message source. Preview/cache eviction never changes the original source.                                                                  |
| Work Log / Agent Activity | Sanitized provider-visible progress and Tool lifecycle for a Run, excluding hidden chain-of-thought, unrestricted arguments and raw output.                                                               |
| Session Activity          | Current Run/interaction/recovery needs, independent of a collaboration task's workflow phase or review verdict. Idle means no active work or required user response.                                      |
| Session Title             | Pact's display name, with placeholder/local/Agent sources and user rename priority. Derived native `[Pact]` naming is separate.                                                                           |
| Pinned Session            | A root Session pinned to the top of its Project's sidebar section (up to 12 per Project) while retaining its underlying group membership.                                                                 |
| Cross-Role Handoff        | Ordered, source-attributed user questions and completed answers not yet received by the target role, with Comments/images and frozen coverage. It does not merge native contexts.                         |
| Collaboration Task        | One `/plan` or `/review` objective with frozen Lead and reviewer assignments, versioned sources, bounded plan review rounds, pause state and counted actions.                                             |
| Workflow stage            | One host-authorized responsibility: plan, plan review, implementation, code review, response, repair or priority user reply. A role label alone grants no edit or acceptance authority.                   |
| Current Plan              | The complete native plan snapshot maintained by the Lead Agent. Its independent read-only reviewer comments on an exact version without maintaining a second plan.                                        |
| Review basis / fact       | Exact frozen plan or code scope/source plus the reviewer's actual completed verdict. It is not an entire workspace snapshot or an inferred agreement.                                                     |
| Native question           | A provider-originated user interaction answered through its live form. The answer resumes that same native root and grants no new implementation or repair authority.                                     |
| Automatic collaboration   | Previously authorized, bounded Phase-1 handoffs between Lead planning and independent plan review. Pauses independently of the current root and never grants unapproved code writes.                      |
| Input Batch               | All accepted body, image, `@file` mention, Skill and Comment sources from one atomic Send, including members outside the resident UI page.                                                                |
| Handled input sequence    | The task input version handled by a normally completed authorized root. Later user input invalidates dependent acceptance and cannot be settled by an earlier reply.                                      |
| Plan ready                | The current plan has independent acceptance covering the current input sequence. Its Implement plan action still needs user approval and current runtime admission.                                       |
| Anchored Comment          | A persistent user draft or sent observation tied to an immutable message, plan or report version, or a versioned Project-file selection, retaining its quote and exact source.                            |
| Project File Reference    | Click-triggered local text/HTML/image preview metadata. Relative paths stay in the Project; explicit outside absolute text paths are preview-only and grant no Comment/Undo authority.                    |
| Rich Media Sandbox        | Isolated `pact-sandbox://preview/frame` iframe (network/WebRTC blocked) and standalone `image/svg+xml` `<img>` pipeline for assistant HTML, SVG, Mermaid, math, chart and image output.                   |
| Changes Card              | Actual native-recorded file modifications for one settled Run. Missing/mixed evidence limits Undo; it does not block native forward tools or claim full Project coverage.                                 |
| Undo                      | Whole-card or single-file guarded inverse file application after all-file conflict-free preflight. No Redo; does not restore transcript, native context, Git state or external effects.                   |
| Native permission mode    | Session/CLI choice of Native, Ask, Auto or confirmed Full access (optionally seeded from global/Project defaults). Tool approvals are transient native requests, never saved global rules.                |
| Loop Circuit Breaker      | Per-Session detector for `repeat_tool`, `repeat_error` and `repeat_delegation_failure` loops (mild strip, escalated warning, opt-in **Auto-pause**).                                                      |
| Quick Verification Script | User-saved per-Project shell command (up to 16 per Project) launched only by explicit click inside the integrated Terminal, with optional ANSI-stripped failed-output handoff to draft.                   |
| Unknown delivery          | The request may have reached native execution but its outcome is not established. Do not blindly resend or infer termination from timeout/silence.                                                        |
| Retry / check             | Inspection or saved-result/candidate readback, without a new model task, old-request replay or new native candidate.                                                                                      |
| Rebuild                   | User-confirmed verified initialization from durable visible history into a new native binding. It is not native resume, Fork or replay of the prior task.                                                 |
| Returned input            | A durable receipt for a provably unsent/refused latest input excluded from a successful Rebuild seed, offered back for explicit user Send without overwriting newer drafts.                               |
| Fork                      | New Pact Session and Lead native branch at a completed Lead reply, cloning active roles; shares Project files or restores the reply Checkpoint into a new isolated worktree.                              |
| Session worktree          | Linked Git worktree (<= 1 active root Session; Side chats/terminals inherit CWD) with offline Commit/Squash Merge/Undo/Archive.                                                                           |
| Side chat                 | Child Session anchored to a main-chat cutoff (`selection`, `/btw` or blank `+`) inheriting parent permissions live with `@Main` + `send_parent_message` handoff.                                          |
| Conversation cutoff       | Immutable frozen durable-history prefix (`maxMessageSequence`, active pinned streaming message, pre-cutoff mutations) read on demand.                                                                     |
| Managed image             | Immutable locally saved PNG/JPEG/WebP content referenced by messages/receipts/branches; a thumbnail is a disposable view.                                                                                 |
| Native compaction         | Provider-managed private-context reduction while retaining the same native identity. Pact does not treat it as missing history or auto-Rebuild.                                                           |
| Checkpoint                | Automatic hidden Git-ref workspace snapshot (`refs/pact/checkpoints/<sessionId>/<seq>`) backing Recorded Changes, cumulative Diff, and guarded workspace-files-only restore.                              |
| Writer Lease              | A former hard forward-write proposal, withdrawn from current execution. Pact only coordinates its own Undo and known native Runs, not external editors/tools.                                             |
| Diagnostics               | Bounded sanitized local operation logs. They do not replace the SQLite Journal or the planned full audit export.                                                                                          |

Avoid using `completed`, `accepted`, `ready`, `responded` and `resolved` interchangeably: they describe different native, workflow, admission and input facts.

## Scope and boundaries

- Serve independent developers and small teams using Claude Code, Codex and Antigravity (`agy`) to discuss, plan, implement, delegate, review and safely continue work.
- Keep Projects, Session records, managed images, search indexes, diagnostics and recovery evidence local. Agent requests and native tools may communicate with user-configured services; local-first does not mean offline.
- Integrate three built-in native CLIs (`claude`, `codex`, `agy`) and organize each Session around **1 Lead Agent + Custom Roles** (built-in read-only `@advisor` plus user-defined read-only or file-editing roles). Roles may share one Ready CLI with distinct models/instructions or span multiple CLIs.
- Preserve each CLI's native configuration, authentication, project instructions, Skills, MCP, Plugins, Hooks and tools. Share results and quoted sources, never authentication, tokens, tool instances or configuration between Agents.
- Do not manage Provider endpoints/API keys, compatible backends, CLI installation, third-party plugin installation or native global settings. A backend configured outside Pact remains the user's runtime configuration.
- The deterministic host orchestrator does not act as an autonomous hidden model or substitute inferred agreement for recorded results and user authorization.
- Treat project text, generated output, rich previews, links and extension/native results as untrusted. File-write intent does not implicitly authorize destructive commands, publishing, deployment, database mutation or external messages.
- macOS and Windows share functional requirements, with platform-specific path, control, shortcut, material and process verification. Publishing source does not establish a simultaneous signed-installation release.
- Local development and locally packaged production identify themselves separately from official Pact installations and use distinct application browser profiles. Existing development records and saved image/Changes objects are retained. CI development uses Pact Dev and validated Actions downloads; Stable uses Pact and complete-platform immutable Releases. Projects and native provider configuration remain user-owned shared resources.

## Current capability boundary

Remote control separates relay framing (`RELAY_WIRE_VERSION = 3`) from E2EE peers (`REMOTE_PROTOCOL_VERSION = 7`), rejecting incompatible handshakes. Remote sessions share host Global/Project/Native Skills and `save/delete_pact_skill` proposals; App Settings Skill management stays local-only.

The code includes runtime preparation, App/Project Session Defaults, Project/Session management (groups, pinning), Git worktrees & offline delivery, 1 Lead + Custom Roles & `delegate_role`, streaming, `@file` mentions, Skills, images, Comments, native interactions, recovery/Rebuild, Changes/Undo, step-range Diff, line origins, uncommitted Diff, external editor launcher, Lead native Fork (including Checkpoint-to-worktree Fork across Desktop, Remote Control, and Pact Web), side chats (`/btw`, `@Main`), `/plan`/`/review`, FTS5 `Cmd+K` search, integrated `MessagePort` terminals & verification scripts, context/role usage, loop circuit breaker, sandboxed rich media & workspace image preview, `en`/`zh-Hans` i18n, and bounded diagnostics.

Excludes global Writer Lease, Fork from isolated worktree Sessions, `node_modules` selectors, remote `git push`/PR automation, retired Relay/OpenAI Decisions, retired `@all`/`/build` sends, full audit export, plugin management, and unlimited Handoff/Rebuild/Fork. Native permissions govern forward editing; incomplete recording limits review/Undo, not execution.

## Runtime preparation and first use

### Readiness

Probe `claude`, `codex` and `agy` in parallel: executable path, version, native auth and bounded zero-Turn startup (`shell: false`). Never read, retain or display credentials. Distinguish missing, unauthenticated, unavailable, timeout and unconfirmed states with install/login guidance, manual path selection and retry.

Minimums: Claude Code **2.1.358**, Codex **0.180.0**, Antigravity (`agy`) **1.6.4** (recording CLI `--version` separately from ACP `initialize.agentInfo.version`). Compare numeric components, ignore build metadata, reject minimum-version prereleases. Older versions show Upgrade required with detected/minimum versions; unreadable versions stay unconfirmed. Check compatibility before auth/execution; never auto-install/upgrade CLIs. Antigravity verifies login via bounded zero-Turn `agy acp --disable-telemetry --log-file` (sibling temp log next to a `0o700` empty CWD, `initialize` + `session/new` + `session/close`), deleting only that probe `sessionId`'s verified zero-step `<sid>.db*` files, allowlisted empty-scaffold `brain/<sid>` (`scratch/`, `.user_uploaded/`), and isolated temp log without scanning user directories, mapping `-32000 Authentication required` to `Run agy to sign in`.

Manual paths win. Otherwise Windows Claude tries the newest completed Desktop runtime, then inherited PATH/platform lookup. Readiness, catalogs and recovery share this policy without saving manual overrides or truncated results.

**CLI Ready** proves discovery, effective auth and control/probe startup, not network, quota, model availability or future Run success. Claude local API auth needs no subscription login. Later terminal exports do not change a running Pact.

macOS supplements inherited PATH once per runtime from login zsh in the user home (never a Project), importing only PATH while inherited/manual choices keep priority. Uncertain cleanup blocks preparation.

First-time users stay on Runtime Preparation until **at least one of the three CLIs is Ready** (`>= 1`, shown as `1 of 3 ready · Minimum 1 required`), then complete Default Session Settings (no skip or fake validation; saving defaults and completing setup is atomic).

Returning users enter the workspace and refresh readiness on focus/visibility and every 60s while visible (no background retry loop). **Runtime Degraded** and the yellow upgrade warning evaluate **only the viewed Session's configured CLIs (Lead Agent and active Custom Roles, or locked side-chat roles) plus unsettled historical bindings** — an unconfigured CLI being missing, logged out or outdated never blocks work. Each execution still rechecks runtime readiness.

### Defaults, Model, Roles and Project overrides

Default Session Settings stores the **Lead Agent** (`Agent CLI`, `Model`, `Effort`, `lead_capability`: `write` or `read_only`, and optional `<= 16 KiB` UTF-8 Markdown `instructions` appended after native rules and Pact constraints), an optional default write permission (`Native`, `Ask`, `Auto`, or `Full access` requiring `confirmedFullAccess`), and **Custom Roles** (up to 32 active roles per scope, including the non-deletable read-only **Chief Advisor** `@advisor` plus custom read-only or file-editing roles with slug, display name, specialty, write-scope globs, CLI/Model/Effort, and instructions). Roles may share one Ready CLI or span CLIs. Composer Queue/Steer governs running-message delivery; Speed has no defaults form field.

Speed offers Native, Standard and Fast in Composer; new Sessions start at Native. Native preserves CLI speed config; Standard requests ordinary speed; Fast requests compatible acceleration without changing Model/Effort (falling back visibly on incompatibility without re-executing possibly delivered failures). Revisions freeze per Run; settings-page saves preserve Speed/permissions; uncertain writes read back. Antigravity keeps `Native` speed without fabricating override receipts while native speed controls/readback are absent.

Projects may configure **Project Session Defaults** (`inherit` App defaults vs `custom` override storing Lead Agent, capability, Lead Markdown instructions, permission mode, and Custom Roles, keeping `confirmedFullAccess` and protected `@advisor`). Users edit them from the Project menu (**Project session defaults…**) or check **Save as project defaults** at Session creation (atomic save + create). With `hasCustomSessionDefaults === true`, the Project quick-create button creates a Session immediately without opening the form (falling back to the form on load/create failure), while **New Session with options…** allows per-Session overrides. New Sessions copy effective defaults into Revision 1; later default edits affect future Sessions only. Mid-session Lead instruction edits apply on the next Lead turn across all three CLIs without blocking active runs; Fork and Side Chat inherit the snapshot.

Load model catalogs only for the CLIs referenced in the active editor, cancelling in-flight probes on CLI change and preserving saved settings of unselected CLIs. Codex uses App Server `model/list`; Claude uses SDK `supportedModels()`; Antigravity runs zero-Turn `agy acp --disable-telemetry --log-file` in real user config + `0o700` empty CWD (sibling temp log) with Pact's `clientInfo`, passing through all `availableModels` unchanged, resolving per-model `thought_level` Effort via `configOptions` (falling back to native default when omitted), closing via `session/close`, and cleaning up only that verified zero-step probe's `<sid>.db*`, allowlisted empty-scaffold `brain/<sid>`, and temp log without scanning or deleting user conversation DBs.

Surface loading, empty catalogs, errors, stale choices and incompatibility clearly; reject unsupported explicit combinations without silent switching. Explicit Claude Effort applies to the actual Query (including init) without mutating global config.

### Settings and active work

Saving creates an immutable Session revision; admitted Runs freeze their settings revision, role definition revision, route and permissions while later work uses newer saves.

Main Sessions allow editing Lead Agent settings, toggling Lead capability (`write` / `read_only`), and adding, editing, reordering or retiring Custom Roles (built-in `@advisor` cannot be deleted, renamed in slug, or converted to write). Editing or retiring a custom role invalidates its pending write approvals and session-wide write auto-approvals immediately without mutating locked child side chats. Switching the Lead Agent CLI requires a clean idle boundary (no running/recovering Run, queued input, unfinished collaboration task, unsettled background effects or unanswered native card for the retiring binding), resets retiring `Full access` to `Ask` unless the effective default is already Full access, and drains `Full access` ACP processes by active Session/Run refcount without killing sibling side chats. Subsequent Cross-Role Handoffs deliver only unseen conversation history to newly targeted roles.

## Projects, Sessions and navigation

### Project identity

A Project is an explicitly added canonical local-directory reference, not a copy or automatic scan. Resolve symlinks/canonical identity, reject filesystem roots and deduplicate. Classify Git when the selected canonical directory is inside a valid Git working tree (either the repository root or a subdirectory inside a monorepo) without silently promoting the registered Project path or classifying bare repositories or `.git` internals as Git. Subdirectory Projects scope Checkpoints, Diff, Undo, `@file` status badges, and cone sparse-checkout isolated worktrees to the selected subdirectory while keeping the exact selected directory path. Non-Git is valid, and current native edits use the same authorization rules without initialize-Git/snapshot unlocking.

Rename changes only the saved display name: trimmed, nonempty, single-line and at most 120 UTF-16 units. Re-add preserves identity/name/Sessions. Name/Pencil opens the inline editor and selects the name; Enter saves, Escape cancels, blur preserves the draft. Failures keep the draft with local error. Read back uncertain writes before another mutation. Folder disclosure remains separate.

Project/Session Archive hides App entries without deleting files, settings, messages or Native histories. Idle items archive directly. Active tasks require a Pact confirmation showing the affected Sessions: Cancel changes no task; Stop and archive requests interruption and waits for actual native settlement and saved output before hiding the item. Project archive confirms its affected tasks once and archives the Project only after all settle; it does not cascade Session archive state. Partial failure, timeout or unconfirmed native work leaves the item unarchived and identifies finished, stopped and unresolved tasks. Unsupported recovery, Rebuild, Fork or detached work must finish or be checked before archive; archive never invents a successful Stop. Confirmation expires or requires review if the task identities change. Immediate Undo restores visibility without restarting tasks; re-adding an archived canonical Project restores its identity and Sessions. Permanent delete and a persistent Archive browser are not exposed.

Archive feedback combines successful, failed and unconfirmed results in one summary with an expandable, paged list. Each entry identifies the Session or Project and its result; a Project counts as one entry even when its affected Sessions have different Stop outcomes. Undo restores only the selected successful entry and removes that entry after confirmed restoration. Failure details preserve individual Stop outcomes; Review again prepares current task identities and requires confirmation for active work. An unconfirmed entry only checks the original operation; it cannot authorize another Stop or be dismissed until resolved. Retrying a failed item updates its entry. Results remain available until explicitly dismissed or the Renderer restarts; new archives do not overwrite earlier Undo actions. At the display capacity, further archives require reviewing or dismissing resolved entries first. Restoring an independently archived Session requires its Project to be visible first. Feedback is a disposable projection; durable archive receipts remain authoritative.

Blocked or unsuccessful Session archives offer **Remove from sidebar**. Removal keeps chat, runs and ongoing work. **Undo** restores visibility, in Ungrouped if the group was deleted. An unconfirmed archive retains **Check status**.

The Composer footer shows the canonical folder basename and current Git branch beside the permission menus. Folder actions open the registered Project directory in the native file manager or copy its complete path; the branch action copies the complete branch name. A renamed Project display name does not rename this filesystem label. Refresh on entering the visible Session, returning window focus, opening a context menu and Run-state changes. A selected subdirectory inside a repository shows that containing repository's branch while keeping the exact user-selected Project directory path. Directories outside a repository omit Git metadata; detached HEAD shows its commit without inventing a branch name. Read/open/clipboard failures remain visible and retry is explicit.

### Session ownership, title and activity

One Project may have multiple Sessions. Each owns transcript, settings, separate native bindings/cursors, Runs, Comments, images and collaboration tasks. No other Session's work may overwrite those facts. Only one admitted Agent Run executes per Session, with App/resource admission in Performance; this is not a filesystem lock against external editors/native background tools.

`New session` is immediate; a local first-message title is fallback. An Agent/native title can arrive within the authorized root Turn, without a hidden title-model Turn. User rename always wins. Only successful, current, correctly attributed root/generation evidence can be adopted; foreign/child/failed/expired/duplicate results cannot rename. A Fork preserves its inherited title semantics.

Local fallback titles retain normalized first-message text within the 120 UTF-16-unit title limit without splitting a grapheme or appending a display ellipsis. Header and navigation labels ellipsize only when their rendered width is insufficient and expose the saved title on hover. Renaming edits the saved text, never a shortened display label.

After adopting a native title into Pact, Codex's display name may become `[Pact] Project name · Session title`. Save user renames locally before one-way native synchronization. Failure does not block chat/rename; the next normal connection can reconcile. Never change an old generation, unconfirmed candidate or unrelated client's thread. The prefix is not part of Pact's own title. Users may intentionally open the native thread in another client; Pact does not hide it or migrate authentication to prevent this.

Activity projects actual Run/interaction/recovery facts, independent of collaboration phase/verdict. Normal completion returns Idle; Waiting means an actual required question/approval. Completed, failed, interrupted, unknown-delivery and abandoned remain distinct. Unread follows durable completed-message sequence and recorded reading position, not transient deltas/title changes.

Navigation is Project → Session, with neutral Project rows, folder disclosure, hover/keyboard-focus actions, 6 px before indented child Sessions and no persistent connectors/`Sessions`/branch/path/count/Changes metadata. There is no dedicated application fullscreen feature. The center header retains title. Settings temporarily replace navigation content and hide Context; Back restores workspace topology.

### Session groups

A Project may organize its Sessions into named Session groups. A Session belongs to at most one group or to Ungrouped; groups never span Projects. Groups and their members have saved manual order. Existing member order starts with newest creation time, with descending Session ID breaking ties. Ungrouped Sessions keep that time order. Each group has a trimmed, single-line name of at most 120 UTF-16 units, a fixed decorative color, a permanent Project-local creation ordinal, a position and a persisted collapsed state. Headers, menus and confirmations use the group name.

The Project menu creates groups. The Session “Move to group” menu moves members, offers a new group for an Ungrouped Session, and offers removal for a grouped Session. The group menu provides rename, color, new Session in the group, move up/down and dissolve. Dissolve confirms that Sessions move to Ungrouped and are neither deleted nor stopped; it covers unloaded and archived members. Moving or hiding the last visible member deletes its group in the same transaction. Newly created empty groups remain available. Moving a Session during an active Run does not stop that Run. Group organization does not alter Session history, settings, Run state or Agent context.

The sidebar shows Ungrouped Sessions before group headers. Groups support within-Project pointer
dragging and menu actions. Dragging a Session onto a member places it before or after that member. Dropping on a group header or moving into a group from the menu places it first. A collapsed group containing the selected Session shows a
Current indicator. Moving, restoring and dissolving can locate Sessions while preserving the open
conversation. Group creation and ordinary Session creation follow their existing selection intent.

The first version provides individual Session archive/restore only; archived Sessions keep their group membership and restore there, or to Ungrouped if the group was dissolved. A group-level archive is a separate future module. The first version also excludes nested groups, group-level batch operations and whole-group activity aggregation.

### Session pinning, global search and external editors

- **Session pinning**: Root Sessions in a Project may be pinned to a dedicated top **Pinned** section above Ungrouped Sessions and Session groups (at most 12 pinned root Sessions per Project; side chats and archived/hidden Sessions cannot be pinned). Pinning preserves the Session's underlying `group_id` so unpinning returns it to its group; archiving or hiding clears `pinned_at` atomically. Pin mutations validate the 1 MiB catalog change budget inside the SQLite transaction before committing.
- **Global workspace search (`Cmd+K` / `Ctrl+K`)**: Unified search queries a local SQLite FTS5 (`trigram`) index across Sessions, Worktrees, Messages, Comments, Plans and Review Findings (`search_documents` / `search_fts`, up to 25 DB hits) alongside live workspace file search (up to 10 file hits) within a 500 ms query budget and 32 KiB wire bound. Selecting a hit navigates directly to that Session, message, plan, finding or file without starting Agent work.
- **External editor launcher**: The Session header exposes a split **Open in Editor** control supporting Cursor, VS Code, VS Code Insiders, Antigravity, Zed, Windsurf, IntelliJ IDEA, WebStorm and the native file manager. Launches resolve the Session's `effectiveCwd` (honoring active worktrees), validate safe workspace-relative paths and optional line/column numbers, persist the preferred editor independently of Session revisions, and spawn with `shell: false` argument arrays without shell interpolation.

### Resident application and native Session navigation

Each complete application start centers the workspace on the display containing the pointer, at
80% of that display's available work-area width and height. Sizing uses logical display coordinates
and excludes taskbars, menu bars and the Dock. Prefer a 720 by 520 minimum, capped by the available
work area on smaller displays. Revealing a running instance preserves its current geometry and
window state; an unreachable title bar is moved back into an available display's work area.

On macOS and transparent-backed Windows windows, the first workspace display and a normal or maximized workspace revealed from
the tray fade in over 150 ms; closing to the tray fades out over 100 ms. Already visible windows
are focused without replaying the entrance. Repeated visibility changes replace the current target
from its current opacity. Reduced-motion or disabled system animation settings use immediate
visibility changes. Native minimization/restoration, fullscreen and macOS Space transitions retain
their native behavior without an additional workspace fade. Opaque Solid Windows windows use system
window operations without custom opacity or shape updates. Transparent Windows windows retain their
current effects and do not promise native scaling animations unavailable to that window style.

On macOS and Windows, closing the workspace hides its window and keeps Pact and its work
available from the system tray. The tray uses a monochrome version of the shared Pact mark; macOS
uses a transparent Template image. Clicking the tray icon shows and focuses the workspace.
Right-click opens a native menu with Show Pact, Needs attention, Running, Recent Sessions and Exit.
Window closure does not authorize Stop, archive or another Agent Turn.

Needs attention includes actual pending approvals/questions and unresolved native recovery, using
the same facts as the workspace. An ordinary unread answer alone is not attention. The menu shows
up to five entries and the total, with a paginated App view for additional entries. Running shows
up to five Sessions with an actual native Adapter, including recovery and native checks. Waiting
for an Adapter is Starting, rather than Running. Recent Sessions are the five most recently opened
visible Sessions across Projects, excluding the other groups and filling any resulting gaps.
Repeated selection of the already visible Session is not a new opening. Native entries identify
Session and Project names and state without conversation bodies, Project paths or private requests.
The full attention view also retains unread indication.

Selecting a native entry reveals the workspace and opens that Session without sending input,
restarting work, restoring an archived entry or initializing a native context. A newer deliberate
Session choice supersedes an older pending navigation. Archived or unavailable entries report their
current state and leave the selection available. Recent ordering persists across restarts.

Packaged Windows applications publish the same Session groups in their taskbar JumpList. Entries
launch that exact application identity with only the Session identifier; a second launch reveals its instance. A normal confirmed exit retains recent entries for cold launch and removes live
groups. Windows privacy or policy can disable custom categories, and removing a Session from the
JumpList suppresses it until a later deliberate App opening. Windows development publishes the same
groups for its running repository-specific instance, with the Pact development name and icon.
Development taskbar entries only reveal or navigate that instance; after a full exit,
start it with `pnpm dev`. They never launch bare Electron or an older Renderer build. Normal
development exit clears custom categories unless pending Windows removal records must be preserved.
macOS publishes the groups in its Dock menu while Pact is running; macOS development bundles
register the active checkout instance and exit ownerless cold launches rather than opening bare Electron.

Exit, the application Quit command and macOS Cmd+Q use the safe shutdown owner. Known idle
work exits directly. Active or unsettled work opens a Pact confirmation listing affected Sessions;
Cancel keeps working, and Exit Pact confirms that work may be interrupted. Unavailable or uncertain
runtime state requires confirmation rather than assuming idle. Cancellation is confirmed before
the dialog closes. During shutdown the workspace and tray remain available until the runtime
exit is established. Saved conversations and files remain on the device; unsent ordinary drafts
retain their restart behavior. System shutdown or logout does not wait for this user
confirmation. A system dialog is a fallback only when the Pact interface is unavailable.

## Messages, routing, delegation and observability

### Explicit routing and atomic Send

| Input/action                     | Recipient and authority                                                                        |
| -------------------------------- | ---------------------------------------------------------------------------------------------- |
| Ordinary message without route   | Session's Lead Agent frozen at Send                                                            |
| `@<role_slug>`                   | That active Session role (`@advisor` or configured custom role) for this message only          |
| `delegate_role` (Lead tool call) | Up to 16 host-gated read-only consultations or 1 exclusive file-editing sub-task per Lead turn |
| Collaboration command/feedback   | Frozen Lead and independent read-only reviewer (`/plan`, `/review`)                            |

Main-Session `@` autocomplete offers the Session's active roles (`@advisor` and configured custom roles with specialty and read-only/edit badges) plus `@file` workspace file mentions (filter, arrows, Enter/Tab, Escape, pointer and screen-reader support). `@all` and `/build` are retired. Unknown/retired role mentions or `/skill` tokens incompatible with the target CLI are rejected before Message/Run creation while preserving the draft. Selection inserts an atomic token/space and never sends; freeze/persist the route at Send. Above the Composer textarea, a compact single-line role summary strip displays the Lead Agent and active roles (`+N` overflow) with direct access to Session settings.

One Send atomically associates complete body or sealed reference, route, `@file` mentions, Skill intent, ready images, all frozen Comment members and Run facts. Duplicate client identity returns its original receipt without dispatch; changed input under it conflicts. A late ACK clears only the submitted draft revision and preserves new input. Definitively unsent, natively accepted and possibly delivered are separate facts.

### Role delegation (`delegate_role`) and handoff

Pact selects the delivery policy from the role and invocation. Each role keeps its own native thread boundary. The main Session uses these rules across Claude, Codex and Antigravity.

| Invocation                                      | Native thread          | Main chat delivery    | Workspace updates    |
| ----------------------------------------------- | ---------------------- | --------------------- | -------------------- |
| Lead or directly addressed writer               | Persistent role thread | `incremental_handoff` | Yes                  |
| Ordinary direct read-only consultation          | Fresh review thread    | `incremental_handoff` | Yes                  |
| Delegated writer, including workflow work       | Persistent role thread | `brief_on_demand`     | Yes                  |
| New delegated reader or independent review      | Fresh review thread    | `clean_brief`         | No                   |
| Explicit read-only continuation by user or Lead | Selected review thread | `clean_brief`         | Since the source Run |

Incremental handoff delivers bounded, ordered unseen questions, completed answers, sent Comments and managed image or source references. Native acceptance advances the persistent chat cursor only for incremental delivery. A later direct request can therefore include conversation skipped by a delegated writer. Workspace updates cover peer edits and Undo or Restore events. When the baseline is missing the role must recheck the files. Native compaction keeps the thread identity without automatic Rebuild or replay of old images. Budget failure preserves sources.

The Lead supplies requirements, constraints and acceptance criteria in `goal`, `doneCriteria` and `brief`. The `delegate_role` tool accepts no `contextMode` override. A direct read-only request can use `independentReview: true` or resume a review, never both. A writer checks ambiguous details against authorized sources before editing. On ordinary main-session turns, the Lead, directly addressed writers and readers, and delegated writers can navigate the frozen `session_history` catalog, messages, Comments, saved terminal excerpts and image directories. Direct attachments accompany the request. Open older folded screenshots on demand for an overview or detail windows. MCP limits text and image metadata to 48 KiB each, encoded images to 512 KiB and responses to 768 KiB. Each Run can receive 12 images totaling up to 6 MiB. [Preparation and temporary storage limits](../technical-foundation.md#performance-and-resource-requirements) protect the original files. Workflow specialists receive scoped task, input, plan, review and repair evidence through `delegatedWorkflowSources`. These references confer no workflow control or additional permissions.

A material conflict with an explicit user requirement blocks editing. The writer reports both requirements and their sources. Pact resumes the main Lead thread to resolve the conflict. Pact records the internal `brief_conflict` outcome and distinguishes verified zero changes, recorded edits and unavailable evidence. Lead must check the request, inspect any recorded edits and either revise the brief or ask the user. Pact rejects an unchanged brief for that role. After two consecutive conflicts it blocks even revised automatic requests to that role until a new user turn, including under Full access. The user sees a blocked result and a plain-language explanation. Assistant display, copying, previews and search hide terminal protocol markers while preserving the original response for settlement and Comment anchors.

Agents cannot invoke other CLIs directly or trigger routing with prose. During a user turn, the Lead Agent receives a compact bounded role roster (`<= 6 KiB`) and may invoke the host-authenticated `delegate_role` tool (up to 16 read-only calls per turn, or 1 file-editing call per turn, with bounded `<= 16 KiB` briefs):

- **Read-only roles**: Up to six specialists per Session, without a per-message approval limit. Up to eight automatic operations share twelve App slots, reserving four interactive slots. Provider limits still apply. Waiting siblings in batches of up to sixteen show individual Skip controls. Rejection preserves drafts.
- **Parallel results**: Up to two billed, silent read-only checks can report progress on the batch card, flag a blocker to Lead or skip a proven replay of the same tool call before launch. Reading a result never consumes it. Lead receives original reports at settlement, with ready results joining a simultaneous user turn.
- **Bidirectional read-only resume**. Ordinary direct and delegated read-only turns persist their native CLI thread on disk (`native_thread_persisted`) without updating `native_agent_contexts`. Users can continue either kind with `resumeFromRunId` via the Composer thread picker or **Follow up with `@{slug}`** in specialist details. Lead alone receives quoted `role="@<slug>" resume_id="<runId>"` hints and can continue either kind using `resumeDelegationId`. Silent Lead checks, Side chats, standalone `/review` and frozen workflows keep review threads temporary.
- **Review isolation**. The prior-chat toggle appears only for selected text via **Ask `@<role>` independently** and resets on send or removal. Resume requires the same role, CLI and capability and a completed, available thread. Active or queued Runs, delegations and direct inputs reserve it exclusively (`delegation_resume_busy`). Incompatible or abandoned threads fail closed. After a direct resume failure (`context_resume_failed`), **Resend in a fresh thread** (`resendFreshFromRunId`) preserves the saved body, Skills, images, user information and terminal snapshots without changing drafts.
- **File-editing roles**: Follow the effective Lead and parent Run permissions (with automatic hidden Git checkpoints on Git Projects, or explicit allow-once without Undo on non-Git directories unless both permissions are Full access), with an optional per-role revocable session-wide **@role edits allowed** grant. Editing or retiring a role revokes its pending write approvals and write grant immediately.
- **Write approvals & Read-only Lead**: When both Lead and parent Run use Full access, file-editing delegations do not require additional delegation approval. Otherwise Git edits require approval after six starts per user message unless the session limit is disabled. Within that limit a valid role grant or Auto/Full on both Lead and Run permits automatic Git edits. Approval records the decision for that delegation even when all execution slots are busy. The specialist waits for capacity, rechecks the workspace and permissions at launch, and requests a new decision if the approval no longer covers the action. Stop cancels approved work that has not started. Session-wide grants are never inherited by Fork or Side Chat. When Lead capability is `read_only`, Lead acts as a read-only coordinator and delegates edits only to matching write-capable roles rather than editing files directly.
- **Delegation clarification**: Read-only specialists check accessible evidence and finish unaffected work before asking. Report non-blocking uncertainties with the result. A blocked read-only specialist can request one decision. Lead resolves scope from verified context or asks for indispensable user input. A clarification never grants permission. The decision dock reads the original question and choices for the active delegation. Only options explicitly marked as recommended receive a recommendation badge. Pact resolves the selected ordinal against the stored question at commit. A parked question holds batch completion, not a released execution slot. Independent siblings continue. A repeat question, known clarification failure or invalid reply yields a blocked outcome. An unconfirmed terminal Lead check retains the original question for explicit user recovery.
- **Waiting for edits**. Writers serialize per Session; separate Sessions on one checkout edit concurrently (bounded by recording slots). Direct requests cancel cleanly; readers overlap writes. New inputs revoke unstarted edits. Stop keeps partial edits for Undo and informs that Session's next writer; restart clears stale locks.
- **Review freshness**. Pact checks at start, completion and consumption. Authorized edits never implicate a reader. Ordinary synthesis receives bounded evidence and authorized excerpts. Stale evidence blocks formal approval and dependent automatic edits until rechecked or explicitly authorized. Retry alone grants no authority.
- **Result delivery**: Native acceptance confirms receipt. Only confirmed pre-dispatch failure permits Lead retry without rerunning specialists. Unknown delivery preserves the claim for recovery.
- **Role edits**: Existing read-only consultations keep their instructions, model, effort, speed and role identity when compatible settings change. New consultations use the saved definition. The user can explicitly stop existing work for the edited read-only roles on save. CLI, capability, retirement and authorization changes remain subject to live checks. A legacy pending quota proposal is not an accepted consultation. Existing workflow pauses and explicit stops take precedence. A fully cancelled batch never starts a Lead run. If Lead gave no answer, pending follow-ups pause for manual confirmation. In mixed batches the same Lead receives the results and cancellation reasons once. A queued follow-up alone does not supersede them.
- **Role identity**: At preflight and enqueue, Pact checks the requested slug against the issuing Lead turn’s roster. The role ID, CLI and capability must still match. A write role also requires the original definition revision. A compatible read-only role uses the revision current at enqueue, even within the same Lead turn. Later edits cannot change an admitted task’s execution settings or expand its permissions.
- **Role history**: For compatible read-only edits, Session role reconciliation retains one validated definition per referenced (Session, role, revision) in SQLite. The original instructions remain bounded at 16 KiB. Admission resolves the live role and the referenced definition in one transaction, checks current permissions and passes only the selected role to the ephemeral specialist. Missing or invalid history cannot fall back to newer instructions. Terminal updates and deletion release the last reference through an indexed SQLite trigger. No resident history cache is used. A role-scoped stop cancels pending work at commit and signals affected live executions without releasing their physical reservations. Only an explicit user decline on a new Lead CLI permits the corresponding handoff across that switch. Uncertain dispatch is never replayed. Role reconciliation records the affected parent Run, batch, role revisions, changed field names and counts by active delegation status in the same SQLite transaction. The event excludes instruction text and paths. Compact fan-out projections carry an optional allowlisted termination reason. Unknown reasons do not establish who stopped a task.
- **Parallel progress**: Count successful results separately from partial, blocked, failed, stopped, cancelled, declined and skipped tasks. Show running, queued and waiting counts while work is active. Display an individual stop only when the action is recorded. A role change or retirement can cancel work before it starts. If the reason is unavailable, show a neutral cancellation.
- **Settlement, Inspector & Stop**: Specialist rows open in the right-hand `SpecialistDetailPanel` reusing `WorkspaceChangesCard` (`Undo` only) and return a bounded summary (`<= 1,536 B`) to Lead. Writable roles display no context-mode badge; fresh read-only checks show neutral **No prior chat**; resumed read-only reviews show an Iris **Continued** row label in the transcript and a clickable **Continued review** header pill in the inspector (jumping to the prior review run across history pages when available), plus a **Follow up with `@{slug}`** footer action for active resumable read-only runs. Stopping a turn cancels active delegations without auto-resuming Lead.

### Context usage observability and Loop Circuit Breaker

- **Session context & per-role usage**: Pact records token/cache/context-window/duration facts on `agent_runs` and serves bounded single-flight session snapshots (`<= 33` roles). The Composer footer shows Lead's context usage gauge; clicking opens a popover with Lead context fill (`used / window · %`) above a stacked bar and per-role breakdown (`turns · total tokens · cache %`), omitting provider-absent window ceilings instead of fabricating estimates.
- **Loop Circuit Breaker**: Utility tracks three loop signals per Session in a bounded LRU (`<= 64` sessions, evicting inactive first; reset on Send/Steer, cleared on archive/dispose; `<= 4,096 chars/field`, `<= 65,536 chars` key, `<= 32` error-key counts/run, cap 10,000, compaction grace): `repeat_tool` (4/6), `repeat_error` (same action 3/5, ping-pong 3/4, heterogeneous 5/8; 1–4 distinct exploratory failures stay silent) and `repeat_delegation_failure` (2). Default (`autoPauseEnabled: false`): mild warnings show a quiet neutral strip with one dismiss (`×`) and self-clear on recovery/completion; escalated loops stay self-healing `warning` (`escalated: true`) with **Auto-pause**, **Stop**, and `×`. Opt-in **Auto-pause** stops into `paused_for_user` (**Auto-paused**, **Auto-pause**, `×`).

### Local telemetry snapshot analysis

Local telemetry is off by default. To enable it, place `local-telemetry.json` next to the active
`pact.sqlite` database (`.pact-data/dev/` in a source checkout) and restart Pact. Set `repoDir` to
the absolute path of a trusted Pact checkout. Choose a model and effort supported by each CLI.

```json
{
  "enabled": true,
  "analysis": {
    "enabled": true,
    "repoDir": "/absolute/path/to/Pact",
    "agent": "codex",
    "codex": { "model": "gpt-6.2-sol", "effort": "xhigh" },
    "agy": { "model": "gemini-4-neon-high", "effort": "high" }
  }
}
```

Set `analysis.agent` to `agy` for Antigravity (the default). Its nested options replace the legacy
flat `analysis.model` and `analysis.effort` pair. Codex never inherits those fields. Its defaults are
`gpt-6.2-sol` and `xhigh`. Invalid settings
disable local telemetry. Without a valid absolute repository path, only capture is enabled.

Saving a snapshot alone launches no analysis. Choosing analysis lets the selected CLI process
screenshots, notes, diagnostic logs and source files through its provider and may incur charges.
Pact checks that CLI's readiness and never switches providers on failure. Codex uses ephemeral
read-only execution and can run sandboxed read commands. Antigravity uses its built-in file reader
with terminal commands denied. The default report location is `dogfood-reports/<snapshot>/analysis.md`
beside the database. Failed analysis leaves the snapshot available.

### Streaming, Stop and drafts

Normalize native events; coalesce deltas into recoverable projections. Final text is authoritative. Multiple assistant items around a tool call form one ordered Pact answer rather than overwriting pre-tool text or repeating completed fragments. Native ending, complete-body storage and display publication are distinct; dependent actions cannot consume an unsealed source. Projection/storage failure preserves known ending and source without re-execution.

Work Log retains provider-supplied readable reasoning/progress and sanitized Tool lifecycle, not hidden chain-of-thought, unrestricted arguments/raw output. Absent reasoning is never invented. While a Run is active, a single-line bottom live activity bar stays collapsed by default; clicking it directly expands frameless reasoning prose and live steps. Completed and frozen segments present calm collapsed per-segment summaries (`Worked for …`, `Continued for …`, `Stopped`, `Interrupted`) that expand up to the latest 50 steps of the selected segment with grouped consecutive tool calls, inline failures, a footer Collapse control, and an older-steps notice. The Renderer keeps up to four resident activity segments in a bounded LRU that protects the active streaming segment; user-opened historical segments remain readable during new progress, and eviction never deletes durable steps.

An idle Lead can answer during delegated reads. A protected checkout requires native read-only coordination or withholding input. Lead can list or cancel delegated tasks and request later edits. Direct user consultations and workflow nodes remain protected.

Normal response keeps Composer editable and retains Stop. While Lead is responding, Enter queues one complete input and Shift+Enter inserts a newline; IME and autocomplete retain their own acceptance rules. A full queue preserves the new draft and reports the occupied slot. With queue disabled, Enter inserts a newline. Idle Enter sends normally. Stop requests native interruption, preserves completed changes and pauses pending input; real settlement is required. Lost observation is not a successful Stop. Recovery/read-only gates remain stronger than editing.

After a reply completes, confirmed native background work stays visible above Composer or in the waiting queue. An owned native Stop keeps its button until settlement; drafts stay editable and Send pauses during Stop. Eligible persistent Claude sessions can automatically hand off or submit a queued follow-up message across post-terminal background work and wakes without interrupting the background task, keeping earlier Background updates chronologically before the new message and preserving Native Fork identity across generations. Unconfirmed work shows a short status and recovery action; Check reads existing facts without starting work, and unconfirmed post-reply work offers explicit Rebuild without replaying the original request.

A native Claude report received by the original owned Query after the reply ends appears as a separate **Background update** in the Transcript. An observed background task and the same Native Session establish its context. A new explicit request, replayed root text, or an unowned result does not supply a report. Preserve the provider's full text and its immutable Message source for Comments, handoffs and later history. The original input remains the origin link, while the sealed body and journal retain the Run. The update is ordinary Agent history and never becomes the original reply, a workflow decision, or a Native Fork cut. A later eligible Fork copies updates inside its cut. Reports for a superseded binding remain historical without updating Session unread state. Report persistence has one in-flight body per Query, the managed native memory budget, and the ten-second answer seal deadline. An unavailable report has its own incomplete Message. Work settlement still depends on native facts.

Each Session holds at most one durable queued message, including complete body, images, Comments and Skills. A compact bar above Composer shows recipient, preview and queue actions. Disable queue is Session-scoped: retain the item, pause automatic delivery and keep manual Steer available; an empty disabled queue provides Enable queue. Re-enabling restores eligible delivery. Edit message atomically removes the unsent item and returns its complete content to Composer, overwriting the draft; the queue is empty. There is no separate edit mode. A later Send creates a new input. Recoverable return receipts preserve sources through lost ACK/read failure/restart, and explicit restoration cannot overwrite newer input through a stale request.

Normal completion, sealed output and settled side effects permit automatic queue delivery before later collaboration work. Stop, failure, disconnect or restart preserve and pause the item until Resume queue. Unknown delivery remains locked for checking its original Run without automatic resend. After a confirmed Rebuild abandons that exact Run and replaces its binding, explicit Remove releases only the Pact queue slot; native delivery, frozen sources and unresolved Batch obligations remain retained. Late receipts belong only to the original Run and cannot affect replacement input. Pending content does not expire merely because execution takes a long time. Submission settings are read at actual execution admission; route and immutable input sources remain frozen.

Steer targets only the same single currently running Lead Agent and keeps its Model/Effort/Speed, native permissions and frozen duty. New workflow commands remain queued; workflow feedback uses a priority next-turn reply while automatic handoffs are paused, and native Steer is rejected for workflow Runs. Codex uses an exact current-Turn precondition; Claude uses next at a safe point within the same Pact Run; Antigravity binds `steer()` to the active root Turn lease and verifies same-root consumption receipts. Unsupported steering reports its reason without interrupting or starting a replacement task. Consumed native input identities preserve multi-turn reply recovery and Fork boundaries; capabilities require real-CLI verification rather than SDK field presence or mocks.

Accepted Steer freezes the already committed pre-steer assistant segment (`M1`) in place at its original source identity and chronological position, then appends the user's steer message (`U2`) and subsequent output (`M2`) as permanent chronological segments (`U1 -> M1 -> U2 -> M2`) in the same Run without duplicating earlier text or collapsing earlier segments after completion. Each segment carries its own independent `segmentOrdinal` Work Log summary and activity slice, and exact Comment anchors remain directly navigable in the live transcript. Only the final completed unsteered segment of a Run is Fork-eligible; frozen pre-steer segments cannot be forked. If a Run stops or interrupts after `U2` before any `M2` text is emitted, Pact renders an honest post-steer tail status (`Stopped` with no recovery warning for clean user Stop, or `Interrupted` for unconfirmed crash recovery) without synthesizing an empty assistant bubble. Native history retains the canonical cumulative answer for audit and Fork verification; pre-0128 legacy steered runs preserve readable history and Work Logs across upgrade.

## Composer and native Skills

The canonical document preserves text, route, opaque Skill selections, UTF-16 selection, IME, paste/cut and undo/redo. It starts at least two lines high and grows/scrolls. Textless decorations add no quote offsets; same-text formatting cannot discard route. Rejected edits keep the full draft without repeated identical notices.

Idle Enter/Cmd/Ctrl+Enter sends if admitted. Shift+Enter creates a paragraph or next ordered item. A positive integer plus dot/space, or pasted list, can establish a start-number-preserving two-level list: numbers then lower-case letters. Tab indents only with a preceding parent; Shift+Tab outdents. Structural edits renumber; an empty child exits to top level, an empty top item exits the list. Backspace at body start removes/raises structure while preserving text. Wrapping aligns with item body; no separate same-item soft-break shortcut is supplied.

`/` autocomplete groups Pact actions (`/plan`, `/review`, main-chat `/btw`; `/build` is retired for new sends) separately from native Skills of the Session's configured CLIs; side chats hide all Pact commands. Show enabled user-invocable entries ordered User/Project, System, Plugin, then unspecified Native origin (sorted by name, paged without per-keystroke reset). Antigravity discovers Skills via zero-Turn `agy -p /skills --output-format json`.

`@` autocomplete combines active Session roles (`@advisor`, custom roles) with `@file` workspace mentions (up to 20 matches per query, surfacing Git modified/added/deleted/renamed badges and honoring the active worktree `effectiveCwd`). Inserting a file mention creates a compact pill backed by its validated workspace-relative path.

Multiple Skills share task text/arguments. Parse the command area and its single route mention before target validation. Unconfigured-CLI or mismatched Skills block Send with a compact error while keeping the draft.

Inline book-icon/name chips are atomic and copy as command text, recording intent rather than native success. Click previews native-exposed `SKILL.md` in Context (unavailable if absent). Codex uses structured Skill items; Claude requests selected Skills per task; Antigravity invokes validated `/skill` prompts over ACP. Refusal/unconfirmed invocation is not success.

Code/ordinary historical prose without invocation facts is unchanged. Handoff/Fork/Rebuild/input return preserve intent without replay. A definitively returned editable draft can use current command grammar on its new Send; the original message/route/invocation remains history. A pending/unknown original request retains frozen target/parameters/identity and is never automatically reinterpreted.

## Images and lifetime

Support actual-byte-validated static PNG/JPEG/WebP via picker, clipboard and local drop. Remote-URL-only drops do not download. Clipboard bitmap may be saved as PNG; unavailable original file metadata/format is not promised. Allow image-only Send. Show thumbnail/name/preparing/error/Remove; add-image stays below full-width text. Do not silently send only a prepared subset.

Save managed immutable original bytes and ordered references with identity/name/type/bytes/dimensions/hash. Thumbnails are disposable. Source-file deletion/movement cannot break committed images. Protect message/Run/input-return/Fork references, with bounded interruption cleanup between import and SQL commit. Draft removal cancels import and fences late results; a late receipt clears only submitted images/body.

Session switching retains current ordinary drafts; App close/restart clears unsent ordinary body/images. Persistent Comment drafts, sent images and returned-input receipts survive. The current input metadata allows 128 image references, with real I/O/decode/memory/disk budgets in Performance; this is neither a four-image business limit nor proof a model understands 128 images. No model-name guessing, hidden capability Turn or automatic image-to-text fallback.

Native Send/Handoff/Rebuild receives real images, not path descriptions/OCR/another Agent's explanation. Normal native resize/compression/conversion is not a Pact hash/recovery failure. Compaction does not cause automatic Rebuild/replay.

Group preview supports previous/next, arrows, bounded filmstrip, close/Escape and trigger focus restoration, without zoom/Fit/100% controls. A 180 ms slide/fade can retain outgoing/incoming views with reduced-motion support and bounded decoded residency. Fork includes boundary images only. Failed-input return restores images/body/route/Skills/Comments without overwriting newer drafts.

No generation, OCR, region Comments, arbitrary file attachments, background quality scoring, native conversion controls or full storage/backup manager is included.

## Anchored Comments and Input Batches

### Sources and persistent drafts

Anchor a Comment to immutable message, plan or report text, or a versioned Project-file range, retaining identity/hash/projection basis/range/quote. Message ranges use visible projected text; plain fallback has an explicit basis. File anchors use Project-relative forward-slash paths and content hash/line/column. Unsupported historical anchor formats remain visibly unavailable; they are never converted into a different source.

Add comment saves without dispatch or implementation authority. Composer collects independent Comment chips with body/images for one Send. Native question answers use their live form and are not persistent question-answer Comments or an alternate workflow dispatcher.

Stable request identity and expected revision govern saves. ACK closes only the matching editor/revision; later edits stay open. Frozen/sent members are immutable, so subsequent edits become new drafts. Add/cancel a dirty source editor before changing its source/group/page. Recovery freezes mutations and retains drafts.

### Atomic completeness

The accepted Comments revision freezes every valid draft, including unloaded pages, body/images/route/nonce/task source into one durable **Input Batch**. Conflicts reject the whole receipt and preserve inputs. Keep each accepted input atomic; do not split its Comments into additional Send receipts or omit later pages. Workflow handoffs have their separately frozen stage authority. The former ten-Comment Send cap is removed: 24 is a metadata-page bound, not a durable-member bound. Per-comment body/quote and physical page budgets remain.

Ordinary/collaboration Runs use the bounded frozen-source reader for complete Batch members. Handoff/Rebuild retain references; Rebuild launches no model to read/summarize them. Input return clones identities from original sources; Fork maps them consistently. View-cache eviction never deletes durable members/drafts/sent Comments.

Batches preserve complete original input sources and their receiving Run. Workflow settlement binds the completed root to its frozen task input sequence; models do not submit per-member response receipts. A later message cannot be silently covered by an earlier completion, and a Batch does not fan out into additional Agent calls.

A confirmed necessary-information answer is current user information for the original request.
The dispatched user input includes that exact answer, while the original Batch, declaration and
answer source remain immutable. Complete the requested result using supplied values instead of
asking an answered field again. Answering changes no route, tool authority or permission.

### Return to source

Return to the original source/range. Current plan is read in Context Plan, never expanded fully again in Chat. Historical plans and reports remain immutable sources. Unsupported old anchors retain their quote and an unavailable reason instead of reopening removed task-item UI or retargeting the Comment.

Context Plan reads continuously in both directions without Previous/Next controls. Transport pages do not truncate the document or a valid Comment quote. Selection keeps immutable source coordinates as visible pages change; creating a Comment requires complete quote verification and original selectable text throughout the range. Display aliases are not original quote text. Returning to a source verifies the complete range before acknowledging navigation, while highlighting its currently mounted portion. The three-page mount limit and single physical source read apply during selection; each quote fragment is at most 4096 UTF-16 units/48 KiB. The logical quote remains bounded to 20,000 units with at most 20,000 coverage bytes. Merged/display trees and an in-progress replacement are separate bounded copies, not part of a claim that total memory equals three transport pages.

Failure retains the quote with a warning; read/transport failures show errors. Never silently retarget to similar text, open empty Context, rewrite anchors or guess current status. Repeated return gets a new navigation identity and waits for asynchronously loaded body DOM before positioning; preserve keyboard focus, selection and deliberate scroll on refresh.

Current durable Comments distinguish Draft/Sent. Automatic Comment resolve/wont-fix and line-remapping to changed files remain planned rather than existing durable states.

## Explicit collaboration

### Entries and fixed responsibilities

Pact commands are structured App actions, distinct from installed native Skills and native slash controls. Same-name Skills remain selectable by source. Commands quoted in prose, code or history do not start work. A `/plan` entry authorizes its bounded Phase-1 planning/review loop; implementation and each follow-up repair keep their own explicit write authorization.

The Composer displays completed Pact commands as icon-and-`pact:<command>` badges (`pact:plan`, `pact:review`, and main-chat `pact:btw`). Copying and sending preserve the original slash text; these badges never create native Skill selections or change workflow authority. `/build` and `@all` are retired.

Pact workflow commands reach Claude as request text, not native slash-command invocations, including bare `/plan` routed to Claude as Lead. Native serialization adds a request heading without changing saved Messages or frozen sources; the Adapter selects native Plan mode. Ordinary native commands and Skill requests retain their serialization. Universal Skills (`<userData>/skills/`, `.agents/skills/`, `Project > Global > Native`, zero native CLI dir writes) add modal import, pinning, `<= 4 KiB` index, 3-CLI read MCP, and local-confirmed proposals.

| Entry              | Initial work                                                                                                  | Default stage responsibilities                                                                         |
| ------------------ | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `/plan [task]`     | Lead native planning and clarification, followed by automatic independent review and author revision          | Lead authors the plan and implements/fixes; `@advisor` (or explicit read-only `@<role_slug>`) reviews. |
| `/review [target]` | Cold read-only Open Mode review (standalone or in-task code review over an unfinished Open Mode `/plan` task) | `@advisor` (or explicit `@<role_slug>`, forced cold read-only) reviews; Lead fixes when authorized.    |

An explicit read-only `@<role_slug>` on `/plan` or any active `@<role_slug>` on `/review` selects that role as the task's reviewer (always running cold read-only during review). Unknown, retired, or write-capable `/plan` reviewers refuse before Message/Run creation without clearing drafts. New tasks freeze their Lead and reviewer identities at first-Run admission. Retiring a custom plan reviewer or granting it write access between turns automatically reassigns review to `@advisor`, preserving the round count and pause. On `/plan` and `/review`, reviewer write upgrades wait for review and outstanding work to finish.

### Native planning and clarification

Use native Plan mode with a dependency-aware clarification workflow. Inspect discoverable repository facts first. Ask only decisions that materially affect the goal, scope, acceptance or implementation; resolve upstream choices before dependent details, using at most three material questions at once. Distinct choices may include a recommendation, which never submits an answer automatically. During planning, the Lead Agent may consult read-only roles before submitting the Plan.

Necessary questions may precede any plan. Do not fabricate a complete provisional plan to satisfy a result protocol or continue dependent work while required answers are missing. Native question forms replace the ordinary Composer, retain its unsent draft and attachments, and require the user's answer to resume the same native root. When the native request clears, restore the pending workflow decision or ordinary Composer. Answering a form does not unpause automatic collaboration or authorize a writing step.

The Lead submits a complete native plan. The independent reviewer receives the original objective, current decisions and exact plan, supplies a natural review report, and either accepts it, requests changes, needs a user decision or reports incomplete work. The Lead responds and revises as necessary; the reviewer checks the current version and important responses. A native submission that explicitly retains the authenticated frozen plan preserves its version and source. An ordinary Lead reply to workflow feedback proceeds to independent review. A proven pure-question reply stays read-only and keeps the previously accepted basis. Failed or pending edits and unresolved native questions cannot be treated as an unchanged plan. `retain_current_plan` becomes final confirmation only after normal completion and all observed work drains; missing confirmation keeps the input pending even when the answer is complete. Agreement means the current plan is implementable without unresolved blockers or necessary user decisions, not that every suggestion was adopted.

Independent plan and code reviews are adversarial. The reviewer tries to refute the work from the original goal and primary sources instead of confirming the author's report, and accepts only when no evidence-backed blocking finding survives it. A finding blocks only when, in a reachable scenario, it would make the goal or its acceptance fail, violate an explicit requirement, constraint, user decision or repository rule, or cause incorrect behavior, data loss, a security or permission exposure or unbounded resource use. Preferences and unconfirmed concerns remain non-blocking, and claims the reviewer cannot check are reported as unverified. Authors test each finding against checked evidence and concede or rebut it rather than agreeing or defending by default. A re-review independently re-checks earlier findings instead of trusting the author's response.

Native plan submission never starts implementation. Codex uses native plan items; Claude captures acknowledged writes/edits to its root-bound plan document; Antigravity captures authenticated Phase-1 plans from `<appDataDir>/brain/<sessionId>/*.md` (and connects ACP `elicitation/create` via `capabilities.elicitation.form` to live question forms). Reviewers run read-only: Codex uses read-only sandbox enforcement; Claude uses Plan mode/tool policy; Antigravity pins non-bypass ACP processes to `modeId: 'plan'` ACK and automatically refuses (`reject_once` / `deny`) write/command permission prompts even when user `settings.json` contains `allow` rules. These controls do not isolate arbitrary external Hooks/MCP effects.

### Implementation and code review

Plan ready requires a complete current plan, its independent reviewer's acceptance of that exact version, and coverage of the current input sequence by that review or a valid historical coverage record. Native completion, prose that sounds positive or a progress task list cannot establish acceptance. A changed plan requires a new review. Ordinary workflow input requires review of the current sequence. Temporary admission failure preserves valid review facts while disabling dispatch.

The user clicks **Implement plan** to authorize the displayed version for the Lead Agent, entering **Open Mode** (`openMode: true`). Direct `/review` also runs in Open Mode, where every next workflow turn requires an explicit action instead of automatic code-review or repair chaining: **Implement plan**, **Review plan**, **Review code**, **Update plan**, **Fix issues**, or **Retry**. During implementation or repair, the Lead Agent owns the work and may delegate specialist sub-tasks through the unified `delegate_role` Proposal Bar. Open Mode turns may update Context Plan via `publish_plan` (marking it unreviewed until independent review) and recorded `workspaceChangeSets` mark changed code unreviewed (**Review code**). Direct `/review` starts a new task when idle or triggers an in-task code review over an unfinished Open Mode `/plan` task without task replacement.

A review requesting changes offers **Fix issues** (after `code_review`, with optional targeted finding selection) or **Update plan** (after `plan_review`), both running explicitly without automatic return review until the user clicks **Review code** or **Review plan**. Acceptance ends standalone Open Mode `/review` tasks complete, while settled `/plan` code reviews return to waiting.

Implementation, repair and code-review reports state confirmed verification results truthfully and explicitly label anything they cannot confirm **Unverified**, in the user's language. Reviewers distinguish author-reported results from independently checked evidence. A completed Agent Run or tool acknowledgement is not proof that tests passed. Missing evidence is a disclosed limitation; verification explicitly required for acceptance remains unresolved until confirmed.

An interrupted implementation or repair retains its unfinished authorized scope and owner. Its Resume implementation or Resume repair continuation keeps the original grant and does not create a new repair attempt. A priority user reply stays read-only; it cannot complete unfinished implementation or substitute for write authorization. A completely processed later reply may advance the input cursor while the original write grant remains bound to its original input.

On an active Plan with prior authorized implementation or repair, a read-only reply can report a material goal, scope or acceptance change, asking necessary questions. A confirmed revision intent keeps the pause and fences the old write grant through later replies, Stop and restart. **Revise plan** starts this revision explicitly; **Keep current plan** dismisses only that request before planning starts — starting nothing and keeping the pause and scope. The user must explicitly select Implement after the new review even when Plan text is unchanged. Prior inputs, work, reports and counters remain evidence.

Context Plan is the sole full-plan reading area with an explicit status badge (`Unreviewed`, `Needs update`, `Ready`). Chat retains complete natural replies and review reports with compact plan-version/status/action footers, not a duplicated full plan or shared Todos tab. Current **Implement plan**, **Review plan**, **Review code**, **Update plan**, **Fix issues**, and **Retry** actions remain visible independently of historical disclosure.

### Replacing a task

Sending a new `/plan` (or standalone `/review` when not targeting an unfinished Open Mode `/plan` task) while an unfinished task exists needs an explicit Send confirmation bound to the task's identity and revision; queueing does not end it. On admission, one durable transaction revalidates the frozen reference, retires the old task and records the new one; a normally completed old task keeps its Complete outcome. Retirement is terminal and distinct from acceptance: it starts no Run, cancels no native work, clears no recovery barrier, and atomically retires the task's open decision gates and unused action receipts while preserving bound receipts, budgets and complete history. The replaced result footer reads **Ended**, or **Ended before review** for unreviewed last changes. Editing or removing the queued command discards the confirmation; uncertain acknowledgement preserves the pending nonce and reference without re-authorizing.

### Automatic limits, pause and continuation

Pact enforces deterministic host-owned bounds on automatic collaboration and specialist delegation without hidden model routing:

- **Plan review round pause**: Phase-1 automatic `/plan` <-> `plan_review` pauses after **3** consecutive review rounds, exposing an explicit **Continue review** action in the Plan Inspector and task controls rather than looping indefinitely.
- **Role delegation bounds**: Lead owns overall decisions, verification and delivery. Unless the user instructs otherwise, Lead delegates substantive work to matching configured roles by default, prefers independent review by a suitable role, and submits independent read-only scopes together. A role can take several distinct scopes. Lead handles trivial tasks, coordination and unmatched work directly within its permissions, reuses results and checks remaining work after each batch. Each turn permits up to 16 independent read-only consultations or one exclusive file-editing delegation. Read-only work queues automatically without a cumulative approval threshold. User skips and declines remain binding. Specialist findings can be successful investigations; partial or blocked outcomes identify unfinished work.
- **Counted workflow actions**: Plan reviews, code reviews and explicitly authorized repairs reserve and persist counts before dispatch, releasing only when execution is proven unsent. Failure, uncertain delivery, pause, reply or restart never reset consumed history.

Priority User Send blocks subsequent handoffs and queues a read-only next-turn reply (never native Steer) after current execution and effects settle, leaving automation unchanged; once settled, active tasks resume authorized Phase-1 planning/review only (never implementation/repair), preserving pauses, limits and Stop/failure/restart barriers. At settled checkpoints, an eligible ordinary Send freezes one reply basis; Agents emit `explanation_only` only for pure questions (planning replies retain Plans via `retain_current_plan` first), staying read-only and restoring the checkpoint/pauses on a one-level settled receipt while advancing `inputSequence` once.

When a completed review or planning reply needs a user decision, its card replaces the message input. Send answers sends only the card answers while keeping ordinary drafts intact. Reject unreferenced new messages and new Pact commands while an unresolved decision exists. Route decision replies to the verified role that asked, keeping reviewer replies read-only. Until the latest reply is positively settled, Continue and automatic review stay unavailable. After settlement, Phase-1 planning/review resumes automatically unless a persistent pause remains.

Stop, failure and restart preserve work and pause automation. Unknown execution first reconciles its original Run; neither Continue nor restart starts a duplicate root or resets counts. An application restart never automatically resumes automatic planning/review chains. Historical Relay scheduling records (retired in migration `0115`) no longer execute or open decision cards.

### Native artifacts and settlement

Plans and reports are complete natural documents. A small host-authenticated `submit_review` tool supplies accepted, changes_requested, needs_user or incomplete; needs_user includes explicit questions and other verdicts omit them; Pact binds actor, root, input sequence and exact source basis. Conflicting result or question submissions cannot become acceptance. Questions are limited to three per request, with two to six options when supplied; prompts are at most 2048 characters, labels 160 and option descriptions 512, with at most 8 KiB of UTF-8 JSON for the complete question set. Individual card answer fields accept up to 4096 UTF-16 units. Questions and answers remain inside the existing view and draft residency budgets. Planners may submit needs_user questions. Legacy Ask receipts use a read-only text reply without Plan publication, retention or a structured outcome. Ordinary processed planning input requires authenticated Plan settlement. Live native forms retain their original operation lifecycle. The model copies no identities, hashes, per-member acknowledgements or result envelope.

Persist observed native plan/verdict candidates immediately. Promote them only after exact successful root completion, complete source sealing, current task authorization and native-effects settlement. Unique Run admission and source checks make duplicate events/readback idempotent. Stale callbacks remain historical and cannot advance a new input or version. Live and cold readback use the artifact verification. A later Claude planning root may use only its frozen, host-published plan as a checkpoint, after checking the exact source settlement, document digest/owner, native session/generation and native operation anchor. The source must be the target’s native ancestor with no intervening real input, changed plan binding or later/unknown plan write. A known intervening input, including a historical Ask only receipt, sends native readback through full ancestor verification. The native owner admits memory before loading the complete checkpoint body; cancellation retains capacity until the reader and Worker finish. Earlier ambiguous native history is not replayed over this authenticated source. All target operations still require complete, ordered acknowledgements; unknown overlap remains unavailable. Current disk contents never supply authority. Restore saved plan checks the original successful root and publishes its missing initial or revised version through the normal version transition, preserving earlier versions, review bases, counters and paused automation. Source recovery is separate from Continue; a missing revision shows recovery status and an explicit restore action before next steps. An actual native plan may have an empty ordinary answer; preserve that canonical source without inventing prose.

A missing or unconfirmed native plan is not a new user question. Create a decision only from an explicit needs-user result or an unanswered native request. Preserve existing answer receipts and unresolved input gates when plan settlement fails. When saved-plan recovery is available, show recovery ahead of the old question form; do not infer that a missing plan proves a recoverable source exists.

Recovery reads original native/source facts and saved authenticated candidates. An unknown cold tool namespace or missing verdict is incomplete, not inferred acceptance. There is no separate formatting-only submission Turn: missing evidence requires a genuine explicitly resumed review or planning action. Preserve complete original bytes and visible failure details rather than automatically generating a summary or repairing a protocol carrier.

Plan/report text has no cumulative product gate. Stored parts, source tools, Markdown pages, parsers and complete-history operations retain their own documented bounds. Dense Markdown can expose complete plain source with correct anchors instead of truncating content.

## Native permissions and questions/forms

Every main Session (including all-read-only) offers Native settings, Ask for approval, Auto and Full access, seeded from defaults. Native omits overrides and restores verified baselines; Ask gates approvals (`Claude` `default`, `Codex` `on-request`+`user`+`workspaceWrite`, `Antigravity` `standard`+`default`); Auto uses native auto-review (`Claude`/`Antigravity` ACK, `Codex` `auto_review`+`workspaceWrite`; rejection proves unsent). Non-frozen `roleReadOnly` blocks direct file edits while keeping commands, Skills and external tools under Session permission (`Antigravity` excludes `roleReadOnly` from `auto`/`Full` pools).

Full access requires `confirmedFullAccess` (kept across restart/Rebuild, re-confirmed after leaving) without editing native rules. Antigravity isolates writable `Full access` in a refcounted `--dangerously-skip-permissions` pool and denies residual escalations (`roleReadOnly` auto-allows non-edit callbacks). Full access emits zero tool-approval prompts across writable, read-only, frozen turns and double-`Full` delegations (blocking unconfirmed writes/unverified evidence instead of prompting); questions/forms, Implement plan and Universal Skill save/delete remain user decisions, and strict planning/review stay read-only.

Pact's frozen-source reader and title-candidate validator declare read-only MCP allow rules evaluated before planning allow lists while verifying root, grant, owner and references.

Native approvals show complete redacted targets (commands, paths/moves, URLs, queries, Skills, subagents, MCP server/tool/args) with once/session/refuse/cancel actions, omitting Allow (`defaultToNo`) if missing, conflicted or over budget without breaking acceptance. Cross-session/delegation narrowing uses one commutative, associative, idempotent intersection (`Native × * -> Ask` cross-session; side chats inherit). No persistent command/network or cross-session rules; Claude session-allow requires all suggestions to target the current Session. Preserve native rules, log sanitized evidence first, and never replay stale requests.

Questions/MCP forms require actual user answers/submission; Allow cannot answer them. OAuth/URL opens only on user click, proving opening intent rather than authentication success. Native connection establishes completion. URLs/fields/answers remain transient; passwords/tokens/credentials are excluded from durable logs/snapshots. Timeout/transport withdrawal is not user denial. Initialization interactions work even before a model Turn.

## Native recovery, Rebuild and input return

### Evidence and input gates

Bind evidence to Session/Agent/request/Run/native ID/generation/actual executor. Silence, timeout, observer release, another executor's notLoaded/history existence/old Completed label do not prove termination. Preserve original complete/partial body and distinguish auth/quota/protocol/permission/context/resource/unknown delivery. Do not fabricate answer text. A normally completed native Plan may retain an empty canonical answer source while the saved plan artifact supplies its visible content.

One recovery card lists affected Agents with concise title/reason and valid Retry/Rebuild actions. An exact original binding can also offer Check session beside Rebuild when no replacement candidate is pending. It reads saved status/output without creating or resuming a task. Known ending with incomplete body is result-reading, not rebuild of a healthy binding. Unknown errors retain sanitized concrete reason instead of inferred missing/stopped.

Tool/thinking frames without text do not consume answer identities. Output processing failure retains incomplete saved text and does not stop exact native terminal/Steer observation or imply whole-task success. Failed output cannot establish collaboration acceptance. Recovery can restore readable partial text while Run, Steer and effects remain unconfirmed; it never resends that input automatically.

| Gate           | Behavior                                                                                                                            |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `read_only`    | Read history/preserve drafts; disable input/Send/Add Comment/draft mutation/Agent starts while any required binding needs recovery. |
| `send_blocked` | Known ending and valid binding during result read; allow editing, temporarily block Send.                                           |
| `open`         | Recovery adds no restriction; normal runtime/work/sending gates remain.                                                             |

Retry inspects native status, saved results or existing candidate without Query/resume/start, old-message/Comment replay or new candidate. Prefer valid pure inspection; offer Rebuild only when replacement or inspection-capability evidence requires it. Codex uses reliable native terminal metadata; Antigravity performs pure read-only SQLite trajectory inspection (zero `-wal`/`-shm` sidecar creation) and gates positive-unsent single replacement on pre-first-byte `agy_root_frame_not_written` proof; Claude history may lack whole-turn termination evidence, which is a visible limitation, not permission for a Query probe.

### Explicit replacement

Each replacement needs Rebuild and same-card confirmation with Cancel/Confirm rebuild, keeping history/drafts and not repeating prior task. Only relevant old-running-work/prior-candidate impact appears. Rebuild neither stops/deletes old Native Session nor prevents its physical side effects.

Persist nonce, old identity/generation, frozen complete seed/coverage/hash and candidate. Same confirmation creates at most once; identity changes invalidate authority. Verify real initialization/matching candidate/complete receipt/readback before atomic swap and transcript divider. Failure keeps old/candidate evidence. Existing candidate is checked before another explicit create; history/creation ACK alone is not ready. Unknown old work becomes abandoned with real facts, never false stopped/success. Old callbacks archive only to old Run, without changing current answer/title/unread/activity/permission/Proposal/Handoff.

Seed includes ordered visible User/Agent messages, marked partials, images, sent Comments and full collaboration/Batch source references. Exclude hidden retries/system prompts/reasoning/tool logs/unsent drafts. It restores saved public conversation, not identical private provider state. Never substitute a Summary, trim history or raise a budget to claim recovery. Oversized history stays readable but restoration fails under current limits; no automatic archive.

Codex initializes without model work. Claude injects a complete versioned envelope through `shouldQuery:false`, verifying envelope/hash, initialization/interaction settlement and natural EOF/exit without extra model turns. Antigravity creates a zero-Turn `session/new` + `session/close` shell, streams visible text, images, sent Comments and Batch references into typed Protobuf SQLite staging with zero model calls, verifies cold `session/load` readback (`AgyRebuildInitializationWitness`), and resets `deliveredCutoffIdsJson` so cutoff navigation resumes cleanly. Native Hooks/MCP/Skills/tools remain; apply selected permission/Auto ACK before releasing history.

Another client holding a native thread is permitted user activity. Reject before model input, retain request and use check/Rebuild. Never steal lock, kill external client, migrate authentication, isolate native home or change global configuration.

### Return provably unsent input

Only latest input with all Runs failed/proven unsent/native-refused, no native Turn/result/unknown dispatch or later User/Agent message, may be excluded from Rebuild seed. Verified zero-history initialization is required if nothing was accepted. After successful replacement offer exact body/route/images/Skills and cloned Comment drafts through a durable return receipt; user chooses Send.

Preserve original Message/Run/Comment/anchor. Do not cover new body/target/image/Comment drafts; retain explicit restore entry. Receipt survives restart/repeated restore without duplicate drafts. Accepted/unknown original input or an already-initialized old history cannot be returned retrospectively from failure labels. Only definitively returned editable input can be interpreted by current grammar on a new explicit Send.

## Recorded Changes and Undo

Forward native tools follow real user tasks/permissions without an edit switch, formal-plan prerequisite, Pact snapshot tool, or hard Writer Lease; Pact cannot lock VS Code/Hooks/MCP/background tools. On Git Projects, Pact captures raw tracked and non-ignored untracked worktree snapshots (`.gitignore`, `--no-filters`, repo hooks/`filter.*`/`diff.*` disabled, active DB/sidecars/hardlinks excluded) into hidden refs (`refs/pact/checkpoints/<sessionId>/<seq>`) via isolated `GIT_INDEX_FILE` without touching `.git/index`, `HEAD`, branches, stash, or reflog. Non-Git directories report an explicit unavailable notice without auto-`git init`; native editing continues unaffected.

After Run/file-work settlement on Git Projects, attach durable Changes to that Agent answer for Claude, Codex, and Antigravity edits (including `apply_patch`, `write_file`/`edit_file`, shell edits, failed/stopped work, specialist role delegations, retired Agents, or side chats), excluding pre-existing state and dropping clean zero-file turns. Shared-checkout Sessions edit concurrently; overlaps disable Undo (hover notice), while host mutations stay exclusive. Worktrees keep Undo. Cards show totals, bounded rows, View changes (saved Before/After Git previews; binary/symlink/submodule/>64 MiB/aged-out blobs disable Undo visibly), single-file or whole-card Undo (Git inverse three-way merge; no Redo), and Session Checkpoint Restore (workspace files only—never rolling back transcript, Comments, settings, native conversation histories, or Git `HEAD`/index/branch): full zero-write preflight (paths/conflicts/ignored-file guard), `protective_restore` checkpoint and durable `workspace_restore_ops` intent before first write (stopping cleanly on I/O/crash without overwriting external edits), and reference-aware FIFO pruning (10 unpinned ordinary checkpoints/Session, protecting baseline, latest non-protective/protective, ≤32 pinned/Session, active recordings/restores, and fork tree anchors).

On Git Projects, the Session header also exposes a live **Uncommitted Changes** (`HEAD -> Working tree`) Diff inspection in the Inspector Diff pane (honoring active worktree `effectiveCwd`, whitespace-ignore toggle, bounded paginated file list and on-demand Before/After file preview with binary and `> 1 MiB` degradation).

## Integrated terminals and quick verification scripts

Active non-archived Projects provide an integrated PTY/ConPTY terminal panel (`Ctrl+\`` or header toggle, up to 8 terminals App-wide and per-Project, inheriting active worktree `effectiveCwd`) over direct `MessagePort` channels with resizable/maximizable layout kept across switches. Open terminals block Project Archive until closed, confirm before stopping active subprocesses on tab close, terminate gracefully during App Quit without blocking exit, and show a count-only one-time local Terminal notice on first open after unconfirmed prior exit.

Projects may save up to **16 Quick Verification Scripts** (`project_scripts`, single-line command up to 1,024 chars, optional icon, drag/order persistence) or batch-import scripts from `package.json` (previewing up to 64 entries). Scripts run inside the integrated terminal **only on explicit user click** (never auto-executed by Agents or on startup), capturing up to `8 KiB` of ANSI-stripped tail output. When a script exits with a non-zero status, an inline banner offers one-click insertion of the stripped tail log into the Composer draft without auto-sending.

## Isolated Git worktrees and local delivery

Git Projects let empty root Sessions bind a managed worktree (new/reuse/pre-Send switch; <= 1 active Session/worktree; Side chats/terminals inherit CWD; `.env*` regular-file copy skips symlinks/`node_modules`; missing dirs fail closed; Archive keeps/removes after squash) and let Main Sessions fork a settled Checkpoint reply into a new worktree across Desktop, Remote, and Web. Active worktrees offer offline Commit, zero-write Squash Merge to `<baseRef>`, and Undo Merge; worktree Sessions forbid nested worktree Fork and defer conflicts/push to Terminal.

## Genuine conversation Fork

Fork branches a main Session at one completed Lead reply and earlier visible history/Comments/images (`@Main` sync and `cutoff_message` anchors), preserving source Session/drafts. By default it shares current files; on Git Projects, Main Sessions may restore that reply's Checkpoint into a new worktree (fail-closed for non-code replies, pruned/incomplete Checkpoints, non-Git, missing base commits, or worktree sources). Side chats forbid Fork; User/draft/streaming messages are not targets.

Require the **Session's Lead Agent** to have usable native history at that exact boundary before commit/dispatch (never substituting an empty context, Rebuild, or full-history copy), while cloning the Session's active Custom Roles cleanly without inheriting session-wide delegation auto-approvals or limit overrides. Antigravity derives closed `0..cutStep` prefixes via `execution_id`, `last_step_idx` and consumed `nativeInputIds` (refusing compacted, gapped or unclosed trajectories), creates a clean zero-Turn shell (`step_count = 0` summary row without future-title leakage), and streams remapped Protobuf prefix steps and media while keeping `Retry` read-only.

Confirmation describes boundary/shared files/current source Lead Model/Effort/roles and inherited permission modes. Visible Full access summary/create action explicitly covers the new Session/Agent, unlike ordinary creation. No native tool-approval cache copying or global/project rule change.

Commit Pact Session/frozen history/settings/roles/confirmation/fork intents atomically before any native dispatch. Committed incomplete Fork remains in catalog with error, never hidden/rolled back. Creating dialog is busy/non-dismissible; after initial work settles normal catalog/Session recovery takes over. Navigate only under current intent/readiness; late receipts cannot steal navigation. Lost ACK of known commit reads same-nonce receipt, never forks again.

The Lead native binding must be ready for Send/Comment mutation/Agent actions. Copy boundary task, Batch, Comment, plan, review and workflow-Turn source references using one ID map; beyond-boundary dependencies remain unavailable and later decisions cannot appear at an earlier cut. Inherited reviews are historical, not new dispatch/edit authority. Work Log/Changes/Diff remain read-only; old Undo/approval/form/pending input is inert. Branch content/images survive source archive/removal.

For committed incomplete Fork, Retry checks source/cut/candidate/lineage/settings/readiness without mutation and never substitutes query/resume/fork for inspection. A verified candidate needing initialization/permission ACK gets explicit continue-initialization only. Proven undispatched or candidate-absent with valid source permits explicit continuation of the same operation/Session. Timeout/auth/paging gap/unknown identity is not absence. No blind recreation/auto-cleanup/Rebuild fallback. Real initialization questions/OAuth/approval remain user-owned.

Startup starts no new model/duplicate fork. Uncommitted means invisible and no native dispatch; committed means readable/gated until verified. Operation/Agent/source/target/settings/generation fencing and nonce idempotence prevent duplicate publication/stale unlock. Catalog error uses current readiness, not inherited failures. Current Fork count/byte/witness budgets remain in Performance; unlimited branching is deferred.

## Side chats

Side chats support tangent discussions anchored to a parent main Session without altering the main transcript or native contexts.

- **Ask in side chat & list creation**: Selecting text on an ordinary main-chat User/Agent message offers **Ask in side chat** beside **Add comment**, creating a `selection` side chat titled `New side chat` (later updated by normal Agent naming) with the quoted text pre-attached as a standard Comment draft chip (`Main chat · “…”`, removable or jump-to-source) that sends into a clickable Comment card. The **Side chats** header also offers **+** (**New side chat**) to start a blank side chat; untouched empty drafts auto-discard when left before sending or attaching a comment.
- **`/btw` & draft handoff**: Main-chat `/btw` renders a `pact:btw` chip and runs while streaming, queued, or running healthy owned background work (without task replacement), rejecting native takeover/decision replies, rebuild-recovery input, user prompts, or attached images/Comments (editable queue-returned drafts clear on success while keeping their restorable queue-return receipt); ordinary `Send` rejects `/btw`. Success creates a `btw` side chat titled `New side chat` at the parent cutoff, strips `/btw`, clears the main draft, and seeds remaining text, `@<role_slug>` route, and `/skill` tokens without auto-sending. Empty side chats show `Ask <Agent>` guidance and hint that `@Main` sends takeaways back.
- **Continuous `Side chats` list & unread state**: Main headers place **Side chats** beside Session settings with a running/attention badge or unread dot, opening a continuous virtualized list by recency (status/unread dot, single-line latest reply or quote / `Started with /btw`, timestamp, empty/retry, zero Load more buttons). Detail shows **‹ Side chats** (preserving scroll) and **×** (leaving runs active), clearing unread on open. Side chats stay off the sidebar and native Recent MRU, stay in Needs attention/Running/Quit confirmations (opening parent + side chat), evict hidden idle adapters before main sessions, and cascade with parent archive/unarchive.
- **Locked settings & live permissions**: Side chats freeze an immutable snapshot of the parent's Lead Agent and Custom Roles (never inheriting session-wide delegation overrides), dynamically inherit the parent's current permission mode (cascading Full access retirement on downgrade), allow zero-popup Ask/Native basics (`read_parent_session`, `send_parent_message`, Pact MCP tools, Claude `ToolSearch`/progress tools, and verified `cwd`-interior local reads), omit settings/Permission/Speed/Project UI, allow Agent naming, and forbid `/plan`, `/review`, `/btw`, and **Fork**.
- **Natural `@Main` collaboration (`send_parent_message`)**: Side-chat `@` autocomplete offers `@Main` anywhere (including spaceless CJK, excluding emails) as an inline atomic pill without altering Send. The side-chat Agent calls `send_parent_message({ message })` to send takeaways into the parent main chat (`originCrossSession.kind === 'side_chat'`, clickable **From side chat** badge reopening that side chat, and a **Sent to main chat** side-chat receipt).

## Content, rich media sandbox and file navigation

Ordinary messages use safe GFM headings/lists/quotes/tables/links/code without raw inline HTML execution in the host Renderer; streaming may be incomplete, final is stable. Above 128 KiB use bounded plain preview with preserved breaks and concise performance reason. Original remains complete but this Transcript view has no full Copy/expansion/new text Comment. Existing Comment quotes remain readable; preview does not mean changed source. Complete paged collaboration documents have separate rendering/anchors.

Assistant Markdown also supports safe, bounded rich media without expanding Renderer trust:

- **Sandboxed HTML previews**: `html` code fences and workspace `.html` files (via `ProjectFilePanel` Code/Preview toggle) render inside an isolated `pact-sandbox://preview/frame` iframe (`sandbox="allow-scripts"`, `referrerPolicy="no-referrer"`, HTTP `Content-Security-Policy` plus `Connection-Allowlist: ()` blocking network, WebRTC/STUN and preconnect egress, one-shot `postMessage` document bootstrap, Main `will-frame-navigate`/`will-attach-webview`/`setWindowOpenHandler` locks). Previews wait for streaming completion, degrade cleanly to source over `256 KiB`, clamp inline height to `120–480px`, cap live inline iframes at 4 (LRU pool with visible-waiter promotion), and reuse the Inspector `file` pane slot on Expand.
- **Sanitized SVG & Mermaid diagrams**: Inline `svg` and `mermaid` (`mermaid@12.4.1`, `securityLevel: 'strict'`, `htmlLabels: false`, `suppressErrorRendering: true`) blocks are sanitized through a canonical `Map`-based XML allowlist and rendered exclusively as standalone `image/svg+xml` `<img>` documents (zero `dangerouslySetInnerHTML` SVG injection into host DOM), with source toggle and Inspector expand.
- **Math, declarative charts, diffs and alerts**: Offline KaTeX renders inline/display LaTeX (`trust: false`, `maxSize: 10`, `maxExpand: 100`), pure React SVG renders declarative chart specs, `diff` fences render colored unified line styling, and GitHub Alerts (`NOTE`/`TIP`/`IMPORTANT`/`WARNING`/`CAUTION`) render styled callouts.
- **Local workspace raster images**: Markdown images resolving inside the canonical Project root load read-only through `DirectoryFileOperations` -> `workspace-directory-worker.ts` `imagePreview` (PNG/JPEG/GIF/WebP `<= 4 MiB`, structural header check, `<= 48MP` / `256 MiB` decode budget, canonical-root fail-closed symlink & remote/UNC rejection), with bounded client queuing, versioned LRU cache, inline lightbox preview and explicit retry on decode failure. External HTTP(S) image URLs never auto-fetch.

Local links read only on click. Relative path stays inside real Project root with symlink checks; explicit local absolute path may preview an outside file/Skill. Outside preview grants no file Comment/Changes/Undo authority. Renderer has no `file://`, generic filesystem or arbitrary system-open API. Reject missing/nonregular/binary/undecodable/oversized targets visibly. File/serialized preview is bounded to 1 MiB, not an arbitrary large-file reader.

`#L42`/`#L42-L58` locate/highlight; absent anchor opens top. Context shows resolved path/lines/text. Lazy readonly Monaco handles recognized code/structured language with theme; unknown/load failure falls back to readable wrapping plain text with same anchor semantics. Heavy editor stays out of initial bundle.

HTTP(S) labels remain blue/underlined/keyboard-active with destination tooltip/textless ExternalLink icon. Trusted Main opens credential-free validated destination in system browser, denying Electron popup/navigation; decoration adds no quote offsets. Reject other schemes/credential-bearing links. Bounded failure reports destination-free error without replay; OAuth retains separate interaction lifecycle.

Bound DOM/caches while preserving selection, keyboard/screen-reader access, Comments and reverse navigation. Keystrokes cannot reparse completed history. Delayed above-viewport height changes preserve reading anchor; manual detail pauses tail-following; Home explicitly returns beginning. Late read/error cannot change another source or reacquire retired ownership.

## App version checks

About & updates always shows the running App version, including offline or when local settings
cannot be loaded. Only packaged official Production CI Stable checks for updates; Dev and local
Production show their version and the official GitHub download link without update requests.

GitHub Releases in `mbaxszy7/Pact` are the sole remote source. Read its Latest formal Release;
reject drafts, prereleases, malformed versions/dates and mismatched official release links. Compare
strict numeric `major.minor.patch` versions and prompt only for a higher version. Show the latest
version, publication date and a link to that exact GitHub Release in the system browser. Pact does
not download assets, install, restart, or change task/draft/exit behavior for this feature.

Automatic checks default on and can be disabled independently of manual checks. Check about 30 s
after startup and every six hours while resident, including the tray; resume checks only when due.
Concurrent checks share one operation. Disabling automatic checks affects future scheduling, not
an in-flight check. Respect GitHub rate-limit backoff for automatic and manual requests alike.
Failures retain the last successful result/time and never claim the App is current. Background
failures remain quiet; the page provides checking, unavailable, last-known and retry states.

Settings keeps an Update marker while a higher version is available. A durable per-version receipt
allows at most one proactive light notice, including Latest returning to a previously seen version.
Present only in a visible trusted workspace after Conversation can confirm app-wide inactivity;
active/preparing/recovering/background work and unavailable state defer it. Do not poll, steal
focus, send system notifications or replace an existing notice. The receipt controls the notice,
not the persistent update entry. Native Check for Updates opens the same page, including first use.
Use restrained copy: version facts and controls are primary, with errors/details only as needed.

## Appearance, accessibility and diagnostics

App-global persisted appearance covers System/Light/Dark theme, System/Solid/Translucent material and stored `materialOpacity` 70–100 (default 85; visible Transparency strength 0/50/100 maps 100/85/70, not whole-window opacity). Semantic surfaces vary in alpha; text/icons/code/focus stay opaque. Live preview/reset respects revisions; save failure restores durable value, uncertain delivery blocks writes until readback, and system events cannot overwrite newer revisions or unknown writes. macOS uses transparent backing without Vibrancy. Windows resolves saved material before creating its first workspace (Solid: opaque with native frame; Translucent: frameless transparent; both keep Window Controls Overlay and disable system backdrop/Mica). Unsupported platforms, reduced transparency, high contrast/forced colors or init error fall back to Solid while retaining preference/reason; API/CSS alpha is not compositor proof.

Windows background-mode changes save immediately for the next full start (closing to tray is not a restart): Appearance marks pending restart, returning to startup choice clears it, and Pact never auto-restarts or discards drafts. Theme/strength stay live; accessibility can paint transparent workspaces Solid immediately, whereas opaque windows wait for full restart. Startup awaits local runtime and saved-settings read before creating the workspace; read failure offers Retry/Exit without guessing Solid or overwriting settings. Pending-restart state is transient; persisted settings/revision remain authoritative.

Use calm dense controls, progressive disclosure, non-color identity/state cues, WCAG 2.2 AA semantics, near-opaque Code/Diff/permissions, and no-drag titlebar controls with native safe areas (details in Design). Diagnostics writes bounded local metadata JSONL (dev/prod separate, not Journal/audit), excluding body/image/source/Diff/args/raw streams/URLs/credentials/env; explicit Debug ends in 30 min or restart, one failure cannot block business/streaming, and native rejection is not labeled process crash without exit evidence.

## Language and localization

Pact bundles English (`en`, default) and Simplified Chinese (`zh-Hans`) synchronously, with a registry for future locales. All new and modified user-visible features (Renderer UI, accessible labels, tooltips, native menus, dialogs, and fixed OS notifications) must ship localized across every bundled locale.

App-global `language` (`system`/`en`/`zh-Hans`, default `system`) lives in **Settings → Appearance** as a single **Language** dropdown (`Follow system`, `English`, native Simplified Chinese). Auto-detection inspects only the OS primary locale: `zh-Hans`/`zh-CN`/`zh-SG`/`zh-Hans-*` resolve to `zh-Hans`; bare `zh`, Traditional tags (`zh-Hant`/`zh-TW`/`zh-HK`/`zh-MO`), and non-primary Chinese fall back to `en`. Switching updates Renderer, `<html lang>`, Main native menus, and later notifications live without restart, persists revision-ordered in Utility SQLite for cold-start restore, and reports save failures without corrupting state.

Placeholder titles (`New session`, `New side chat`, `Terminal N`) carry explicit placeholder metadata so untouched defaults localize while user-authored/Agent-named titles stay verbatim; built-in `@advisor` localizes only when unrenamed. Persisted chat bodies, drafts, paths, Git refs, provider names (`Claude Code`, `Codex`, `Antigravity`), slash commands, and raw CLI/Git diagnostics stay verbatim. Background OS notifications use fixed localized copy without titles, prompts, or dynamic errors. Badge tones, sorting, and workflow guards use semantic state, never parsed translated text.

## Session notifications

Session notifications cover completed replies, collaboration stages needing user action, final collaboration completion, failures/incomplete work, and native questions/approvals/forms; ordinary starts, token progress, user Stop/Pause, and automatic handoffs do not notify. Notifications never answer, approve, continue tasks, or carry reply text, questions, commands, paths, errors, or credentials.

Background Pact uses a bounded native notification with Pact identity and fixed Agent/status copy (never titles, user content, or dynamic errors). Foreground Pact viewing another Session/Settings shows one bounded in-app reminder (Session title, Agent/state, View Session, Dismiss); never notify for the visible focused Session, and never suppress reminders merely because a hidden Conversation stays mounted.

Priority order: needs input/approval > failure/recovery > completion. Lower priority never replaces unconfirmed higher priority; failure then completion may show both, completion then failure promotes failure. Resolved native interactions revoke reminders; click/close confirms (showing does not). Unacknowledged background notifications show a bounded numeric badge (`99+` over 99) on macOS Dock (gentle bounce on increment) and Windows taskbar overlay + unfocused flash, clearing on click, dismissal, foreground focus/acknowledgement, or exit, and handing unconfirmed items to foreground reminders. In-app reminders pause their timer on hover/focus, animate softly under reduced motion, and never overwrite errors or update notices.

Bounds: 5 native objects (10 min TTL, lowest-priority eviction); 32 in-app reminders / 64 KiB (10 min TTL, 1 visible); 256 dedupe IDs / 64 KiB (24 h). Overflow opens attention/navigation without claiming complete history. Startup/reload/history reads never replay old completions. No notification DB/unread fact is added; clicks only navigate. Normal exit clears notifications; stale post-crash notifications hold no navigation authority.

## Provider usage limits

A compact **Usage** trigger above **Settings** shows **Codex**, **Claude Code**, and **Antigravity** `5h`/`7d` remaining quota `% left` on hover and reset times + manual refresh on click. Utility owns three provider slots with **at most 2 concurrent probes App-wide** (`<= 2/App`, max 1/provider, returning `busy` when full), running zero-input probes in a `0o700` private empty dir with zero user files, emails, orgs, credentials, paths, or raw CLI output sent to Main/Renderer. Antigravity runs `agy -p /usage --output-format json`, converts `remaining_fraction` (`Math.round((1 - remaining_fraction) * 1000) / 10`, clamped `0..100`), surfaces pool-scope `message` (e.g. `Gemini Models quota`), and reports `not_applicable` for API-key/Vertex/Cloud-billing accounts. Absent windows are omitted (never `0% left`). Refresh enforces a 30 s cooldown, snapshots stale after 5 min or reset expiry, account-hash changes clear numbers, and hide/minimize/navigate/close cancels probes until physical child exit.

## Planned scope and open decisions

These retained requirements do not imply current implementation or approval.

### Capacity and delivery

Daily large text can be edited/sealed/sent/saved/explicitly returned beyond old 100,000-character and shared 1 MiB logical-frame limits. Native/provider/resource limits still apply; no arbitrary-size promise. Complete internal reads differ from Transcript preview. Aggregate Handoff/Rebuild and full Pact/native Fork still have safety/count/manifest gates. Expansion requires paged immutable manifests, complete mapping, atomic publication, proof compatibility, all-process memory and true initialization/readback evidence; a larger constant alone is insufficient.

Additional ordinary-conversation automatic timing policies, model-generated Summary and unrequested extra Turns remain planned and require explicit trigger/target/cost/cancel/unknown-delivery/approval scope. Steering never authorizes interrupt-plus-replacement fallback or changing Model/Effort mid-Run.

### Further artifacts and capabilities

- Formal Requirements: background/goal/scenarios/scope/rules/interaction/constraints/acceptance/assumptions/questions/provenance/history; distinguish user decision, Agent inference, code evidence, agreement and unconfirmed proposal.
- Derived Summary: goal/decisions/questions/progress/next step with source links; never overwrite Journal/decisions/approved Plan.
- Fuller Plan/amendment UI: objective/scope/assumptions/acceptance/tasks/dependencies/owners/verification/risks/questions; changed scope requires reapproval.
- Decision UI: positions/evidence/tradeoffs/recommendation and choose/defer actions. Native questions/reviews do not require an automatic Gate engine.
- Test/Delivery results: actual commands/duration/exit/status/acceptance/files/risks/unknowns. Arbitrary attachments and a full test/delivery dashboard are not shipped.
- Capabilities: namespaced Skill/MCP/Plugin status with Best effort metadata. External Context keeps provenance/expiry without sharing credentials/tools. Plugin config conversion is excluded.

Full Journal replay/disaster recovery requires versioned event envelopes, deterministic reducers, the last-applied per-Session sequence, verified projection checkpoints and bounded Journal reads. Normal startup can use a verified projection; missing/lagging/damaged projections replay the appropriate checkpoint and later facts. Retention/GC cannot discard facts referenced by a Session, Comment, artifact, Checkpoint or audit record. Current persisted projections and recovery checks do not establish this complete replay feature.

### Automatic Checkpoints, deletion and storage

Hidden Git-ref Checkpoints (`refs/pact/checkpoints/<sessionId>/<seq>`) back Recorded Changes, cumulative/step-range Diff, bounded session line origins, protective backups, Checkpoint-to-worktree Fork, and `workspace_files_only` restore on Git Projects (non-Git reports unavailable without `git init`). Automatic kinds only: `task_baseline`, `turn_settled`, `protective_restore`, and divergence baselines; clean turns reuse the latest point. Dedicated restore UI stays gated on explicit authorization.

Scope covers tracked and non-ignored untracked files (`.gitignore`, `--no-filters`, active DB excluded); restore never modifies `HEAD`, branches, `.git/index`, stash, reflog, or native conversation contexts. Reference-aware FIFO keeps 10 unpinned ordinary points/Session while protecting earliest baseline, latest non-protective/protective, ≤32 pinned/Session, active recordings/restores, and fork tree anchors, with bounded pruning (≤64/sweep), orphan ref cleanup (≤16/sweep), and sequence self-heal. Earlier manual and Summary-first restore recommendations remain withdrawn.

Future Session Delete affects only Pact index/UI with tombstone/references, never implicit Native history/files/Git/blob/audit destruction. Actual deletion needs separate scope/confirmation. GC handles only eligible unreferenced cache; tombstone/snapshot retention is undecided.

### Audit export and release

Planned local audit ZIP supports whole Session/time/checkpoint scope, inclusion/redaction preview, explicit save, manifest/hash/size/native reveal. Include readable transcript/facts/artifact versions/settings/Comments/approvals/reviews/tests/Diff/checkpoint metadata/sanitized capability/runtime errors. Default exclude credentials/cookies/authorization/MCP headers/OAuth/full env/raw native events/full source/untracked bodies. Map private paths and redact credential URLs/user/host/email/address. Diff/commands can be sensitive: preview risk and allow exclusion. Never auto-upload.

Distributable release must confirm OS/CPU matrix, signing/notarization/update channel, install/upgrade/uninstall/protocol ownership, third-party licenses/notices and runtime authentication/branding requirements. Pact is independently branded and offers no third-party subscription login/credential collection. Verify release-specific requirements instead of treating historical policy quotations as current. Code publication is not signed-package/real-provider/platform acceptance.

### Deferred alternatives

Fork from already-isolated worktree Sessions, remote push/PR, auto conflict resolution, phase Model/Effort, team service, fuller plugins and independent curation require explicit scope. Do not revive Writer Lease/front-door snapshot/gateway/semantic novelty/multilayer Gate/arbitrary Agent count/cross-provider credential sharing from old proposals. A seam must own actual variation/trust boundary.

Further first-task goal/phase/interview metadata can be supplied within an already authorized root Turn. A separate hidden title/metadata request outside an authorized Turn is not currently authorized behavior: it adds a model Turn/cost and requires its own confirmed scope. Future convergence cues may report new information, repeating views and blocking questions with user decision exits; they must not impose unapproved automatic peer work, semantic scoring or a complex Curator/Gate hierarchy.

## Acceptance and maintenance

Preserve originals/source/role/authorization, one-root idempotent dispatch, cancellation/honest unknown delivery, user-priority titles/settings, atomic Send/Batch/workflow settlement, zero-write Undo conflict preflight and non-destructive cleanup. Trace normal and failure/restart paths through Renderer/Main/Utility/persistence. Retain meaningful regression/resource obligations after old plans are removed.

Feature Modules stay independently reviewable; Planned scope does not authorize implementation. [CONTRIBUTING](../../CONTRIBUTING.md) defines delivery/visual-first/migrations/platform gates, Performance defines resource requirements, Testing distinguishes contract/deterministic/real-provider/package evidence. Report actual failures/skips/unknowns; build/simulated provider success is not real-model or native-visual acceptance.
