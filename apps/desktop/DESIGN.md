---
name: Pact Desktop
description: A Warm Porcelain Atelier and midnight slate control room for governed Lead Agent and specialist-role software work.
colors:
  canvas-light: '#ebf5ff'
  surface-light: '#fafdff'
  surface-raised-light: '#ffffff'
  ink-light: '#0a0d12'
  text-secondary-light: '#525b6b'
  canvas-dark: '#0f1720'
  surface-dark: '#141e28'
  surface-raised-dark: '#1d2a36'
  ink-dark: '#f2f7fb'
  text-secondary-dark: '#a1adbf'
  action-light: '#171b24'
  action-dark: '#edf5fb'
  iris: '#0069e0'
  iris-dark: '#67b1ff'
  user-light: '#f1e6ff'
  claude-light: '#fff2eb'
  claude-fg-light: '#b5471c'
  codex-light: '#d3f6e3'
  codex-fg-light: '#137043'
  agy-light: '#e6f4fa'
  agy-fg-light: '#155e75'
  user-dark: '#2b2941'
  claude-dark: '#382923'
  claude-fg-dark: '#f79a72'
  codex-dark: '#19372f'
  codex-fg-dark: '#6ee7a8'
  agy-dark: '#162e38'
  agy-fg-dark: '#7ad7f0'
  diff-added-light: '#e5f8ed'
  diff-removed-light: '#fff0ee'
  diff-added-dark: '#17392b'
  diff-removed-dark: '#402421'
typography:
  display:
    fontFamily: 'Google Sans Flex Variable, Google Sans Flex, ui-sans-serif, system-ui, sans-serif'
    fontSize: '44px'
    fontWeight: 500
    lineHeight: 1.09
    letterSpacing: '-0.025em'
  title:
    fontFamily: 'Google Sans Flex Variable, Google Sans Flex, ui-sans-serif, system-ui, sans-serif'
    fontSize: '28px'
    fontWeight: 500
    lineHeight: 1.21
    letterSpacing: '-0.02em'
  subtitle:
    fontFamily: 'Google Sans Flex Variable, Google Sans Flex, ui-sans-serif, system-ui, sans-serif'
    fontSize: '19px'
    fontWeight: 600
    lineHeight: 1.37
    letterSpacing: '-0.015em'
  heading:
    fontFamily: 'Google Sans Flex Variable, Google Sans Flex, ui-sans-serif, system-ui, sans-serif'
    fontSize: '16.5px'
    fontWeight: 600
    lineHeight: 1.4
    letterSpacing: '-0.01em'
  body:
    fontFamily: 'Google Sans Flex Variable, Google Sans Flex, ui-sans-serif, system-ui, sans-serif'
    fontSize: '15px'
    fontWeight: 400
    lineHeight: 1.64
    letterSpacing: '-0.005em'
  ui:
    fontFamily: 'Google Sans Flex Variable, Google Sans Flex, ui-sans-serif, system-ui, sans-serif'
    fontSize: '13.5px'
    fontWeight: 500
    lineHeight: 1.48
    letterSpacing: 'normal'
  label:
    fontFamily: 'Google Sans Flex Variable, Google Sans Flex, ui-sans-serif, system-ui, sans-serif'
    fontSize: '12px'
    fontWeight: 500
    lineHeight: 1.42
    letterSpacing: 'normal'
  code:
    fontFamily: 'Google Sans Code Variable, Google Sans Code, SFMono-Regular, Consolas, monospace'
    fontSize: '13px'
    fontWeight: 400
    lineHeight: 1.54
    letterSpacing: 'normal'
rounded:
  control: '8px'
  message: '12px'
  panel: '14px'
  sheet: '14px'
  pill: '9999px'
spacing:
  compact: '6px'
  group: '12px'
  panel: '18px'
  section: '24px'
  spacious: '36px'
components:
  button-primary-light:
    backgroundColor: '{colors.action-light}'
    textColor: '{colors.surface-raised-light}'
    typography: '{typography.body}'
    rounded: '{rounded.control}'
    padding: '8px 18px'
    height: '36px'
  button-primary-dark:
    backgroundColor: '{colors.action-dark}'
    textColor: '{colors.ink-light}'
    typography: '{typography.body}'
    rounded: '{rounded.control}'
    padding: '8px 18px'
    height: '36px'
  message-user:
    backgroundColor: '{colors.user-light}'
    textColor: '{colors.ink-light}'
    rounded: '{rounded.message}'
    padding: '12px 16px'
  crest-claude:
    backgroundColor: '{colors.claude-light}'
    textColor: '{colors.claude-fg-light}'
    rounded: '{rounded.pill}'
    padding: '2px 8px'
  crest-codex:
    backgroundColor: '{colors.codex-light}'
    textColor: '{colors.codex-fg-light}'
    rounded: '{rounded.pill}'
    padding: '2px 8px'
  crest-agy:
    backgroundColor: '{colors.agy-light}'
    textColor: '{colors.agy-fg-light}'
    rounded: '{rounded.pill}'
    padding: '2px 8px'
---

# Design System: Pact Desktop

## Overview

**Creative North Star: "Warm Porcelain Atelier"**

Pact pairs a calm porcelain ambient canvas with crisp inset floating sheets in daylight mode and a deep obsidian-slate companion in dark mode. The workspace stays quiet and editorial for long coding sessions: right-aligned Lavender **User** pills contrast with a frame-free 3-Agent Editorial Stream where **Claude Code** (terracotta crest), **Codex** (sage crest), and **Antigravity** (`agy`, glacier sky crest) carry unmistakable provenance across each Session's Lead Agent and active custom roles without heavy card clutter. Dense actions stay charcoal or pale inverse; Iris blue is rationed to focus, selection, and live state.

This is an Operate interface. Transcript, Diff, documents, permissions, and runtime activity must remain readable for hours. Translucency is optional material depth, not decoration: navigation may reveal more of the desktop environment, Chat reveals less, and code surfaces remain nearly opaque.

**Key Characteristics:**

- Cool porcelain ambient canvas (`#ebf5ff`) framing inset floating sheets (`#fafdff`, `14px` radius, `6px` breathing gap) in light mode.
- Deep obsidian canvas (`#0f1720`) framing midnight-slate sheets (`#141e28`) in dark mode.
- Frame-free Editorial Stream for Agent replies identified by terracotta (`Claude Code`), sage (`Codex`), and glacier sky (`Antigravity`) speaker crests and subtle vertical guides; right-aligned Lavender pills for User messages.
- Unified floating `ContextInspector` sheet with persistent `Plan` and `Side chats` tabs plus contextual `Changes`, `File`/`Skill`, and `Session settings` views.
- Unified `ComposerIsland` anchored with dedicated `shrink-0` breathing clearance at the base of the Chat sheet.
- FLIP zero-reflow pane and surface motion on `--ease-silk-out` with gentle displacement-free reduced-motion fades.
- Solid and pure-translucent variants sharing one component system, with fully opaque type, icons, code, Diff meaning, and focus states.

Main-workspace visual references:

- [Opaque light](design-references/main-workspace/opaque-light.png)
- [Opaque dark](design-references/main-workspace/opaque-dark.png)
- [Translucent light](design-references/main-workspace/translucent-light.png)
- [Translucent dark](design-references/main-workspace/translucent-dark.png)

These references govern visual hierarchy, material, speaker alignment, Project/Session navigation, and the contextual Artifact panel. Their sample text and Diff are illustrative, not product fixtures.

## Colors

The palette uses porcelain and obsidian as environmental canvases, inset work sheets for primary reading and editing, distinct speaker crest accents, and a single precise Iris interaction accent.

### Primary

- **Iris Focus** (`#0069e0` light, `#67b1ff` dark): current selection, keyboard focus, active unread cues, and bounded progress indicators only.
- **Charcoal Action** (`#171b24` light, `#edf5fb` dark): the strongest action in a local decision area.

### Secondary

- **User Lavender** (`#f1e6ff` / `#2b2941`): right-aligned User message pills.
- **Claude Code Terracotta** (crest tint `#fff2eb` / `#382923`, foreground `#b5471c` / `#f79a72`, vertical guide `rgb(217 102 54 / 30%)` / `rgb(247 154 114 / 32%)`): left-aligned Claude Code editorial turns and inline activity rows.
- **Codex Sage** (crest tint `#d3f6e3` / `#19372f`, foreground `#137043` / `#6ee7a8`, vertical guide `rgb(22 136 82 / 30%)` / `rgb(110 231 168 / 32%)`): left-aligned Codex editorial turns and inline activity rows.
- **Antigravity Glacier Sky** (crest tint `#e6f4fa` / `#162e38`, foreground `#155e75` / `#7ad7f0`, vertical guide `rgb(14 116 144 / 30%)` / `rgb(122 215 240 / 32%)`): left-aligned Antigravity (`agy`) editorial turns and inline activity rows paired with the `Antigravity` speaker label and mark.

### Tertiary

- **Ready Green** (`#16883f` / `#5ee58a`, foreground `#0d6b32` / `#5ee58a`): healthy and running states.
- **Warning Ochre** (`#b4690e` / `#eab308`, foreground `#8c510a` / `#f4c753`): recoverable operational risk. Routine collaboration decisions use neutral surfaces.
- **Danger Red** (`#b42318` / `#ff8a80`): failed, blocked, destructive, and irreversible actions.

### Neutral

- **Atelier Canvas** (`#ebf5ff` / `#0f1720`): ambient window environment and navigation field behind floating sheets.
- **Porcelain Sheet Surface** (`#fafdff` / `#141e28`): inset Chat, `ContextInspector`, and primary document sheets.
- **Muted Surface** (`#f0f7fc` / `#192633`): segmented tab tracks, subtle strips, and secondary quiet wells.
- **Raised Surface** (`#ffffff` / `#1d2a36`): `ComposerIsland`, popovers, dialogs, and protected local emphasis.
- **Code Surfaces** (`--pact-code-surface` `#e7f0f8` / `#202f3f`, `--pact-code-block-surface` `#edf4fa` / `#0e1620`, `--pact-code-foreground` `#101b29` / `#edf5fc`, `--pact-code-border` `rgb(15 23 42 / 12%)` / `rgb(241 245 249 / 14%)`; mapped via Tailwind `--color-code-surface`, `--color-code-block-surface`, `--color-code-foreground`, `--color-code-border`): inline Markdown code chips, table headers, fenced code blocks, and saved source `<pre>` wells. Light mode uses cool porcelain-slate wells with subtle hairlines that separate cleanly from both `#fafdff` porcelain Agent surfaces and `#f1e6ff` Lavender User bubbles; Dark mode pairs lifted slate inline pills with recessed obsidian-slate block wells separated from `#141e28` Chat sheets, `#1d2a36` raised cards, and `#2b2941` User bubbles. Both themes maintain `>= 7:1` WCAG AAA ink contrast (`> 12:1`). Translucent mode applies `var(--pact-material-code-alpha)` (`94–99%`) cool slate / obsidian overlays with stronger hairlines (`15%` / `18%`) while keeping `--pact-code-foreground` 100% opaque; `forced-colors: active` maps code surfaces to `Canvas`, foreground to `CanvasText`, and borders to `ButtonBorder`.
- **Primary Ink** (`#0a0d12` / `#f2f7fb`): headings, body copy, and code-adjacent labels.
- **Secondary Ink** (`#525b6b` / `#a1adbf`): helper text and metadata.

**The Semantic Color Rule.** Speaker crests and guide lines identify provenance; Iris identifies interaction; green, ochre, and red identify operational state. Every colored signal also carries text, iconography, position, or shape.

**The Density-by-Importance Rule.** In translucent mode, Sidebar is most transparent, Chat is denser, and Diff/terminal/permissions are nearly opaque. Text and code never inherit surface Alpha.

## Typography

- **Display Font:** Google Sans Flex Variable (weight + optical-size axes) with CJK (`PingFang SC`, `Hiragino Sans GB`, `Microsoft YaHei UI`, `Microsoft YaHei`, `Noto Sans CJK SC`) and platform sans fallbacks
- **Body Font:** Google Sans Flex Variable with CJK and platform sans fallbacks (explicitly scoping bundled subsets to Latin/Latin-Ext so CJK punctuation and native OS color emoji stay on platform fonts)
- **Label/Mono Font:** Google Sans Code Variable for code, paths, hashes, commands, terminal, and measurement only

**Character:** Open, geometric, and calm for multi-hour coding sessions. Weight 500 carries everyday UI emphasis, weight 600 anchors Markdown headings (`h1`/`h2`/`h3`), and dark mode applies subtle leading (`1.68`) and tracking compensation. Under `zh-Hans`, `<html lang="zh-Hans">` drives native CJK glyph selection and tabular numerals keep numbers aligned across both locales.

### Hierarchy

- **Display** (500, 44px/48px): onboarding and intentional empty states only.
- **Title** (500, 28px/34px): top-level settings and Project overview surfaces.
- **Subtitle / Markdown `h1`** (600, 19px/26px): Session, panel, Artifact titles, and primary Markdown headings (`h2` 16.5px/600, `h3` 15px/600).
- **Body** (400, 15px/24px, prose leading 1.64 light / 1.68 dark): transcript, plans, and long-form reading surfaces (composer 14.5px).
- **Interface / Nav (`--text-ui`)** (400–500, 13.5px/20px; session rows 13px): sidebar projects/sessions, topbar breadcrumbs, and primary action buttons.
- **Label** (500, 12px/17px): metadata, toolbar labels, chips, Work Log rows, and statusbar cues.
- **Code** (400, 13px/20px; inline `0.88em`): source, Diff, terminal, commands, identifiers, and measurements.

**Configurable Reading Preferences (Settings → Appearance):** Text size offers four immediate semantic presets (`small` 14px/12px, `default` 15px/13px, `large` 16px/14px, `xl` 17px/15px prose/code) that scale semantic typography variables plus Monaco and xterm font sizes without scaling layout spacing or browser zoom. Conversation width offers `standard` (`clamp(44rem, 82cqw, 52rem)`) and `wide` (`clamp(52rem, 94cqw, 76rem)`).

**The Mid-weight Ceiling Rule.** Use weight 500 for normal emphasis and 600 only when compact accessibility testing proves 500 insufficient. Product UI never inherits marketing-scale display type.

## Layout

The main workspace uses three resizable regions on an ambient Atelier Canvas (`--pact-canvas`): frameless Git Project/Session navigation on the left, an inset floating Chat sheet in the center, and an optional inset floating `ContextInspector` sheet on the right. Each floating sheet uses `--pact-surface`, a hairline `--pact-border`, a `14px` sheet radius (`--pact-sheet-radius`), subtle ambient sheet elevation (`--pact-shadow-sheet`), and a `6px` breathing gap (`--pact-sheet-gap`) separating sheets and inset edges. The center Chat owns attention; selecting a Diff, document, Comment, Plan, Side chat, or Session settings opens `ContextInspector`, and closing it returns width to Chat.

The shell fills the Renderer viewport; only internal panes scroll. Wide mode starts at 1100px with three panes, compact mode is 860–1099px, and narrower supported windows retain Navigation left of Chat with `ContextInspector` overlaying from the right (`rounded-l-[14px]`). The native minimum window is 720px wide and 520px high. Navigation never moves above Chat. Hiding a side pane returns its space and exposes a labeled restoration control; closing returns keyboard focus to that control. Overlay Context is a labeled modal with contained Tab order and Escape dismissal.

Resize separators live cleanly inside the `6px` breathing gap between floating sheets, showing a soft `2px` focus-tinted glow rule (inset `16px` vertically) on hover, keyboard focus, or active drag with an extended pointer hit area and full keyboard resizing. Interactive titlebar content is `no-drag`; native caption/traffic-light safe areas remain clear, and remaining titlebar space stays draggable.

Pane and surface choreography uses FLIP zero-reflow motion calibrated on `--ease-silk-out` (`cubic-bezier(0.22, 1, 0.36, 1)`): toggling Navigation or `ContextInspector` commits target layout immediately and animates GPU `transform` and `opacity` (`260ms`) without per-frame reflow. Under `prefers-reduced-motion: reduce`, all transforms, scale, and stagger zero out while gentle `80–120ms` (`100ms` for shell FLIP) opacity fades keep state transitions legible. Lazy editors/details stay unloaded until needed; scoped loading and retry must preserve the rest of the workspace.

Project rows show disclosure state, repository icon, and editable Project name. The folder toggles disclosure; clicking the name opens its inline editor. Project-level New Session, Rename and Archive appear only on Hover or keyboard focus. Session rows begin 6px below the expanded Project header and are indented without tree connector lines, a persistent `Sessions` label, branch, Changes, path, or count metadata. A collapsed Project remains a single quiet row.

Spacing follows a 6px rhythm with 12px grouped gaps, 18px surface padding, and 24–36px separation between distinct tasks. Normal controls are 28–32px high; primary actions are 36px. Local layout state must not be described as a persisted per-Session preference; durable pane/state persistence is a separate planned behavior.

## Elevation & Depth

Solid themes layer inset floating porcelain sheets (`--pact-shadow-sheet` + hairline `--pact-border`) over the ambient Atelier Canvas (`--pact-canvas`), while elevated overlays (`ComposerIsland`, popovers, and application dialogs) use dedicated depth tokens (`--pact-shadow-island`, `--pact-shadow-popover`, `--pact-shadow-dialog`). Internal content rows and sections rely on tonal separation rather than boxed shadows.

Translucent uses explicit transparent window backing and per-surface color overlays on macOS and supported Windows. macOS has no Vibrancy blur; Windows disables native backdrop material rather than using Mica. Do not use whole-window opacity for material transparency; the bounded workspace visibility transition below is the sole temporary exception. The UI shows a 0–100 **Transparency strength** scale (default 50, higher is more see-through), not a literal window-opacity percentage. It maps to stored `materialOpacity` 100–70 (default 85) and then to separate surface Alpha ranges:

- Sidebar: 55–90% in dark mode; light translucency uses a brighter ice-blue overlay fixed seven percentage points below Chat (65–90%) so it remains part of the same environment instead of turning gray or becoming fully opaque.
- Chat: 72–97%.
- Diff, terminal, and code: 94–99%.
- Message surfaces: 86–96%.
- Text, icons, code, and focus rings: always 100%.

macOS uses `transparent: true` with `#00000000` backing and no Vibrancy. Windows resolves its startup material before window creation: Solid uses `transparent: false` and `thickFrame: true`; supported Translucent uses the existing frameless transparent window and semantic Alpha layers. Both retain native Window Controls Overlay and background material `none`. Windows background-mode changes are saved for the next full start; the settings surface identifies the currently active background and explains Exit from the tray before reopening. Theme and transparency-strength changes remain immediate. Unsupported platforms/builds, reduced transparency, high contrast/forced colors or observable material initialization failure fall back to complete Solid without forcing a running workspace to close. Retain the requested preference and show a concise effective fallback reason. A startup settings-read failure instead offers native Retry/Exit before the workspace exists; it must not silently choose Solid or show a false restart requirement. Renderer Alpha and successful API calls are not desktop-compositor evidence; inspect actual effects on each target platform. Verification is described in [Contributing](../../CONTRIBUTING.md#testing).

**The Legibility-before-Material Rule.** If desktop content competes with UI content, increase the local surface Alpha before adding blur, outline, or shadow.

## Shapes

Windows opaque Solid windows use system corner and shadow treatment, without a manual window region. Transparent-backed Windows windows retain subtle 8px corners with native clipping of drawing and pointer input. Maximized and full-screen windows use square corners; macOS retains its native window rounding. Inputs, icon buttons, and code-adjacent controls use 8px. User message pills and inline cards use 12px; floating workspace sheets (`--pact-sheet-radius`), `ComposerIsland`, and detached panels use 14px. Pills are reserved for short speaker crests, recipient chips, and attachment chips; normal toolbar actions are not pills.

## Components

### Buttons

- **Primary:** charcoal with white text in light mode; pale inverse with dark text in dark mode.
- **Project actions:** New Session, Rename and Archive controls are hidden at rest and appear together on Project header Hover or `:focus-within`. Rename uses a 14px Pencil beside Archive. Session Archive also appears on Hover/focus. Archive uses a 14px icon inside a 28px hit area. Idle archive acts directly; active work opens the Pact archive confirmation. The summary notice retains individual Undo actions without restarting tasks.

Archive confirmation uses the current raised surface, Google Sans Flex body/19px title, 14px corners and dialog
shadow. A compact header names the action; complete target and affected Session names remain readable.
Flat task rows separate current activity from the later Stop outcome. Cancel receives initial focus;
Stop and archive names its consequence. During stopping, the same modal retains focus, displays
indeterminate progress and disables dismissal. Failure retains the item and reports individual
outcomes, with Check status reading the same operation rather than repeating Stop. The body scrolls
inside a viewport-bounded dialog while actions remain visible. Both themes, reduced motion, keyboard
focus and forced colors share this composition. This is an application modal, not a system dialog.

Archive results use one nonmodal raised panel below the titlebar, with a compact count summary and
View/Hide disclosure. The expanded list uses flat divided rows, complete wrapping names, Session or
Project metadata, and text/icon status cues for Archived, Archive failed and Result to check. Each
successful row has Undo; failures expand their reason and affected Session outcomes before Review
again; unconfirmed rows offer Check status. Progress and restore/check errors stay on their own row.
The list scrolls within the viewport while summary and footer remain visible; pagination keeps the
row count bounded. Escape collapses the list and returns focus to its disclosure. Dismiss removes
only resolved results, leaving unconfirmed entries accessible. The footer explains that stopped tasks
stay stopped. Both themes and forced colors retain the same hierarchy without a blocking backdrop.

- **Focus:** two-pixel Iris outline with two-pixel offset; focus never relies on translucency.
- **Destructive:** danger treatment only when the label states the destructive consequence.

### Icons

- Product controls use `lucide-react` with a normal 16px size and 1.75px stroke unless the control hierarchy requires a documented exception.
- Common controls must not introduce one-off inline SVG drawings. Custom vector work is reserved for product-specific diagrams, data visualization, and brand assets that Lucide cannot represent.
- Project disclosure uses Lucide's closed/open folder pair. The icon transition communicates collapsed versus expanded state; Project rows themselves remain neutral at rest and use Hover/focus treatment instead of a persistent selected background.

### Chips

Recipient and Comment attachment chips use a compact raised surface and full label. Their removal control remains a real icon button with visible keyboard focus.

### Cards / Containers

User message pills and genuinely self-contained Artifacts earn distinct containers; Agent editorial turns, navigation groups, ordinary rows, and inline `WorkspaceChangesCard` summaries remain frame-free on the porcelain sheet so reading flows without box fatigue. Persistent content uses tonal layering and quiet dividers rather than heavy borders or nested shadows.

### Inputs / Fields

Runtime Preparation presents three equal-hierarchy CLI cards (**Claude Code**, **Codex**, **Antigravity**) with readiness summary copy (`1 of 3 ready · Minimum 1 required`) unlocking **Continue** once any single CLI is Ready. App **Default session settings**, Session Creation (**Use App defaults** or **Customize this Session**), and in-session **Session settings** share one symmetric two-section layout: **Lead Agent** (`Agent CLI`, `Model`, `Effort`, `Access level`, and optional Markdown `Instructions` with `Write` / `Preview` toggle, conditional UTF-8 size meter near the `16 KiB` cap, and a full-height editing subview in compact Session settings) and **Custom roles**. Built-in **Chief Advisor** (`@advisor`) lives inside **Custom roles** with a **Default** tag: it is editable (`displayName`, `specialty`, `CLI`, `Model`, `Effort`, `instructions`) while staying strictly **Read-only** and non-deletable. Custom roles support the same or different CLIs (loading model catalogs on demand for any configured or edited CLI), single-line `Specialty` (`<= 120` chars), `Read-only` or `Can edit files` access, optional `Suggested file scope`, and Markdown `Instructions`. New sessions, Forks, and Side chats inherit an atomic snapshot of the current roles and Lead instructions; editing a session's Lead Agent or custom roles affects only that session (and resets active session edit auto-approval for an edited role), while Side chats remain read-only (rendering inherited Lead instructions as formatted Markdown when non-empty and omitting the field when empty) and hide Permission, Speed, and Project controls.

Session permissions and Speed live in one compact control group in the Composer footer alongside the Project folder/branch selector (Antigravity remains `Native` for Speed while native overrides are unsupported). All dropdown arrows stay neutral; Full access warning color applies only to its icon and label. Speed opens its own upward popover with checked choices, descriptions and a Next run / This Session footer. Selection saves immediately; keyboard navigation, Escape and visibility/focus recovery follow existing Composer menus. Requested speed and native fallback remain distinct. App defaults, Session settings and creation customization contain no Speed field, no separate `/plan` model override, and no round-limit inputs.

Permission controls stay visible on all main Sessions (including all-read-only Sessions, while Side chats keep inheriting parent permissions without a separate footer control), titled **Session permissions** with honest four-mode copy (**Native settings**, **Ask for approval**, **Auto**, **Full access**), an inline notice when all roles are read-only, and a quiet menu-footer disclaimer that read-only roles cannot use direct file-editing tools while commands, Skills, and external tools still follow the selected permissions. Their tooltip and existing menu footer distinguish the next-task selection from the active Run's frozen choice and any project read-only duty. Full access produces zero tool-approval prompts; native-policy refusals do not become approvals, and questions/forms, plan implementation, and Universal Skill save/delete confirmations retain their own interaction.

Fields use a dense local surface so their value remains stable over any native backdrop. Focus increases border contrast and adds the Iris focus outline. Disabled and error states retain readable values and recovery copy.

The Project name editor stays in its row: a 32px focused input group with 28px Check/X controls on the right, an Iris-tinted Save action and neutral Cancel. Select the current name on entry; Enter saves, Escape cancels, and blur keeps the draft. A failed save keeps the input and shows a local error; saving is visibly busy and cannot repeat. Names are trimmed, nonempty, single-line and limited to 120 UTF-16 units. The shell has no application fullscreen button or dedicated fullscreen Bridge.

### Navigation

Project ownership is expressed by disclosure, indentation, and grouping. Do not draw Project-to-Session connector lines. The selected Session uses a powder-blue or midnight-blue surface plus its title and state. Full path, branch, and repository status belong in a tooltip, context menu, or Project details—not the default tree.

Session group headers mix the chosen color into the raised surface and show the group name. Group titles keep their rounded corners and use more space between groups than between a title and its members. A quieter opaque tint sits behind the indented members and page controls. Hover changes the tint across one row without shifting its content. The group editor opens beside its invoking row. Its swatches run from gray through blue, red, yellow, green, pink, purple, cyan, and orange. A circular ring identifies the chosen color. A collapsed group containing the selected Session shows a Current hint. Drag previews show the original row content. A valid Session destination opens a text-free slot. The group gutter and the upper part of the source heading accept a drop into Ungrouped. The released row settles into that saved position. The group header indicates the target without outlining members. Membership changes animate visible rows into place and respect reduced motion. Names and icons remain visible in forced colors.

### Transcript and Composer

The transcript renders a frame-free 3-Agent Editorial Stream directly on the porcelain Chat sheet. Right-aligned **User** messages sit on soft Lavender pills (`--pact-speaker-user`). Left-aligned **Claude Code**, **Codex**, and **Antigravity** (`agy`) turns flow without outer card boxes, anchored by compact provenance crests and subtle vertical guide lines (**Claude Code** terracotta crest, **Codex** sage crest, **Antigravity** glacier sky crest). Speaker labels remain visible, and ordinary messages avoid avatars that could be mistaken for account UI. Flow steps and runtime states may appear inline inside the responsible Agent turn; global workflow timelines and `Plan approved` banners are not persistent Chat chrome. Main-chat user messages synced from a side chat carry a clickable **From side chat** badge (`+8px → 0`, 180 ms `--ease-silk-out`) that opens that side chat in `ContextInspector`; ordinary text selections on main-chat User/Agent messages expose **Ask in side chat** beside **Add comment** (`@starting-style` 160–180 ms float-in / 100–120 ms float-out on `--ease-silk-out`).

The unified **ComposerIsland** (`shrink-0`, `--pact-surface-raised`, `--pact-shadow-island`, `14px` radius) anchors at the base of the Chat sheet with dedicated bottom breathing clearance so the scrolling Editorial Stream never clips behind or collides with the input bar. Native Skills and the selected route (`@<role_slug>` such as `@advisor`, or side-chat `@Main`) are atomic inline units; attached Comments are removable source chips above the input; native question answers stay in their live forms. Images show thumbnails, filename and state, with Add image below full-width text. Lead Agent permissions, Speed, Project folder and branch stay on one row below the input. Project context shrinks first; labels truncate as space decreases while icons and dropdown controls remain visible. Full values remain available through accessible names, tooltips and menus. Send becomes Stop during a response. Enter queues one message, Shift+Enter inserts a newline; a disabled queue retains Enter as newline. Unsubmitted drafts never auto-send.

Completed Pact command tokens use the same book icon and inline badge treatment as native Skills, labeled `pact:plan`, `pact:review`, and main-chat `pact:btw` (while `/build` and `@all` are retired for new sends). Their original slash text remains authoritative for editing, copying and sending. Main-Session `@` autocomplete offers the Session's active custom roles (`@advisor` plus configured custom roles with specialty and Read-only/Edit indicators, supporting `/btw @<role_slug> /skill` handoffs without raw provider aliases); `/` Skills groups Pact commands, `Universal skills · All CLIs`, and native catalogs of the Session's configured CLIs separately. App Settings **Skills** manages personal global Universal Skills and Project Defaults manages project `.agents/skills/` via centered `<dialog>` modals (never side drawers) and role-level pinned skills. Loading a Universal Skill via MCP adds a single quiet clickable `Loaded skill · <name>` Work Log row opening `SkillDocumentPanel` on demand; Agent skill change proposals render as calm inline `SkillProposalCard` rows with centered diff/details confirmation modals. In side chats, all Pact slash commands and **Fork** are disabled, and the locked Composer footer hides the Session settings gear, Permission, Speed, and Project controls (side chats dynamically inherit their parent main session's permission mode). Side-chat `@` autocomplete offers `@Main` at any cursor position (including CJK without spaces) and renders it as an inline atomic pill without altering the Send button; when the side-chat Agent sends a takeaway via `send_parent_message`, the side chat renders a compact **Sent to main chat** receipt row and the main chat tags the delivered message with a clickable **From side chat** badge. Seeding a `/btw` draft into a new side-chat Composer plays a 220 ms Iris border/surface arrive settle (`.pact-composer-handoff-arrive`) with cursor at end and zero auto-send. Skill and role recipient pickers sit 8px above the entire Composer and escape input-panel clipping. The Skill picker keeps command targets fixed as native catalogs load; both pickers fit their scrollable height to the available viewport. Escape and outside clicks dismiss the active picker until its query changes; incidental cursor events must not reopen it. Ordinary draft and validation resizing must preserve the complete Composer focus outline.

One compact raised message strip sits immediately above Composer, with a queue icon, recipient, readable preview and Steer, Remove and More actions. When the responding Agent differs from the queued recipient, an info icon beside disabled Steer explains both Agents on hover or keyboard focus. The menu contains Edit message and Disable queue; paused delivery offers Resume queue. State/reason and attachment counts wrap beneath the preview without displacing actions at narrow widths. A queued Pact command carrying a confirmed task replacement says it waits for the current response and will start instead of continuing the old task; it never claims the old task already ended. Unknown or active delivery locks destructive/duplicate actions and offers Check status for its original Run. After a confirmed Rebuild retires that Run, Remove becomes available with copy explaining that only the Pact queue is cleared and delivery remains unconfirmed; Edit, Steer and Resume remain locked. An empty disabled queue still exposes Enable queue. Use the existing Composer popover treatment, keyboard menu navigation, Escape/focus return and both themes. Edit removes the item and returns its full content to the normal Composer, overwriting its draft; no Save/Cancel edit mode is introduced. A return receipt needing recovery uses a quiet Restore returned message action outside the queue.

Steer supplements divide one Run into full response snapshots. Preserve prior bubbles while responding; new output follows the latest supplement. Work Log stays at the Run's original output position while responding. Completion moves it into the final answer and resets it collapsed, even if previously expanded or being read; an explicit click can reopen it. Once normal completion and the complete canonical body are ready, automatically hide intermediate snapshots and leave all User inputs followed by the final answer. Do not add an Earlier responses or manual snapshot-collapse button. Exact Comment source navigation remains available through bounded history. Jump to latest appears only when newer history is available; snapshot preservation and expansion are not history gaps. Source synchronization and mounted context/body rows retain the existing transcript budgets.

Composer permission, Project-folder and branch popovers share one presentation: raised surface, neutral hairline border, one subtle shadow (6px downward offset, 18px blur, 18% black), 14px radius, 8px padding, 12px text, 8px action-row corners and the same Hover/focus treatment. Use a title, actions and a divided footer for supplementary context; complete selectable paths and branch names live in that footer. All use the permission menu's 160ms opening/110ms closing motion with reduced-motion support. Width and alignment follow the content and trigger; do not introduce a separate background or shadow treatment for these menus. The registered folder opens with `Open in Finder` on macOS and `Show in Explorer` on Windows. Keyboard navigation must retain the chosen item when the asynchronous popover toggle arrives. Native attention and exit confirmation hide composer popovers; returning restores the permission trigger focus. Suspended image previews and Fork dialogs retain their selected image, form state and focused control.

### Artifact, Diff, and Review

The unified right-side `ContextInspector` sheet (`14px` radius, `⌘J` / `Ctrl+J` toggle) consolidates persistent **Plan** and **Side chats** tabs alongside contextual **Changes**, **File** / **Skill**, and **Session settings** tabs behind a GPU-composited `translate3d` sliding-pill tab indicator (`240ms --ease-silk-out`). Dual DOM keep-alive hosts preserve **Plan** and **Side chats** scroll position, drafts, and Comment state while switching tabs.

Inline edit summaries use a borderless `WorkspaceChangesCard` directly within the Editorial Stream, listing edited files with tabular `+additions` / `−deletions`, active-file highlighting synced to the open Diff, per-file Undo, and full-changeset Undo with accessible disabled reasons. Opening a file renders a single-scroll Diff or source preview inside `ContextInspector` without nested vertical scrollbars, using dedicated add/remove tokens in both themes (nearly opaque under translucency) and supporting inline text selection commenting (**Add comment**) with exact anchor highlights and return-to-source navigation. On Git Projects (Desktop, Remote Control, and Pact Web), `WholeSessionDiffView` adds one compact step-range dropdown pill in Row 3 (filtering out pure Q&A turns, hiding **Revert all** while filtered, and honestly distinguishing pruned vs incomplete snapshots) and an opt-in **Line origins** toggle in the diff controls strip (default off; monochrome monospace `HH:mm` gutter anchors on block starts only, single hover/click popover with **Jump to message**). The `SessionFork` dialog (`30rem`) offers a clean two-option workspace choice (**Main directory** vs **Isolated worktree — Restore project code up to this reply**) with honest single-line disabled reasons for non-code replies, existing worktree sources, or cleaned snapshots and a quiet notice when 3 or more worktrees are active. Documents preserve comfortable prose measure; Comments retain a visible anchor without obscuring code.

### Worktree isolation and local delivery

Isolated Git worktree Sessions stay visually quiet in navigation: Session rows in the sidebar remain free of branch, path, or status badges. Workspace selection and worktree context live in the Composer footer's Project/branch trigger popover (allowing Main directory vs new/reused worktree selection before the first message and exposing a contextual delivery shortcut once active) and inside the Diff panel when inspecting changes.

Active isolated worktree Sessions mount one slim single-line `WorktreeDeliveryBar` at the top of the Diff panel (never mounted for Main-directory Sessions, non-Git Projects, missing worktrees, or Side chats):

- **Uncommitted (`dirty`)**: shows branch `→` `<baseRef>`, amber uncommitted count pill, primary **Commit…** button, disabled **Squash merge** button, and optional **Undo merge** when a prior merge receipt is undoable.
- **Ready to merge (`ready`)**: shows branch `→` `<baseRef>`, info commit-ahead pill, and primary **Squash merge to `<baseRef>`…** button targeting the worktree's recorded base branch.
- **Merged (`merged`)**: uses a quiet Ready Green strip showing `Merged into <baseRef>` with the 7-char commit OID, bordered **Undo merge** (disabled with accessible reason when Main moved or became dirty), and primary **Archive & clean**.
- **Clean (`clean`)**: shows `Up to date with <baseRef>` with no action buttons.

Delivery actions open compact raised application modals (`WorktreeDeliveryModal`: **Commit worktree changes**, **Squash merge into `<baseRef>`**, and **Undo squash merge on `<baseRef>`?**) with primary actions disabled during refresh/submission, explicit blocker banners for dirty/wrong-branch Main checkouts, a bounded zero-write conflict path list (`Open worktree terminal` + `Recheck`), and no backdrop dismissal while busy. Session archive confirmation for worktree Sessions displays a green confirmation banner when cleanly squash-merged (allowing **Archive & clean** to pre-select **Archive and remove worktree**) or an amber warning banner defaulting safely to **Keep worktree on disk** whenever uncommitted files, unmerged commits, missing status, or status read failures exist.

### Side chats

Main-chat headers place a **Side chats** button beside **Session settings** and the **ContextInspector** toggle, showing a subtle Running/Needs attention badge (`pact-badge-pop`, 180 ms), or a quiet unread dot (`bg-focus`) when unread completed replies exist without active runs or attention items. Clicking opens the persistent **Side chats** tab inside `ContextInspector` with a continuous scrolling virtualized list, a single **+** (**New side chat**) icon button in the header, fixed `84px` row height, and zero pagination or Load more buttons; each row shows title, Running/Needs attention badge (or quiet `New reply` unread dot), `ChevronRight` (`+2px` hover slide, 160 ms `--ease-silk-out`), single-line latest message preview (falling back to anchor quote or `Started with /btw`), and timestamp, with empty (`No side chats yet`) and inline boundary Retry states. Initial panel reveal staggers rows `160 ms` (`translateY(4px → 0)` + opacity, `18 ms` step capped `≤90 ms`), with zero enter animation while scrolling.

Side-chat detail replaces the list via `SideChatStage` horizontal push (`data-direction='1'`, 180 ms `+12px → 0`) and pop (`data-direction='-1'`, 160 ms `-12px → 0`) transitions using `--ease-silk-out` (`cubic-bezier(0.22, 1, 0.36, 1)`), animating only `transform` and `opacity`, keeping the outgoing layer inert, and respecting `prefers-reduced-motion: reduce` (gentle 80–120 ms opacity fade, zero translate or stagger). Its header renders **‹ Side chats** (restoring list scroll before paint), truncated title (starting at `New side chat` until updated by Agent naming), and **×** close (leaving runs intact and restoring trigger focus) with no settings gear. Empty side chats show `Ask <Agent>` and `Ask about the main chat, or mention @Main to let the agent share a takeaway with the main chat.`; leaving an untouched empty draft side chat automatically discards it, while opening a side chat with unread completed replies marks it read. Selecting text for **Ask in side chat** pre-attaches the quoted excerpt as a standard removable Comment draft chip inside the side-chat Composer (`Main chat · “…”`, with **↩** return-to-source highlighting/pulsing the parent quote and **×** remove), settling into a standard sent **Comment** card once sent; `/btw` side chats show a quiet **Context from main chat** line when parent context exists. Main-chat messages tagged **From side chat** dynamically resolve the current side-chat title in their tooltip/label. Opening a File, Changes, or Skill preview from an active side chat pushes it onto the `ContextInspector` navigation stack with **‹ Back to side chat** in the header to pop smoothly back while preserving side-chat scroll and draft.

The current full plan is read only in Context's Plan tab with one status badge (`Unreviewed`, `Needs update`, `Ready`). Plan headers expose Expand/Restore beside Close. The Plan pane resizes within the available workspace without a percentage cap or document-width ceiling. In-app expansion keeps the same document, scroll position, Conversation owner and Comment state mounted; its Comment editor and attached drafts remain usable inside the expanded pane. Restoring returns them to the Composer without sending or discarding drafts. Chat preserves complete natural replies and review reports, with a compact footer for the native plan version, review state and next action. Avoid a second full plan or a separate structured-feedback disclosure. A native plan with no ordinary answer still has its compact source/footer and opens the saved plan document. Current **Implement plan**, **Review plan**, **Review code**, **Update plan**, **Fix issues**, and **Retry** actions remain visible independently of historical folding. Task action rows place one primary action first and bordered secondary actions after it on a single horizontal row that scrolls rather than wraps; at narrow widths repeated Agent suffixes compact while complete accessible names and tooltips remain. There is no standalone Pause or Continue collaboration action. A replaced task's result footer reads Ended, or Ended before review when its last changes were not reviewed.

The context pane contains Plan, files, Changes and Session settings; findings and author responses live in natural review reports. Native question, form and browser-authorization cards use the same InputReplacement location as workflow decisions, taking priority while their native operation is waiting. Their scrollable content keeps submission and cancellation reachable. Do not add a separate draft-retention caption or Stop row beneath the native card. Ordinary draft state stays mounted and inert until the native request clears, then the workflow decision or ordinary Composer resumes. Tool-approval cards retain their transcript placement. Native question forms present actual provider choices and free input, preserve keyboard/focus/cancellation behavior, and do not create shared task rows or persistent answer chips. Recommendations remain labels rather than submitted answers.

Historical plans and reports retain their exact source/version; unsupported old anchors show their saved quote and an unavailable reason without reopening removed workflow UI. Navigation waits for body readiness before alignment, restores exact source focus, and does not reset reading position on refresh. Internal UUIDs, hashes, JSON fields and transport instructions do not belong in visible product prose.

During authorized automatic collaboration, show the responsible Agent and concise current step. User Send immediately blocks later handoffs until its priority reply is processed; the current root normally finishes. Confirmed latest-input settlement automatically continues authorized planning/review unless an explicit or exceptional pause remains. When a completed reply requires a user decision, its question card replaces the ordinary Composer. Show each explicit prompt, unselected choices when supplied, and a labelled free-answer field; do not infer questions from report prose. Send answers submits only the card answers to the verified requesting Agent. Sent replies show the frozen @recipient beside You, a separate reply heading, and numbered question blocks with selected answers on their own lines. Stop interrupts the current response and pauses collaboration while preserving sent answers and ordinary drafts. Keep the ordinary message draft, images, Comments, Skills, route and returned-input receipts intact and unsent. The reusable InputReplacement component owns the shared input location, committing target height synchronously with zero per-frame height reflow, compensating transcript scroll, animating panes via GPU `translate3d`/`opacity`/`scale` (`220ms`/`160ms --ease-silk-out`), handling focus handoff, and keeping inactive panels inert. Reduced motion removes translation/scale and keeps a gentle opacity fade. Its two panels, event listeners, and 220ms exit-retention timer are disposed on unmount. Processing keeps a compact answer status in this location with Stop and existing recovery/queue controls; ordinary message input returns only after the decision gate clears. Failed or uncertain work retains recovery and never silently opens a new-message path. When the current plan requires recovery, replace an existing decision form with a neutral Plan recovery required state. Keep its answers and ordinary drafts intact, and use the existing Proposal recovery action. Do not show question or answer-processing copy for this recovery state. Older requests retain an expandable original-text entry and a free-answer field inside the card. Result footers distinguish requests for input, processed replies and ordinary review responses using that Run's stored facts. Use a neutral muted surface, a thin neutral border and a monochrome conversation icon; routine input requests are not operational warnings. Successful Send dismisses this prompt immediately; failed Send preserves it. Sending a new Pact command over an unfinished task opens an application modal replacement confirmation using the Archive dialog's raised surface, backdrop and motion: the Composer and input stay unchanged behind the backdrop with the draft intact, the modal suspends with the native presentation surface, Keep current task takes initial focus, and Escape or Keep returns focus to the Composer draft without sending. Queue/progress/recovery use their existing surfaces. Only a new decision request shows the prompt again. Hide Continue and the next-review suggestion until the reply is confirmed processed. Active collaboration then proceeds automatically; only a persistent pause shows Continue collaboration with its computed next step. Keep Stop separate from pausing future work. At Session limits, show the specific exhausted allowance and retain the plan/report rather than implying failure erased it. Native form answers continue the existing root while any independent automation pause remains visible. Restart preserves a paused continuation and the original unknown-work recovery action; no hidden automatic peer restart or generic approval banner is introduced.

Image preview is a native modal with previous/next, directional keys, bounded filmstrip, close/Escape and trigger focus return. It fits content without zoom/Fit/100% controls. Its 180ms slide/fade honors reduced motion. Recovery uses one compact card for affected Agents, with currently valid action and specific reason rather than stacked warnings or repeated safety paragraphs.

### Role Delegation, Observability and Workspace Productivity

Settings navigation groups client and workspace configuration cleanly (including **Default session**, **Appearance**, **Shortcuts**, and **About & updates**, plus **Remote control** and conditional **Local telemetry**). Inside **Appearance**, a single **Language** dropdown (`Follow system`, `English`, and native Simplified Chinese label) controls the App-global display language without adding a separate settings tab or extra Onboarding titlebar chrome. Inside **Shortcuts**, a single top **Shortcuts in terminal** segmented toggle (`Pact first` / `Terminal first`), a filter + `Modified` pill bar, and single-slot click-to-record rows (`Backspace`/`Delete` to unassign, `Escape` to cancel, inline conflict replacement, and hover reset) let users customize global and contextual shortcuts while keeping workspace chrome free of extra shortcut icons. All future UI controls, labels, dialogs, and native menus must ship localized across every bundled locale (`en`, `zh-Hans`), avoid fixed-width button clipping across English and CJK copy lengths, format dates/times/numbers/lists through `useI18n().formatters`, and drive semantic status styling from structured state rather than parsing translated label text.

The Composer shows a compact proposal for decisions that require approval. Routine approvals use a neutral surface; a non-Git edit warns that Undo is unavailable. When a role's prior write task was interrupted with unconfirmed state, the unified proposal prompt explains the unconfirmed prior write and locks actions to **Continue once** and **Decline** (including when stacked with non-Git or quota warnings). Read-only consultations have no cumulative quota prompt. Session settings let users revoke write grants and the six-edit limit override. When compatible read-only roles change, list only affected roles and make the stop-on-save action explicit in the save button. When background work runs alongside waiting write delegations, the bottom background strip names waiting write roles and notes that sending a new message cancels them, while **Stop background** tooltips clarify that stopping cancels waiting write delegations without terminating active read-only consultations; expired background-capability caches project a calm neutral hint rather than a false queue warning.

Parallel checks use a single-line header with the successful count, task total and status summary. Show a shared role once in the header for a single-role batch, including after settlement. Truncate long labels before they overlap the disclosure control. Keep individual reasons in the expanded rows. The decision dock shows the complete question and numbered choices and marks only explicitly recommended options.

Specialist outputs render as compact single-line Expert Rows in the main stream that open in the right-hand `SpecialistDetailPanel` (reusing the borderless `WorkspaceChangesCard` with `Undo` and back-navigation from the Changes view); message hover actions expose `Copy` and `Fork` only. Context-mode cues stay minimal and non-repetitive across light/dark themes and locales: writable roles display no context badge; fresh read-only checks show a neutral **No prior chat** pill in `SpecialistDetailPanel`; resumed read-only reviews replace the row's `Read-only` label with an Iris **Continued** prefix (zero extra icons or row height growth) and display an Iris **Continued review** pill in `SpecialistDetailPanel` (clickable with `ArrowUpRight` to jump to the prior review run across history pages when available). Resumable active read-only runs expose a **Follow up with `@{slug}`** footer action in `SpecialistDetailPanel` that binds the Composer directly to that review thread; when a direct read-only resumption hits an occupied thread before dispatch, Pact automatically retries once in a fresh read-only thread carrying prior context and shows only a quiet inline **Continued in a new thread** note (suppressing redundant buttonless warning cards), while other unstarted failed direct resumed runs surface a one-click **Resend in a fresh thread** bar. Above the Composer left edge, a single active read-only `@<role_slug>` with resumable history (or an active bound thread) shows a compact floating thread-picker pill opening an upward top-layer `popover="auto"` menu (**New chat** with one-line explanation, divider, and up to 5 deduplicated thread tips, marking currently unavailable threads with a generic **Unavailable** label), while zero-history read-only roles, parallel multi-`@` fan-out, and writable roles keep the area clean. Non-Lead carryover notices remain dismissible (`×`) and clear automatically once the role binding recovers. Pre-dispatch automatic preparation waits display a generic **Preparing…** step, and active read-only consultations display plain **Running** without exposing concurrency or lock mechanics. The **No prior chat** toggle appears only alongside a text-selection **Ask `@<role>` independently** quote chip and auto-resets after send or removal. The Plan Inspector enforces a 3-state review gate (Changes requested, 3-round pause with **Continue review**, or Approved unlocking **Implement plan**) plus one-click **Switch reviewer to @advisor** if a custom read-only plan reviewer is retired or upgraded to write.

**The Generic UI Copy vs. Structured Diagnostics Rule.** User-facing UI copy (status strips, activity steps, disabled picker tags, inline continuation notes, and recovery notices) must stay calm, generic, and free of internal wait mechanics, thread-lock retries, CAS/queue states, concurrency jargon, or error-code branches so product text never fragments into low-level technical variants. Concrete wait stages, lock conflicts, retry counts, error codes, and troubleshooting context belong strictly in local structured diagnostics logs.

Additional workspace productivity surfaces follow the same restrained desktop density:

- **Sidebar pinning & Project Session Defaults**: Each Project shows a compact top **Pinned** section (up to 12 pinned root Sessions) above Ungrouped Sessions and Session groups without duplicating rows or altering underlying group membership. Clicking a Project's quick-create button immediately creates a Session when custom Project Session Defaults are saved (falling back to the creation form if loading or creation fails); the Project overflow menu provides **Project session defaults…** and **New Session with options…** for explicit overrides.
- **Global search (`Cmd+K` / `Ctrl+K`) & `@file` mentions**: The unified command-palette modal searches Sessions, Worktrees, Messages, Comments, Plans, Review Findings, and workspace files with keyboard navigation, source badges, and direct jump-to-anchor highlighting. Inside Composer, `@` autocomplete combines active session roles (`@advisor`, custom roles) with workspace file mentions (`@file` pills with Git modified/added badges) while escaping input clipping cleanly.
- **Composer role strip, Context & Role Usage popover, and Loop Breaker**: Above the Composer textarea sits a single-line compact role summary strip showing the Lead Agent and active roles (`+N` overflow pill) with direct jump to Session settings. The Composer footer carries a compact context-usage gauge pill; clicking opens a bounded popover displaying Lead Agent context fill (`used / window · %`) above a stacked bar and per-role breakdown (`turns · total tokens · cache %`, omitting provider-absent ceilings rather than fabricating values). Routine exploratory non-zero command exits (1–4 distinct failures) stay completely silent; when a mild loop or streak trips the per-Session loop breaker, a quiet solid neutral single-line strip (`bg-surface-muted`) with a single dismiss (`×`) icon appears without collapsing the live progress checklist and self-clears on recovery or turn completion. Escalated dead-loop warnings upgrade to a Warning Ochre bar offering a dual-encoded **Auto-pause** toggle, **Stop** (while running), and dismiss (`×`), while an active opt-in **Auto-pause** stop renders an **Auto-paused** pill with the **Auto-pause** toggle and dismiss (`×`), returning keyboard focus to the Composer upon dismissal.
- **Uncommitted Git Diff & External Editor split button**: The Session header exposes a live uncommitted working-tree Diff trigger (opening the Inspector Diff tab with file list, whitespace toggle, and Monaco side-by-side/inline viewer) alongside a compact **Open in Editor** split button (direct launch in preferred editor plus dropdown for installed editors and native file manager).
- **Rich media cards & sandboxed previews**: Assistant Markdown renders declarative charts, colored `diff` blocks, GitHub Alerts, offline KaTeX formulas, sanitized SVG/Mermaid diagrams (via isolated `image/svg+xml` `<img>` with expand-to-Inspector action), local workspace raster images (bounded card thumbnail opening a native-feel lightbox with retry on decode error), and `html` code fences / `.html` workspace files rendered inside sandboxed `pact-sandbox://preview/frame` iframes (clamped `120–480px` inline with **Code** / **Preview** / **Expand** controls, deferred while streaming, and degrading cleanly to source over `256 KiB`). Expanding any rich preview reuses the existing Inspector file pane slot without opening a second side panel.

### Session reminders

Show at most one compact raised Session reminder at a time, anchored cleanly at the top-right inner
corner below the titlebar (`12px` inset from the floating sheet's top and right edges on desktop,
full-width inset below the mobile titlebar) across Conversation, Settings, Runtime Preparation, and
Needs attention so it stays positionally stable and never covers the titlebar actions,
operation-error Toasts, message Composer, checklists, or docked Terminal. It uses the neutral raised
menu surface, hairline border, 14px panel radius, popover shadow, content-fitted width (`17rem` to
`25.5rem`), and a subtle downward entrance (`-6px → 0`, `180ms --ease-silk-out`), applying semantic
status color strictly to the centered `28px` rounded status icon well (`Reply`, `CircleAlert`,
`CircleCheck`) alongside the plain-text bounded Session title, Agent and one of Needs your input,
Failed or Finished, separated by a quiet divider from a bordered secondary `View Session` button
(`Review` or `View workspace` for overflow summaries) and a close button. Native system notifications use only
the Pact application identity and fixed Agent/status copy; they never contain Session/Project
titles, user content or dynamic errors. Unacknowledged background Session notifications show a numeric
count badge (`99+` above 99) on the macOS Dock icon with a gentle single informational bounce when the
count increases, and on Windows render a numeric taskbar overlay icon paired with an unfocused frame
flash; both clear when viewed, dismissed, focused/acknowledged in the foreground, or on exit.

Hover or keyboard focus pauses the eight-second in-app dismissal timer; moving away resumes it. When
multiple reminders queue in the foreground, a subtle motion-safe badge pop highlights the pending
count pill (`+N`) alongside the status icon entrance without stealing focus. The
reminder must not cover or replace operation-error Toasts or quit confirmations, and update notices
wait for the reminder channel to be idle. It remains visible when the target Session is not the
visible focused Conversation, and clears automatically when that Session becomes visible and focused.
Clicking `View Session` only opens the Session; it never answers, approves or continues work.
Reduced motion, light/dark, transparent-backed windows and minimum window sizes preserve the same
hierarchy, and status never relies on color alone.

In the bottom-left Project Navigation footer above **Settings**, Pact shows a compact **Usage**
icon trigger (`Gauge`) instead of permanently stacking metrics in the sidebar. Hovering or focusing
the trigger opens a lightweight compact popover showing available **Codex**, **Claude Code**, and **Antigravity** `5h` and `7d`
remaining quota bars with `tabular-nums` `% left` labels (omitting absent windows), concise pool-scope notes when multiple model pools exist (such as `Gemini Models quota`), semantic
low-quota thresholds (`20%` left warning ochre, `5%` left danger), silent loading bar placeholders, and
1–3 word status labels for non-window or unauthenticated logins without timestamps. Clicking pins a
detailed popover that adds per-window reset times and per-provider manual refresh buttons (respecting
the thirty-second cooldown and the two-probe App-wide concurrency ceiling), dismissible by clicking the trigger, clicking outside, or pressing
`Escape`.

Send keeps its **Send message** title; there is no separate question control beside it. A pure
question at a settled checkpoint uses the same ordinary Send; only a proven read-only reply
restores the frozen checkpoint without changing the task.

A valid `/plan` or `/review` command carrying an explicit read-only `@<role_slug>` shows a quiet caption naming the Lead Agent and active reviewer before Send.

Implementation and follow-up repairs stay owned by the Session's Lead Agent (which may delegate specialist sub-tasks through the unified Proposal Bar). Sending `/review` over an unfinished Open Mode `/plan` task shows a quiet in-task review hint rather than a task replacement confirmation; historical `/build` tasks stay readable without starting new `/build` runs.

**Revise plan** and **Keep current plan** reuse the task-replacement application dialog: raised
surface, static edge, a title question, Cancel left and the confirming action right, default focus
on Cancel, Escape cancel only, no backdrop dismissal, and busy blocking close. The revise body
names the fixed planner and states that independent review plus a new Implement approval follow;
the keep body states that only this exact revision request is dismissed while existing work stays
paused. Return focus to the triggering action and keep the same error/receipt semantics. A paused
task with unfinished authorized work and no pending revision names that continuation Resume
implementation or Resume repair; its action tooltip explains that it resumes the original scope
and later messages do not expand its authorization.

## Windows installer preview

The first Windows x64 installer is a native NSIS Modern UI extension. Its visual design is pending
user acceptance. The installer retains native window controls, directory selection, keyboard focus,
progress and completion controls. It presents welcome, directory, shortcut options, progress and
completion in that order. Setup does not perform provider installation or collect credentials; the
existing Runtime Preparation flow owns first use after launch.

The proposed Pact icon uses two rounded strokes to form a shared P on the Midnight Canvas
(`#0f1720`). One stroke uses Sky Canvas (`#ebf5ff`) and the other uses a muted mint (`#a9dfc3`). The
canonical [SVG](resources/icon.svg) supplies development PNG, multi-size Windows ICO and macOS ICNS
through one shared asset generator. Welcome/completion artwork uses Sky Canvas,
with the same mark; intermediate pages use a small header mark on white. Artwork is decorative.
Instructions, paths, options, progress and results remain native text and controls.

macOS Dock PNG and ICNS exports inset the shared artwork by 8% on each edge of the transparent
canvas, keeping its visible size aligned with neighboring app icons. Development and packaged
applications use the same margin. Windows exports and the separate menu-bar Template icon retain
their existing artwork bounds.

The installer preview has its own application identity, directory, shortcuts and package name. The
desktop shortcut is optional, the Start menu entry is retained, and Open Pact starts unchecked. The
installer owns application files and registration, while the existing application owners retain
projects, conversation data, migrations and provider configuration. Uninstall preserves user data.

The preview is English-only and does not establish signing, upgrade, DPI, accessibility or runtime
acceptance. Preserve the main-workspace design system while this native design is under review.
Shared macOS icon assets are available; their native appearance is not established by Windows evidence.

Native development windows identify themselves as `Pact - Development - Local`; locally distributed
production packages use `Pact - Production - Local`. Native window/taskbar names, installer names and
shortcuts retain the selected identity, while Pact remains the product brand. Future CI development
and official production have separate reserved identities; no CI release workflow is implied.
Windows development taskbar entries use the Pact icon and explicit development name rather than
Electron's executable branding. Their Session groups navigate the running repository instance;
fully exited development instances still start through `pnpm dev`. macOS development bundles register
the active checkout instance and exit ownerless cold launches without opening a bare Electron window.

## Resident window and native navigation

Complete startup uses 80% of the pointer display's available width and height, centered within that
work area. Retain a 720 by 520 minimum when it fits; smaller work areas cap the minimum and bounds.
Revealing the running workspace retains its geometry and native window state. If its title bar is
unreachable after a display change, recover the window into an available work area.

macOS and transparent-backed Windows workspace visibility uses a quiet 150 ms decelerating entrance and a faster 100 ms accelerating
departure, with no scale or position choreography. This is a brief whole-window opacity transition,
not a material setting. Stable visible and hidden windows retain native opacity 1. Repeated requests
reverse from the current opacity; an already visible workspace only receives focus. Reduced motion
or disabled system animations uses immediate visibility. Minimized/fullscreen windows and native
window-state changes use their system behavior without an additional fade; macOS retains native
fullscreen/Space transitions. Transparent Windows preserves its existing corner region and window
style, which may not support standard native scaling animation. Opaque Solid Windows windows use
system visibility, minimize, maximize and restore behavior without custom fades or opacity writes.

The tray mark derives from the shared Pact P. Windows uses
[monochrome artwork](resources/tray.svg) with pale and gray strokes on a charcoal square. macOS uses
the transparent [Template silhouette](resources/trayTemplate.svg) at normal and Retina density;
the operating system supplies contrast. Main owns native menu composition. Tray, Windows JumpList
and macOS Dock menus retain native typography, focus, selection and keyboard behavior.

Flat groups distinguish Needs attention, Running and Recent Sessions. Each entry identifies its
Session and Project; text state supplements icons without exposing bodies or paths. Starting uses
an Hourglass and remains distinct from Running. The full attention view uses the existing workspace
surfaces and typography, flat divided rows, unread cues, visible errors and five-row pagination.
Opening it preserves the selected Conversation and ordinary drafts.

Exit confirmation uses the Pact application dialog in both themes: compact title, plain consequence,
affected Session rows and Cancel/Exit Pact actions. Cancel receives initial focus. Pending cancellation
and physical shutdown keep progress and errors in place rather than closing the dialog optimistically.
Closing or unconfirmed shutdown disables dismissal and retains the workspace. Reduced motion,
forced colors and keyboard focus share the same composition. A system dialog is a fallback when the
Renderer is unavailable. This native module remains subject to actual platform inspection and user
visual acceptance before formal verification.

## Integrated Terminal panel

An active Project can dock or maximize an Integrated Terminal panel as an independent floating
rounded card (`14px` sheet radius matching the workspace sheets, separated from the session
sheet above by an `8px` gutter) (`Ctrl+\`` or the header Terminal toggle). It renders on a calm
Light porcelain well (`#f3f7fb`) and Dark midnight-slate `--pact-code-block-surface` (`#0e1620`,
preserving `--pact-material-code-alpha`under Translucent material) in`13px`/`1.42`line-height`Google Sans Code Variable`, with opaque crisp glyphs, a soft neutral `2px × 14px`vertically centered rounded bar caret (muted
when unfocused), legible`SGR 7`reverse-video contrast, soft Iris selection tints in both themes,
and automatic selection clearing on copy, paste, or typed input. A single 36 px header carries a subtle terminal icon,`tablist`tabs (status dot with screen-reader label and reserved close-button slot), a`+`creation action, a compact **Quick Scripts** split dropdown (run saved Project verification commands on user click, batch-import from`package.json`, or manage scripts in a modal, with viewport-clamped drop-up height so tall script lists scroll cleanly without top-edge clipping), Maximize/Restore, and Collapse; a centered pill resize separator inside the `8px`gutter matching`.workspace-separator`resizes cleanly with`140 px`minimum height, and a`220 ms` `--ease-silk-out` height and opacity transition (`100 ms`fade under reduced motion,`fill: 'forwards'` during collapse) avoids post-fade flicker while moving focus into the ready terminal immediately on open. When a quick script exits non-zero, a compact inline banner offers one-click insertion of the ANSI-stripped tail output into the Composer draft without auto-sending. Closing a tab with an active subprocess opens an inline non-modal confirmation with Keep open focused first, while App Quit terminates open terminals gracefully without blocking exit.

## Do's and Don'ts

### Do:

- **Do** use the four main-workspace references as the visual target set.
- **Do** implement appearance through semantic Tailwind utilities and per-surface CSS variables.
- **Do** preserve meaningful differences between solid/translucent and light/dark modes.
- **Do** keep text, icons, code, and focus indicators fully opaque.
- **Do** use Lucide React for common product controls and state icons.
- **Do** keep keyboard focus, forced-colors states, placeholders and status/Diff foregrounds readable in both themes; speaker alignment and labels supplement color.
- **Do** expose Project actions on Hover and keyboard focus together.
- **Do** fall back to the complete Solid theme when native material is unavailable or inappropriate.
- **Do** localize all new UI copy, accessible names, tooltips, and native menus for every bundled locale (`en`, `zh-Hans`) and inspect layouts in both languages.
- **Do** keep user-facing status, wait, and recovery copy calm and generic (e.g. `Preparing…`, `Running`, `Unavailable`, `Continued in a new thread`) while recording concrete wait stages, lock conflicts, retry counts, and error codes in structured diagnostics logs.

### Don't:

- **Don't** expose internal wait mechanics, thread-lock details, queue/CAS states, or technical error-code branches in user-facing UI copy.

- **Don't** use whole-window opacity to implement translucency.
- **Don't** hardcode user-visible English strings in Renderer/Main UI, call ambient `Intl` / `toLocale*` formatters in Renderer, or parse translated strings to derive badge colors or workflow state.
- **Don't** draw Project-to-Session connector lines or show branch/Changes/path/count metadata by default.
- **Don't** add a persistent `Sessions` label under an already expanded Project.
- **Don't** use decorative gradients, 3D illustration, giant typography, or 32px marketing-card radii in product UI.
- **Don't** let wallpaper reduce Diff, terminal, permission, or body-text contrast.
- **Don't** treat Agent color as the only provenance cue.
- **Don't** draw one-off inline SVG icons when Lucide provides the control or state symbol.
