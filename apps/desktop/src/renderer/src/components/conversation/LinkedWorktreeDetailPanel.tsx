import { ArrowUpRight, Check, FileCode2, GitBranch, Send, ShieldAlert, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'

import type {
  NativeInteractionDetails,
  SessionControlActionSummary,
  WorkspaceChangeFilePreview,
  WorkspaceFileChange,
} from '@pact/contracts'

import { useWorkspaceHostKey } from '../../app/remote-host-scope'
import { useI18n } from '../../i18n/LocaleProvider'
import { useWorktreeDelivery, WorktreeDeliveryModal } from '../project-file/WorktreeDeliveryModals'
import { ScrollArea } from '../ui/ScrollArea'
import { agentName, speakerCrestClasses } from './conversation-view-helpers'

export interface LinkedWorktreeDetailPanelProps {
  readonly action: SessionControlActionSummary
  readonly onClose: () => void
  readonly onOpenSession?: ((sessionId: string, projectId?: string) => void) | undefined
  readonly onArchiveSession?: ((sessionId: string) => void) | undefined
  readonly onDeliveryCompleted?: (() => void) | undefined
  readonly onNotice?: ((message: string) => void) | undefined
  readonly recoveryGeneration?: number | undefined
  readonly remoteConnected?: boolean | undefined
  readonly onRemoteConnectionBlocked?: (() => void) | undefined
}

interface DiffPreviewLine {
  readonly id: string
  readonly kind: 'add' | 'del' | 'context'
  readonly text: string
}

const MAX_PREVIEW_LINES = 80
const MAX_COMPARED_LINES = 400
const NATIVE_INTERACTION_STUB_TITLE = 'Native interaction'

function previewContent(preview: WorkspaceChangeFilePreview | undefined): string | undefined {
  return preview?.status === 'available' ? preview.file.content : undefined
}

function buildCompactDiffLines(
  beforeText: string | undefined,
  afterText: string | undefined,
): readonly DiffPreviewLine[] {
  const beforeLines =
    beforeText !== undefined ? beforeText.split('\n').slice(0, MAX_COMPARED_LINES) : []
  const afterLines =
    afterText !== undefined ? afterText.split('\n').slice(0, MAX_COMPARED_LINES) : []
  if (beforeLines.length === 0 && afterLines.length === 0) return []
  if (beforeLines.length === 0) {
    return afterLines
      .slice(0, MAX_PREVIEW_LINES)
      .map((line, i) => ({ id: `a:${i}`, kind: 'add', text: `+ ${line}` }))
  }
  if (afterLines.length === 0) {
    return beforeLines
      .slice(0, MAX_PREVIEW_LINES)
      .map((line, i) => ({ id: `d:${i}`, kind: 'del', text: `- ${line}` }))
  }

  let prefix = 0
  while (
    prefix < beforeLines.length &&
    prefix < afterLines.length &&
    beforeLines[prefix] === afterLines[prefix]
  ) {
    prefix += 1
  }
  let suffix = 0
  while (
    suffix < beforeLines.length - prefix &&
    suffix < afterLines.length - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1
  }

  const lines: DiffPreviewLine[] = []
  const contextStart = Math.max(0, prefix - 2)
  for (let i = contextStart; i < prefix; i += 1) {
    lines.push({ id: `c1:${i}`, kind: 'context', text: `  ${beforeLines[i] ?? ''}` })
  }
  for (
    let i = prefix;
    i < beforeLines.length - suffix && lines.length < MAX_PREVIEW_LINES;
    i += 1
  ) {
    lines.push({ id: `d:${i}`, kind: 'del', text: `- ${beforeLines[i] ?? ''}` })
  }
  for (let i = prefix; i < afterLines.length - suffix && lines.length < MAX_PREVIEW_LINES; i += 1) {
    lines.push({ id: `a:${i}`, kind: 'add', text: `+ ${afterLines[i] ?? ''}` })
  }
  const suffixStart = afterLines.length - suffix
  const suffixEnd = Math.min(afterLines.length, suffixStart + 2)
  for (let i = suffixStart; i < suffixEnd && lines.length < MAX_PREVIEW_LINES; i += 1) {
    lines.push({ id: `c2:${i}`, kind: 'context', text: `  ${afterLines[i] ?? ''}` })
  }
  return lines
}

/**
 * Right-pane inspector for a linked child worktree session (inside existing ContextInspector).
 * Displays live diff preview, mid-run Steer for non-workflow active turns, and directly reuses
 * Pact's existing Commit -> Squash merge -> Archive & clean delivery flow.
 */
export function LinkedWorktreeDetailPanel({
  action,
  onClose,
  onOpenSession,
  onArchiveSession,
  onDeliveryCompleted,
  onNotice,
  recoveryGeneration = 0,
  remoteConnected = true,
  onRemoteConnectionBlocked,
}: LinkedWorktreeDetailPanelProps): React.JSX.Element {
  const { t } = useI18n()
  const hostKey = useWorkspaceHostKey()
  const targetSessionId = action.targetSessionId ?? undefined
  const live = action.liveTarget
  const branchName = live?.worktreeBranch ?? action.summary.worktreeBranch
  const isArchived = live?.status === 'archived'
  const isMerged = Boolean(live?.worktreeMerged)
  const hasWorktree = Boolean(action.summary.worktreeAttached || branchName)
  const diffRefreshKey = `${targetSessionId ?? ''}:${live?.latestRunStatus ?? ''}:${live?.diffStats?.filesChanged ?? 0}:${isMerged ? 1 : 0}`

  const delivery = useWorktreeDelivery({
    sessionId: targetSessionId,
    hostKey,
    worktreeId: action.summary.worktreeId ?? branchName ?? undefined,
    recoveryGeneration,
    remoteConnected,
    enabled: Boolean(targetSessionId && hasWorktree && !isArchived),
    refreshKey: diffRefreshKey,
  })

  const [diffState, setDiffState] = useState<
    | {
        readonly key: string
        readonly loading: boolean
        readonly files: readonly WorkspaceFileChange[]
        readonly stats?: { readonly additions: number; readonly deletions: number } | undefined
      }
    | undefined
  >(undefined)
  const [selectedPathState, setSelectedPathState] = useState<
    { readonly sessionId: string; readonly path: string } | undefined
  >(undefined)
  const [fileSidesState, setFileSidesState] = useState<
    | {
        readonly key: string
        readonly before?: WorkspaceChangeFilePreview | undefined
        readonly after?: WorkspaceChangeFilePreview | undefined
      }
    | undefined
  >(undefined)

  const [steerText, setSteerText] = useState('')
  const [steering, setSteering] = useState(false)
  const [sentSteers, setSentSteers] = useState<
    readonly { readonly id: string; readonly text: string }[]
  >([])
  const [approvalDetailsState, setApprovalDetailsState] = useState<
    | {
        readonly key: string
        readonly details: Extract<NativeInteractionDetails, { kind: 'approval' }>
      }
    | undefined
  >(undefined)

  const pendingPerm = live?.pendingPermission
  const pendingPermKey = pendingPerm ? `${pendingPerm.operationId}:${pendingPerm.permissionId}` : ''

  useEffect(() => {
    if (!pendingPerm || typeof window.pact?.readNativeInput !== 'function') {
      return undefined
    }
    let active = true
    const loadApproval = async (): Promise<void> => {
      try {
        const res = await window.pact.readNativeInput({
          requestId: pendingPerm.permissionId,
          operationId: pendingPerm.operationId,
        })
        if (!active || !res.ok || res.value.kind !== 'approval') return
        setApprovalDetailsState({ key: pendingPermKey, details: res.value })
      } catch {
        // Fallback to localized text when live approval details are unavailable.
      }
    }
    void loadApproval()
    return () => {
      active = false
    }
  }, [pendingPerm, pendingPermKey])

  const liveApprovalDetails =
    pendingPerm && approvalDetailsState?.key === pendingPermKey
      ? approvalDetailsState.details
      : undefined

  useEffect(() => {
    if (
      !targetSessionId ||
      !hasWorktree ||
      isArchived ||
      typeof window.pact?.readWorkingTreeDiff !== 'function'
    ) {
      return undefined
    }
    let active = true
    const loadDiff = async (): Promise<void> => {
      try {
        const res = await window.pact.readWorkingTreeDiff?.({ sessionId: targetSessionId })
        if (!active) return
        if (res?.ok) {
          setDiffState({
            key: diffRefreshKey,
            loading: false,
            files: res.value.files,
            stats: { additions: res.value.additions, deletions: res.value.deletions },
          })
        } else {
          setDiffState({ key: diffRefreshKey, loading: false, files: [] })
        }
      } catch {
        if (active) {
          setDiffState({ key: diffRefreshKey, loading: false, files: [] })
        }
      }
    }
    void loadDiff()
    return () => {
      active = false
    }
  }, [targetSessionId, hasWorktree, isArchived, diffRefreshKey])

  const diffFiles = useMemo(
    () => (hasWorktree && !isArchived && diffState?.key === diffRefreshKey ? diffState.files : []),
    [hasWorktree, isArchived, diffState, diffRefreshKey],
  )
  const pageStats =
    hasWorktree && !isArchived && diffState?.key === diffRefreshKey ? diffState.stats : undefined
  const diffLoading = Boolean(
    targetSessionId &&
    hasWorktree &&
    !isArchived &&
    typeof window.pact?.readWorkingTreeDiff === 'function' &&
    diffState?.key !== diffRefreshKey,
  )
  const selectedPath = useMemo(() => {
    if (
      targetSessionId &&
      selectedPathState?.sessionId === targetSessionId &&
      diffFiles.some((file) => file.path === selectedPathState.path)
    ) {
      return selectedPathState.path
    }
    return diffFiles[0]?.path
  }, [targetSessionId, selectedPathState, diffFiles])

  const fileSidesKey = `${diffRefreshKey}:${selectedPath ?? ''}`
  useEffect(() => {
    if (
      !targetSessionId ||
      !hasWorktree ||
      !selectedPath ||
      isArchived ||
      typeof window.pact?.readWorkingTreeDiffFile !== 'function'
    ) {
      return undefined
    }
    let active = true
    const loadFileSides = async (): Promise<void> => {
      const [beforeRes, afterRes] = await Promise.all([
        window.pact
          .readWorkingTreeDiffFile?.({
            sessionId: targetSessionId,
            path: selectedPath,
            side: 'before',
          })
          .catch(() => undefined),
        window.pact
          .readWorkingTreeDiffFile?.({
            sessionId: targetSessionId,
            path: selectedPath,
            side: 'after',
          })
          .catch(() => undefined),
      ])
      if (!active) return
      setFileSidesState({
        key: fileSidesKey,
        before: beforeRes?.ok ? beforeRes.value : undefined,
        after: afterRes?.ok ? afterRes.value : undefined,
      })
    }
    void loadFileSides()
    return () => {
      active = false
    }
  }, [targetSessionId, hasWorktree, selectedPath, isArchived, fileSidesKey])

  const fileSides = fileSidesState?.key === fileSidesKey ? fileSidesState : undefined

  const handleSteerSubmit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    const trimmed = steerText.trim()
    if (!trimmed || !targetSessionId || steering) return
    setSteering(true)
    try {
      const clientMessageId = crypto.randomUUID()
      const sendRes = await window.pact.sendConversationMessage({
        sessionId: targetSessionId,
        clientMessageId,
        content: trimmed,
        commentIds: [],
        expectedCommentsRevision: 0,
        freezeDrafts: false,
      })
      if (!sendRes.ok) {
        onNotice?.(sendRes.error.message || t('conversation.linked_worktree.steer_failed'))
        return
      }
      const queuedInputId = sendRes.value.queue?.input?.id
      if (live?.canSteer && queuedInputId && sendRes.value.queue) {
        const steerRes = await window.pact
          .steerQueuedConversationMessage({
            sessionId: targetSessionId,
            inputId: queuedInputId,
            expectedRevision: sendRes.value.queue.revision,
            operationId: crypto.randomUUID(),
          })
          .catch(() => undefined)
        if (!steerRes?.ok) {
          onNotice?.(
            steerRes && !steerRes.ok
              ? steerRes.error.message
              : t('conversation.linked_worktree.steer_failed'),
          )
          return
        }
      }
      setSentSteers((prev) => [...prev.slice(-4), { id: clientMessageId, text: trimmed }])
      setSteerText('')
    } catch {
      onNotice?.(t('conversation.linked_worktree.steer_failed'))
    } finally {
      setSteering(false)
    }
  }

  const additions = pageStats?.additions ?? live?.diffStats?.additions ?? 0
  const deletions = pageStats?.deletions ?? live?.diffStats?.deletions ?? 0
  const deliveryStatus = delivery.status
  const baseBranch = deliveryStatus?.baseRef ?? live?.worktreeBaseRef ?? 'main'
  const dirtyCount = deliveryStatus?.dirtyFileCount ?? diffFiles.length
  const aheadCount = deliveryStatus?.aheadCommitCount ?? 0
  const showCommitButton = !isArchived && hasWorktree && dirtyCount > 0
  const showMergeButton =
    !isArchived &&
    hasWorktree &&
    !isMerged &&
    (aheadCount > 0 || (dirtyCount === 0 && live?.latestRunStatus === 'completed'))
  const showArchiveButton = !isArchived && hasWorktree && isMerged

  const diffPreviewLines = useMemo(
    () =>
      buildCompactDiffLines(previewContent(fileSides?.before), previewContent(fileSides?.after)),
    [fileSides],
  )

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-surface text-primary"
      data-pact-linked-worktree-panel={targetSessionId ?? action.id}
    >
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3.5 py-2.5">
        <span className="min-w-0 flex-1 truncate text-body font-medium text-primary">
          {action.targetSessionTitle}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          {targetSessionId && !action.targetDeleted && onOpenSession ? (
            <button
              type="button"
              onClick={() => onOpenSession(targetSessionId, action.targetProjectId)}
              title={t('conversation.linked_worktree.open_full_session')}
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-control px-2 text-caption font-medium text-focus transition-colors hover:bg-accent-soft focus-visible:outline-2 focus-visible:outline-focus"
            >
              <span>{t('conversation.linked_worktree.open_full_session')}</span>
              <ArrowUpRight aria-hidden="true" className="size-3.5" strokeWidth={1.9} />
            </button>
          ) : null}
          <button
            type="button"
            onClick={onClose}
            aria-label={t('conversation.linked_worktree.close_aria')}
            className="grid size-7 cursor-pointer place-items-center rounded-control text-secondary transition-colors hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
          >
            <X aria-hidden="true" className="size-4" strokeWidth={1.85} />
          </button>
        </div>
      </header>

      <ScrollArea
        axis="y"
        inset="sheet"
        className="min-h-0 flex-1 px-3.5 py-3"
        viewportClassName="flex flex-col gap-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 text-caption text-secondary">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {live?.leadAgentId ? (
              <span
                className={`inline-flex h-5 items-center gap-1.5 rounded-pill px-2 text-[11px] font-medium ${speakerCrestClasses(live.leadAgentId)}`}
              >
                <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
                <span>{agentName(live.leadAgentId)}</span>
              </span>
            ) : null}
            {branchName ? (
              <span className="inline-flex max-w-[24ch] shrink-0 items-center gap-1 rounded-pill border border-border bg-surface-muted px-2 py-0.5 font-mono text-[11px] text-secondary">
                <GitBranch aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.85} />
                <span className="truncate">{branchName}</span>
              </span>
            ) : null}
            {live?.leadModel ? (
              <span className="truncate font-mono text-[11.5px] text-tertiary">
                {live.leadModel}
              </span>
            ) : null}
          </div>
          {additions > 0 || deletions > 0 ? (
            <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[11.5px] tabular-nums">
              <span className="text-status-ready-foreground">+{additions}</span>
              <span className="text-status-danger-foreground">-{deletions}</span>
            </span>
          ) : null}
        </div>

        {pendingPerm ? (
          <div className="flex flex-col gap-1 rounded-xl border border-status-warning/40 bg-status-warning-muted px-3 py-2 text-caption">
            <div className="flex items-center gap-1.5 font-semibold text-status-warning-foreground">
              <ShieldAlert aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={2} />
              <span>{t('conversation.linked_worktree.pending_approval_banner')}</span>
            </div>
            <p className="font-mono text-[11.5px] text-primary">
              {liveApprovalDetails?.detail ||
                pendingPerm.detail ||
                (liveApprovalDetails?.title &&
                liveApprovalDetails.title !== NATIVE_INTERACTION_STUB_TITLE
                  ? liveApprovalDetails.title
                  : pendingPerm.title && pendingPerm.title !== NATIVE_INTERACTION_STUB_TITLE
                    ? pendingPerm.title
                    : t('conversation.linked_worktree.approval_unavailable'))}
            </p>
          </div>
        ) : null}

        {isMerged && !isArchived ? (
          <div className="flex items-center gap-2 rounded-xl border border-status-ready/35 bg-status-ready-muted px-3 py-2 text-caption text-status-ready-foreground">
            <Check aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={2.2} />
            <span>{t('conversation.linked_worktree.merged_ready_note')}</span>
          </div>
        ) : null}

        {sentSteers.map((note) => (
          <div
            key={note.id}
            className="flex items-center gap-2 rounded-lg border border-border bg-surface-muted px-2.5 py-1.5 text-caption text-secondary"
          >
            <Send aria-hidden="true" className="size-3 shrink-0 text-focus" strokeWidth={1.9} />
            <span className="min-w-0 flex-1 break-words text-primary">{note.text}</span>
          </div>
        ))}

        {live?.latestSummary && live.latestSummary !== live.pendingPermission?.title ? (
          <div className="rounded-xl border border-border bg-surface-raised px-3 py-2">
            <div className="mb-1 text-[11px] font-semibold text-tertiary">
              {t('conversation.linked_worktree.summary_heading')}
            </div>
            <p className="text-caption leading-relaxed text-primary">{live.latestSummary}</p>
          </div>
        ) : null}

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between text-[11px] font-semibold text-tertiary">
            <span>{t('conversation.linked_worktree.diff_files_heading')}</span>
            {diffFiles.length > 0 ? (
              <span className="font-mono tabular-nums">{diffFiles.length}</span>
            ) : null}
          </div>

          {diffLoading ? (
            <p className="rounded-xl border border-border bg-surface-raised px-3 py-2.5 text-caption text-tertiary">
              {t('conversation.linked_worktree.diff_loading')}
            </p>
          ) : diffFiles.length === 0 ? (
            <p className="rounded-xl border border-border bg-surface-raised px-3 py-2.5 text-caption text-tertiary">
              {t('conversation.linked_worktree.diff_empty')}
            </p>
          ) : (
            <div className="overflow-hidden rounded-xl border border-border bg-surface-raised">
              <div className="flex flex-wrap gap-1 border-b border-border bg-surface-muted/50 px-2.5 py-1.5">
                {diffFiles.slice(0, 8).map((file) => {
                  const active = file.path === selectedPath
                  return (
                    <button
                      key={file.path}
                      type="button"
                      onClick={() => {
                        if (targetSessionId) {
                          setSelectedPathState({ sessionId: targetSessionId, path: file.path })
                        }
                      }}
                      className={`inline-flex max-w-full cursor-pointer items-center gap-1 rounded-control px-2 py-0.5 font-mono text-[11px] transition-colors ${
                        active
                          ? 'bg-surface font-medium text-primary shadow-xs'
                          : 'text-secondary hover:text-primary'
                      }`}
                    >
                      <FileCode2
                        aria-hidden="true"
                        className="size-3 shrink-0"
                        strokeWidth={1.75}
                      />
                      <span className="truncate">{file.path}</span>
                    </button>
                  )
                })}
              </div>
              {diffPreviewLines.length > 0 ? (
                <ScrollArea
                  as="pre"
                  inset="compact"
                  className="max-h-72 p-2.5"
                  viewportClassName="m-0 font-mono text-[11.5px] leading-relaxed"
                >
                  {diffPreviewLines.map((line) => {
                    const cls =
                      line.kind === 'add'
                        ? 'bg-status-ready-muted/55 text-status-ready-foreground'
                        : line.kind === 'del'
                          ? 'bg-status-danger-muted/55 text-status-danger-foreground'
                          : 'text-secondary'
                    return (
                      <div key={line.id} className={`whitespace-pre px-1 ${cls}`}>
                        {line.text || ' '}
                      </div>
                    )
                  })}
                </ScrollArea>
              ) : null}
            </div>
          )}
        </div>
      </ScrollArea>

      <footer className="shrink-0 border-t border-border bg-surface px-3.5 py-2.5">
        {isArchived ? (
          <p className="text-center text-caption text-status-ready-foreground">
            {t('conversation.linked_worktree.archived_note')}
          </p>
        ) : live?.canSteer ? (
          <form
            onSubmit={(event) => void handleSteerSubmit(event)}
            className="flex items-center gap-1.5"
          >
            <input
              type="text"
              data-pact-linked-worktree-steer-input
              value={steerText}
              onChange={(event) => setSteerText(event.target.value)}
              disabled={steering}
              placeholder={t('conversation.linked_worktree.steer_placeholder')}
              className="h-8 min-w-0 flex-1 rounded-control border border-border bg-surface-raised px-2.5 text-caption text-primary placeholder:text-tertiary focus:border-focus focus:outline-none disabled:opacity-50"
            />
            <button
              type="submit"
              data-pact-linked-worktree-steer-submit
              disabled={steering || !steerText.trim()}
              className="pact-pressable inline-flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-control bg-surface-inverse px-3 text-caption font-medium text-inverse transition-opacity hover:opacity-90 disabled:cursor-default disabled:opacity-45"
            >
              <Send aria-hidden="true" className="size-3" strokeWidth={2} />
              <span>{t('conversation.linked_worktree.steer_send')}</span>
            </button>
          </form>
        ) : showArchiveButton && targetSessionId && onArchiveSession ? (
          <button
            type="button"
            data-pact-linked-worktree-archive
            disabled={!delivery.actionsVerified}
            onClick={() => onArchiveSession(targetSessionId)}
            className="pact-pressable inline-flex h-8 w-full cursor-pointer items-center justify-center gap-1.5 rounded-control border border-border bg-surface-raised px-3 text-caption font-medium text-primary transition-colors hover:bg-row-hover disabled:cursor-default disabled:opacity-45"
          >
            {t('conversation.linked_worktree.archive_and_clean')}
          </button>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            {showCommitButton ? (
              <button
                type="button"
                data-pact-linked-worktree-commit
                disabled={!delivery.actionsVerified}
                onClick={() => delivery.openModal('commit')}
                className="pact-pressable inline-flex h-8 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-control bg-surface-inverse px-3 text-caption font-medium text-inverse transition-opacity hover:opacity-90 disabled:cursor-default disabled:opacity-45"
              >
                {t('conversation.linked_worktree.commit_changes')}
              </button>
            ) : null}
            {showMergeButton ? (
              <button
                type="button"
                data-pact-linked-worktree-merge
                disabled={!delivery.actionsVerified}
                onClick={() => delivery.openModal('merge')}
                className={`pact-pressable inline-flex h-8 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-control px-3 text-caption font-medium transition-opacity hover:opacity-90 disabled:cursor-default disabled:opacity-45 ${
                  showCommitButton
                    ? 'border border-border bg-surface-raised text-primary hover:bg-row-hover'
                    : 'bg-surface-inverse text-inverse'
                }`}
              >
                {t('conversation.linked_worktree.merge_into', { branch: baseBranch })}
              </button>
            ) : null}
          </div>
        )}
      </footer>

      {targetSessionId && delivery.modalMode ? (
        <WorktreeDeliveryModal
          sessionId={targetSessionId}
          mode={delivery.modalMode}
          status={delivery.status}
          loading={delivery.loading}
          inspectError={delivery.error}
          actionsVerified={delivery.actionsVerified}
          remoteConnected={remoteConnected}
          onRemoteConnectionBlocked={onRemoteConnectionBlocked}
          onClose={delivery.closeModal}
          onRefresh={() => delivery.refresh({ force: true })}
          onCompleted={(next) => {
            delivery.acceptStatus(next)
            delivery.closeModal()
            onDeliveryCompleted?.()
          }}
        />
      ) : null}
    </div>
  )
}
