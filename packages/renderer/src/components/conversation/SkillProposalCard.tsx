import { AlertTriangle, BookOpen, Check, LoaderCircle, Trash2, X } from 'lucide-react'
import { useCallback, useEffect, useEffectEvent, useId, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'

import type {
  SkillChangeProposalDetail,
  SkillChangeProposalSummary,
  UniversalSkillStaticFinding,
} from '@pact/contracts'

import { useIsRemoteHost } from '../../app/remote-host-scope'
import { useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'

interface DiffRow {
  readonly key: string
  readonly kind: 'context' | 'add' | 'remove'
  readonly text: string
}

function buildLineDiff(beforeText: string | null, afterText: string | null): DiffRow[] {
  const before = beforeText ? beforeText.replaceAll('\r\n', '\n').split('\n') : []
  const after = afterText ? afterText.replaceAll('\r\n', '\n').split('\n') : []
  const rows: DiffRow[] = []
  let i = 0
  let j = 0
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) {
      rows.push({ key: `c:${i}:${j}`, kind: 'context', text: before[i]! })
      i += 1
      j += 1
      continue
    }
    const lookAfter = after.indexOf(before[i]!, j + 1)
    const lookBefore = before.indexOf(after[j]!, i + 1)
    if (lookAfter !== -1 && (lookBefore === -1 || lookAfter - j <= lookBefore - i)) {
      while (j < lookAfter) {
        rows.push({ key: `a:${i}:${j}`, kind: 'add', text: after[j]! })
        j += 1
      }
    } else if (lookBefore !== -1) {
      while (i < lookBefore) {
        rows.push({ key: `r:${i}:${j}`, kind: 'remove', text: before[i]! })
        i += 1
      }
    } else {
      rows.push({ key: `r:${i}:${j}`, kind: 'remove', text: before[i]! })
      rows.push({ key: `a:${i}:${j}`, kind: 'add', text: after[j]! })
      i += 1
      j += 1
    }
  }
  while (i < before.length) {
    rows.push({ key: `r:${i}:${j}`, kind: 'remove', text: before[i]! })
    i += 1
  }
  while (j < after.length) {
    rows.push({ key: `a:${i}:${j}`, kind: 'add', text: after[j]! })
    j += 1
  }
  return rows
}

function ProposalFindings({
  findings,
}: {
  findings: readonly UniversalSkillStaticFinding[]
}): React.JSX.Element | null {
  const { t } = useI18n()
  if (findings.length === 0) return null
  return (
    <div className="rounded-control border border-border bg-surface-muted p-3">
      <div className="text-caption font-medium text-primary">
        {t('skills.modal.findings_heading')}
      </div>
      <ul className="mt-1.5 space-y-1">
        {findings.map((finding, index) => (
          <li
            key={`${finding.code}-${finding.line ?? index}`}
            className="flex items-start gap-2 text-caption text-secondary"
          >
            <span
              className={`mt-0.5 shrink-0 rounded-pill px-1.5 py-0.5 text-[10.5px] font-medium ${
                finding.severity === 'blocking'
                  ? 'bg-danger-muted text-danger'
                  : finding.severity === 'warning'
                    ? 'bg-status-warning-muted text-status-warning-foreground'
                    : 'bg-status-info-muted text-status-info-foreground'
              }`}
            >
              {finding.severity === 'blocking'
                ? t('skills.modal.finding_blocking')
                : finding.severity === 'warning'
                  ? t('skills.modal.finding_warning')
                  : t('skills.modal.finding_info')}
            </span>
            <span className="min-w-0 flex-1 break-words">{finding.message}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function SkillProposalDetailModal({
  proposal,
  projectRunActive,
  busy,
  error,
  onClose,
  onResolve,
}: {
  proposal: SkillChangeProposalSummary
  projectRunActive: boolean
  busy: boolean
  error: string | undefined
  onClose: () => void
  onResolve: (decision: 'confirm' | 'decline') => Promise<void>
}): React.JSX.Element {
  const { t } = useI18n()
  const titleId = useId()
  const [detail, setDetail] = useState<SkillChangeProposalDetail | undefined>()
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | undefined>()
  const [viewMode, setViewMode] = useState<'diff' | 'full'>(
    proposal.operation === 'update' ? 'diff' : 'full',
  )

  const fallbackError = useEffectEvent(() => t('conversation.skill_proposal.action_failed'))

  useEffect(() => {
    const handleKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', handleKey)
    return () => {
      window.removeEventListener('keydown', handleKey)
    }
  }, [onClose])

  useEffect(() => {
    let active = true
    void window.pact
      ?.readSkillChangeProposal?.({ sessionId: proposal.sessionId, proposalId: proposal.id })
      .then((result) => {
        if (!active) return undefined
        if (result.ok) {
          setDetail(result.value)
          setLoadError(undefined)
        } else {
          setLoadError(result.error.message)
        }
        setLoading(false)
        return undefined
      })
      .catch(() => {
        if (!active) return
        setLoadError(fallbackError())
        setLoading(false)
      })
    return () => {
      active = false
    }
  }, [proposal.id, proposal.sessionId])

  const diffRows = useMemo(
    () =>
      proposal.operation === 'update' && detail
        ? buildLineDiff(detail.currentContent, detail.proposedContent)
        : [],
    [detail, proposal.operation],
  )

  const currentProposal =
    proposal.status !== 'pending' || proposal.resolvedAt !== null
      ? proposal
      : (detail?.proposal ?? proposal)
  const isPending = currentProposal.status === 'pending'
  const confirmDisabled = busy || (currentProposal.scope === 'project' && projectRunActive)
  const opLabel =
    currentProposal.operation === 'create'
      ? t('conversation.skill_proposal.op.create')
      : currentProposal.operation === 'update'
        ? t('conversation.skill_proposal.op.update')
        : t('conversation.skill_proposal.op.delete')
  const scopeLabel =
    currentProposal.scope === 'project'
      ? t('conversation.skill_proposal.scope.project')
      : t('conversation.skill_proposal.scope.global')

  const modal = (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <button
        type="button"
        aria-label={t('conversation.skill_proposal.close')}
        tabIndex={-1}
        onClick={onClose}
        className="fixed inset-0 bg-scrim/45 backdrop-blur-[1px]"
      />
      <dialog
        open
        aria-modal="true"
        aria-labelledby={titleId}
        className="relative z-10 m-0 flex max-h-[82vh] w-full max-w-[560px] flex-col overflow-hidden rounded-[14px] border border-border bg-surface-raised p-0 text-primary shadow-modal"
      >
        <header className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id={titleId} className="text-[15px] font-semibold tracking-tight text-primary">
                {opLabel}
              </h2>
              <code className="rounded-control bg-surface-muted px-1.5 py-0.5 font-mono text-[12px] text-primary">
                /{currentProposal.name}
              </code>
              <span className="rounded-pill border border-border bg-surface-muted px-2 py-0.5 text-[11px] font-medium text-secondary">
                {scopeLabel}
              </span>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('conversation.skill_proposal.close')}
            className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-control text-tertiary transition-colors hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
          >
            <X className="size-4" strokeWidth={1.8} />
          </button>
        </header>

        <ScrollArea className="min-h-0 flex-1 px-5 py-4">
          <div className="space-y-3">
            {loading ? (
              <div className="flex items-center gap-2 py-6 text-caption text-secondary">
                <LoaderCircle className="session-activity-spin size-4 text-focus" />
                <span>{t('conversation.skill_proposal.loading_detail')}</span>
              </div>
            ) : loadError ? (
              <div
                role="alert"
                className="rounded-control border border-danger/30 bg-status-danger-muted/50 px-3 py-2 text-caption text-status-danger-foreground"
              >
                {loadError}
              </div>
            ) : detail ? (
              <>
                {detail.findings.length > 0 ? (
                  <ProposalFindings findings={detail.findings} />
                ) : null}
                {currentProposal.operation === 'update' && detail.hasSupportingFiles ? (
                  <p className="text-caption text-secondary">
                    {t('conversation.skill_proposal.supporting_files_preserved')}
                  </p>
                ) : null}
                {currentProposal.operation === 'delete' ? (
                  <p className="text-caption text-secondary">
                    {t('conversation.skill_proposal.delete_notice')}
                  </p>
                ) : null}

                {currentProposal.operation === 'update' && detail.proposedContent !== null ? (
                  <>
                    <div className="inline-flex rounded-control border border-border bg-surface-muted p-0.5">
                      <button
                        type="button"
                        onClick={() => setViewMode('diff')}
                        className={`cursor-pointer rounded-[6px] px-2.5 py-1 text-caption font-medium transition-colors ${
                          viewMode === 'diff'
                            ? 'bg-surface-raised text-primary shadow-xs'
                            : 'text-secondary hover:text-primary'
                        }`}
                      >
                        {t('conversation.skill_proposal.tab_diff')}
                      </button>
                      <button
                        type="button"
                        onClick={() => setViewMode('full')}
                        className={`cursor-pointer rounded-[6px] px-2.5 py-1 text-caption font-medium transition-colors ${
                          viewMode === 'full'
                            ? 'bg-surface-raised text-primary shadow-xs'
                            : 'text-secondary hover:text-primary'
                        }`}
                      >
                        {t('conversation.skill_proposal.tab_full')}
                      </button>
                    </div>
                    {viewMode === 'diff' ? (
                      <pre className="max-h-[340px] overflow-auto whitespace-pre-wrap break-words rounded-control border border-border bg-surface p-3 font-mono text-[11.5px] leading-relaxed">
                        {diffRows.map((row) => (
                          <div
                            key={row.key}
                            className={
                              row.kind === 'add'
                                ? 'rounded-[3px] bg-diff-added px-1.5 text-diff-added-foreground'
                                : row.kind === 'remove'
                                  ? 'rounded-[3px] bg-diff-removed px-1.5 text-diff-removed-foreground'
                                  : 'px-1.5 text-secondary'
                            }
                          >
                            {row.kind === 'add' ? '+ ' : row.kind === 'remove' ? '- ' : '  '}
                            {row.text}
                          </div>
                        ))}
                      </pre>
                    ) : (
                      <pre className="max-h-[340px] overflow-auto whitespace-pre-wrap break-words rounded-control border border-border bg-surface p-3 font-mono text-[11.5px] leading-relaxed text-primary">
                        {detail.proposedContent}
                      </pre>
                    )}
                  </>
                ) : currentProposal.operation === 'create' && detail.proposedContent !== null ? (
                  <pre className="max-h-[340px] overflow-auto whitespace-pre-wrap break-words rounded-control border border-border bg-surface p-3 font-mono text-[11.5px] leading-relaxed text-primary">
                    {detail.proposedContent}
                  </pre>
                ) : currentProposal.operation === 'delete' && detail.currentContent !== null ? (
                  <div className="space-y-1.5">
                    <div className="text-caption font-medium text-secondary">
                      {t('conversation.skill_proposal.current_content')}
                    </div>
                    <pre className="max-h-[320px] overflow-auto whitespace-pre-wrap break-words rounded-control border border-border bg-surface p-3 font-mono text-[11.5px] leading-relaxed text-secondary">
                      {detail.currentContent}
                    </pre>
                  </div>
                ) : (
                  <p className="text-caption text-tertiary">
                    {t('conversation.skill_proposal.detail_unavailable')}
                  </p>
                )}
              </>
            ) : null}
            {currentProposal.scope === 'project' && projectRunActive && isPending ? (
              <p className="text-caption text-status-warning-foreground">
                {t('conversation.skill_proposal.project_busy')}
              </p>
            ) : null}
            {error ? (
              <div
                role="alert"
                className="rounded-control border border-danger/30 bg-status-danger-muted/50 px-3 py-2 text-caption text-status-danger-foreground"
              >
                {error}
              </div>
            ) : null}
          </div>
        </ScrollArea>

        <footer className="flex items-center justify-end gap-2 border-t border-border bg-surface-raised px-5 py-3">
          {isPending ? (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => void onResolve('decline')}
                className="inline-flex h-8 cursor-pointer items-center rounded-control border border-border bg-surface px-3 text-caption font-medium text-secondary transition-colors hover:bg-surface-muted hover:text-primary disabled:cursor-not-allowed disabled:opacity-50"
              >
                {t('conversation.skill_proposal.decline')}
              </button>
              <button
                type="button"
                disabled={confirmDisabled}
                onClick={() => void onResolve('confirm')}
                className={`inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control px-3 text-caption font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                  currentProposal.operation === 'delete'
                    ? 'bg-danger text-white hover:bg-danger/90'
                    : 'bg-focus text-white hover:bg-focus/90'
                }`}
              >
                {busy ? <LoaderCircle className="session-activity-spin size-3.5" /> : null}
                <span>
                  {currentProposal.operation === 'delete'
                    ? t('conversation.skill_proposal.confirm_delete')
                    : t('conversation.skill_proposal.confirm_save')}
                </span>
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={onClose}
              className="inline-flex h-8 cursor-pointer items-center rounded-control border border-border bg-surface px-3 text-caption font-medium text-primary hover:bg-surface-muted"
            >
              {t('conversation.skill_proposal.close')}
            </button>
          )}
        </footer>
      </dialog>
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal
}

export function SkillProposalCard({
  proposal,
  projectRunActive = false,
}: {
  proposal: SkillChangeProposalSummary
  projectRunActive?: boolean | undefined
}): React.JSX.Element {
  const { t } = useI18n()
  const isRemoteHost = useIsRemoteHost()
  const [resolvedOverride, setResolvedOverride] = useState<SkillChangeProposalSummary | undefined>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const [detailsOpen, setDetailsOpen] = useState(false)
  const handleCloseDetails = useCallback(() => setDetailsOpen(false), [])

  const current =
    resolvedOverride &&
    resolvedOverride.id === proposal.id &&
    proposal.status === 'pending' &&
    resolvedOverride.status !== 'pending'
      ? resolvedOverride
      : proposal

  const isPending = current.status === 'pending'
  const isDelete = current.operation === 'delete'
  const opLabel =
    current.operation === 'create'
      ? t('conversation.skill_proposal.op.create')
      : current.operation === 'update'
        ? t('conversation.skill_proposal.op.update')
        : t('conversation.skill_proposal.op.delete')
  const scopeLabel =
    current.scope === 'project'
      ? t('conversation.skill_proposal.scope.project')
      : t('conversation.skill_proposal.scope.global')

  const statusMeta = (() => {
    switch (current.status) {
      case 'pending':
        return {
          label: t('conversation.skill_proposal.status.pending'),
          tone: 'bg-focus/12 text-focus',
        }
      case 'applying':
        return {
          label: t('conversation.skill_proposal.status.applying'),
          tone: 'bg-surface-muted text-secondary',
        }
      case 'applied':
        return {
          label: isDelete
            ? t('conversation.skill_proposal.status.applied_delete')
            : t('conversation.skill_proposal.status.applied'),
          tone: 'bg-status-ready-muted text-status-ready-foreground',
        }
      case 'declined':
        return {
          label: t('conversation.skill_proposal.status.declined'),
          tone: 'bg-surface-muted text-tertiary',
        }
      case 'expired':
        return {
          label: t('conversation.skill_proposal.status.expired'),
          tone: 'bg-surface-muted text-tertiary',
        }
      case 'conflict':
        return {
          label: t('conversation.skill_proposal.status.conflict'),
          tone: 'bg-status-warning-muted text-status-warning-foreground',
        }
      case 'recovery_required':
        return {
          label: t('conversation.skill_proposal.status.recovery_required'),
          tone: 'bg-status-warning-muted text-status-warning-foreground',
        }
      case 'failed':
      default:
        return {
          label: t('conversation.skill_proposal.status.failed'),
          tone: 'bg-status-danger-muted text-status-danger-foreground',
        }
    }
  })()

  const handleResolve = async (decision: 'confirm' | 'decline'): Promise<void> => {
    if (busy || isRemoteHost || !window.pact?.resolveSkillChangeProposal) return
    setBusy(true)
    setError(undefined)
    try {
      const result = await window.pact.resolveSkillChangeProposal({
        sessionId: current.sessionId,
        proposalId: current.id,
        decision,
      })
      if (result.ok) {
        setResolvedOverride(result.value.proposal)
        setDetailsOpen(false)
      } else {
        setError(result.error.message)
      }
    } catch {
      setError(t('conversation.skill_proposal.action_failed'))
    } finally {
      setBusy(false)
    }
  }

  const confirmDisabled = busy || (current.scope === 'project' && projectRunActive)

  return (
    <section
      data-pact-skill-proposal-id={current.id}
      data-pact-skill-proposal-status={current.status}
      aria-label={t('conversation.skill_proposal.aria')}
      className="rounded-card border border-border bg-surface-raised px-3.5 py-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        {isDelete ? (
          <Trash2 aria-hidden="true" className="size-3.5 shrink-0 text-danger" strokeWidth={1.8} />
        ) : current.status === 'applied' ? (
          <Check
            aria-hidden="true"
            className="size-3.5 shrink-0 text-status-success-foreground"
            strokeWidth={2}
          />
        ) : current.status === 'conflict' || current.status === 'recovery_required' ? (
          <AlertTriangle
            aria-hidden="true"
            className="size-3.5 shrink-0 text-status-warning-foreground"
            strokeWidth={1.8}
          />
        ) : (
          <BookOpen
            aria-hidden="true"
            className="size-3.5 shrink-0 text-secondary"
            strokeWidth={1.8}
          />
        )}
        <span className="text-caption font-medium text-primary">{opLabel}</span>
        <code className="rounded-control bg-surface-muted px-1.5 py-0.5 font-mono text-[11.5px] text-primary">
          /{current.name}
        </code>
        <span className="rounded-pill border border-border bg-surface-muted px-2 py-0.5 text-[10.5px] font-medium text-secondary">
          {scopeLabel}
        </span>
        {typeof current.addedLines === 'number' || typeof current.removedLines === 'number' ? (
          <span className="font-mono text-[11px] tabular-nums text-tertiary">
            {current.addedLines ? (
              <span className="text-status-success-foreground">+{current.addedLines}</span>
            ) : null}
            {current.addedLines && current.removedLines ? ' / ' : null}
            {current.removedLines ? (
              <span className="text-status-danger-foreground">-{current.removedLines}</span>
            ) : null}
          </span>
        ) : null}
        <span
          className={`ml-auto rounded-pill px-2 py-0.5 text-[10.5px] font-medium ${statusMeta.tone}`}
        >
          {statusMeta.label}
        </span>
      </div>

      {current.failureReason ? (
        <p className="mt-1.5 text-caption text-secondary">{current.failureReason}</p>
      ) : null}

      {isPending && isRemoteHost ? (
        <p className="mt-2 text-caption text-tertiary">
          {t('conversation.skill_proposal.remote_only_local')}
        </p>
      ) : null}

      {isPending && !isRemoteHost && current.scope === 'project' && projectRunActive ? (
        <p className="mt-2 text-caption text-status-warning-foreground">
          {t('conversation.skill_proposal.project_busy')}
        </p>
      ) : null}

      {error ? (
        <p role="alert" className="mt-2 text-caption text-status-danger-foreground">
          {error}
        </p>
      ) : null}

      {isPending && !isRemoteHost ? (
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setDetailsOpen(true)}
            className="inline-flex h-7 cursor-pointer items-center rounded-control border border-border bg-surface px-2.5 text-caption font-medium text-secondary transition-colors hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
          >
            {t('conversation.skill_proposal.view_details')}
          </button>
          <div className="ml-auto flex items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleResolve('decline')}
              className="inline-flex h-7 cursor-pointer items-center rounded-control border border-border bg-surface px-2.5 text-caption font-medium text-secondary transition-colors hover:bg-surface-muted hover:text-primary disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t('conversation.skill_proposal.decline')}
            </button>
            <button
              type="button"
              disabled={confirmDisabled}
              onClick={() => void handleResolve('confirm')}
              className={`inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-control px-2.5 text-caption font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                isDelete
                  ? 'bg-danger text-white hover:bg-danger/90'
                  : 'bg-focus text-white hover:bg-focus/90'
              }`}
            >
              {busy ? <LoaderCircle className="session-activity-spin size-3" /> : null}
              <span>
                {isDelete
                  ? t('conversation.skill_proposal.confirm_delete')
                  : t('conversation.skill_proposal.confirm_save')}
              </span>
            </button>
          </div>
        </div>
      ) : null}

      {detailsOpen ? (
        <SkillProposalDetailModal
          proposal={current}
          projectRunActive={projectRunActive}
          busy={busy}
          error={error}
          onClose={handleCloseDetails}
          onResolve={handleResolve}
        />
      ) : null}
    </section>
  )
}

export function SkillProposalList({
  proposals,
  projectRunActive = false,
}: {
  proposals: readonly SkillChangeProposalSummary[]
  projectRunActive?: boolean | undefined
}): React.JSX.Element | null {
  if (proposals.length === 0) return null
  return (
    <div className="mt-2 space-y-2">
      {proposals.map((proposal) => (
        <SkillProposalCard
          key={proposal.id}
          proposal={proposal}
          projectRunActive={projectRunActive}
        />
      ))}
    </div>
  )
}
