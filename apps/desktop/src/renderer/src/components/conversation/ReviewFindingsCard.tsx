import { AlertCircle, Check, ChevronDown, FileText, MessageSquare, RotateCcw } from 'lucide-react'
import { memo, useEffect, useState } from 'react'

import type {
  AnchoredComment,
  ConversationPage,
  ReviewFindingSeverity,
  ReviewFindingsRepairDispatch,
  RuntimeAgentId,
  SettledReviewFinding,
} from '@pact/contracts'

import { agentDisplayName } from '@pact/contracts'

import type { ProjectFileTarget } from './MessageMarkdown'

type FindingsPage = Extract<ConversationPage, { scope: 'collaboration-findings' }>

export interface ReviewRepairSelection {
  sessionId: string
  reviewRunId: string
  taskId: string
  taskRevision: number
  stage: 'code_review' | 'plan_review'
  repairActor: RuntimeAgentId
  findingIds: readonly string[]
  totalCount: number
  truncatedOrDropped: boolean
}

export function formatReviewRepairScopeLabel(selection: ReviewRepairSelection): string {
  const isPlan = selection.stage === 'plan_review'
  const count = selection.findingIds.length
  if (count === selection.totalCount && !selection.truncatedOrDropped) {
    return isPlan ? `Update plan · all ${count}` : `Fix all ${count}`
  }
  const ids = count <= 3 ? selection.findingIds.join(', ') : `${count} selected`
  return isPlan ? `Update plan · ${ids}` : `Fix ${ids}`
}

export function formatReviewRepairSendLabel(selection: ReviewRepairSelection): string {
  const isPlan = selection.stage === 'plan_review'
  const count = selection.findingIds.length
  if (isPlan) return `Update plan (${count})`
  if (count === selection.totalCount && !selection.truncatedOrDropped) {
    return `Fix all ${count}`
  }
  return `Fix ${count}`
}

function shortFileName(filePath: string): string {
  const parts = filePath.split('/')
  return parts.at(-1) || filePath
}

function formatLocationRange(location: NonNullable<SettledReviewFinding['location']>): string {
  const name = shortFileName(location.file)
  return location.endLine !== location.startLine
    ? `${name}:${location.startLine}-${location.endLine}`
    : `${name}:${location.startLine}`
}

function normalizePosixPath(value: string): string {
  return value.replaceAll('\\', '/').replace(/^(?:\.\/)+/u, '')
}

export function countFindingDraftComments(
  draftComments: readonly AnchoredComment[] | undefined,
  location: SettledReviewFinding['location'],
): number {
  if (!draftComments?.length || !location) return 0
  const targetPath = normalizePosixPath(location.file)
  let count = 0
  for (const comment of draftComments) {
    if (comment.anchor.type !== 'file') continue
    if (normalizePosixPath(comment.anchor.path) !== targetPath) continue
    if (
      comment.anchor.endLine >= location.startLine &&
      comment.anchor.startLine <= location.endLine
    ) {
      count += 1
    }
  }
  return count
}

const SEVERITY_STYLES: Record<
  ReviewFindingSeverity,
  { pillClass: string; dotClass: string; label: string }
> = {
  critical: {
    pillClass: 'bg-status-danger-muted text-status-danger-foreground',
    dotClass: 'bg-status-danger-foreground',
    label: 'Critical',
  },
  high: {
    pillClass: 'bg-status-warning-muted text-status-warning-foreground',
    dotClass: 'bg-status-warning-foreground',
    label: 'High',
  },
  medium: {
    pillClass: 'bg-status-info-muted text-status-info-foreground',
    dotClass: 'bg-status-info-foreground',
    label: 'Medium',
  },
  low: {
    pillClass: 'bg-surface-muted text-secondary',
    dotClass: 'bg-tertiary',
    label: 'Low',
  },
}

function severityStyles(severity: ReviewFindingSeverity): {
  pillClass: string
  dotClass: string
  label: string
} {
  return SEVERITY_STYLES[severity]
}

function repairDispatchSummaryText(
  dispatch: ReviewFindingsRepairDispatch,
  totalCount: number,
): { label: string; className: string } {
  const target =
    dispatch.scope === 'all'
      ? `All ${totalCount}`
      : `${dispatch.selectedFindingIds?.length ?? 0} of ${totalCount}`
  if (dispatch.status === 'running') {
    return {
      label: `Fixing ${target.toLowerCase()}…`,
      className: 'bg-status-info-muted text-status-info-foreground',
    }
  }
  if (dispatch.status === 'completed') {
    return {
      label: `${target} sent to fix`,
      className: 'bg-status-ready-muted text-status-ready-foreground',
    }
  }
  return {
    label:
      dispatch.status === 'stopped' ? `${target} · fix stopped` : `${target} · fix interrupted`,
    className: 'bg-status-warning-muted text-status-warning-foreground',
  }
}

function findingRepairBadge(
  findingId: string,
  dispatch: ReviewFindingsRepairDispatch | undefined,
): { label: string; className: string } | undefined {
  if (!dispatch) return undefined
  const included =
    dispatch.scope === 'all' || Boolean(dispatch.selectedFindingIds?.includes(findingId))
  if (!included) {
    return {
      label: 'Not selected',
      className: 'bg-surface-muted text-tertiary',
    }
  }
  if (dispatch.status === 'running') {
    return {
      label: 'Fixing…',
      className: 'bg-status-info-muted text-status-info-foreground',
    }
  }
  if (dispatch.status === 'completed') {
    return {
      label: 'Sent to fix',
      className: 'bg-status-ready-muted text-status-ready-foreground',
    }
  }
  return {
    label: dispatch.status === 'stopped' ? 'Fix stopped' : 'Fix interrupted',
    className: 'bg-status-warning-muted text-status-warning-foreground',
  }
}

const MAX_FINDINGS_PAGE_CACHE = 16
const FINDINGS_PAGE_CACHE_TTL_MS = 30_000
const findingsPageCache = new Map<string, { page: FindingsPage; storedAt: number }>()
const findingsPageInFlight = new Map<
  string,
  Promise<{ ok: true; page: FindingsPage } | { ok: false; error: string }>
>()

function readCachedFindingsPage(key: string): FindingsPage | undefined {
  const entry = findingsPageCache.get(key)
  if (!entry) return undefined
  if (Date.now() - entry.storedAt > FINDINGS_PAGE_CACHE_TTL_MS) {
    findingsPageCache.delete(key)
    return undefined
  }
  findingsPageCache.delete(key)
  findingsPageCache.set(key, entry)
  return entry.page
}

function storeCachedFindingsPage(key: string, page: FindingsPage): void {
  findingsPageCache.delete(key)
  findingsPageCache.set(key, { page, storedAt: Date.now() })
  while (findingsPageCache.size > MAX_FINDINGS_PAGE_CACHE) {
    const oldest = findingsPageCache.keys().next().value
    if (oldest === undefined) break
    findingsPageCache.delete(oldest)
  }
}

function fetchFindingsPageShared(
  sessionId: string,
  runId: string,
  cacheKey: string,
  bypassCache: boolean,
): Promise<{ ok: true; page: FindingsPage } | { ok: false; error: string }> {
  if (bypassCache) {
    findingsPageCache.delete(cacheKey)
  } else {
    const cached = readCachedFindingsPage(cacheKey)
    if (cached) return Promise.resolve({ ok: true, page: cached })
    const existing = findingsPageInFlight.get(cacheKey)
    if (existing) return existing
  }
  const promise = window.pact
    .getConversation({
      scope: 'collaboration-findings',
      sessionId,
      runId,
    })
    .then((response): { ok: true; page: FindingsPage } | { ok: false; error: string } => {
      if (response.ok && response.value.scope === 'collaboration-findings') {
        storeCachedFindingsPage(cacheKey, response.value)
        return { ok: true, page: response.value }
      }
      return {
        ok: false,
        error: response.ok ? 'Review findings could not be loaded.' : response.error.message,
      }
    })
    .catch((): { ok: false; error: string } => ({
      ok: false,
      error: 'Review findings could not be loaded.',
    }))
    .finally(() => {
      if (findingsPageInFlight.get(cacheKey) === promise) {
        findingsPageInFlight.delete(cacheKey)
      }
    })
  findingsPageInFlight.set(cacheKey, promise)
  return promise
}

function useReviewFindingsPage(
  sessionId: string,
  runId: string,
  enabled: boolean,
  refreshKey: string,
): {
  page: FindingsPage | undefined
  loading: boolean
  error: string
  retry: () => void
} {
  const [state, setState] = useState<{
    sessionId: string
    runId: string
    page?: FindingsPage | undefined
    error: string
  }>({ sessionId, runId, error: '' })
  const [attempt, setAttempt] = useState(0)
  const cacheKey = `${sessionId}:${runId}:${refreshKey}`
  const requestKey = `${cacheKey}:${attempt}`

  useEffect(() => {
    if (!enabled) return undefined
    let active = true
    const capturedKey = requestKey
    void fetchFindingsPageShared(sessionId, runId, cacheKey, attempt > 0).then((result) => {
      if (!active || capturedKey !== requestKey) return undefined
      if (result.ok) {
        setState({ sessionId, runId, page: result.page, error: '' })
      } else {
        setState((prev) => ({
          sessionId,
          runId,
          page: prev.sessionId === sessionId && prev.runId === runId ? prev.page : undefined,
          error: result.error,
        }))
      }
      return undefined
    })
    return () => {
      active = false
    }
  }, [sessionId, runId, enabled, cacheKey, attempt, requestKey])

  const matches = state.sessionId === sessionId && state.runId === runId
  const currentPage = matches ? state.page : undefined
  const currentError = matches ? state.error : ''

  return {
    page: currentPage,
    loading: enabled && !currentPage && !currentError,
    error: currentError,
    retry: () => setAttempt((value) => value + 1),
  }
}

function buildSelectionPayload(
  meta: {
    sessionId: string
    reviewRunId: string
    taskId: string
    taskRevision: number
    stage: 'code_review' | 'plan_review'
    repairActor: RuntimeAgentId
  },
  page: FindingsPage,
  nextIds: readonly string[],
): ReviewRepairSelection | undefined {
  if (nextIds.length === 0) return undefined
  const idSet = new Set(nextIds)
  const ordered = page.findings.filter((item) => idSet.has(item.id)).map((item) => item.id)
  if (ordered.length === 0) return undefined
  return {
    ...meta,
    findingIds: ordered,
    totalCount: page.findings.length,
    truncatedOrDropped: page.truncated || page.droppedCount > 0,
  }
}

function FindingsCurrencyBanner({
  currency,
  workspaceState,
  compact = false,
}: {
  currency: FindingsPage['currency']
  workspaceState: FindingsPage['workspaceState']
  compact?: boolean
}): React.JSX.Element | null {
  const layoutClass = compact
    ? 'flex items-center gap-2 border-t border-border px-3 py-1.5 text-caption'
    : 'flex items-center gap-2 border-b border-border px-3.5 py-2 text-caption'
  if (currency === 'superseded_by_changes') {
    return (
      <div className={`${layoutClass} bg-status-warning-muted text-status-warning-foreground`}>
        <AlertCircle aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.8} />
        <span>
          Workspace files changed after this review. Clicking Modified anchors opens live files
          without guessing shifted line numbers.
        </span>
      </div>
    )
  }
  if (currency === 'superseded_by_restore' || workspaceState === 'worktree_removed') {
    return (
      <div className={`${layoutClass} bg-surface-muted text-secondary`}>
        <RotateCcw aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.8} />
        <span>
          {workspaceState === 'worktree_removed'
            ? 'Worktree removed. Original findings remain readable; jump and comment actions are unavailable.'
            : 'Superseded by checkpoint restore. Original findings remain readable.'}
        </span>
      </div>
    )
  }
  return null
}

function FindingCheckbox({
  findingId,
  title,
  checked,
  onToggle,
}: {
  findingId: string
  title: string
  checked: boolean
  onToggle: () => void
}): React.JSX.Element {
  return (
    <label className="relative mt-0.5 grid size-4 shrink-0 cursor-pointer place-items-center">
      <input
        type="checkbox"
        checked={checked}
        aria-label={`Select ${findingId}: ${title}`}
        onChange={onToggle}
        className="peer sr-only"
      />
      <span
        aria-hidden="true"
        className={`grid size-4 place-items-center rounded-[5px] border transition-colors peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-focus ${
          checked
            ? 'border-focus bg-focus text-white'
            : 'border-border-strong bg-surface-raised hover:border-focus'
        }`}
      >
        {checked ? <Check aria-hidden="true" className="size-3" strokeWidth={3} /> : null}
      </span>
    </label>
  )
}

function FindingLocationActions({
  finding,
  fileDisabled,
  commentingDisabled,
  draftCount,
  onOpenProjectFile,
  compact = false,
}: {
  finding: FindingsPage['findings'][number]
  fileDisabled: boolean
  commentingDisabled: boolean
  draftCount: number
  onOpenProjectFile: (target: ProjectFileTarget) => void
  compact?: boolean
}): React.JSX.Element {
  const textSize = compact ? 'text-[11px]' : 'text-[11.5px]'
  return (
    <div className={`flex flex-wrap items-center gap-2 ${compact ? '' : 'pt-0.5'}`}>
      {finding.location ? (
        <>
          <button
            type="button"
            disabled={fileDisabled}
            title={`${finding.location.file}:${finding.location.startLine}`}
            onClick={() =>
              onOpenProjectFile(
                finding.changedAfterReview
                  ? { path: finding.location!.file }
                  : {
                      path: finding.location!.file,
                      lineStart: finding.location!.startLine,
                      lineEnd: finding.location!.endLine,
                      clampLineRange: true,
                    },
              )
            }
            className={`-ml-1.5 inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 font-mono ${textSize} text-secondary transition-colors hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-45`}
          >
            {compact ? null : (
              <FileText
                aria-hidden="true"
                className="size-3 shrink-0 opacity-75"
                strokeWidth={1.8}
              />
            )}
            <span>{formatLocationRange(finding.location)}</span>
          </button>
          {finding.changedAfterReview ? (
            <span className="rounded-md bg-status-warning-muted px-1.5 py-0.5 text-[10.5px] font-medium text-status-warning-foreground">
              Modified
            </span>
          ) : null}
          <button
            type="button"
            disabled={fileDisabled || commentingDisabled}
            onClick={() =>
              onOpenProjectFile({
                path: finding.location!.file,
                autoComment: {
                  findingId: finding.id,
                  startLine: finding.location!.startLine,
                  endLine: finding.location!.endLine,
                  changedAfterReview: Boolean(finding.changedAfterReview),
                },
              })
            }
            className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 ${textSize} font-medium transition-colors focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-45 ${
              draftCount > 0
                ? 'bg-status-info-muted text-status-info-foreground'
                : 'text-tertiary hover:bg-surface-muted hover:text-primary'
            }`}
          >
            {compact ? null : (
              <MessageSquare aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.8} />
            )}
            <span>
              {draftCount > 0
                ? `${draftCount} ${draftCount === 1 ? 'comment' : 'comments'}`
                : 'Comment'}
            </span>
          </button>
        </>
      ) : compact ? (
        <span className="text-[11px] text-tertiary">
          {finding.locationStatus === 'invalid_location'
            ? 'Invalid file path'
            : 'Plan-level finding'}
        </span>
      ) : finding.locationStatus === 'invalid_location' ? (
        <span className="text-[11px] text-tertiary">Invalid file path · Jump unavailable</span>
      ) : null}
    </div>
  )
}

export interface ReviewFindingsCardProps {
  sessionId: string
  runId: string
  taskId: string
  taskRevision: number
  stage: 'code_review' | 'plan_review'
  repairActor: RuntimeAgentId
  historical: boolean
  canSelect: boolean
  refreshKey: string
  expectedTotalCount: number
  selection?: ReviewRepairSelection | undefined
  onSelectionChange?: ((next: ReviewRepairSelection | undefined) => void) | undefined
  draftComments?: readonly AnchoredComment[] | undefined
  onOpenProjectFile: (target: ProjectFileTarget) => void
  commentingDisabled?: boolean | undefined
}

export const ReviewFindingsCard = memo(function ReviewFindingsCard({
  sessionId,
  runId,
  taskId,
  taskRevision,
  stage,
  repairActor,
  historical,
  canSelect,
  refreshKey,
  expectedTotalCount,
  selection,
  onSelectionChange,
  draftComments,
  onOpenProjectFile,
  commentingDisabled = false,
}: ReviewFindingsCardProps): React.JSX.Element | null {
  const { page, loading, error, retry } = useReviewFindingsPage(
    sessionId,
    runId,
    expectedTotalCount > 0,
    refreshKey,
  )
  const [userExpanded, setUserExpanded] = useState<boolean | undefined>(undefined)

  if (expectedTotalCount <= 0) return null
  if (error && !page) {
    return (
      <div
        role="alert"
        className="mt-2 flex items-center gap-2 rounded-xl border border-border bg-surface-raised px-3 py-2 text-caption text-status-danger-foreground"
      >
        <AlertCircle aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.75} />
        <span>{error}</span>
        <button
          type="button"
          className="cursor-pointer font-medium text-primary underline underline-offset-2"
          onClick={retry}
        >
          Retry
        </button>
      </div>
    )
  }
  if (!page) {
    if (!loading) return null
    return (
      <div
        aria-busy="true"
        className="mt-2 rounded-xl border border-border bg-surface-raised px-3 py-2 text-caption text-secondary"
      >
        Loading {expectedTotalCount} review {expectedTotalCount === 1 ? 'finding' : 'findings'}…
      </div>
    )
  }
  if (page.findings.length === 0) return null

  const defaultExpanded = !historical && page.currency === 'current'
  const expanded = userExpanded ?? defaultExpanded
  const activeIds = new Set(selection?.reviewRunId === runId ? selection.findingIds : [])
  const blocking = page.findings.filter((item) => item.blocking)
  const suggestions = page.findings.filter((item) => !item.blocking)
  const selectionMeta = {
    sessionId,
    reviewRunId: runId,
    taskId,
    taskRevision,
    stage,
    repairActor,
  }
  const updateIds = (ids: readonly string[]): void => {
    onSelectionChange?.(buildSelectionPayload(selectionMeta, page, ids))
  }
  const toggleFinding = (id: string): void => {
    const next = new Set(activeIds)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    updateIds([...next])
  }

  const dispatchSummary =
    !canSelect && page.repairDispatch
      ? repairDispatchSummaryText(page.repairDispatch, page.findings.length)
      : undefined
  const metaBadge =
    page.truncated || page.droppedCount > 0
      ? page.truncated
        ? `Top ${page.findings.length}${page.droppedCount > 0 ? ` · ${page.droppedCount} unparsed` : ''}`
        : `${page.droppedCount} unparsed`
      : undefined

  const renderGroup = (label: string, items: readonly SettledReviewFinding[]) => {
    if (items.length === 0) return null
    return (
      <div key={label}>
        <div className="flex items-center justify-between border-b border-border bg-surface-muted px-3.5 py-1 text-[11px] font-medium text-tertiary">
          <span>{label}</span>
          <span className="tabular-nums">{items.length}</span>
        </div>
        <div>
          {items.map((finding) => {
            const sev = severityStyles(finding.severity)
            const checked = canSelect && activeIds.has(finding.id)
            const fileDisabled =
              page.workspaceState === 'worktree_removed' ||
              !finding.location ||
              finding.locationStatus === 'invalid_location'
            const draftCount = countFindingDraftComments(draftComments, finding.location)
            const historyBadge = !canSelect
              ? findingRepairBadge(finding.id, page.repairDispatch)
              : undefined

            return (
              <div
                key={finding.id}
                data-pact-finding-id={finding.id}
                data-selected={checked}
                className={`flex items-start gap-2.5 border-b border-border px-3.5 py-2.5 last:border-b-0 ${
                  checked ? 'bg-focus/7' : ''
                }`}
              >
                {canSelect ? (
                  <FindingCheckbox
                    findingId={finding.id}
                    title={finding.title}
                    checked={checked}
                    onToggle={() => toggleFinding(finding.id)}
                  />
                ) : null}

                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={`inline-flex shrink-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium ${sev.pillClass}`}
                    >
                      <span
                        aria-hidden="true"
                        className={`size-1.5 rounded-full ${sev.dotClass}`}
                      />
                      {sev.label}
                    </span>
                    <span className="min-w-0 break-words text-[13px] font-medium leading-snug text-primary">
                      {finding.title}
                    </span>
                    {historyBadge ? (
                      <span
                        className={`inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-[10.5px] font-medium ${historyBadge.className}`}
                      >
                        {historyBadge.label}
                      </span>
                    ) : null}
                    <span className="ml-auto shrink-0 font-mono text-[11px] tabular-nums text-tertiary">
                      {finding.id}
                      {finding.confidence !== undefined
                        ? ` · ${Math.round(finding.confidence * 100)}%`
                        : ''}
                    </span>
                  </div>

                  <p className="break-words text-caption leading-[1.48] text-secondary">
                    {finding.body}
                  </p>

                  {finding.recommendation ? (
                    <p className="break-words text-caption leading-[1.45] text-secondary">
                      <span className="font-medium text-primary">Fix:</span>{' '}
                      {finding.recommendation}
                    </p>
                  ) : null}

                  <FindingLocationActions
                    finding={finding}
                    fileDisabled={fileDisabled}
                    commentingDisabled={commentingDisabled}
                    draftCount={draftCount}
                    onOpenProjectFile={onOpenProjectFile}
                  />
                </div>
              </div>
            )
          })}
        </div>
      </div>
    )
  }

  return (
    <div
      data-pact-review-findings={runId}
      className="mt-2 overflow-hidden rounded-xl border border-border bg-surface-raised"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-muted px-3.5 py-2">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setUserExpanded(!expanded)}
          className="inline-flex cursor-pointer items-center gap-1.5 text-caption font-medium text-primary focus-visible:outline-2 focus-visible:outline-focus"
        >
          <ChevronDown
            aria-hidden="true"
            className={`size-3.5 shrink-0 text-secondary transition-transform duration-150 ${
              expanded ? '' : '-rotate-90'
            }`}
            strokeWidth={2}
          />
          <span className="tabular-nums">
            {page.findings.length} {page.findings.length === 1 ? 'finding' : 'findings'} ·{' '}
            {page.blockingCount} blocking
          </span>
          {metaBadge ? (
            <span className="rounded-md border border-border bg-surface-raised px-1.5 py-0.5 text-[11px] font-normal text-secondary">
              {metaBadge}
            </span>
          ) : null}
          {dispatchSummary ? (
            <span
              className={`rounded-md px-1.5 py-0.5 text-[11px] font-medium ${dispatchSummary.className}`}
            >
              {dispatchSummary.label}
            </span>
          ) : null}
        </button>

        {canSelect ? (
          <div className="flex items-center gap-1 text-[11.5px]">
            {activeIds.size > 0 ? (
              <span className="mr-1 font-medium tabular-nums text-focus">
                {activeIds.size} selected
              </span>
            ) : null}
            {blocking.length > 0 ? (
              <button
                type="button"
                onClick={() => {
                  setUserExpanded(true)
                  updateIds(blocking.map((item) => item.id))
                }}
                className="cursor-pointer rounded-md px-1.5 py-0.5 font-medium text-secondary hover:bg-surface-raised hover:text-primary"
              >
                Blocking
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => {
                setUserExpanded(true)
                updateIds(page.findings.map((item) => item.id))
              }}
              className="cursor-pointer rounded-md px-1.5 py-0.5 font-medium text-secondary hover:bg-surface-raised hover:text-primary"
            >
              {page.truncated || page.droppedCount > 0 ? 'All shown' : 'All'}
            </button>
            {activeIds.size > 0 ? (
              <button
                type="button"
                onClick={() => updateIds([])}
                className="cursor-pointer rounded-md px-1.5 py-0.5 font-medium text-tertiary hover:bg-surface-raised hover:text-primary"
              >
                None
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      <FindingsCurrencyBanner currency={page.currency} workspaceState={page.workspaceState} />

      {expanded ? (
        <div>
          {renderGroup('Blocking', blocking)}
          {renderGroup('Suggestions', suggestions)}
        </div>
      ) : null}
    </div>
  )
})

export interface ActiveReviewDockProps {
  sessionId: string
  reviewRunId: string
  taskId: string
  taskRevision: number
  stage: 'code_review' | 'plan_review'
  repairActor: RuntimeAgentId
  repairActorLabel?: string | undefined
  refreshKey: string
  selection?: ReviewRepairSelection | undefined
  hasComposerDraft: boolean
  disabled: boolean
  fixing: boolean
  draftComments?: readonly AnchoredComment[] | undefined
  onSelectionChange: (next: ReviewRepairSelection | undefined) => void
  onFixAll: () => void
  onOpenProjectFile: (target: ProjectFileTarget) => void
  commentingDisabled?: boolean | undefined
}

export const ActiveReviewDock = memo(function ActiveReviewDock({
  sessionId,
  reviewRunId,
  taskId,
  taskRevision,
  stage,
  repairActor,
  repairActorLabel,
  refreshKey,
  selection,
  hasComposerDraft,
  disabled,
  fixing,
  draftComments,
  onSelectionChange,
  onFixAll,
  onOpenProjectFile,
  commentingDisabled = false,
}: ActiveReviewDockProps): React.JSX.Element | null {
  const { page } = useReviewFindingsPage(sessionId, reviewRunId, true, refreshKey)
  const [expanded, setExpanded] = useState(true)

  if (!page || page.findings.length === 0) return null

  const activeIds = new Set(selection?.reviewRunId === reviewRunId ? selection.findingIds : [])
  const blocking = page.findings.filter((item) => item.blocking)
  const selectionMeta = {
    sessionId,
    reviewRunId,
    taskId,
    taskRevision,
    stage,
    repairActor,
  }
  const updateIds = (ids: readonly string[]): void => {
    onSelectionChange(buildSelectionPayload(selectionMeta, page, ids))
  }
  const toggleFinding = (id: string): void => {
    const next = new Set(activeIds)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    updateIds([...next])
  }
  const isPlan = stage === 'plan_review'
  const actorLabel = repairActorLabel ?? agentDisplayName(repairActor)

  return (
    <section
      aria-label="Unresolved review findings"
      data-pact-active-review-dock={reviewRunId}
      className="overflow-hidden rounded-xl border border-border-strong bg-surface-raised shadow-island"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 bg-surface-muted px-3 py-1.5">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
          className="inline-flex cursor-pointer items-center gap-2 text-caption font-medium text-primary focus-visible:outline-2 focus-visible:outline-focus"
        >
          <ChevronDown
            aria-hidden="true"
            className={`size-3.5 shrink-0 text-secondary transition-transform duration-150 ${
              expanded ? '' : '-rotate-90'
            }`}
            strokeWidth={2}
          />
          <span
            aria-hidden="true"
            className="size-1.5 shrink-0 rounded-full bg-status-warning-foreground"
          />
          <span className="tabular-nums">
            Unresolved review · {page.findings.length}{' '}
            {page.findings.length === 1 ? 'finding' : 'findings'} ({page.blockingCount} blocking)
          </span>
          {page.truncated || page.droppedCount > 0 ? (
            <span className="rounded-md bg-surface-raised px-1.5 py-0.5 text-[10.5px] font-medium tabular-nums text-secondary">
              {page.totalCount > page.findings.length
                ? `Showing ${page.findings.length} of ${page.totalCount}`
                : `${page.droppedCount} truncated`}
            </span>
          ) : null}
          {activeIds.size > 0 ? (
            <span className="font-medium tabular-nums text-focus">{activeIds.size} selected</span>
          ) : (
            <span className="hidden text-secondary sm:inline">
              {isPlan ? 'No plan update yet' : 'No code changes yet'}
            </span>
          )}
        </button>

        <div className="flex items-center gap-1 text-[11.5px]">
          {blocking.length > 0 ? (
            <button
              type="button"
              onClick={() => {
                setExpanded(true)
                updateIds(blocking.map((item) => item.id))
              }}
              className="cursor-pointer rounded-md px-1.5 py-0.5 font-medium text-secondary hover:bg-surface-raised hover:text-primary"
            >
              Blocking
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => {
              setExpanded(true)
              updateIds(page.findings.map((item) => item.id))
            }}
            className="cursor-pointer rounded-md px-1.5 py-0.5 font-medium text-secondary hover:bg-surface-raised hover:text-primary"
          >
            {page.truncated || page.droppedCount > 0 ? 'All shown' : 'All'}
          </button>
          {activeIds.size > 0 ? (
            <button
              type="button"
              onClick={() => updateIds([])}
              className="cursor-pointer rounded-md px-1.5 py-0.5 font-medium text-tertiary hover:bg-surface-raised hover:text-primary"
            >
              None
            </button>
          ) : null}
          {activeIds.size === 0 ? (
            <button
              type="button"
              disabled={disabled || fixing}
              onClick={onFixAll}
              className={`pact-pressable ml-1 inline-flex h-7 cursor-pointer items-center rounded-lg px-2.5 text-caption font-medium disabled:cursor-default disabled:opacity-40 ${
                hasComposerDraft
                  ? 'border border-border-strong bg-surface-raised text-primary hover:bg-surface-muted'
                  : 'bg-surface-inverse text-inverse hover:opacity-90'
              }`}
            >
              {fixing
                ? 'Sending…'
                : isPlan
                  ? `Update plan · ${actorLabel}`
                  : `Fix all · ${actorLabel}`}
            </button>
          ) : null}
        </div>
      </div>

      <FindingsCurrencyBanner
        currency={page.currency}
        workspaceState={page.workspaceState}
        compact
      />

      {expanded ? (
        <div className="max-h-56 overflow-y-auto border-t border-border">
          {page.findings.map((finding) => {
            const sev = severityStyles(finding.severity)
            const checked = activeIds.has(finding.id)
            const fileDisabled =
              page.workspaceState === 'worktree_removed' ||
              !finding.location ||
              finding.locationStatus === 'invalid_location'
            const draftCount = countFindingDraftComments(draftComments, finding.location)

            return (
              <div
                key={finding.id}
                data-selected={checked}
                className={`flex items-start gap-2.5 border-b border-border px-3 py-2 last:border-b-0 ${
                  checked ? 'bg-focus/7' : ''
                }`}
              >
                <FindingCheckbox
                  findingId={finding.id}
                  title={finding.title}
                  checked={checked}
                  onToggle={() => toggleFinding(finding.id)}
                />

                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={`inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium ${sev.pillClass}`}
                    >
                      <span
                        aria-hidden="true"
                        className={`size-1.5 rounded-full ${sev.dotClass}`}
                      />
                      {sev.label}
                    </span>
                    <span className="min-w-0 break-words text-[12.5px] font-medium leading-snug text-primary">
                      {finding.title}
                    </span>
                    <span className="ml-auto shrink-0 font-mono text-[11px] text-tertiary">
                      {finding.id}
                    </span>
                  </div>

                  <FindingLocationActions
                    finding={finding}
                    fileDisabled={fileDisabled}
                    commentingDisabled={commentingDisabled}
                    draftCount={draftCount}
                    onOpenProjectFile={onOpenProjectFile}
                    compact
                  />
                </div>
              </div>
            )
          })}
        </div>
      ) : null}
    </section>
  )
})
