/* oxlint-disable jsx-a11y/prefer-tag-over-role -- Native popovers contain the keyboard-operated ARIA menu pattern. */
import {
  ArrowRight,
  Check,
  ChevronDown,
  Copy,
  Folder,
  FolderOpen,
  GitBranch,
  GitCommitHorizontal,
  LoaderCircle,
  RefreshCw,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'

import type {
  ProjectContext,
  ProjectWorktreeOverview,
  SessionCreateWorktreeInput,
  SessionWorktreeSummary,
  WorktreeDeliveryStatus,
} from '@pact/contracts'

import {
  summarizeWorktreeDeliveryAction,
  type WorktreeDeliveryModalMode,
} from '../project-file/WorktreeDeliveryBar'

function focusMenu(menu: HTMLDivElement | null): void {
  if (!menu || menu.contains(document.activeElement)) return
  const item = menu.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')
  ;(item ?? menu).focus()
}

/** Disposable view of the selected Project; Utility owns directory and Git inspection. */
export function ProjectContextMenu({
  projectId,
  projectName,
  sessionId,
  worktree,
  canSwitchWorkspace = false,
  switchingWorkspace = false,
  onBindWorktree,
  onJumpToSession,
  worktreeDelivery,
  visible,
  refreshKey,
  onNotice,
  platform,
}: {
  projectId: string
  projectName?: string | undefined
  sessionId?: string | undefined
  worktree?: SessionWorktreeSummary | undefined
  canSwitchWorkspace?: boolean | undefined
  switchingWorkspace?: boolean | undefined
  onBindWorktree?: ((target: SessionCreateWorktreeInput) => Promise<void>) | undefined
  onJumpToSession?: ((sessionId: string) => void) | undefined
  worktreeDelivery?:
    | {
        status?: WorktreeDeliveryStatus | undefined
        onRefresh?: (() => Promise<unknown>) | undefined
        onOpenModal: (mode: WorktreeDeliveryModalMode) => void
        onArchiveAndClean: () => void
      }
    | undefined
  visible: boolean
  refreshKey: string
  onNotice: (message: string) => void
  platform?: string | undefined
}): React.JSX.Element {
  const [context, setContext] = useState<ProjectContext>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string>()
  const [open, setOpen] = useState<'folder' | 'branch'>()
  const [copied, setCopied] = useState<'folder' | 'branch'>()
  const [acting, setActing] = useState(false)
  const [worktreeOverview, setWorktreeOverview] = useState<ProjectWorktreeOverview>()
  const [loadingWorktrees, setLoadingWorktrees] = useState(false)
  const [newBaseRef, setNewBaseRef] = useState('')
  const [newBranchName, setNewBranchName] = useState('')
  const folderTrigger = useRef<HTMLButtonElement>(null)
  const branchTrigger = useRef<HTMLButtonElement>(null)
  const folderMenu = useRef<HTMLDivElement>(null)
  const branchMenu = useRef<HTMLDivElement>(null)
  const mounted = useRef(false)
  const reading = useRef(false)
  const refreshPending = useRef(false)
  const readGeneration = useRef(0)
  const isVisible = useRef(visible)
  const actionPending = useRef(false)
  const feedbackTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const folderId = `project-folder-${sessionId ?? projectId}`
  const branchId = `project-branch-${sessionId ?? projectId}`

  const refreshWorktrees = useCallback(async (): Promise<void> => {
    if (!canSwitchWorkspace || typeof window.pact?.listProjectWorktrees !== 'function') return
    setLoadingWorktrees(true)
    try {
      const result = await window.pact.listProjectWorktrees({ projectId })
      if (!mounted.current || !result.ok) return
      setWorktreeOverview(result.value)
      setNewBaseRef(
        (current) => current || result.value.currentBranch || result.value.branches[0] || '',
      )
    } catch {
      // Non-fatal: folder/branch actions remain usable.
    } finally {
      if (mounted.current) setLoadingWorktrees(false)
    }
  }, [canSwitchWorkspace, projectId])

  const refresh = useCallback(async (): Promise<void> => {
    const request = sessionId ? { projectId, sessionId } : { projectId }
    if (!mounted.current || !isVisible.current) return
    readGeneration.current += 1
    refreshPending.current = true
    if (reading.current) return
    reading.current = true
    setLoading(true)
    try {
      // Keep one active read and one latest refresh intention.
      while (refreshPending.current && mounted.current && isVisible.current) {
        refreshPending.current = false
        const generation = readGeneration.current
        try {
          // oxlint-disable-next-line no-await-in-loop -- Refresh latest facts after the sole active read settles.
          const result = await window.pact.readProjectContext(request)
          if (!mounted.current || !isVisible.current || generation !== readGeneration.current)
            continue
          if (result.ok) {
            setContext(result.value)
            setError(undefined)
          } else setError(result.error.message)
        } catch {
          if (mounted.current && isVisible.current && generation === readGeneration.current)
            setError('Couldn’t read project details. Try again.')
        }
      }
    } finally {
      reading.current = false
      if (mounted.current) setLoading(false)
    }
  }, [projectId, sessionId])

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      refreshPending.current = false
      readGeneration.current += 1
      clearTimeout(feedbackTimer.current)
    }
  }, [])
  useEffect(() => {
    isVisible.current = visible
    if (!visible || !refreshKey) {
      refreshPending.current = false
      readGeneration.current += 1
      folderMenu.current?.hidePopover()
      branchMenu.current?.hidePopover()
      return undefined
    }
    void Promise.resolve().then(refresh)
    const regainFocus = (): void => {
      if (!document.hidden) void refresh()
    }
    window.addEventListener('focus', regainFocus)
    document.addEventListener('visibilitychange', regainFocus)
    return () => {
      window.removeEventListener('focus', regainFocus)
      document.removeEventListener('visibilitychange', regainFocus)
    }
  }, [visible, refreshKey, refresh])

  const close = (kind: 'folder' | 'branch'): void => {
    const menu = kind === 'folder' ? folderMenu.current : branchMenu.current
    menu?.hidePopover()
    ;(kind === 'folder' ? folderTrigger : branchTrigger).current?.focus()
  }
  const copy = async (kind: 'folder' | 'branch'): Promise<void> => {
    const text =
      kind === 'folder'
        ? context?.directoryPath
        : context?.git.state === 'branch'
          ? context.git.name
          : undefined
    if (!text || actionPending.current || (kind === 'branch' && (loading || error))) return
    actionPending.current = true
    setActing(true)
    try {
      await navigator.clipboard.writeText(text)
      if (!mounted.current) return
      clearTimeout(feedbackTimer.current)
      setCopied(kind)
      feedbackTimer.current = setTimeout(() => setCopied(undefined), 1_600)
      close(kind)
    } catch {
      if (mounted.current) onNotice('Couldn’t copy to the clipboard. Try again.')
    } finally {
      actionPending.current = false
      if (mounted.current) setActing(false)
    }
  }
  const showFolder = async (): Promise<void> => {
    if (actionPending.current) return
    actionPending.current = true
    setActing(true)
    try {
      const result = await window.pact.openProjectDirectory(
        sessionId ? { projectId, sessionId } : { projectId },
      )
      if (!mounted.current) return
      if (result.ok) close('folder')
      else onNotice(result.error.message)
    } catch {
      if (mounted.current)
        onNotice('Couldn’t open the project folder. Try copying its path instead.')
    } finally {
      actionPending.current = false
      if (mounted.current) setActing(false)
    }
  }
  const menuKeyDown = (event: KeyboardEvent<HTMLDivElement>, kind: 'folder' | 'branch'): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      close(kind)
      return
    }
    if (event.key === 'Tab') {
      ;(kind === 'folder' ? folderMenu : branchMenu).current?.hidePopover()
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const items = [
      ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
        '[role="menuitem"]:not(:disabled)',
      ),
    ]
    if (!items.length) return
    event.preventDefault()
    const index = items.findIndex((item) => item === document.activeElement)
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
    items[next]?.focus()
  }
  const triggerKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    kind: 'folder' | 'branch',
  ): void => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const menu = (kind === 'folder' ? folderMenu : branchMenu).current
    menu?.showPopover()
    const items = menu?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')
    const item = event.key === 'ArrowUp' ? items?.[items.length - 1] : items?.[0]
    item?.focus()
  }
  const git = error ? { state: 'unavailable' as const } : context?.git
  const branchLabel =
    git?.state === 'branch'
      ? git.name
      : worktree?.branchName
        ? worktree.branchName
        : git?.state === 'detached'
          ? `Detached · ${git.commit}`
          : 'Branch unavailable'
  const BranchIcon =
    copied === 'branch' ? Check : git?.state === 'detached' ? GitCommitHorizontal : GitBranch
  const FolderIcon = copied === 'folder' ? Check : Folder
  const itemClass = 'pact-composer-menu-item'
  const showWorktreeSwitcher =
    canSwitchWorkspace &&
    Boolean(onBindWorktree) &&
    (worktreeOverview?.isGitRepo ?? (git !== undefined && git.state !== 'none'))
  const preservedWorktrees = (worktreeOverview?.worktrees ?? []).filter(
    (item) => item.status === 'preserved' && !item.activeSessionId,
  )
  const activeOtherWorktrees = (worktreeOverview?.worktrees ?? []).filter(
    (item) => Boolean(item.activeSessionId) && item.activeSessionId !== sessionId,
  )
  const branchOptions = worktreeOverview?.branches.length
    ? worktreeOverview.branches
    : worktreeOverview?.currentBranch
      ? [worktreeOverview.currentBranch]
      : []

  const applyWorkspaceSwitch = async (target: SessionCreateWorktreeInput): Promise<void> => {
    if (!onBindWorktree || switchingWorkspace) return
    folderMenu.current?.hidePopover()
    branchMenu.current?.hidePopover()
    await onBindWorktree(target)
    if (mounted.current) {
      setNewBranchName('')
      void refresh()
      void refreshWorktrees()
    }
  }

  if (switchingWorkspace) {
    return (
      <div className="pact-project-context ml-auto text-caption">
        <span
          className="inline-flex h-7 items-center gap-1.5 rounded-control bg-navigation-selected px-2.5 text-caption font-medium text-focus"
          aria-live="polite"
        >
          <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" strokeWidth={1.75} />
          <span>Creating worktree…</span>
        </span>
      </div>
    )
  }

  return (
    <div className="pact-project-context ml-auto text-caption">
      <output className="sr-only" aria-live="polite">
        {copied === 'folder'
          ? worktree
            ? 'Worktree path copied'
            : 'Project path copied'
          : copied === 'branch'
            ? 'Branch name copied'
            : ''}
      </output>
      {worktree ? (
        <button
          ref={folderTrigger}
          type="button"
          popoverTarget={folderId}
          className="pact-project-trigger pact-project-branch"
          style={{ anchorName: `--${folderId}` }}
          title={`Isolated worktree: ${branchLabel} · ${worktree.canonicalPath}`}
          aria-label={`Isolated worktree: ${branchLabel}`}
          aria-haspopup="menu"
          aria-expanded={open === 'folder'}
          aria-controls={folderId}
          onKeyDown={(event) => triggerKeyDown(event, 'folder')}
        >
          <GitBranch
            aria-hidden="true"
            className="size-3.5 shrink-0 text-focus"
            strokeWidth={1.9}
          />
          <span className="truncate font-mono">{branchLabel}</span>
          {!canSwitchWorkspace ? (
            <span className="shrink-0 text-[10px] text-tertiary">Worktree</span>
          ) : null}
          <ChevronDown aria-hidden="true" className="pact-project-chevron size-3 shrink-0" />
        </button>
      ) : (
        <>
          <button
            ref={folderTrigger}
            type="button"
            popoverTarget={folderId}
            className="pact-project-trigger pact-project-folder"
            style={{ anchorName: `--${folderId}` }}
            title={context?.directoryPath ?? error ?? 'Project folder'}
            aria-label={`Project folder: ${context?.folderName ?? 'Loading'}`}
            aria-haspopup="menu"
            aria-expanded={open === 'folder'}
            aria-controls={folderId}
            onKeyDown={(event) => triggerKeyDown(event, 'folder')}
          >
            {loading && !context ? (
              <LoaderCircle aria-hidden="true" className="size-3.5 shrink-0 animate-spin" />
            ) : (
              <FolderIcon
                key={copied ?? 'folder'}
                aria-hidden="true"
                className={`size-3.5 shrink-0 ${copied === 'folder' ? 'pact-project-copied' : ''}`}
                strokeWidth={1.75}
              />
            )}
            <span className="truncate">
              {context?.folderName ?? (error ? 'Project unavailable' : 'Project')}
            </span>
            <ChevronDown aria-hidden="true" className="pact-project-chevron size-3 shrink-0" />
          </button>
          {git && git.state !== 'none' ? (
            <>
              <span className="pact-project-divider" aria-hidden="true" />
              <button
                ref={branchTrigger}
                type="button"
                popoverTarget={showWorktreeSwitcher ? folderId : branchId}
                className="pact-project-trigger pact-project-branch"
                style={showWorktreeSwitcher ? undefined : { anchorName: `--${branchId}` }}
                title={branchLabel}
                aria-label={`Git branch: ${branchLabel}`}
                aria-haspopup="menu"
                aria-expanded={open === (showWorktreeSwitcher ? 'folder' : 'branch')}
                aria-controls={showWorktreeSwitcher ? folderId : branchId}
                onKeyDown={(event) =>
                  triggerKeyDown(event, showWorktreeSwitcher ? 'folder' : 'branch')
                }
              >
                <BranchIcon
                  key={copied ?? 'branch'}
                  aria-hidden="true"
                  className={`size-3.5 shrink-0 ${copied === 'branch' ? 'pact-project-copied' : ''}`}
                  strokeWidth={1.75}
                />
                <span className="truncate font-mono">{branchLabel}</span>
                <ChevronDown aria-hidden="true" className="pact-project-chevron size-3 shrink-0" />
              </button>
            </>
          ) : null}
        </>
      )}
      <div
        id={folderId}
        ref={folderMenu}
        popover="auto"
        role="menu"
        tabIndex={-1}
        aria-label={worktree ? 'Worktree actions' : 'Project folder actions'}
        className={`pact-project-popover pact-composer-popover ${showWorktreeSwitcher ? '!w-[332px]' : ''}`}
        style={{ positionAnchor: `--${folderId}` }}
        onKeyDown={(event) => {
          if (
            event.target instanceof HTMLInputElement ||
            event.target instanceof HTMLSelectElement
          ) {
            if (event.key === 'Escape') {
              event.preventDefault()
              close('folder')
            }
            return
          }
          menuKeyDown(event, 'folder')
        }}
        onToggle={(event) => {
          if (event.newState === 'open') focusMenu(folderMenu.current)
        }}
        onBeforeToggle={(event) => {
          if (event.newState === 'open') {
            setOpen('folder')
            void refresh()
            if (canSwitchWorkspace) void refreshWorktrees()
            if (worktree && !canSwitchWorkspace) void worktreeDelivery?.onRefresh?.()
          } else setOpen((current) => (current === 'folder' ? undefined : current))
        }}
      >
        {worktree && !canSwitchWorkspace ? (
          <>
            <div className="mx-1.5 mb-1.5 rounded-control bg-surface-muted px-2.5 py-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-caption font-medium text-primary">Isolated worktree</span>
                <span className="rounded-pill border border-border px-1.5 py-0.5 text-[10px] text-secondary">
                  Locked
                </span>
              </div>
              <p className="mt-1 truncate font-mono text-[11px] text-secondary">
                Branch: {branchLabel}
              </p>
              <p className="truncate font-mono text-[11px] text-tertiary">
                Base: {worktree.baseRef}
              </p>
            </div>
            {worktreeDelivery?.status && worktree.status === 'active'
              ? (() => {
                  const summary = summarizeWorktreeDeliveryAction(worktreeDelivery.status)
                  const disabled = summary.popoverAction === null
                  return (
                    <>
                      <button
                        type="button"
                        role="menuitem"
                        disabled={disabled}
                        data-worktree-popover-delivery={summary.kind}
                        onClick={() => {
                          folderMenu.current?.hidePopover()
                          if (summary.popoverAction === 'archive') {
                            worktreeDelivery.onArchiveAndClean()
                          } else if (summary.popoverAction) {
                            worktreeDelivery.onOpenModal(summary.popoverAction)
                          }
                        }}
                        className="mx-1.5 mb-1.5 flex w-[calc(100%-0.75rem)] cursor-pointer items-center justify-between gap-2 rounded-control bg-accent-soft px-2.5 py-1.5 text-left text-caption font-medium text-focus transition-opacity hover:opacity-90 disabled:cursor-default disabled:bg-surface-muted disabled:text-secondary disabled:opacity-70"
                      >
                        <span className="truncate">{summary.popoverLabel}</span>
                        {summary.popoverBadge ? (
                          <span className="shrink-0 text-[11px] opacity-85">
                            {summary.popoverBadge}
                          </span>
                        ) : null}
                      </button>
                      <div className="mb-1 border-t border-border" />
                    </>
                  )
                })()
              : null}
          </>
        ) : showWorktreeSwitcher ? (
          <div className="space-y-1.5 px-1.5 pb-1.5">
            <div className="flex items-center justify-between px-1.5 pt-1 text-[11px] text-tertiary">
              <span className="font-medium">Session workspace</span>
              <span className="font-mono text-[10px]">Editable until 1st message</span>
            </div>

            <button
              type="button"
              role="menuitem"
              className={`flex w-full items-center justify-between rounded-control px-2.5 py-1.5 text-left transition-colors ${
                !worktree
                  ? 'bg-navigation-selected text-primary'
                  : 'hover:bg-row-hover text-primary'
              }`}
              disabled={acting}
              onClick={() => {
                if (worktree) void applyWorkspaceSwitch({ mode: 'main' })
                else close('folder')
              }}
            >
              <span className="flex min-w-0 items-center gap-2">
                <Folder
                  aria-hidden="true"
                  className={`size-3.5 shrink-0 ${!worktree ? 'text-focus' : 'text-secondary'}`}
                  strokeWidth={1.75}
                />
                <span className="min-w-0">
                  <span className="block text-caption font-medium">Main directory</span>
                  <span className="block truncate font-mono text-[11px] text-secondary">
                    {projectName ??
                      (worktree ? 'Project root' : (context?.folderName ?? 'Project'))}
                    {worktreeOverview?.currentBranch ? ` · ${worktreeOverview.currentBranch}` : ''}
                  </span>
                </span>
              </span>
              {!worktree ? (
                <Check aria-hidden="true" className="size-3.5 shrink-0 text-focus" />
              ) : null}
            </button>

            <div className="space-y-2 rounded-control border border-border bg-surface-muted p-2">
              <div className="flex items-center gap-1.5 text-caption font-medium text-primary">
                <GitBranch aria-hidden="true" className="size-3.5 text-focus" strokeWidth={1.9} />
                <span>New isolated worktree</span>
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                <select
                  aria-label="Worktree base branch"
                  value={newBaseRef}
                  disabled={loadingWorktrees || branchOptions.length === 0}
                  onChange={(event) => setNewBaseRef(event.target.value)}
                  className="h-7 rounded-[6px] border border-border bg-surface-raised px-2 text-[11px] text-primary focus-visible:outline-2 focus-visible:outline-focus"
                >
                  {branchOptions.length === 0 ? (
                    <option value="">Base: HEAD</option>
                  ) : (
                    branchOptions.map((branch) => (
                      <option key={branch} value={branch}>
                        Base: {branch}
                      </option>
                    ))
                  )}
                </select>
                <input
                  type="text"
                  aria-label="New worktree branch name"
                  value={newBranchName}
                  onChange={(event) => setNewBranchName(event.target.value)}
                  placeholder="Branch (auto)"
                  className="h-7 rounded-[6px] border border-border bg-surface-raised px-2 font-mono text-[11px] text-primary placeholder:text-tertiary focus-visible:outline-2 focus-visible:outline-focus"
                />
              </div>
              <button
                type="button"
                onClick={() =>
                  void applyWorkspaceSwitch({
                    mode: 'new',
                    ...(newBaseRef.trim() ? { baseRef: newBaseRef.trim() } : {}),
                    ...(newBranchName.trim() ? { branchName: newBranchName.trim() } : {}),
                  })
                }
                className="h-7 w-full cursor-pointer rounded-[6px] bg-surface-inverse px-2.5 text-[11px] font-medium text-inverse transition-opacity hover:opacity-90"
              >
                Create &amp; switch worktree
              </button>
            </div>

            {preservedWorktrees.length > 0 || activeOtherWorktrees.length > 0 ? (
              <div className="space-y-1 border-t border-border pt-1.5">
                <p className="px-1.5 text-[10px] font-medium uppercase tracking-wider text-tertiary">
                  Existing worktrees
                </p>
                {preservedWorktrees.slice(0, 4).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="menuitem"
                    onClick={() =>
                      void applyWorkspaceSwitch({ mode: 'reuse', worktreeId: item.id })
                    }
                    className="flex w-full items-center justify-between gap-2 rounded-control px-2 py-1.5 text-left hover:bg-row-hover"
                  >
                    <span className="min-w-0">
                      <span className="block truncate font-mono text-caption font-medium text-primary">
                        {item.branchName}
                      </span>
                      <span className="block text-[11px] text-tertiary">Preserved · reuse</span>
                    </span>
                    <span className="shrink-0 text-[11px] font-medium text-focus">Use</span>
                  </button>
                ))}
                {activeOtherWorktrees.slice(0, 4).map((item) => (
                  <div
                    key={item.id}
                    className="flex items-center justify-between gap-2 rounded-control px-2 py-1.5 opacity-80"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-mono text-caption text-secondary">
                        {item.branchName}
                      </p>
                      <p className="truncate text-[11px] text-tertiary">
                        In use by “{item.activeSessionTitle ?? 'Active session'}”
                      </p>
                    </div>
                    {item.activeSessionId && onJumpToSession ? (
                      <button
                        type="button"
                        onClick={() => {
                          folderMenu.current?.hidePopover()
                          onJumpToSession(item.activeSessionId!)
                        }}
                        className="inline-flex shrink-0 items-center gap-0.5 rounded-[6px] border border-border px-1.5 py-0.5 text-[11px] font-medium text-primary hover:bg-surface-muted"
                      >
                        <span>Jump</span>
                        <ArrowRight aria-hidden="true" className="size-3" />
                      </button>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : null}
            <div className="border-t border-border" />
          </div>
        ) : (
          <p className="pact-composer-menu-heading">{context?.folderName ?? 'Project folder'}</p>
        )}
        <button
          type="button"
          role="menuitem"
          className={itemClass}
          disabled={!context || acting}
          onClick={() => void showFolder()}
        >
          <FolderOpen aria-hidden="true" className="size-4" strokeWidth={1.75} />
          <span className="font-medium">
            {worktree
              ? platform === 'darwin'
                ? 'Open worktree in Finder'
                : platform === 'win32'
                  ? 'Show worktree in Explorer'
                  : 'Open worktree folder'
              : platform === 'darwin'
                ? 'Open in Finder'
                : platform === 'win32'
                  ? 'Show in Explorer'
                  : 'Open folder'}
          </span>
          {acting ? (
            <LoaderCircle aria-hidden="true" className="ml-auto size-3.5 animate-spin" />
          ) : null}
        </button>
        <button
          type="button"
          role="menuitem"
          className={itemClass}
          disabled={!context || acting}
          onClick={() => void copy('folder')}
        >
          <Copy aria-hidden="true" className="size-4" strokeWidth={1.75} />
          <span className="font-medium">{worktree ? 'Copy worktree path' : 'Copy path'}</span>
        </button>
        {worktree && !canSwitchWorkspace ? (
          <button
            type="button"
            role="menuitem"
            className={itemClass}
            disabled={loading || acting}
            onClick={() => void copy('branch')}
          >
            <GitBranch aria-hidden="true" className="size-4" strokeWidth={1.75} />
            <span className="font-medium">Copy branch name</span>
          </button>
        ) : null}
        {error ? (
          <button
            type="button"
            role="menuitem"
            className={itemClass}
            disabled={loading}
            onClick={() => void refresh()}
          >
            <RefreshCw aria-hidden="true" className="size-4" strokeWidth={1.75} />
            <span className="font-medium">Retry</span>
          </button>
        ) : null}
        {context || error ? (
          <div className="pact-composer-menu-detail">
            {context ? (
              <p className="line-clamp-2 break-all font-mono" title={context.directoryPath}>
                {context.directoryPath}
              </p>
            ) : null}
            {error ? <p role="status">{error}</p> : null}
          </div>
        ) : null}
      </div>
      <div
        id={branchId}
        ref={branchMenu}
        popover="auto"
        role="menu"
        tabIndex={-1}
        aria-label="Git branch actions"
        className="pact-project-popover pact-composer-popover"
        style={{ positionAnchor: `--${branchId}` }}
        onKeyDown={(event) => menuKeyDown(event, 'branch')}
        onToggle={(event) => {
          if (event.newState === 'open') focusMenu(branchMenu.current)
        }}
        onBeforeToggle={(event) => {
          if (event.newState === 'open') {
            setOpen('branch')
            void refresh()
          } else setOpen((current) => (current === 'branch' ? undefined : current))
        }}
      >
        <p className="pact-composer-menu-heading">
          {git?.state === 'detached' ? 'Detached HEAD' : 'Current branch'}
        </p>
        {git?.state === 'branch' ? (
          <button
            type="button"
            role="menuitem"
            className={itemClass}
            disabled={loading || acting}
            onClick={() => void copy('branch')}
          >
            <Copy aria-hidden="true" className="size-4" strokeWidth={1.75} />
            <span className="font-medium">Copy branch name</span>
            {loading ? (
              <LoaderCircle aria-hidden="true" className="ml-auto size-3.5 animate-spin" />
            ) : null}
          </button>
        ) : git?.state === 'detached' ? (
          <p className="px-3 py-2 leading-relaxed text-secondary">No branch is checked out.</p>
        ) : (
          <button
            type="button"
            role="menuitem"
            className={itemClass}
            disabled={loading}
            onClick={() => void refresh()}
          >
            <RefreshCw aria-hidden="true" className="size-4" strokeWidth={1.75} />
            <span className="font-medium">{loading ? 'Refreshing…' : 'Retry'}</span>
          </button>
        )}
        <p className="pact-composer-menu-detail font-mono">
          {git?.state === 'branch'
            ? git.name
            : git?.state === 'detached'
              ? git.commit
              : 'Branch unavailable'}
        </p>
      </div>
    </div>
  )
}
