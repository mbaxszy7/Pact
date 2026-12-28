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
import type { I18nRuntime } from '@pact/i18n'

import { agentDisplayName } from '@pact/contracts'

import type { ProjectFileTarget } from './MessageMarkdown'

import { useWorkspaceHostKey } from '../../app/remote-host-scope'
import { useI18n } from '../../i18n/LocaleProvider'
import { formatLocalizedError, isRemoteConnectionFailure } from '../../rpc-result'
import { ScrollArea } from '../ui/ScrollArea'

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

export function formatReviewRepairScopeLabel(
  selection: ReviewRepairSelection,
  t?: I18nRuntime['t'],
): string {
  const isPlan = selection.stage === 'plan_review'
  const count = selection.findingIds.length
  if (count === selection.totalCount && !selection.truncatedOrDropped) {
    if (t) {
      return isPlan
        ? t('conversation.findings.scope.update_plan_all', { count })
        : t('conversation.findings.scope.fix_all', { count })
    }
    return isPlan ? `Update plan · all ${count}` : `Fix all ${count}`
  }
  const ids =
    count <= 3
      ? selection.findingIds.join(', ')
      : t
        ? t('conversation.findings.scope.selected_count', { count })
        : `${count} selected`
  if (t) {
    return isPlan
      ? t('conversation.findings.scope.update_plan_ids', { ids })
      : t('conversation.findings.scope.fix_ids', { ids })
  }
  return isPlan ? `Update plan · ${ids}` : `Fix ${ids}`
}

export function formatReviewRepairSendLabel(
  selection: ReviewRepairSelection,
  t?: I18nRuntime['t'],
): string {
  const isPlan = selection.stage === 'plan_review'
  const count = selection.findingIds.length
  if (isPlan) {
    return t ? t('conversation.findings.send.update_plan', { count }) : `Update plan (${count})`
  }
  if (count === selection.totalCount && !selection.truncatedOrDropped) {
    return t ? t('conversation.findings.scope.fix_all', { count }) : `Fix all ${count}`
  }
  return t ? t('conversation.findings.send.fix_count', { count }) : `Fix ${count}`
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

function countFindingDraftComments(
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
  {
    pillClass: string
    dotClass: string
    labelKey:
      | 'conversation.findings.severity.critical'
      | 'conversation.findings.severity.high'
      | 'conversation.findings.severity.medium'
      | 'conversation.findings.severity.low'
  }
> = {
  critical: {
    pillClass: 'bg-status-danger-muted text-status-danger-foreground',
    dotClass: 'bg-status-danger-foreground',
    labelKey: 'conversation.findings.severity.critical',
  },
  high: {
    pillClass: 'bg-status-warning-muted text-status-warning-foreground',
    dotClass: 'bg-status-warning-foreground',
    labelKey: 'conversation.findings.severity.high',
  },
  medium: {
    pillClass: 'bg-status-info-muted text-status-info-foreground',
    dotClass: 'bg-status-info-foreground',
    labelKey: 'conversation.findings.severity.medium',
  },
  low: {
    pillClass: 'bg-surface-muted text-secondary',
    dotClass: 'bg-tertiary',
    labelKey: 'conversation.findings.severity.low',
  },
}

function severityStyles(
  severity: ReviewFindingSeverity,
  t: I18nRuntime['t'],
): {
  pillClass: string
  dotClass: string
  label: string
} {
  const entry = SEVERITY_STYLES[severity]
  return {
    pillClass: entry.pillClass,
    dotClass: entry.dotClass,
    label: t(entry.labelKey),
  }
}

function repairDispatchSummaryText(
  dispatch: ReviewFindingsRepairDispatch,
  totalCount: number,
  t: I18nRuntime['t'],
): { label: string; className: string } {
  const selected = dispatch.selectedFindingIds?.length ?? 0
  if (dispatch.status === 'running') {
    return {
      label:
        dispatch.scope === 'all'
          ? t('conversation.findings.dispatch.fixing_all', { total: totalCount })
          : t('conversation.findings.dispatch.fixing_of', { selected, total: totalCount }),
      className: 'bg-status-info-muted text-status-info-foreground',
    }
  }
  const target =
    dispatch.scope === 'all'
      ? t('conversation.findings.dispatch.all_count', { total: totalCount })
      : t('conversation.findings.dispatch.of_count', { selected, total: totalCount })
  if (dispatch.status === 'completed') {
    return {
      label: t('conversation.findings.dispatch.sent_to_fix', { target }),
      className: 'bg-status-ready-muted text-status-ready-foreground',
    }
  }
  return {
    label:
      dispatch.status === 'stopped'
        ? t('conversation.findings.dispatch.fix_stopped', { target })
        : t('conversation.findings.dispatch.fix_interrupted', { target }),
    className: 'bg-status-warning-muted text-status-warning-foreground',
  }
}

function findingRepairBadge(
  findingId: string,
  dispatch: ReviewFindingsRepairDispatch | undefined,
  t: I18nRuntime['t'],
): { label: string; className: string } | undefined {
  if (!dispatch) return undefined
  const included =
    dispatch.scope === 'all' || Boolean(dispatch.selectedFindingIds?.includes(findingId))
  if (!included) {
    return {
      label: t('conversation.findings.badge.not_selected'),
      className: 'bg-surface-muted text-tertiary',
    }
  }
  if (dispatch.status === 'running') {
    return {
      label: t('conversation.findings.badge.fixing'),
      className: 'bg-status-info-muted text-status-info-foreground',
    }
  }
  if (dispatch.status === 'completed') {
    return {
      label: t('conversation.findings.badge.sent_to_fix'),
      className: 'bg-status-ready-muted text-status-ready-foreground',
    }
  }
  return {
    label:
      dispatch.status === 'stopped'
        ? t('conversation.findings.badge.fix_stopped')
        : t('conversation.findings.badge.fix_interrupted'),
    className: 'bg-status-warning-muted text-status-warning-foreground',
  }
}

const MAX_FINDINGS_PAGE_CACHE = 16
const FINDINGS_PAGE_CACHE_TTL_MS = 30_000
const findingsPageCache = new Map<string, { page: FindingsPage; storedAt: number }>()
const findingsPageInFlight = new Map<
  string,
  Promise<
    | { ok: true; page: FindingsPage }
    | { ok: false; error: string; remoteConnectionFailure?: boolean | undefined }
  >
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
  fallbackError: string,
  tKey: (key: string, params?: Record<string, string | number | boolean>) => string | undefined,
): Promise<
  | { ok: true; page: FindingsPage }
  | { ok: false; error: string; remoteConnectionFailure?: boolean | undefined }
> {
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
    .then(
      (
        response,
      ):
        | { ok: true; page: FindingsPage }
        | { ok: false; error: string; remoteConnectionFailure?: boolean | undefined } => {
        if (response.ok && response.value.scope === 'collaboration-findings') {
          storeCachedFindingsPage(cacheKey, response.value)
          return { ok: true, page: response.value }
        }
        if (!response.ok && isRemoteConnectionFailure(response.error)) {
          return { ok: false, error: '', remoteConnectionFailure: true }
        }
        return {
          ok: false,
          error: response.ok
            ? fallbackError
            : formatLocalizedError(response.error, tKey, fallbackError),
        }
      },
    )
    .catch((): { ok: false; error: string; remoteConnectionFailure?: boolean | undefined } => ({
      ok: false,
      error: fallbackError,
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
  const { t, tKey } = useI18n()
  const hostKey = useWorkspaceHostKey()
  const [state, setState] = useState<{
    hostKey: string
    sessionId: string
    runId: string
    page?: FindingsPage | undefined
    error: string
    suppressed?: boolean | undefined
  }>({ hostKey, sessionId, runId, error: '' })
  const [attempt, setAttempt] = useState(0)
  const cacheKey = `${hostKey}:${sessionId}:${runId}:${refreshKey}`
  const requestKey = `${cacheKey}:${attempt}`
  const fallbackError = t('conversation.findings.load_failed')

  useEffect(() => {
    if (!enabled) return undefined
    let active = true
    const capturedKey = requestKey
    void fetchFindingsPageShared(sessionId, runId, cacheKey, attempt > 0, fallbackError, tKey).then(
      (result) => {
        if (!active || capturedKey !== requestKey) return undefined
        if (result.ok) {
          setState({ hostKey, sessionId, runId, page: result.page, error: '', suppressed: false })
        } else {
          setState((prev) => ({
            hostKey,
            sessionId,
            runId,
            page:
              prev.hostKey === hostKey && prev.sessionId === sessionId && prev.runId === runId
                ? prev.page
                : undefined,
            error: result.remoteConnectionFailure ? '' : result.error,
            suppressed: Boolean(result.remoteConnectionFailure),
          }))
        }
        return undefined
      },
    )
    return () => {
      active = false
    }
  }, [hostKey, sessionId, runId, enabled, cacheKey, attempt, requestKey, fallbackError, tKey])

  const matches =
    state.hostKey === hostKey && state.sessionId === sessionId && state.runId === runId
  const currentPage = matches ? state.page : undefined
  const currentError = matches ? state.error : ''
  const currentSuppressed = matches ? Boolean(state.suppressed) : false

  return {
    page: currentPage,
    loading: enabled && !currentPage && !currentError && !currentSuppressed,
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
  const { t } = useI18n()
  const layoutClass = compact
    ? 'flex items-center gap-2 border-t border-border px-3 py-1.5 text-caption'
    : 'flex items-center gap-2 border-b border-border px-3.5 py-2 text-caption'
  if (currency === 'superseded_by_changes') {
    return (
      <div className={`${layoutClass} bg-status-warning-muted text-status-warning-foreground`}>
        <AlertCircle aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.8} />
        <span>{t('conversation.findings.banner.superseded_changes')}</span>
      </div>
    )
  }
  if (currency === 'superseded_by_restore' || workspaceState === 'worktree_removed') {
    return (
      <div className={`${layoutClass} bg-surface-muted text-secondary`}>
        <RotateCcw aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.8} />
        <span>
          {workspaceState === 'worktree_removed'
            ? t('conversation.findings.banner.worktree_removed')
            : t('conversation.findings.banner.superseded_restore')}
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
  const { t } = useI18n()
  return (
    <label className="relative mt-0.5 grid size-4 shrink-0 cursor-pointer place-items-center">
      <input
        type="checkbox"
        checked={checked}
        aria-label={t('conversation.findings.select_aria', { id: findingId, title })}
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
  const { t } = useI18n()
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
              {t('conversation.findings.modified')}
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
                ? t('conversation.findings.comment_count', { count: draftCount })
                : t('conversation.findings.comment_cta')}
            </span>
          </button>
        </>
      ) : compact ? (
        <span className="text-[11px] text-tertiary">
          {finding.locationStatus === 'invalid_location'
            ? t('conversation.findings.invalid_path')
            : t('conversation.findings.plan_level')}
        </span>
      ) : finding.locationStatus === 'invalid_location' ? (
        <span className="text-[11px] text-tertiary">
          {t('conversation.findings.invalid_path_jump')}
        </span>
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
  const { t } = useI18n()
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
          {t('side_chats.retry')}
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
        {t('conversation.findings.loading', { count: expectedTotalCount })}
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
      ? repairDispatchSummaryText(page.repairDispatch, page.findings.length, t)
      : undefined
  const metaBadge =
    page.truncated || page.droppedCount > 0
      ? page.truncated
        ? page.droppedCount > 0
          ? t('conversation.findings.meta.top_unparsed', {
              count: page.findings.length,
              dropped: page.droppedCount,
            })
          : t('conversation.findings.meta.top', { count: page.findings.length })
        : t('conversation.findings.meta.unparsed', { dropped: page.droppedCount })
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
            const sev = severityStyles(finding.severity, t)
            const checked = canSelect && activeIds.has(finding.id)
            const fileDisabled =
              page.workspaceState === 'worktree_removed' ||
              !finding.location ||
              finding.locationStatus === 'invalid_location'
            const draftCount = countFindingDraftComments(draftComments, finding.location)
            const historyBadge = !canSelect
              ? findingRepairBadge(finding.id, page.repairDispatch, t)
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
                      <span className="font-medium text-primary">
                        {t('conversation.findings.fix_prefix')}
                      </span>{' '}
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
            {t('conversation.findings.summary', {
              count: page.findings.length,
              blocking: page.blockingCount,
            })}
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
                {t('conversation.findings.scope.selected_count', { count: activeIds.size })}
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
                {t('conversation.findings.group.blocking')}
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
              {page.truncated || page.droppedCount > 0
                ? t('conversation.findings.filter.all_shown')
                : t('conversation.findings.filter.all')}
            </button>
            {activeIds.size > 0 ? (
              <button
                type="button"
                onClick={() => updateIds([])}
                className="cursor-pointer rounded-md px-1.5 py-0.5 font-medium text-tertiary hover:bg-surface-raised hover:text-primary"
              >
                {t('conversation.findings.filter.none')}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      <FindingsCurrencyBanner currency={page.currency} workspaceState={page.workspaceState} />

      {expanded ? (
        <div>
          {renderGroup(t('conversation.findings.group.blocking'), blocking)}
          {renderGroup(t('conversation.findings.group.suggestions'), suggestions)}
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
  const { t } = useI18n()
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
      aria-label={t('conversation.findings.dock.aria')}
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
            {t('conversation.findings.dock.summary', {
              count: page.findings.length,
              blocking: page.blockingCount,
            })}
          </span>
          {page.truncated || page.droppedCount > 0 ? (
            <span className="rounded-md bg-surface-raised px-1.5 py-0.5 text-[10.5px] font-medium tabular-nums text-secondary">
              {page.totalCount > page.findings.length
                ? t('conversation.findings.dock.showing_of', {
                    shown: page.findings.length,
                    total: page.totalCount,
                  })
                : t('conversation.findings.dock.truncated', { dropped: page.droppedCount })}
            </span>
          ) : null}
          {activeIds.size > 0 ? (
            <span className="font-medium tabular-nums text-focus">
              {t('conversation.findings.scope.selected_count', { count: activeIds.size })}
            </span>
          ) : (
            <span className="hidden text-secondary sm:inline">
              {isPlan
                ? t('conversation.findings.dock.no_plan_update')
                : t('conversation.findings.dock.no_code_changes')}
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
              {t('conversation.findings.group.blocking')}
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
            {page.truncated || page.droppedCount > 0
              ? t('conversation.findings.filter.all_shown')
              : t('conversation.findings.filter.all')}
          </button>
          {activeIds.size > 0 ? (
            <button
              type="button"
              onClick={() => updateIds([])}
              className="cursor-pointer rounded-md px-1.5 py-0.5 font-medium text-tertiary hover:bg-surface-raised hover:text-primary"
            >
              {t('conversation.findings.filter.none')}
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
                ? t('conversation.composer.sending')
                : isPlan
                  ? t('conversation.findings.dock.update_plan_actor', { actor: actorLabel })
                  : t('conversation.findings.dock.fix_all_actor', { actor: actorLabel })}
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
        <ScrollArea axis="y" inset="compact" className="max-h-56 border-t border-border">
          {page.findings.map((finding) => {
            const sev = severityStyles(finding.severity, t)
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
        </ScrollArea>
      ) : null}
    </section>
  )
})
