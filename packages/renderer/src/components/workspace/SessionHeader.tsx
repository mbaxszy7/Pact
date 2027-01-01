import {
  BookOpen,
  Check,
  Code2,
  FileDiff,
  FileText,
  FolderClosed,
  GitBranch,
  MessagesSquare,
  Monitor,
  Pencil,
  SlidersHorizontal,
  SquareTerminal,
  X,
} from 'lucide-react'
import { useId, useRef, useState } from 'react'

import type {
  CollaborationSession,
  CollaborationTask,
  ProjectScript,
  RemoteActiveHostContext,
  SessionActivity,
} from '@pact/contracts'
import type { I18nRuntime } from '@pact/i18n'

import {
  appendShortcutToTooltip,
  useShortcutLabel,
} from '../../app/keybindings/KeybindingsProvider'
import { resolveDisplayTitle, useI18n } from '../../i18n/LocaleProvider'
import { useCodeReviewEntry } from '../code-review/CodeReviewEntryContext'
import { hidePopoverSafely } from '../conversation/conversation-view-helpers'
import { ProjectScriptsMenuPopover } from '../terminal/ProjectScriptsControl'

interface SessionHeaderProps {
  session: CollaborationSession
  collaborationTask?: CollaborationTask | null | undefined
  projectName?: string | undefined
  remoteHost?: RemoteActiveHostContext | undefined
  saving: boolean
  onSave: (title: string) => Promise<boolean>
  onOpenSettings: (() => void) | undefined
  settingsButtonRef?: React.RefObject<HTMLButtonElement | null> | undefined
  settingsOpen?: boolean | undefined
  planAvailable?: boolean | undefined
  planOpen?: boolean | undefined
  planVersion?: number | undefined
  onTogglePlan?: (() => void) | undefined
  planButtonRef?: React.RefObject<HTMLButtonElement | null> | undefined
  changesAvailable?: boolean | undefined
  changesOpen?: boolean | undefined
  onToggleChanges?: (() => void) | undefined
  fileAvailable?: boolean | undefined
  fileOpen?: boolean | undefined
  fileLabel?: string | undefined
  onToggleFile?: (() => void) | undefined
  sideChatsOpen?: boolean | undefined
  sideChatActiveCount?: number | undefined
  sideChatAttentionCount?: number | undefined
  sideChatUnreadCount?: number | undefined
  onOpenSideChats?: (() => void) | undefined
  sideChatsButtonRef?: React.RefObject<HTMLButtonElement | null> | undefined
  terminalOpen?: boolean | undefined
  terminalCount?: number | undefined
  onToggleTerminal?: (() => void) | undefined
  terminalButtonRef?: React.RefObject<HTMLButtonElement | null> | undefined
  projectScripts?: readonly ProjectScript[] | undefined
  primaryScript?: ProjectScript | undefined
  runningScriptId?: string | undefined
  nativePresentationSuspended?: boolean | undefined
  onRunProjectScript?: ((script: ProjectScript) => void) | undefined
  onOpenManageScripts?: (() => void) | undefined
}

type StatusTone = 'ready' | 'warning' | 'danger' | 'info'

interface QuietStatusPill {
  label: string
  tone: StatusTone
}

const STATUS_DOT_CLASS: Record<StatusTone, string> = {
  ready: 'bg-status-ready',
  warning: 'bg-status-warning',
  danger: 'bg-status-danger',
  info: 'bg-status-info',
}

function deriveQuietStatus(
  activity: SessionActivity,
  t: I18nRuntime['t'],
  collaborationTask?: CollaborationTask | null,
): QuietStatusPill | null {
  switch (activity.state) {
    case 'agent_working':
      return { label: t('session_header.status.working'), tone: 'ready' }
    case 'recovering':
      return { label: t('session_header.status.recovering'), tone: 'warning' }
    case 'waiting_for_user':
      return { label: t('session_header.status.waiting'), tone: 'info' }
    case 'error':
      return { label: t('session_header.status.needs_attention'), tone: 'danger' }
    case 'interrupted':
      return { label: t('session_header.status.interrupted'), tone: 'warning' }
    case 'paused':
      return { label: t('session_header.status.paused'), tone: 'warning' }
    case 'idle':
    case 'completed':
      break
  }

  if (!collaborationTask || collaborationTask.ending) return null
  if (collaborationTask.unreviewedCodeActor) {
    return { label: t('session_header.status.changes_unreviewed'), tone: 'info' }
  }
  if (collaborationTask.unreviewedPlanActor && collaborationTask.planVersion > 0) {
    return {
      label: t('session_header.status.plan_unreviewed', {
        version: collaborationTask.planVersion,
      }),
      tone: 'info',
    }
  }
  if (
    collaborationTask.planReference &&
    collaborationTask.planVersion > 0 &&
    collaborationTask.status === 'ready'
  ) {
    return {
      label: t('session_header.status.plan_ready', {
        version: collaborationTask.planVersion,
      }),
      tone: 'ready',
    }
  }
  return null
}

function headerButtonClass(active: boolean): string {
  return `pact-pressable relative inline-flex h-8 shrink-0 items-center justify-center rounded-xl border text-caption font-medium transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus ${
    active
      ? 'border-border bg-surface text-primary shadow-sheet'
      : 'border-transparent text-secondary hover:bg-row-hover hover:text-primary'
  }`
}

export function SessionHeader({
  session,
  collaborationTask,
  projectName,
  remoteHost,
  saving,
  onSave,
  onOpenSettings,
  settingsButtonRef,
  settingsOpen = false,
  planAvailable = false,
  planOpen = false,
  planVersion,
  onTogglePlan,
  planButtonRef,
  changesAvailable = false,
  changesOpen = false,
  onToggleChanges,
  fileAvailable = false,
  fileOpen = false,
  fileLabel,
  onToggleFile,
  sideChatsOpen = false,
  sideChatActiveCount = 0,
  sideChatAttentionCount = 0,
  sideChatUnreadCount = 0,
  onOpenSideChats,
  sideChatsButtonRef,
  terminalOpen = false,
  terminalCount = 0,
  onToggleTerminal,
  terminalButtonRef,
  projectScripts,
  primaryScript,
  runningScriptId,
  nativePresentationSuspended = false,
  onRunProjectScript,
  onOpenManageScripts,
}: SessionHeaderProps): React.JSX.Element {
  const { t } = useI18n()
  const codeReviewEntry = useCodeReviewEntry()
  const showCodeLensEntry =
    codeReviewEntry.canOpenCodeReview && codeReviewEntry.sessionId === session.id
  const quickMenuRef = useRef<HTMLDivElement>(null)
  const rawQuickMenuId = useId()
  const quickMenuId = `header-terminal-scripts-${rawQuickMenuId.replace(/[^a-zA-Z0-9_-]/gu, '')}`
  const hasQuickScriptsMenu = Boolean(
    projectScripts && projectScripts.length > 0 && primaryScript && onRunProjectScript,
  )
  const showSideChats = !session.parentSessionId && Boolean(onOpenSideChats)
  const statusPill = deriveQuietStatus(session.activity, t, collaborationTask)
  const planTitle = planVersion
    ? t('session_header.plan_version', { version: planVersion })
    : t('session_header.plan')
  const resolvedFileLabel = fileLabel ?? t('workspace.shell.tab_file')
  const hasSideChatCount = sideChatAttentionCount > 0 || sideChatActiveCount > 0
  const planShortcutLabel = useShortcutLabel('inspector.plan')
  const codeLensShortcutLabel = useShortcutLabel('codeLens.toggle')
  const changesShortcutLabel = useShortcutLabel('inspector.changes')
  const fileShortcutLabel = useShortcutLabel('inspector.file')
  const sideChatsShortcutLabel = useShortcutLabel('inspector.sideChats')
  const terminalShortcutLabel = useShortcutLabel('terminal.toggle')
  const sessionSettingsShortcutLabel = useShortcutLabel('inspector.sessionSettings')
  const terminalBaseTooltip = appendShortcutToTooltip(
    t('workspace.shell.terminal'),
    terminalShortcutLabel,
  )

  const isRemote = remoteHost?.kind === 'remote'
  const remoteOnline = isRemote && remoteHost.connectionState === 'connected'
  const remoteReconnecting =
    isRemote &&
    (remoteHost.connectionState === 'reconnecting' || remoteHost.connectionState === 'connecting')
  const remoteCrumbLabel = isRemote
    ? [remoteHost.hostName, projectName].filter(Boolean).join(' / ')
    : projectName
  const remoteIconTooltip = isRemote
    ? `${remoteHost.hostName ?? ''} · ${
        remoteOnline
          ? t('remote_control.sidebar.status_online')
          : remoteReconnecting
            ? t('remote_control.sidebar.status_reconnecting')
            : t('remote_control.sidebar.status_disconnected')
      }`
    : projectName
      ? t('session_header.project_tooltip', { name: projectName })
      : undefined

  return (
    <div className="flex h-full min-w-0 items-center justify-between gap-group max-[699px]:gap-2">
      <div className="flex min-w-0 flex-1 items-center gap-2 max-[699px]:gap-1.5 max-[699px]:overflow-hidden">
        <span
          className={`grid size-7 shrink-0 place-items-center max-[699px]:hidden ${
            isRemote
              ? remoteReconnecting
                ? 'text-focus'
                : remoteOnline
                  ? 'text-secondary'
                  : 'text-tertiary opacity-65'
              : 'text-secondary'
          }`}
          title={remoteIconTooltip}
          data-testid={isRemote ? 'remote-session-host-icon' : undefined}
        >
          {isRemote ? (
            <Monitor
              aria-hidden="true"
              className={`size-4 ${remoteReconnecting ? 'pact-globe-breathe' : ''}`}
              strokeWidth={1.75}
            />
          ) : (
            <FolderClosed aria-hidden="true" className="size-4" strokeWidth={1.75} />
          )}
        </span>
        <div className="min-[700px]:contents max-[699px]:flex max-[699px]:min-w-0 max-[699px]:flex-1 max-[699px]:flex-col max-[699px]:items-start max-[699px]:justify-center max-[699px]:gap-0.5 max-[699px]:overflow-hidden">
          {remoteCrumbLabel ? (
            <>
              <span
                className="max-w-52 shrink-0 truncate text-ui text-secondary max-[699px]:order-2 max-[699px]:inline-flex max-[699px]:max-w-full max-[699px]:items-center max-[699px]:gap-1.5 max-[699px]:text-[11px] max-[699px]:leading-tight max-[699px]:text-tertiary"
                title={isRemote ? (remoteIconTooltip ?? remoteCrumbLabel) : remoteCrumbLabel}
              >
                {isRemote ? (
                  <>
                    <span
                      aria-hidden="true"
                      className={`hidden size-1.5 shrink-0 rounded-full forced-colors:border forced-colors:border-[CanvasText] max-[699px]:inline-block ${
                        remoteReconnecting
                          ? 'pact-globe-breathe bg-focus'
                          : remoteOnline
                            ? 'bg-status-ready'
                            : 'bg-tertiary/60'
                      }`}
                    />
                    <span className="sr-only min-[700px]:hidden">
                      {remoteOnline
                        ? t('remote_control.sidebar.status_online')
                        : remoteReconnecting
                          ? t('remote_control.sidebar.status_reconnecting')
                          : t('remote_control.sidebar.status_disconnected')}
                    </span>
                  </>
                ) : null}
                <span className="min-w-0 truncate">{remoteCrumbLabel}</span>
              </span>
              <span
                aria-hidden="true"
                className="shrink-0 text-ui text-tertiary select-none max-[699px]:hidden"
              >
                /
              </span>
            </>
          ) : null}
          <div className="min-[700px]:contents max-[699px]:order-1 max-[699px]:flex max-[699px]:min-w-0 max-[699px]:max-w-full max-[699px]:items-center">
            {session.status === 'archived' ? (
              <span className="truncate font-medium text-primary max-[699px]:leading-tight">
                {resolveDisplayTitle(session.title, session.titlePlaceholderKind, t)}
              </span>
            ) : (
              <EditableSessionTitle session={session} saving={saving} onSave={onSave} />
            )}
          </div>
        </div>
        {session.worktree && session.status !== 'archived' ? (
          isRemote ? (
            <span
              data-session-worktree-pill={session.worktree.status}
              title={t('session_header.worktree_tooltip', {
                branch: session.worktree.branchName,
                baseRef: session.worktree.baseRef,
                path: session.worktree.canonicalPath,
              })}
              className={`hidden max-w-44 shrink-0 items-center gap-1 rounded-pill border px-2 py-0.5 font-mono text-caption sm:inline-flex ${
                session.worktree.status === 'missing'
                  ? 'border-status-warning/40 bg-status-warning-muted text-status-warning-foreground'
                  : 'border-border bg-surface-muted text-secondary'
              }`}
            >
              <GitBranch
                aria-hidden="true"
                className={`size-3 shrink-0 ${session.worktree.status === 'missing' ? '' : 'text-focus'}`}
                strokeWidth={1.9}
              />
              <span className="truncate">{session.worktree.branchName}</span>
            </span>
          ) : (
            <button
              type="button"
              data-session-worktree-pill={session.worktree.status}
              title={t('session_header.worktree_tooltip', {
                branch: session.worktree.branchName,
                baseRef: session.worktree.baseRef,
                path: session.worktree.canonicalPath,
              })}
              onClick={() => {
                void window.pact.openProjectDirectory({
                  projectId: session.projectId,
                  sessionId: session.id,
                })
              }}
              className={`hidden max-w-44 shrink-0 cursor-pointer items-center gap-1 rounded-pill border px-2 py-0.5 font-mono text-caption transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus sm:inline-flex ${
                session.worktree.status === 'missing'
                  ? 'border-status-warning/40 bg-status-warning-muted text-status-warning-foreground'
                  : 'border-border bg-surface-muted text-secondary'
              }`}
            >
              <GitBranch
                aria-hidden="true"
                className={`size-3 shrink-0 ${session.worktree.status === 'missing' ? '' : 'text-focus'}`}
                strokeWidth={1.9}
              />
              <span className="truncate">{session.worktree.branchName}</span>
            </button>
          )
        ) : null}
        {statusPill ? (
          <span
            data-session-status-pill={statusPill.tone}
            className="hidden shrink-0 items-center gap-1.5 rounded-pill border border-border bg-surface-muted px-2.5 py-0.5 text-caption font-medium text-secondary sm:inline-flex"
          >
            <span
              aria-hidden="true"
              className={`size-1.5 shrink-0 rounded-pill ${STATUS_DOT_CLASS[statusPill.tone]}`}
            />
            <span>{statusPill.label}</span>
          </span>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1 max-[699px]:gap-0.5">
        {planAvailable && onTogglePlan ? (
          <button
            ref={planButtonRef}
            className={`${headerButtonClass(planOpen)} w-8`}
            type="button"
            aria-label={t('session_header.plan')}
            aria-expanded={planOpen}
            title={appendShortcutToTooltip(planTitle, planShortcutLabel)}
            onClick={onTogglePlan}
          >
            <BookOpen aria-hidden="true" className="size-4" strokeWidth={1.75} />
          </button>
        ) : null}
        {showCodeLensEntry ? (
          <button
            className={`${headerButtonClass(false)} w-8`}
            type="button"
            data-pact-session-header-code-lens
            aria-label={t('code_review.entry.code_lens')}
            title={
              codeLensShortcutLabel
                ? t('code_review.entry.code_lens_shortcut', {
                    shortcut: codeLensShortcutLabel,
                  })
                : t('code_review.entry.code_lens')
            }
            onClick={() => codeReviewEntry.openCodeReview()}
          >
            <Code2 aria-hidden="true" className="size-4" strokeWidth={1.75} />
          </button>
        ) : null}
        {changesAvailable && onToggleChanges ? (
          <button
            className={`${headerButtonClass(changesOpen)} w-8`}
            type="button"
            aria-label={t('session_header.changes')}
            aria-expanded={changesOpen}
            title={appendShortcutToTooltip(t('session_header.changes'), changesShortcutLabel)}
            onClick={onToggleChanges}
          >
            <FileDiff aria-hidden="true" className="size-4" strokeWidth={1.75} />
          </button>
        ) : null}
        {fileAvailable && onToggleFile ? (
          <button
            className={`${headerButtonClass(fileOpen)} w-8`}
            type="button"
            aria-label={resolvedFileLabel}
            aria-expanded={fileOpen}
            title={appendShortcutToTooltip(resolvedFileLabel, fileShortcutLabel)}
            onClick={onToggleFile}
          >
            <FileText aria-hidden="true" className="size-4" strokeWidth={1.75} />
          </button>
        ) : null}
        {showSideChats ? (
          <button
            ref={sideChatsButtonRef}
            className={`${headerButtonClass(sideChatsOpen)} ${hasSideChatCount ? 'gap-1.5 px-2' : 'w-8'}`}
            type="button"
            aria-label={t('session_header.side_chats')}
            aria-expanded={sideChatsOpen}
            title={appendShortcutToTooltip(t('session_header.side_chats'), sideChatsShortcutLabel)}
            onClick={onOpenSideChats}
          >
            <MessagesSquare aria-hidden="true" className="size-4 shrink-0" strokeWidth={1.75} />
            {sideChatAttentionCount > 0 ? (
              <span
                key="attention"
                className="pact-reminder-icon-pop inline-flex items-center gap-1 rounded-pill bg-status-warning-muted px-1.5 py-0.5 text-caption font-medium leading-none text-status-warning-foreground"
                aria-label={t('session_header.side_chats_attention', {
                  count: sideChatAttentionCount,
                })}
              >
                <span aria-hidden="true" className="size-1.5 rounded-pill bg-status-warning" />
                {sideChatAttentionCount}
              </span>
            ) : sideChatActiveCount > 0 ? (
              <span
                key="active"
                className="pact-reminder-icon-pop inline-flex items-center gap-1 rounded-pill bg-status-info-muted px-1.5 py-0.5 text-caption font-medium leading-none text-status-info-foreground"
                aria-label={t('session_header.side_chats_active', {
                  count: sideChatActiveCount,
                })}
              >
                <span aria-hidden="true" className="size-1.5 rounded-pill bg-status-info" />
                {sideChatActiveCount}
              </span>
            ) : sideChatUnreadCount > 0 ? (
              <span
                key="unread"
                className="pact-reminder-icon-pop absolute top-1.5 right-1.5 size-1.5 shrink-0 rounded-pill bg-focus"
                aria-label={t('session_header.side_chats_unread', {
                  count: sideChatUnreadCount,
                })}
                title={t('session_header.side_chats_unread', {
                  count: sideChatUnreadCount,
                })}
              />
            ) : null}
          </button>
        ) : null}
        {onToggleTerminal ? (
          <>
            <button
              ref={terminalButtonRef}
              className={`${headerButtonClass(terminalOpen)} ${terminalCount > 0 ? 'gap-1.5 px-2' : 'w-8'}`}
              style={hasQuickScriptsMenu ? { anchorName: `--${quickMenuId}` } : undefined}
              type="button"
              aria-label={t('workspace.shell.terminal')}
              aria-expanded={terminalOpen}
              title={
                hasQuickScriptsMenu && primaryScript
                  ? `${terminalBaseTooltip} · ${t('scripts.header_menu_hint', { name: primaryScript.name })}`
                  : terminalBaseTooltip
              }
              onClick={onToggleTerminal}
              onContextMenu={
                hasQuickScriptsMenu
                  ? (event) => {
                      event.preventDefault()
                      const menu = quickMenuRef.current
                      if (!menu) return
                      if (menu.matches(':popover-open')) {
                        hidePopoverSafely(menu)
                      } else if (typeof menu.showPopover === 'function') {
                        try {
                          menu.showPopover()
                        } catch {
                          // Ignore in test environments without Popover API support.
                        }
                      }
                    }
                  : undefined
              }
            >
              <SquareTerminal aria-hidden="true" className="size-4 shrink-0" strokeWidth={1.75} />
              {terminalCount > 0 ? (
                <span className="text-caption font-medium text-secondary">{terminalCount}</span>
              ) : null}
            </button>
            {hasQuickScriptsMenu && projectScripts && onRunProjectScript ? (
              <ProjectScriptsMenuPopover
                menuId={quickMenuId}
                menuRef={quickMenuRef}
                scripts={projectScripts}
                primaryScriptId={primaryScript?.id}
                runningScriptId={runningScriptId}
                suspended={nativePresentationSuspended}
                placement="below"
                onRunScript={onRunProjectScript}
                onOpenManage={onOpenManageScripts}
                restoreFocusTarget={() => terminalButtonRef?.current ?? null}
              />
            ) : null}
          </>
        ) : null}
        {onOpenSettings ? (
          <button
            ref={settingsButtonRef}
            className={`${headerButtonClass(settingsOpen)} w-8`}
            type="button"
            aria-label={t('session_settings.panel_title')}
            aria-expanded={settingsOpen}
            title={appendShortcutToTooltip(
              t('session_settings.panel_title'),
              sessionSettingsShortcutLabel,
            )}
            onClick={onOpenSettings}
          >
            <SlidersHorizontal aria-hidden="true" className="size-4" strokeWidth={1.75} />
          </button>
        ) : null}
      </div>
    </div>
  )
}

function EditableSessionTitle({
  session,
  saving,
  onSave,
}: Pick<SessionHeaderProps, 'session' | 'saving' | 'onSave'>): React.JSX.Element {
  const { t } = useI18n()
  const renameShortcutLabel = useShortcutLabel('session.rename')
  const displayTitle = resolveDisplayTitle(session.title, session.titlePlaceholderKind, t)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(displayTitle)
  const [error, setError] = useState<string | undefined>()
  const editorRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  const beginEditing = (): void => {
    setDraft(displayTitle)
    setError(undefined)
    setEditing(true)
    window.requestAnimationFrame(() => inputRef.current?.select())
  }
  const cancel = (): void => {
    if (saving) return
    setDraft(displayTitle)
    setError(undefined)
    setEditing(false)
  }
  const save = async (): Promise<void> => {
    if (saving) return
    const title = draft.trim()
    if (!title) {
      setError(t('session_header.title_empty'))
      inputRef.current?.focus()
      return
    }
    if (title === displayTitle || title === session.title) {
      setEditing(false)
      return
    }
    if (await onSave(title)) setEditing(false)
    else setError(t('session_header.title_save_failed'))
  }

  if (!editing) {
    return (
      <div
        data-titlebar-interactive
        className="group/title flex min-w-0 max-w-full items-center gap-1.5"
      >
        <h1
          className="truncate text-ui font-medium text-primary max-[699px]:leading-tight"
          title={displayTitle}
        >
          {displayTitle}
        </h1>
        <button
          data-pact-session-rename-trigger
          className="grid size-7 shrink-0 place-items-center rounded-lg text-tertiary opacity-0 transition-opacity duration-150 hover:bg-row-hover hover:text-primary focus-visible:opacity-100 group-hover/title:opacity-100 group-focus-within/title:opacity-100 max-[699px]:hidden"
          type="button"
          aria-label={t('session_header.rename')}
          title={appendShortcutToTooltip(t('session_header.rename'), renameShortcutLabel)}
          onClick={beginEditing}
        >
          <Pencil aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
        </button>
      </div>
    )
  }

  return (
    <div
      ref={editorRef}
      data-titlebar-interactive
      className="relative min-w-0 flex-1"
      onBlur={(event) => {
        if (editorRef.current?.contains(event.relatedTarget)) return
        void save()
      }}
    >
      <div className="flex min-w-0 items-center gap-1">
        <input
          ref={inputRef}
          className="h-8 min-w-0 flex-1 rounded-control border border-focus bg-surface-raised px-2.5 text-ui font-medium text-primary outline-none ring-2 ring-focus/20"
          aria-label={t('session_header.title_aria')}
          maxLength={120}
          value={draft}
          disabled={saving}
          onChange={(event) => {
            setDraft(event.target.value)
            setError(undefined)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              void save()
            } else if (event.key === 'Escape') {
              event.preventDefault()
              cancel()
            }
          }}
        />
        <button
          className="grid size-8 shrink-0 place-items-center rounded-control text-secondary hover:bg-surface-muted hover:text-primary disabled:cursor-wait disabled:opacity-50"
          type="button"
          aria-label={t('session_header.save_title_aria')}
          disabled={saving}
          onClick={() => void save()}
        >
          {saving ? (
            <span className="primary-action-spinner" aria-hidden="true" />
          ) : (
            <Check aria-hidden="true" className="size-4" strokeWidth={1.8} />
          )}
        </button>
        <button
          className="grid size-8 shrink-0 place-items-center rounded-control text-secondary hover:bg-surface-muted hover:text-primary disabled:opacity-50"
          type="button"
          aria-label={t('session_header.cancel_rename_aria')}
          disabled={saving}
          onClick={cancel}
        >
          <X aria-hidden="true" className="size-4" strokeWidth={1.8} />
        </button>
      </div>
      {error ? (
        <p
          className="absolute left-0 top-[calc(100%+0.375rem)] z-20 rounded-control border border-border bg-menu-surface px-2.5 py-1.5 text-caption text-danger shadow-popover"
          role="alert"
        >
          {error}
        </p>
      ) : null}
    </div>
  )
}

export function ProjectTitlebarHeader({
  projectName,
  showTerminal,
  terminalOpen,
  terminalCount,
  terminalButtonRef,
  onToggleTerminal,
}: {
  projectName: string
  showTerminal: boolean
  terminalOpen: boolean
  terminalCount: number
  terminalButtonRef?: React.RefObject<HTMLButtonElement | null> | undefined
  onToggleTerminal: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const terminalShortcutLabel = useShortcutLabel('terminal.toggle')
  return (
    <div className="flex h-full min-w-0 items-center justify-between gap-group">
      <div className="flex min-w-0 items-center gap-2">
        <span className="grid size-7 shrink-0 place-items-center text-secondary">
          <FolderClosed aria-hidden="true" className="size-4" strokeWidth={1.75} />
        </span>
        <span className="truncate text-body font-medium text-primary" title={projectName}>
          {projectName}
        </span>
      </div>
      {showTerminal ? (
        <button
          ref={terminalButtonRef}
          type="button"
          aria-label={t('workspace.shell.terminal')}
          aria-expanded={terminalOpen}
          title={appendShortcutToTooltip(t('workspace.shell.terminal'), terminalShortcutLabel)}
          onClick={onToggleTerminal}
          data-titlebar-interactive
          className={`pact-pressable relative inline-flex h-8 shrink-0 items-center justify-center rounded-xl border text-caption font-medium transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus ${
            terminalOpen
              ? 'border-border bg-surface text-primary shadow-sheet'
              : 'border-transparent text-secondary hover:bg-row-hover hover:text-primary'
          } ${terminalCount > 0 ? 'gap-1.5 px-2' : 'w-8'}`}
        >
          <SquareTerminal aria-hidden="true" className="size-4 shrink-0" strokeWidth={1.75} />
          {terminalCount > 0 ? (
            <span className="text-caption font-medium text-secondary">{terminalCount}</span>
          ) : null}
        </button>
      ) : null}
    </div>
  )
}
