/* oxlint-disable jsx-a11y/prefer-tag-over-role -- Native popovers contain the keyboard-operated ARIA menu pattern. */
import {
  ArrowRight,
  Check,
  ChevronDown,
  Code2,
  Copy,
  Folder,
  FolderOpen,
  GitBranch,
  GitCommitHorizontal,
  Info,
  LoaderCircle,
  RefreshCw,
} from 'lucide-react'
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react'

import type {
  ProjectContext,
  ProjectWorktreeOverview,
  SessionBindWorktreeTarget,
  SessionWorktreeExitInspection,
  SessionWorktreeMainInspection,
  SessionWorktreeSummary,
  WorktreeDeliveryStatus,
} from '@pact/contracts'

import { useIsRemoteHost, useWorkspaceHostKey } from '../../app/remote-host-scope'
import { useI18n } from '../../i18n/LocaleProvider'
import { formatLocalizedError, isRemoteConnectionFailure } from '../../rpc-result'
import { useInstalledEditors } from '../project-file/OpenInSplitButton'
import {
  summarizeWorktreeDeliveryAction,
  type WorktreeDeliveryModalMode,
} from '../project-file/WorktreeDeliveryBar'
import { SettingsSelect } from '../settings/session/SettingsSelect'
import { ScrollArea } from '../ui/ScrollArea'
import { WorktreeExitConfirmModal } from './WorktreeExitConfirmModal'
import { WorktreePromoteDirtyModal } from './WorktreePromoteDirtyModal'

function focusMenu(menu: HTMLDivElement | null): void {
  if (!menu || menu.contains(document.activeElement)) return
  const item = menu.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')
  ;(item ?? menu).focus()
}

function WorktreeBlockedInfoHint({
  blockedKind,
  reason,
}: {
  readonly blockedKind: 'blocked_active_work' | 'blocked_collaboration_task'
  readonly reason: string
}): React.JSX.Element {
  const tooltipId = useId()
  const [dismissed, setDismissed] = useState(false)
  return (
    <span
      data-pact-worktree-transition-blocked={blockedKind}
      className="group/wt-blocked relative inline-flex shrink-0 items-center"
      onMouseEnter={() => setDismissed(false)}
    >
      <button
        type="button"
        aria-label={reason}
        aria-describedby={!dismissed ? tooltipId : undefined}
        onFocus={() => setDismissed(false)}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !dismissed) {
            event.preventDefault()
            setDismissed(true)
            event.stopPropagation()
          }
        }}
        className="inline-flex size-5 cursor-help items-center justify-center rounded-full text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
      >
        <Info aria-hidden="true" className="size-3.5" strokeWidth={1.85} />
      </button>
      {!dismissed ? (
        <span
          id={tooltipId}
          role="tooltip"
          className="pointer-events-none invisible absolute top-full right-0 z-30 w-56 max-w-[calc(100vw-5rem)] pt-1.5 opacity-0 transition-opacity duration-150 group-hover/wt-blocked:visible group-hover/wt-blocked:opacity-100 group-focus-within/wt-blocked:visible group-focus-within/wt-blocked:opacity-100 motion-reduce:transition-none"
        >
          <span className="block rounded-lg border border-border bg-surface-raised px-3 py-2 text-left text-caption font-normal leading-relaxed text-primary shadow-popover">
            {reason}
          </span>
        </span>
      ) : null}
    </span>
  )
}

/** Disposable view of the selected Project; Utility owns directory and Git inspection. */
export function ProjectContextMenu({
  projectId,
  projectName,
  sessionId,
  worktree,
  workspaceGeneration = 0,
  canSwitchWorkspace = false,
  workspaceSwitchBlockedByActiveWork = false,
  isEmptySession = true,
  switchingWorkspace = false,
  onBindWorktree,
  onJumpToSession,
  worktreeDelivery,
  visible,
  refreshKey,
  recoveryGeneration = 0,
  onRemoteConnectionBlocked,
  onNotice,
  platform,
}: {
  projectId: string
  projectName?: string | undefined
  sessionId?: string | undefined
  worktree?: SessionWorktreeSummary | undefined
  workspaceGeneration?: number | undefined
  canSwitchWorkspace?: boolean | undefined
  workspaceSwitchBlockedByActiveWork?: boolean | undefined
  isEmptySession?: boolean | undefined
  switchingWorkspace?: boolean | undefined
  onBindWorktree?:
    | ((
        target: SessionBindWorktreeTarget,
        options?: { dirtyTransferMode?: 'clean' | 'copy'; expectedMainHeadOid?: string },
      ) => Promise<boolean>)
    | undefined
  onJumpToSession?: ((sessionId: string) => void) | undefined
  worktreeDelivery?:
    | {
        status?: WorktreeDeliveryStatus | undefined
        loading?: boolean | undefined
        error?: string | undefined
        actionsVerified?: boolean | undefined
        onRefresh?: (() => Promise<unknown>) | undefined
        onOpenModal: (mode: WorktreeDeliveryModalMode) => void
        onArchiveAndClean: () => void
      }
    | undefined
  visible: boolean
  refreshKey: string
  recoveryGeneration?: number | undefined
  onRemoteConnectionBlocked?: (() => void) | undefined
  onNotice: (message: string) => void
  platform?: string | undefined
}): React.JSX.Element {
  const { t, tKey } = useI18n()
  const hostKey = useWorkspaceHostKey()
  const isRemoteHost = useIsRemoteHost()
  const tRef = useRef(t)
  const tKeyRef = useRef(tKey)
  useLayoutEffect(() => {
    tRef.current = t
    tKeyRef.current = tKey
  }, [t, tKey])
  const [context, setContext] = useState<ProjectContext>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string>()
  const [open, setOpen] = useState<'folder' | 'branch'>()
  const [copied, setCopied] = useState<'folder' | 'branch'>()
  const [acting, setActing] = useState(false)
  const [worktreeOverviewState, setWorktreeOverviewState] = useState<{
    readonly projectId: string
    readonly sessionId: string | undefined
    readonly refreshKey: string
    readonly overview: ProjectWorktreeOverview
  }>()
  const [worktreeOverviewErrorState, setWorktreeOverviewErrorState] = useState<{
    readonly key: string
    readonly message: string
  }>()
  const [loadingWorktrees, setLoadingWorktrees] = useState(false)
  const [selectedBaseRefState, setSelectedBaseRefState] = useState<{
    readonly projectId: string
    readonly value: string
  }>()
  const [newBranchName, setNewBranchName] = useState('')
  const [inspectingDirtyMain, setInspectingDirtyMain] = useState(false)
  const [inspectingExit, setInspectingExit] = useState(false)
  const [pendingDirtyConfirm, setPendingDirtyConfirm] = useState<{
    readonly target: SessionBindWorktreeTarget
    readonly inspection: SessionWorktreeMainInspection
    readonly sessionId: string | undefined
    readonly projectId: string
  }>()
  const [pendingExitConfirm, setPendingExitConfirm] = useState<{
    readonly inspection: SessionWorktreeExitInspection
    readonly sessionId: string
    readonly projectId: string
    readonly worktreeId: string
  }>()
  const installedEditors = useInstalledEditors(!isRemoteHost && open === 'folder', platform)
  const folderTrigger = useRef<HTMLButtonElement>(null)
  const branchTrigger = useRef<HTMLButtonElement>(null)
  const folderMenu = useRef<HTMLDivElement>(null)
  const branchMenu = useRef<HTMLDivElement>(null)
  const mounted = useRef(false)
  const reading = useRef(false)
  const refreshPending = useRef(false)
  const readGeneration = useRef(0)
  const worktreeReadGeneration = useRef(0)
  const worktreeInFlightRef = useRef<
    | { readonly key: string; readonly generation: number; readonly promise: Promise<void> }
    | undefined
  >(undefined)
  const inspectGenerationRef = useRef(0)
  const inspectingDirtyRef = useRef(false)
  const inspectingExitRef = useRef(false)
  const switchingRef = useRef(false)
  const lastPromoteContextKeyRef = useRef('')
  const isVisible = useRef(visible)
  const currentProjectIdRef = useRef(projectId)
  const currentSessionIdRef = useRef(sessionId)
  const canSwitchWorkspaceRef = useRef(canSwitchWorkspace)
  const hasWorktreeRef = useRef(Boolean(worktree))
  const currentWorktreeIdRef = useRef(worktree?.id)
  const actionPending = useRef(false)
  const feedbackTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const folderId = `project-folder-${sessionId ?? projectId}`
  const branchId = `project-branch-${sessionId ?? projectId}`

  useLayoutEffect(() => {
    currentProjectIdRef.current = projectId
    currentSessionIdRef.current = sessionId
    canSwitchWorkspaceRef.current = canSwitchWorkspace
    hasWorktreeRef.current = Boolean(worktree)
    currentWorktreeIdRef.current = worktree?.id
  }, [projectId, sessionId, canSwitchWorkspace, worktree])

  const worktreeScopeKey = `${hostKey}:${projectId}:${sessionId ?? ''}:${refreshKey}:${recoveryGeneration}`
  const worktreeOverview =
    worktreeOverviewState &&
    worktreeOverviewState.projectId === projectId &&
    worktreeOverviewState.sessionId === sessionId
      ? worktreeOverviewState.overview
      : undefined
  const overviewStale = Boolean(
    worktreeOverviewState &&
    worktreeOverviewState.projectId === projectId &&
    worktreeOverviewState.sessionId === sessionId &&
    worktreeOverviewState.refreshKey !== refreshKey,
  )
  const worktreeOverviewError =
    worktreeOverviewErrorState?.key === worktreeScopeKey
      ? worktreeOverviewErrorState.message
      : undefined

  const refreshWorktrees = useCallback(
    async (options?: { force?: boolean }): Promise<void> => {
      if (
        !canSwitchWorkspace ||
        !visible ||
        typeof window.pact?.listProjectWorktrees !== 'function'
      )
        return
      const requestKey = `${hostKey}:${projectId}:${sessionId ?? ''}:${refreshKey}:${recoveryGeneration}`
      const existing = worktreeInFlightRef.current
      if (!options?.force && existing && existing.key === requestKey) {
        return await existing.promise
      }
      const generation = (worktreeReadGeneration.current += 1)
      const requestedProjectId = projectId
      const requestedSessionId = sessionId
      const requestedRefreshKey = refreshKey
      setLoadingWorktrees(true)
      const promise = (async (): Promise<void> => {
        try {
          const result = await window.pact?.listProjectWorktrees?.(
            requestedSessionId
              ? { projectId: requestedProjectId, sessionId: requestedSessionId }
              : { projectId: requestedProjectId },
          )
          if (
            !mounted.current ||
            !isVisible.current ||
            !canSwitchWorkspaceRef.current ||
            generation !== worktreeReadGeneration.current ||
            currentProjectIdRef.current !== requestedProjectId ||
            currentSessionIdRef.current !== requestedSessionId
          ) {
            return
          }
          if (!result || !result.ok) {
            if (result && isRemoteConnectionFailure(result.error)) {
              setWorktreeOverviewErrorState((current) =>
                current?.key === requestKey ? undefined : current,
              )
              return
            }
            setWorktreeOverviewState((current) =>
              current &&
              current.projectId === requestedProjectId &&
              current.sessionId === requestedSessionId &&
              (Boolean(options?.force) || current.refreshKey !== requestedRefreshKey)
                ? undefined
                : current,
            )
            setWorktreeOverviewErrorState({
              key: requestKey,
              message: result
                ? formatLocalizedError(
                    result.error,
                    tKeyRef.current,
                    tRef.current('conversation.project_menu.worktrees_load_failed'),
                  )
                : tRef.current('conversation.project_menu.worktrees_load_failed'),
            })
            return
          }
          if (result.value.projectId !== requestedProjectId) return
          setWorktreeOverviewErrorState((current) =>
            current?.key === requestKey ? undefined : current,
          )
          setWorktreeOverviewState({
            projectId: requestedProjectId,
            sessionId: requestedSessionId,
            refreshKey: requestedRefreshKey,
            overview: result.value,
          })
        } catch {
          if (
            mounted.current &&
            isVisible.current &&
            generation === worktreeReadGeneration.current &&
            currentProjectIdRef.current === requestedProjectId &&
            currentSessionIdRef.current === requestedSessionId
          ) {
            setWorktreeOverviewState((current) =>
              current &&
              current.projectId === requestedProjectId &&
              current.sessionId === requestedSessionId &&
              current.refreshKey !== requestedRefreshKey
                ? undefined
                : current,
            )
            setWorktreeOverviewErrorState({
              key: requestKey,
              message: tRef.current('conversation.project_menu.worktrees_load_failed'),
            })
          }
        } finally {
          if (worktreeInFlightRef.current?.generation === generation) {
            worktreeInFlightRef.current = undefined
          }
          if (mounted.current && generation === worktreeReadGeneration.current) {
            setLoadingWorktrees(false)
          }
        }
      })()
      worktreeInFlightRef.current = { key: requestKey, generation, promise }
      await promise
    },
    [canSwitchWorkspace, visible, hostKey, projectId, sessionId, refreshKey, recoveryGeneration],
  )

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
          } else if (isRemoteConnectionFailure(result.error)) {
            setError(undefined)
          } else {
            setError(
              formatLocalizedError(
                result.error,
                tKeyRef.current,
                tRef.current('conversation.project_menu.read_failed'),
              ),
            )
          }
        } catch {
          if (mounted.current && isVisible.current && generation === readGeneration.current)
            setError(tRef.current('conversation.project_menu.read_failed'))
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
  const effectiveRefreshKey = refreshKey ? `${refreshKey}:${recoveryGeneration}` : ''
  useEffect(() => {
    isVisible.current = visible
    if (!visible || !effectiveRefreshKey) {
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
  }, [visible, effectiveRefreshKey, refresh])

  const promoteContextKey = `${hostKey}:${projectId}:${sessionId ?? ''}:${visible ? '1' : '0'}:${canSwitchWorkspace ? '1' : '0'}:${worktree?.id ?? ''}:${workspaceGeneration}:${recoveryGeneration}`
  const [lastPromoteContextKey, setLastPromoteContextKey] = useState(promoteContextKey)
  if (lastPromoteContextKey !== promoteContextKey) {
    setLastPromoteContextKey(promoteContextKey)
    if (pendingDirtyConfirm) setPendingDirtyConfirm(undefined)
    if (pendingExitConfirm) setPendingExitConfirm(undefined)
    if (inspectingDirtyMain) setInspectingDirtyMain(false)
    if (inspectingExit) setInspectingExit(false)
  }

  useEffect(() => {
    if (lastPromoteContextKeyRef.current === promoteContextKey) return
    lastPromoteContextKeyRef.current = promoteContextKey
    inspectGenerationRef.current += 1
    inspectingDirtyRef.current = false
    inspectingExitRef.current = false
  }, [promoteContextKey])

  useEffect(() => {
    if (visible && canSwitchWorkspace && refreshKey) {
      void Promise.resolve().then(() => refreshWorktrees())
    } else {
      const generation = (worktreeReadGeneration.current += 1)
      worktreeInFlightRef.current = undefined
      queueMicrotask(() => {
        if (mounted.current && worktreeReadGeneration.current === generation) {
          setLoadingWorktrees(false)
        }
      })
    }
  }, [visible, canSwitchWorkspace, refreshKey, refreshWorktrees])

  useEffect(() => {
    if (open === 'folder' && canSwitchWorkspace && visible) {
      void Promise.resolve().then(() => refreshWorktrees())
    }
  }, [open, canSwitchWorkspace, visible, refreshWorktrees])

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
      if (mounted.current) onNotice(t('conversation.project_menu.copy_failed'))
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
      if (mounted.current) onNotice(t('conversation.project_menu.open_failed'))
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
      if (kind === 'folder') {
        const focusables = [
          ...event.currentTarget.querySelectorAll<HTMLElement>(
            'button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])',
          ),
        ]
        const index = focusables.findIndex((item) => item === document.activeElement)
        const staysInside =
          focusables.length > 0 &&
          (index === -1
            ? !event.shiftKey
            : event.shiftKey
              ? index > 0
              : index < focusables.length - 1)
        if (staysInside) return
      }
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
          ? t('conversation.project_menu.detached', { commit: git.commit })
          : t('conversation.project_menu.branch_unavailable')
  const BranchIcon =
    copied === 'branch' ? Check : git?.state === 'detached' ? GitCommitHorizontal : GitBranch
  const FolderIcon = copied === 'folder' ? Check : Folder
  const itemClass = 'pact-composer-menu-item'
  const transitionAvailability = worktreeOverview?.workspaceTransitionAvailability
  const transitionControlsBusy =
    loadingWorktrees ||
    inspectingDirtyMain ||
    inspectingExit ||
    overviewStale ||
    (Boolean(sessionId) && !worktreeOverview)
  const canExitWorktreeToMain = Boolean(
    worktree &&
    worktree.status === 'active' &&
    canSwitchWorkspace &&
    Boolean(onBindWorktree) &&
    !isEmptySession &&
    transitionAvailability === 'exit_to_main',
  )
  const isLockedWorktree = Boolean(
    worktree &&
    ((!canSwitchWorkspace && !workspaceSwitchBlockedByActiveWork) ||
      transitionAvailability === 'locked_in_worktree'),
  )
  const showWorktreeHeaderCard = Boolean(worktree && !isEmptySession)
  const isPromoteMode =
    transitionAvailability === 'promote_from_main' || (!isEmptySession && !worktree)
  const isBlockedTransition =
    transitionAvailability === 'blocked_active_work' ||
    transitionAvailability === 'blocked_collaboration_task'
  const activeWorkBlocked =
    workspaceSwitchBlockedByActiveWork &&
    Boolean(onBindWorktree) &&
    ((worktree !== undefined && (worktree.status === 'active' || isEmptySession)) ||
      (worktreeOverview?.isGitRepo ?? (git?.state === 'branch' || git?.state === 'detached')))
  const blockedTransitionReason: 'blocked_active_work' | 'blocked_collaboration_task' | undefined =
    !onBindWorktree
      ? undefined
      : canSwitchWorkspace && isBlockedTransition
        ? transitionAvailability
        : activeWorkBlocked && !isLockedWorktree
          ? 'blocked_active_work'
          : undefined
  const blockedTransitionMessage = blockedTransitionReason
    ? blockedTransitionReason === 'blocked_collaboration_task'
      ? showWorktreeHeaderCard
        ? t('conversation.project_menu.blocked_collaboration_task_exit')
        : t('conversation.project_menu.blocked_collaboration_task')
      : showWorktreeHeaderCard
        ? t('conversation.project_menu.blocked_active_work_exit')
        : t('conversation.project_menu.blocked_active_work')
    : undefined
  const showWorktreeSwitcher =
    !showWorktreeHeaderCard &&
    !isLockedWorktree &&
    Boolean(onBindWorktree) &&
    (Boolean(blockedTransitionReason) ||
      (canSwitchWorkspace &&
        (transitionAvailability
          ? transitionAvailability === 'empty_switch' ||
            transitionAvailability === 'promote_from_main'
          : !sessionId &&
            (worktreeOverview?.isGitRepo ??
              (Boolean(worktree) || git?.state === 'branch' || git?.state === 'detached')))))
  const showWorktreeOverviewFeedback =
    !showWorktreeSwitcher &&
    !showWorktreeHeaderCard &&
    !isLockedWorktree &&
    !blockedTransitionReason &&
    canSwitchWorkspace &&
    Boolean(onBindWorktree) &&
    !worktreeOverview &&
    ((loadingWorktrees && git?.state !== 'none' && git?.state !== 'unavailable') ||
      (Boolean(worktreeOverviewError) && git?.state !== 'none'))
  const preservedWorktrees = (worktreeOverview?.worktrees ?? []).filter(
    (item) => item.status === 'preserved' && !item.activeSessionId,
  )
  const activeOtherWorktrees = (worktreeOverview?.worktrees ?? []).filter(
    (item) => Boolean(item.activeSessionId) && item.activeSessionId !== sessionId,
  )
  const currentMainBranch =
    worktreeOverview?.currentBranch ?? (!worktree && git?.state === 'branch' ? git.name : undefined)
  const branchOptions = worktreeOverview?.branches.length
    ? worktreeOverview.branches
    : currentMainBranch
      ? [currentMainBranch]
      : []
  const effectiveBaseRef =
    selectedBaseRefState &&
    selectedBaseRefState.projectId === projectId &&
    (branchOptions.length === 0 || branchOptions.includes(selectedBaseRefState.value))
      ? selectedBaseRefState.value
      : (currentMainBranch ?? branchOptions[0] ?? '')

  const runWorkspaceSwitch = async (
    target: SessionBindWorktreeTarget,
    options?: { dirtyTransferMode?: 'clean' | 'copy'; expectedMainHeadOid?: string },
  ): Promise<void> => {
    if (!onBindWorktree || switchingWorkspace || switchingRef.current) return
    const requestedSessionId = sessionId
    const requestedProjectId = projectId
    switchingRef.current = true
    folderMenu.current?.hidePopover()
    branchMenu.current?.hidePopover()
    try {
      const bound = await onBindWorktree(target, options)
      if (!mounted.current) return
      if (
        bound &&
        currentSessionIdRef.current === requestedSessionId &&
        currentProjectIdRef.current === requestedProjectId
      ) {
        setNewBranchName('')
      }
      worktreeInFlightRef.current = undefined
      void refresh()
      void refreshWorktrees({ force: true })
    } finally {
      switchingRef.current = false
    }
  }

  const applyWorkspaceSwitch = async (target: SessionBindWorktreeTarget): Promise<void> => {
    if (
      !onBindWorktree ||
      !canSwitchWorkspace ||
      !canSwitchWorkspaceRef.current ||
      Boolean(blockedTransitionReason) ||
      switchingWorkspace ||
      switchingRef.current ||
      inspectingDirtyMain ||
      inspectingDirtyRef.current ||
      inspectingExit ||
      inspectingExitRef.current
    )
      return
    if (
      isPromoteMode &&
      sessionId &&
      target.mode !== 'main' &&
      typeof window.pact?.inspectMainForWorktreePromotion === 'function'
    ) {
      const inspectTarget =
        target.mode === 'new'
          ? { mode: 'new' as const, ...(target.baseRef ? { baseRef: target.baseRef } : {}) }
          : { mode: 'reuse' as const, worktreeId: target.worktreeId }
      const generation = (inspectGenerationRef.current += 1)
      const requestedSessionId = sessionId
      const requestedProjectId = projectId
      inspectingDirtyRef.current = true
      setInspectingDirtyMain(true)
      try {
        const res = await window.pact.inspectMainForWorktreePromotion({
          sessionId: requestedSessionId,
          target: inspectTarget,
        })
        if (
          !mounted.current ||
          !isVisible.current ||
          !canSwitchWorkspaceRef.current ||
          hasWorktreeRef.current ||
          inspectGenerationRef.current !== generation ||
          currentSessionIdRef.current !== requestedSessionId ||
          currentProjectIdRef.current !== requestedProjectId
        ) {
          return
        }
        if (!res.ok) {
          if (isRemoteConnectionFailure(res.error)) {
            onRemoteConnectionBlocked?.()
          } else {
            onNotice(
              formatLocalizedError(res.error, tKey, t('conversation.promote_dirty.inspect_failed')),
            )
          }
          return
        }
        if (res.value.isDirty) {
          folderMenu.current?.hidePopover()
          branchMenu.current?.hidePopover()
          setPendingDirtyConfirm({
            target,
            inspection: res.value,
            sessionId: requestedSessionId,
            projectId: requestedProjectId,
          })
          return
        }
      } catch {
        if (
          mounted.current &&
          isVisible.current &&
          inspectGenerationRef.current === generation &&
          currentSessionIdRef.current === requestedSessionId &&
          currentProjectIdRef.current === requestedProjectId
        ) {
          onNotice(t('conversation.promote_dirty.inspect_failed'))
        }
        return
      } finally {
        if (inspectGenerationRef.current === generation) {
          inspectingDirtyRef.current = false
          if (mounted.current) setInspectingDirtyMain(false)
        }
      }
    }
    await runWorkspaceSwitch(target, isPromoteMode ? { dirtyTransferMode: 'clean' } : undefined)
  }

  const handleRequestExitToMain = async (): Promise<void> => {
    if (
      !onBindWorktree ||
      !canSwitchWorkspace ||
      !canSwitchWorkspaceRef.current ||
      !sessionId ||
      !worktree ||
      Boolean(blockedTransitionReason) ||
      switchingWorkspace ||
      switchingRef.current ||
      inspectingExit ||
      inspectingExitRef.current
    )
      return
    if (typeof window.pact?.inspectWorktreeForExit !== 'function') {
      await runWorkspaceSwitch({
        mode: 'main',
        exitAction: 'keep',
        expectedWorktreeId: worktree.id,
        expectedWorkspaceGeneration: workspaceGeneration,
      })
      return
    }
    const generation = (inspectGenerationRef.current += 1)
    const requestedSessionId = sessionId
    const requestedProjectId = projectId
    const requestedWorktreeId = worktree.id
    inspectingExitRef.current = true
    setInspectingExit(true)
    try {
      const res = await window.pact.inspectWorktreeForExit({ sessionId: requestedSessionId })
      if (
        !mounted.current ||
        !isVisible.current ||
        !canSwitchWorkspaceRef.current ||
        inspectGenerationRef.current !== generation ||
        currentSessionIdRef.current !== requestedSessionId ||
        currentProjectIdRef.current !== requestedProjectId ||
        currentWorktreeIdRef.current !== requestedWorktreeId
      ) {
        return
      }
      if (!res.ok) {
        if (isRemoteConnectionFailure(res.error)) {
          onRemoteConnectionBlocked?.()
        } else {
          onNotice(
            formatLocalizedError(
              res.error,
              tKeyRef.current,
              tRef.current('conversation.exit_worktree.inspect_failed'),
            ),
          )
        }
        return
      }
      if (res.value.canAutoClean) {
        await runWorkspaceSwitch({
          mode: 'main',
          exitAction: 'remove',
          discardChanges: false,
          expectedWorktreeId: requestedWorktreeId,
          expectedWorkspaceGeneration: workspaceGeneration,
          ...(res.value.inspectionFingerprint
            ? { inspectionFingerprint: res.value.inspectionFingerprint }
            : {}),
        })
        return
      }
      folderMenu.current?.hidePopover()
      branchMenu.current?.hidePopover()
      setPendingExitConfirm({
        inspection: res.value,
        sessionId: requestedSessionId,
        projectId: requestedProjectId,
        worktreeId: requestedWorktreeId,
      })
    } catch {
      if (
        mounted.current &&
        isVisible.current &&
        inspectGenerationRef.current === generation &&
        currentSessionIdRef.current === requestedSessionId &&
        currentProjectIdRef.current === requestedProjectId
      ) {
        onNotice(t('conversation.exit_worktree.inspect_failed'))
      }
    } finally {
      if (inspectGenerationRef.current === generation) {
        inspectingExitRef.current = false
        if (mounted.current) setInspectingExit(false)
      }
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
          <span>
            {worktree
              ? t('conversation.project_menu.switching_workspace')
              : t('conversation.project_menu.creating_worktree')}
          </span>
        </span>
      </div>
    )
  }

  return (
    <div className="pact-project-context ml-auto text-caption">
      <output className="sr-only" aria-live="polite">
        {copied === 'folder'
          ? worktree
            ? t('conversation.project_menu.worktree_path_copied')
            : t('conversation.project_menu.project_path_copied')
          : copied === 'branch'
            ? t('conversation.project_menu.branch_copied')
            : ''}
      </output>
      {worktree ? (
        <button
          ref={folderTrigger}
          type="button"
          popoverTarget={folderId}
          className="pact-project-trigger pact-project-branch"
          style={{ anchorName: `--${folderId}` }}
          title={t('conversation.project_menu.worktree_title', {
            branch: branchLabel,
            path: worktree.canonicalPath,
          })}
          aria-label={t('conversation.project_menu.worktree_aria', { branch: branchLabel })}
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
          {showWorktreeHeaderCard ? (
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
            title={context?.directoryPath ?? error ?? t('conversation.project_menu.folder_title')}
            aria-label={t('conversation.project_menu.folder_aria', {
              name: context?.folderName ?? t('conversation.project_menu.loading'),
            })}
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
              {context?.folderName ??
                (error
                  ? t('conversation.project_menu.project_unavailable')
                  : t('conversation.project_menu.project_fallback'))}
            </span>
            <ChevronDown aria-hidden="true" className="pact-project-chevron size-3 shrink-0" />
          </button>
          {git && git.state !== 'none' ? (
            <>
              <span className="pact-project-divider" aria-hidden="true" />
              <button
                ref={branchTrigger}
                type="button"
                popoverTarget={branchId}
                className="pact-project-trigger pact-project-branch"
                style={{ anchorName: `--${branchId}` }}
                title={branchLabel}
                aria-label={t('conversation.project_menu.git_branch_aria', { branch: branchLabel })}
                aria-haspopup="menu"
                aria-expanded={open === 'branch'}
                aria-controls={branchId}
                onKeyDown={(event) => triggerKeyDown(event, 'branch')}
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
        aria-label={
          worktree
            ? t('conversation.project_menu.worktree_actions_aria')
            : t('conversation.project_menu.folder_actions_aria')
        }
        className={`pact-project-popover pact-composer-popover ${showWorktreeSwitcher || canExitWorktreeToMain || Boolean(blockedTransitionReason) ? '!w-[min(332px,calc(100vw-32px))]' : ''}`}
        style={{ positionAnchor: `--${folderId}` }}
        onKeyDown={(event) => {
          if (
            (event.target instanceof HTMLInputElement ||
              event.target instanceof HTMLSelectElement) &&
            event.key !== 'Escape' &&
            event.key !== 'Tab'
          ) {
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
            if (worktree && worktree.status === 'active') void worktreeDelivery?.onRefresh?.()
          } else setOpen((current) => (current === 'folder' ? undefined : current))
        }}
      >
        <ScrollArea axis="y" inset="compact" className="min-h-0 flex-1 p-2">
          {showWorktreeHeaderCard && worktree ? (
            <>
              <div className="mx-1.5 mb-1.5 rounded-control bg-surface-muted px-2.5 py-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-caption font-medium text-primary">
                    {t('worktree_section.isolated_title')}
                  </span>
                  {isLockedWorktree && !canExitWorktreeToMain ? (
                    <span className="rounded-pill border border-border px-1.5 py-0.5 text-[10px] text-secondary">
                      {t('conversation.project_menu.locked')}
                    </span>
                  ) : null}
                </div>
                <p className="mt-1 truncate font-mono text-[11px] text-secondary">
                  {t('conversation.project_menu.branch_prefix', { branch: branchLabel })}
                </p>
                <p className="truncate font-mono text-[11px] text-tertiary">
                  {t('conversation.project_menu.base_prefix', { base: worktree.baseRef })}
                </p>
              </div>
              {worktree.status === 'active' && worktreeDelivery
                ? (() => {
                    if (worktreeDelivery.loading && !worktreeDelivery.status) {
                      return (
                        <div
                          data-worktree-popover-delivery="loading"
                          className="mx-1.5 mb-1.5 flex items-center gap-2 rounded-control bg-surface-muted px-2.5 py-1.5 text-caption text-secondary"
                        >
                          <LoaderCircle
                            aria-hidden="true"
                            className="size-3.5 shrink-0 animate-spin text-focus"
                          />
                          <span className="truncate">{t('delivery.bar.checking')}</span>
                        </div>
                      )
                    }
                    if (worktreeDelivery.error && !worktreeDelivery.status) {
                      return (
                        <div
                          data-worktree-popover-delivery="error"
                          className="mx-1.5 mb-1.5 flex items-center justify-between gap-2 rounded-control bg-status-warning-muted px-2.5 py-1.5 text-caption text-status-warning-foreground"
                        >
                          <span className="truncate">
                            {worktreeDelivery.error || t('delivery.bar.refresh_failed')}
                          </span>
                          {worktreeDelivery.onRefresh ? (
                            <button
                              type="button"
                              onClick={() => void worktreeDelivery.onRefresh?.()}
                              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[6px] border border-border bg-surface px-1.5 py-0.5 text-[11px] font-medium text-primary hover:bg-row-hover"
                            >
                              <RefreshCw aria-hidden="true" className="size-3" />
                              <span>{t('side_chats.retry')}</span>
                            </button>
                          ) : null}
                        </div>
                      )
                    }
                    if (!worktreeDelivery.status) return null
                    const summary = summarizeWorktreeDeliveryAction(worktreeDelivery.status, t)
                    if (worktreeDelivery.loading && summary.kind === 'clean') {
                      return (
                        <div
                          data-worktree-popover-delivery="loading"
                          className="mx-1.5 mb-1.5 flex items-center gap-2 rounded-control bg-surface-muted px-2.5 py-1.5 text-caption text-secondary"
                        >
                          <LoaderCircle
                            aria-hidden="true"
                            className="size-3.5 shrink-0 animate-spin text-focus"
                          />
                          <span className="truncate">{t('delivery.bar.checking')}</span>
                        </div>
                      )
                    }
                    const disabled =
                      summary.popoverAction === null || worktreeDelivery.actionsVerified === false
                    return (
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
                    )
                  })()
                : null}
              {canExitWorktreeToMain ? (
                <button
                  type="button"
                  role="menuitem"
                  data-pact-worktree-exit-trigger
                  disabled={acting || transitionControlsBusy}
                  onClick={() => void handleRequestExitToMain()}
                  className="mx-1.5 mb-1.5 flex w-[calc(100%-0.75rem)] cursor-pointer items-center justify-between gap-2 rounded-control border border-border bg-surface px-2.5 py-1.5 text-left text-caption transition-colors hover:bg-row-hover disabled:cursor-default disabled:opacity-55"
                >
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5 font-medium text-primary">
                      {inspectingExit ? (
                        <LoaderCircle
                          aria-hidden="true"
                          className="size-3.5 shrink-0 animate-spin text-focus"
                        />
                      ) : (
                        <Folder
                          aria-hidden="true"
                          className="size-3.5 shrink-0 text-focus"
                          strokeWidth={1.85}
                        />
                      )}
                      <span className="shrink-0">
                        {t('conversation.project_menu.switch_back_to_main')}
                      </span>
                      {worktreeOverview?.currentBranch || worktreeOverview?.detachedCommit ? (
                        <span className="truncate font-mono text-[11px] text-focus">
                          {worktreeOverview.currentBranch ?? worktreeOverview.detachedCommit}
                        </span>
                      ) : null}
                    </span>
                    <span className="mt-0.5 block text-[11px] text-tertiary">
                      {t('conversation.project_menu.switch_back_carries_over')}
                    </span>
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-0.5 text-[11px] font-medium text-focus">
                    <span>{t('conversation.project_menu.switch_back_arrow')}</span>
                    <ArrowRight aria-hidden="true" className="size-3" />
                  </span>
                </button>
              ) : blockedTransitionReason && blockedTransitionMessage ? (
                <div className="mx-1.5 mb-1.5 flex items-center gap-1.5 rounded-control border border-border bg-surface px-2.5 py-1.5 text-caption">
                  <button
                    type="button"
                    role="menuitem"
                    data-pact-worktree-exit-trigger
                    disabled
                    className="min-w-0 flex-1 text-left opacity-55 disabled:cursor-default"
                  >
                    <span className="flex items-center gap-1.5 font-medium text-primary">
                      <Folder
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-focus"
                        strokeWidth={1.85}
                      />
                      <span className="shrink-0">
                        {t('conversation.project_menu.switch_back_to_main')}
                      </span>
                      {worktreeOverview?.currentBranch || worktreeOverview?.detachedCommit ? (
                        <span className="truncate font-mono text-[11px] text-focus">
                          {worktreeOverview.currentBranch ?? worktreeOverview.detachedCommit}
                        </span>
                      ) : null}
                    </span>
                    <span className="mt-0.5 block text-[11px] text-tertiary">
                      {t('conversation.project_menu.switch_back_carries_over')}
                    </span>
                  </button>
                  <WorktreeBlockedInfoHint
                    blockedKind={blockedTransitionReason}
                    reason={blockedTransitionMessage}
                  />
                </div>
              ) : canSwitchWorkspace &&
                Boolean(onBindWorktree) &&
                !isLockedWorktree &&
                !worktreeOverview ? (
                worktreeOverviewError ? (
                  <div
                    data-pact-worktree-overview-error
                    className="mx-1.5 mb-1.5 flex items-center justify-between gap-2 rounded-control bg-surface-muted px-2.5 py-1.5 text-caption text-secondary"
                  >
                    <span className="truncate">{worktreeOverviewError}</span>
                    <button
                      type="button"
                      onClick={() => void refreshWorktrees({ force: true })}
                      className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[6px] border border-border bg-surface px-1.5 py-0.5 text-[11px] font-medium text-primary hover:bg-row-hover"
                    >
                      <RefreshCw aria-hidden="true" className="size-3" />
                      <span>{t('side_chats.retry')}</span>
                    </button>
                  </div>
                ) : loadingWorktrees ? (
                  <div
                    data-pact-worktree-overview-loading
                    className="mx-1.5 mb-1.5 flex items-center gap-2 rounded-control bg-surface-muted px-2.5 py-1.5 text-caption text-secondary"
                  >
                    <LoaderCircle
                      aria-hidden="true"
                      className="size-3.5 shrink-0 animate-spin text-focus"
                    />
                    <span className="truncate">
                      {t('conversation.project_menu.worktrees_loading')}
                    </span>
                  </div>
                ) : null
              ) : null}
              <div className="mb-1 border-t border-border" />
            </>
          ) : showWorktreeSwitcher ? (
            <div className="space-y-1.5 px-1.5 pb-1.5">
              <div className="flex items-center justify-between px-1.5 pt-1 text-[11px] text-tertiary">
                <span className="font-medium">
                  {t('conversation.project_menu.session_workspace')}
                </span>
                <span className="font-mono text-[10px]">
                  {isPromoteMode
                    ? t('conversation.project_menu.context_carries_over')
                    : t('conversation.project_menu.editable_until_first')}
                </span>
              </div>

              {!isPromoteMode ? (
                <button
                  type="button"
                  className={`flex w-full items-center justify-between rounded-control px-2.5 py-1.5 text-left transition-colors ${
                    !worktree
                      ? 'bg-navigation-selected text-primary'
                      : 'hover:bg-row-hover text-primary'
                  }`}
                  disabled={acting || transitionControlsBusy || Boolean(blockedTransitionReason)}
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
                      <span className="block text-caption font-medium">
                        {t('worktree_section.main_title')}
                      </span>
                      <span className="block truncate font-mono text-[11px] text-secondary">
                        {projectName ??
                          (worktree
                            ? t('terminal.dir_menu.project_root')
                            : (context?.folderName ??
                              t('conversation.project_menu.project_fallback')))}
                        {currentMainBranch ? ` · ${currentMainBranch}` : ''}
                      </span>
                    </span>
                  </span>
                  {!worktree ? (
                    <Check aria-hidden="true" className="size-3.5 shrink-0 text-focus" />
                  ) : null}
                </button>
              ) : null}

              <div className="space-y-2 rounded-control border border-border bg-surface-muted p-2">
                <div className="flex items-center justify-between gap-2 text-caption font-medium text-primary">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <GitBranch
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-focus"
                      strokeWidth={1.9}
                    />
                    <span className="truncate">{t('conversation.project_menu.new_worktree')}</span>
                  </span>
                  {blockedTransitionReason && blockedTransitionMessage ? (
                    <WorktreeBlockedInfoHint
                      blockedKind={blockedTransitionReason}
                      reason={blockedTransitionMessage}
                    />
                  ) : null}
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  <SettingsSelect
                    size="sm"
                    inline
                    aria-label={t('conversation.project_menu.base_branch_aria')}
                    value={effectiveBaseRef}
                    disabled={
                      loadingWorktrees ||
                      branchOptions.length === 0 ||
                      (!worktreeOverview && Boolean(blockedTransitionReason))
                    }
                    onChange={(event) =>
                      setSelectedBaseRefState({ projectId, value: event.target.value })
                    }
                  >
                    {branchOptions.length === 0 ? (
                      <option value="">{t('conversation.project_menu.base_head')}</option>
                    ) : (
                      branchOptions.map((branch) => (
                        <option key={branch} value={branch}>
                          {t('conversation.project_menu.base_prefix', { base: branch })}
                        </option>
                      ))
                    )}
                  </SettingsSelect>
                  <input
                    type="text"
                    aria-label={t('conversation.project_menu.new_branch_aria')}
                    value={newBranchName}
                    onChange={(event) => setNewBranchName(event.target.value)}
                    placeholder={t('conversation.project_menu.branch_auto_placeholder')}
                    className="h-6 w-full min-w-0 rounded-[6px] border border-border/80 bg-surface-raised px-2 font-mono text-[11.5px] text-primary outline-none transition-colors hover:border-border-strong placeholder:text-tertiary focus:border-focus focus:ring-2 focus:ring-accent-soft focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-transparent"
                  />
                </div>
                <button
                  type="button"
                  disabled={acting || transitionControlsBusy || Boolean(blockedTransitionReason)}
                  onClick={() =>
                    void applyWorkspaceSwitch({
                      mode: 'new',
                      ...(effectiveBaseRef.trim() ? { baseRef: effectiveBaseRef.trim() } : {}),
                      ...(newBranchName.trim() ? { branchName: newBranchName.trim() } : {}),
                    })
                  }
                  className="h-7 w-full cursor-pointer rounded-[6px] bg-surface-inverse px-2.5 text-[11px] font-medium text-inverse transition-opacity hover:opacity-90 disabled:cursor-default disabled:opacity-50"
                >
                  {t('conversation.project_menu.create_switch')}
                </button>
              </div>

              {preservedWorktrees.length > 0 || activeOtherWorktrees.length > 0 ? (
                <div className="space-y-1 border-t border-border pt-1.5">
                  <p className="px-1.5 text-[10px] font-medium uppercase tracking-wider text-tertiary">
                    {t('conversation.project_menu.existing_worktrees')}
                  </p>
                  {preservedWorktrees.slice(0, 4).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      disabled={
                        acting || transitionControlsBusy || Boolean(blockedTransitionReason)
                      }
                      onClick={() =>
                        void applyWorkspaceSwitch({ mode: 'reuse', worktreeId: item.id })
                      }
                      className="flex w-full items-center justify-between gap-2 rounded-control px-2 py-1.5 text-left hover:bg-row-hover disabled:cursor-default disabled:opacity-50"
                    >
                      <span className="min-w-0">
                        <span className="block truncate font-mono text-caption font-medium text-primary">
                          {item.branchName}
                        </span>
                        <span className="block text-[11px] text-tertiary">
                          {t('conversation.project_menu.preserved_reuse')}
                        </span>
                      </span>
                      <span className="shrink-0 text-[11px] font-medium text-focus">
                        {t('conversation.project_menu.use')}
                      </span>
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
                          {t('worktree_section.in_use_by', {
                            title:
                              item.activeSessionTitle ??
                              t('worktree_section.active_session_fallback'),
                          })}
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
                          <span>{t('conversation.project_menu.jump')}</span>
                          <ArrowRight aria-hidden="true" className="size-3" />
                        </button>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : null}
              <div className="border-t border-border" />
            </div>
          ) : showWorktreeOverviewFeedback ? (
            <div className="space-y-1.5 px-1.5 pb-1.5">
              <p className="pact-composer-menu-heading">
                {context?.folderName ?? t('conversation.project_menu.folder_title')}
              </p>
              {worktreeOverviewError ? (
                <div
                  data-pact-worktree-overview-error
                  className="mx-1.5 flex items-center justify-between gap-2 rounded-control bg-surface-muted px-2.5 py-2 text-caption text-secondary"
                >
                  <span className="truncate">{worktreeOverviewError}</span>
                  <button
                    type="button"
                    onClick={() => void refreshWorktrees({ force: true })}
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[6px] border border-border bg-surface px-1.5 py-0.5 text-[11px] font-medium text-primary hover:bg-row-hover"
                  >
                    <RefreshCw aria-hidden="true" className="size-3" />
                    <span>{t('side_chats.retry')}</span>
                  </button>
                </div>
              ) : (
                <div
                  data-pact-worktree-overview-loading
                  className="mx-1.5 flex items-center gap-2 rounded-control bg-surface-muted px-2.5 py-2 text-caption text-secondary"
                >
                  <LoaderCircle
                    aria-hidden="true"
                    className="size-3.5 shrink-0 animate-spin text-focus"
                  />
                  <span className="truncate">
                    {t('conversation.project_menu.worktrees_loading')}
                  </span>
                </div>
              )}
              <div className="border-t border-border" />
            </div>
          ) : (
            <p className="pact-composer-menu-heading">
              {context?.folderName ?? t('conversation.project_menu.folder_title')}
            </p>
          )}
          {!isRemoteHost &&
          installedEditors.supported &&
          installedEditors.availableIdes.length > 0 ? (
            <>
              {[
                ...(installedEditors.primaryEditor ? [installedEditors.primaryEditor] : []),
                ...installedEditors.availableIdes.filter(
                  (editor) => editor.id !== installedEditors.primaryEditor?.id,
                ),
              ].map((editor) => (
                <button
                  key={editor.id}
                  type="button"
                  role="menuitem"
                  className={itemClass}
                  disabled={!context || acting || installedEditors.opening}
                  onClick={() => {
                    folderMenu.current?.hidePopover()
                    void installedEditors.openTarget(
                      {
                        editorId: editor.id,
                        projectId,
                        ...(sessionId ? { sessionId } : {}),
                        ...(worktree ? { worktreeId: worktree.id } : {}),
                        targetKind: 'directory',
                        persistPreference: true,
                      },
                      editor.name,
                      onNotice,
                    )
                  }}
                >
                  <Code2 aria-hidden="true" className="size-4" strokeWidth={1.75} />
                  <span className="truncate font-medium">
                    {t('editor.open_in', { editor: editor.name })}
                  </span>
                </button>
              ))}
              <div className="my-1 border-t border-border" />
            </>
          ) : null}
          {!isRemoteHost ? (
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
                    ? t('conversation.project_menu.open_worktree_finder')
                    : platform === 'win32'
                      ? t('conversation.project_menu.open_worktree_explorer')
                      : t('conversation.project_menu.open_worktree_folder')
                  : platform === 'darwin'
                    ? t('conversation.project_menu.open_finder')
                    : platform === 'win32'
                      ? t('conversation.project_menu.open_explorer')
                      : t('conversation.project_menu.open_folder')}
              </span>
              {acting ? (
                <LoaderCircle aria-hidden="true" className="ml-auto size-3.5 animate-spin" />
              ) : null}
            </button>
          ) : null}
          <button
            type="button"
            role="menuitem"
            className={itemClass}
            disabled={!context || acting}
            onClick={() => void copy('folder')}
          >
            <Copy aria-hidden="true" className="size-4" strokeWidth={1.75} />
            <span className="font-medium">
              {worktree
                ? t('conversation.project_menu.copy_worktree_path')
                : t('conversation.project_menu.copy_path')}
            </span>
          </button>
          {showWorktreeHeaderCard ? (
            <button
              type="button"
              role="menuitem"
              className={itemClass}
              disabled={loading || acting}
              onClick={() => void copy('branch')}
            >
              <GitBranch aria-hidden="true" className="size-4" strokeWidth={1.75} />
              <span className="font-medium">{t('conversation.project_menu.copy_branch')}</span>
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
              <span className="font-medium">{t('side_chats.retry')}</span>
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
        </ScrollArea>
      </div>
      <div
        id={branchId}
        ref={branchMenu}
        popover="auto"
        role="menu"
        tabIndex={-1}
        aria-label={t('conversation.project_menu.branch_actions_aria')}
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
        <ScrollArea axis="y" inset="compact" className="min-h-0 flex-1 p-2">
          <p className="pact-composer-menu-heading">
            {git?.state === 'detached'
              ? t('conversation.project_menu.detached_head')
              : t('conversation.project_menu.current_branch')}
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
              <span className="font-medium">{t('conversation.project_menu.copy_branch')}</span>
              {loading ? (
                <LoaderCircle aria-hidden="true" className="ml-auto size-3.5 animate-spin" />
              ) : null}
            </button>
          ) : git?.state === 'detached' ? (
            <p className="px-3 py-2 leading-relaxed text-secondary">
              {t('conversation.project_menu.no_branch')}
            </p>
          ) : (
            <button
              type="button"
              role="menuitem"
              className={itemClass}
              disabled={loading}
              onClick={() => void refresh()}
            >
              <RefreshCw aria-hidden="true" className="size-4" strokeWidth={1.75} />
              <span className="font-medium">
                {loading ? t('conversation.project_menu.refreshing') : t('side_chats.retry')}
              </span>
            </button>
          )}
          <p className="pact-composer-menu-detail font-mono">
            {git?.state === 'branch'
              ? git.name
              : git?.state === 'detached'
                ? git.commit
                : t('conversation.project_menu.branch_unavailable')}
          </p>
        </ScrollArea>
      </div>
      {pendingDirtyConfirm &&
      visible &&
      canSwitchWorkspace &&
      !worktree &&
      pendingDirtyConfirm.sessionId === sessionId &&
      pendingDirtyConfirm.projectId === projectId ? (
        <WorktreePromoteDirtyModal
          inspection={pendingDirtyConfirm.inspection}
          submitting={switchingWorkspace}
          onCancel={() => setPendingDirtyConfirm(undefined)}
          onConfirm={(mode) => {
            if (switchingRef.current || switchingWorkspace) return
            const { target, inspection } = pendingDirtyConfirm
            setPendingDirtyConfirm(undefined)
            void runWorkspaceSwitch(target, {
              dirtyTransferMode: mode,
              ...(mode === 'copy' && inspection.mainHeadOid
                ? { expectedMainHeadOid: inspection.mainHeadOid }
                : {}),
            })
          }}
        />
      ) : null}
      {pendingExitConfirm &&
      visible &&
      canSwitchWorkspace &&
      worktree &&
      pendingExitConfirm.sessionId === sessionId &&
      pendingExitConfirm.projectId === projectId &&
      pendingExitConfirm.worktreeId === worktree.id ? (
        <WorktreeExitConfirmModal
          inspection={pendingExitConfirm.inspection}
          submitting={switchingWorkspace}
          onCancel={() => setPendingExitConfirm(undefined)}
          onConfirm={(choice) => {
            if (switchingRef.current || switchingWorkspace) return
            const { inspection, worktreeId: targetWorktreeId } = pendingExitConfirm
            setPendingExitConfirm(undefined)
            void runWorkspaceSwitch({
              mode: 'main',
              exitAction: choice,
              ...(choice === 'remove' ? { discardChanges: true } : {}),
              expectedWorktreeId: targetWorktreeId,
              expectedWorkspaceGeneration: workspaceGeneration,
              ...(choice === 'remove' && inspection.inspectionFingerprint
                ? { inspectionFingerprint: inspection.inspectionFingerprint }
                : {}),
            })
          }}
        />
      ) : null}
    </div>
  )
}
