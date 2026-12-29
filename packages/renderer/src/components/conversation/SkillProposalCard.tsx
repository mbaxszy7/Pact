import {
  AlertTriangle,
  BookOpen,
  Check,
  Copy,
  FileText,
  Info,
  LoaderCircle,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useEffectEvent, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import type {
  RpcResult,
  SkillChangeProposalDetail,
  SkillChangeProposalSummary,
  UniversalSkillStaticFinding,
} from '@pact/contracts'

import { useWorkspaceHostKey } from '../../app/remote-host-scope'
import { useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'

// Coalesce identical in-flight proposal reads per bridge instance (e.g. React <StrictMode> double-mount).
const inFlightProposalDetailsByBridge = new WeakMap<
  object,
  Map<string, Promise<RpcResult<SkillChangeProposalDetail> | undefined>>
>()

function readSkillChangeProposalCoalesced(
  hostKey: string,
  sessionId: string,
  proposalId: string,
): Promise<RpcResult<SkillChangeProposalDetail> | undefined> {
  const bridge = window.pact
  if (!bridge) return Promise.resolve(undefined)
  let inFlight = inFlightProposalDetailsByBridge.get(bridge)
  if (!inFlight) {
    inFlight = new Map()
    inFlightProposalDetailsByBridge.set(bridge, inFlight)
  }
  const key = `${hostKey}:${sessionId}:${proposalId}`
  const existing = inFlight.get(key)
  if (existing) return existing
  const map = inFlight
  let raw: Promise<RpcResult<SkillChangeProposalDetail>> | undefined
  try {
    raw = bridge.readSkillChangeProposal?.({
      sessionId,
      proposalId,
      targetHostKey: hostKey,
    })
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)))
  }
  const promise = Promise.resolve(raw).finally(() => {
    if (map.get(key) === promise) map.delete(key)
  })
  map.set(key, promise)
  return promise
}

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
    <div className="rounded-control border border-border bg-surface-muted/70 px-3.5 py-3">
      <div className="text-caption font-medium text-primary">
        {t('skills.modal.findings_heading')}
      </div>
      <ul className="mt-2 space-y-1.5">
        {findings.map((finding, index) => (
          <li
            key={`${finding.code}-${finding.line ?? index}`}
            className="flex items-start gap-2 text-caption leading-snug text-secondary"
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
  hostKey,
  proposal,
  projectRunActive,
  busy,
  error,
  onClose,
  onResolve,
}: {
  hostKey: string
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
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const loadSeqRef = useRef(0)

  const fallbackError = useEffectEvent(() => t('conversation.skill_proposal.action_failed'))

  useEffect(() => {
    return () => {
      loadSeqRef.current += 1
      if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current)
    }
  }, [])

  useEffect(() => {
    const handleKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !busy) {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', handleKey)
    return () => {
      window.removeEventListener('keydown', handleKey)
    }
  }, [busy, onClose])

  const loadProposalDetail = useEffectEvent(
    (targetHostKey: string, sessionId: string, proposalId: string) => {
      const seq = ++loadSeqRef.current
      void readSkillChangeProposalCoalesced(targetHostKey, sessionId, proposalId)
        .then((result) => {
          if (loadSeqRef.current !== seq) return undefined
          if (!result) {
            setLoadError(fallbackError())
          } else if (
            result.ok &&
            result.value.proposal.id === proposalId &&
            result.value.proposal.sessionId === sessionId
          ) {
            setDetail(result.value)
            setLoadError(undefined)
          } else {
            setDetail(undefined)
            setLoadError(result.ok ? fallbackError() : result.error.message)
          }
          setLoading(false)
          return undefined
        })
        .catch(() => {
          if (loadSeqRef.current !== seq) return
          setLoadError(fallbackError())
          setLoading(false)
        })
    },
  )

  useEffect(() => {
    loadProposalDetail(hostKey, proposal.sessionId, proposal.id)
    return () => {
      loadSeqRef.current += 1
    }
  }, [hostKey, proposal.id, proposal.sessionId])

  const handleRetry = (): void => {
    setDetail(undefined)
    setLoadError(undefined)
    setLoading(true)
    loadProposalDetail(hostKey, proposal.sessionId, proposal.id)
  }

  const activeDetail = detail?.proposal.id === proposal.id ? detail : undefined

  const diffRows = useMemo(
    () =>
      proposal.operation === 'update' && activeDetail
        ? buildLineDiff(activeDetail.currentContent, activeDetail.proposedContent)
        : [],
    [activeDetail, proposal.operation],
  )

  const currentProposal =
    proposal.status !== 'pending' || proposal.resolvedAt !== null
      ? proposal
      : (activeDetail?.proposal ?? proposal)
  const isPending = currentProposal.status === 'pending'
  const isDelete = currentProposal.operation === 'delete'
  const confirmDisabled =
    busy ||
    loading ||
    Boolean(loadError) ||
    !activeDetail ||
    (currentProposal.scope === 'project' && projectRunActive)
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

  const copyableText =
    currentProposal.operation === 'delete'
      ? (activeDetail?.currentContent ?? null)
      : (activeDetail?.proposedContent ?? null)

  const handleCopy = (): void => {
    if (!copyableText || typeof navigator === 'undefined' || !navigator.clipboard) return
    void navigator.clipboard.writeText(copyableText).then(
      () => {
        setCopied(true)
        if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current)
        copyTimerRef.current = setTimeout(() => setCopied(false), 1800)
        return undefined
      },
      () => undefined,
    )
  }

  const modal = (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <button
        type="button"
        tabIndex={-1}
        aria-hidden="true"
        disabled={busy}
        onClick={onClose}
        className="fixed inset-0 cursor-default bg-black/45 backdrop-blur-[2px]"
      />
      <dialog
        open
        aria-modal="true"
        aria-labelledby={titleId}
        className="relative z-10 m-0 flex max-h-[85vh] w-[min(42rem,calc(100vw-2rem))] flex-col overflow-hidden rounded-panel border border-border-strong bg-surface-raised p-0 text-left text-primary shadow-dialog"
      >
        <header className="flex items-center justify-between gap-3 border-b border-border px-6 py-4">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <span
              className={`grid size-8 shrink-0 place-items-center rounded-[10px] border border-border bg-surface-muted ${
                isDelete ? 'text-danger' : 'text-secondary'
              }`}
            >
              {isDelete ? (
                <Trash2 aria-hidden="true" className="size-4" strokeWidth={1.8} />
              ) : (
                <BookOpen aria-hidden="true" className="size-4" strokeWidth={1.8} />
              )}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2
                  id={titleId}
                  className="text-[15px] font-semibold tracking-[-0.01em] text-primary"
                >
                  {opLabel}
                </h2>
                <code className="rounded-control border border-border bg-surface-muted px-2 py-0.5 font-mono text-[12px] text-primary">
                  /{currentProposal.name}
                </code>
                <span className="rounded-pill border border-border bg-surface-muted px-2 py-0.5 text-[11px] font-medium text-secondary">
                  {scopeLabel}
                </span>
                {typeof currentProposal.addedLines === 'number' ||
                typeof currentProposal.removedLines === 'number' ? (
                  <span className="font-mono text-[11.5px] tabular-nums text-tertiary">
                    {currentProposal.addedLines ? (
                      <span className="text-status-ready-foreground">
                        +{currentProposal.addedLines}
                      </span>
                    ) : null}
                    {currentProposal.addedLines && currentProposal.removedLines ? ' / ' : null}
                    {currentProposal.removedLines ? (
                      <span className="text-status-danger-foreground">
                        -{currentProposal.removedLines}
                      </span>
                    ) : null}
                  </span>
                ) : null}
              </div>
            </div>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            aria-label={t('conversation.skill_proposal.close')}
            className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-control text-tertiary transition-colors hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-45"
          >
            <X aria-hidden="true" className="size-4" strokeWidth={1.85} />
          </button>
        </header>

        <ScrollArea axis="y" inset="compact" className="min-h-0 flex-1">
          <div className="space-y-4 px-6 py-5">
            {loading ? (
              <div className="flex min-h-[160px] flex-col items-center justify-center gap-2.5 rounded-card border border-code-border bg-code-block-surface px-4 py-8 text-caption text-secondary">
                <LoaderCircle
                  aria-hidden="true"
                  className="session-activity-spin size-4 text-focus"
                />
                <span>{t('conversation.skill_proposal.loading_detail')}</span>
              </div>
            ) : loadError ? (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-danger/30 bg-status-danger-muted/60 px-4 py-3.5 text-caption text-status-danger-foreground"
              >
                <div className="flex min-w-0 flex-1 items-start gap-2.5">
                  <AlertTriangle
                    aria-hidden="true"
                    className="mt-0.5 size-4 shrink-0"
                    strokeWidth={1.85}
                  />
                  <span className="min-w-0 leading-relaxed">{loadError}</span>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleRetry}
                  className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-control border border-danger/35 bg-surface-raised px-3 text-caption font-medium text-primary transition-colors hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <RotateCcw aria-hidden="true" className="size-3.5" strokeWidth={1.8} />
                  <span>{t('common.retry')}</span>
                </button>
              </div>
            ) : activeDetail ? (
              <>
                {activeDetail.findings.length > 0 ? (
                  <ProposalFindings findings={activeDetail.findings} />
                ) : null}
                {currentProposal.operation === 'update' && activeDetail.hasSupportingFiles ? (
                  <div className="flex items-start gap-2.5 rounded-control border border-border bg-surface-muted/70 px-3.5 py-2.5 text-caption leading-relaxed text-secondary">
                    <Info
                      aria-hidden="true"
                      className="mt-0.5 size-3.5 shrink-0 text-tertiary"
                      strokeWidth={1.8}
                    />
                    <span>{t('conversation.skill_proposal.supporting_files_preserved')}</span>
                  </div>
                ) : null}
                {currentProposal.operation === 'delete' ? (
                  <div className="flex items-start gap-2.5 rounded-control border border-danger/25 bg-danger-muted/60 px-3.5 py-2.5 text-caption leading-relaxed text-status-danger-foreground">
                    <AlertTriangle
                      aria-hidden="true"
                      className="mt-0.5 size-3.5 shrink-0"
                      strokeWidth={1.85}
                    />
                    <span>{t('conversation.skill_proposal.delete_notice')}</span>
                  </div>
                ) : null}

                {currentProposal.operation === 'update' && activeDetail.proposedContent !== null ? (
                  <div className="overflow-hidden rounded-card border border-code-border bg-code-block-surface">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-code-border bg-surface-muted/70 px-3.5 py-2">
                      <span className="inline-flex items-center gap-1.5 font-mono text-[12px] font-medium text-primary">
                        <FileText
                          aria-hidden="true"
                          className="size-3.5 text-secondary"
                          strokeWidth={1.8}
                        />
                        <span>SKILL.md</span>
                      </span>
                      <div className="flex items-center gap-2">
                        <div
                          className="inline-flex rounded-[7px] border border-border bg-surface p-0.5"
                          role="tablist"
                        >
                          <button
                            type="button"
                            role="tab"
                            aria-selected={viewMode === 'diff'}
                            onClick={() => setViewMode('diff')}
                            className={`cursor-pointer rounded-[5px] px-2.5 py-0.5 text-[11.5px] font-medium transition-colors ${
                              viewMode === 'diff'
                                ? 'bg-surface-raised text-primary shadow-xs'
                                : 'text-secondary hover:text-primary'
                            }`}
                          >
                            {t('conversation.skill_proposal.tab_diff')}
                          </button>
                          <button
                            type="button"
                            role="tab"
                            aria-selected={viewMode === 'full'}
                            onClick={() => setViewMode('full')}
                            className={`cursor-pointer rounded-[5px] px-2.5 py-0.5 text-[11.5px] font-medium transition-colors ${
                              viewMode === 'full'
                                ? 'bg-surface-raised text-primary shadow-xs'
                                : 'text-secondary hover:text-primary'
                            }`}
                          >
                            {t('conversation.skill_proposal.tab_full')}
                          </button>
                        </div>
                        {copyableText ? (
                          <button
                            type="button"
                            onClick={handleCopy}
                            className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-[7px] border border-border bg-surface-raised px-2 text-[11.5px] font-medium text-secondary transition-colors hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
                          >
                            {copied ? (
                              <Check
                                aria-hidden="true"
                                className="size-3 text-status-ready-foreground"
                                strokeWidth={2}
                              />
                            ) : (
                              <Copy aria-hidden="true" className="size-3" strokeWidth={1.8} />
                            )}
                            <span>
                              {copied
                                ? t('message.preview.copied_code')
                                : t('message.preview.copy_code')}
                            </span>
                          </button>
                        ) : null}
                      </div>
                    </div>
                    <ScrollArea inset="compact" className="max-h-[400px]">
                      {viewMode === 'diff' ? (
                        <pre className="m-0 py-2.5 font-mono text-[12.5px] leading-[1.6] whitespace-pre-wrap break-words">
                          {diffRows.map((row) => (
                            <div
                              key={row.key}
                              className={
                                row.kind === 'add'
                                  ? 'bg-diff-added px-4 py-0.5 text-diff-added-foreground'
                                  : row.kind === 'remove'
                                    ? 'bg-diff-removed px-4 py-0.5 text-diff-removed-foreground'
                                    : 'px-4 py-0.5 text-code-foreground/85'
                              }
                            >
                              <span
                                aria-hidden="true"
                                className="mr-2 inline-block select-none opacity-75"
                              >
                                {row.kind === 'add' ? '+' : row.kind === 'remove' ? '-' : ' '}
                              </span>
                              {row.text}
                            </div>
                          ))}
                        </pre>
                      ) : (
                        <pre className="m-0 px-4 py-3.5 font-mono text-[12.5px] leading-[1.6] whitespace-pre-wrap break-words text-code-foreground">
                          {activeDetail.proposedContent}
                        </pre>
                      )}
                    </ScrollArea>
                  </div>
                ) : currentProposal.operation === 'create' &&
                  activeDetail.proposedContent !== null ? (
                  <div className="overflow-hidden rounded-card border border-code-border bg-code-block-surface">
                    <div className="flex items-center justify-between gap-2 border-b border-code-border bg-surface-muted/70 px-3.5 py-2">
                      <span className="inline-flex items-center gap-1.5 font-mono text-[12px] font-medium text-primary">
                        <FileText
                          aria-hidden="true"
                          className="size-3.5 text-secondary"
                          strokeWidth={1.8}
                        />
                        <span>SKILL.md</span>
                      </span>
                      {copyableText ? (
                        <button
                          type="button"
                          onClick={handleCopy}
                          className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-[7px] border border-border bg-surface-raised px-2 text-[11.5px] font-medium text-secondary transition-colors hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
                        >
                          {copied ? (
                            <Check
                              aria-hidden="true"
                              className="size-3 text-status-ready-foreground"
                              strokeWidth={2}
                            />
                          ) : (
                            <Copy aria-hidden="true" className="size-3" strokeWidth={1.8} />
                          )}
                          <span>
                            {copied
                              ? t('message.preview.copied_code')
                              : t('message.preview.copy_code')}
                          </span>
                        </button>
                      ) : null}
                    </div>
                    <ScrollArea inset="compact" className="max-h-[420px]">
                      <pre className="m-0 px-4 py-3.5 font-mono text-[12.5px] leading-[1.6] whitespace-pre-wrap break-words text-code-foreground">
                        {activeDetail.proposedContent}
                      </pre>
                    </ScrollArea>
                  </div>
                ) : currentProposal.operation === 'delete' &&
                  activeDetail.currentContent !== null ? (
                  <div className="overflow-hidden rounded-card border border-code-border bg-code-block-surface">
                    <div className="flex items-center justify-between gap-2 border-b border-code-border bg-surface-muted/70 px-3.5 py-2">
                      <span className="inline-flex items-center gap-1.5 text-caption font-medium text-secondary">
                        <FileText aria-hidden="true" className="size-3.5" strokeWidth={1.8} />
                        <span>{t('conversation.skill_proposal.current_content')}</span>
                      </span>
                      {copyableText ? (
                        <button
                          type="button"
                          onClick={handleCopy}
                          className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-[7px] border border-border bg-surface-raised px-2 text-[11.5px] font-medium text-secondary transition-colors hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
                        >
                          {copied ? (
                            <Check
                              aria-hidden="true"
                              className="size-3 text-status-ready-foreground"
                              strokeWidth={2}
                            />
                          ) : (
                            <Copy aria-hidden="true" className="size-3" strokeWidth={1.8} />
                          )}
                          <span>
                            {copied
                              ? t('message.preview.copied_code')
                              : t('message.preview.copy_code')}
                          </span>
                        </button>
                      ) : null}
                    </div>
                    <ScrollArea inset="compact" className="max-h-[380px]">
                      <pre className="m-0 px-4 py-3.5 font-mono text-[12.5px] leading-[1.6] whitespace-pre-wrap break-words text-code-foreground/85">
                        {activeDetail.currentContent}
                      </pre>
                    </ScrollArea>
                  </div>
                ) : (
                  <div className="rounded-card border border-border bg-surface/65 px-4 py-6 text-center text-caption text-tertiary">
                    {t('conversation.skill_proposal.detail_unavailable')}
                  </div>
                )}
              </>
            ) : null}
            {currentProposal.scope === 'project' && projectRunActive && isPending ? (
              <p className="rounded-control border border-status-warning/25 bg-status-warning-muted px-3.5 py-2.5 text-caption text-status-warning-foreground">
                {t('conversation.skill_proposal.project_busy')}
              </p>
            ) : null}
            {error ? (
              <div
                role="alert"
                className="rounded-control border border-danger/30 bg-status-danger-muted/60 px-3.5 py-2.5 text-caption text-status-danger-foreground"
              >
                {error}
              </div>
            ) : null}
          </div>
        </ScrollArea>

        <footer className="flex items-center justify-end gap-2 border-t border-border bg-surface/60 px-6 py-3.5">
          {isPending ? (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => void onResolve('decline')}
                className="pact-pressable inline-flex h-8 cursor-pointer items-center rounded-control border border-border bg-surface-raised px-3 text-caption font-medium text-secondary transition-colors hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-50"
              >
                {t('conversation.skill_proposal.decline')}
              </button>
              <button
                type="button"
                disabled={confirmDisabled}
                onClick={() => void onResolve('confirm')}
                className={`pact-pressable inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control px-3.5 text-caption font-medium transition-opacity focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-45 ${
                  isDelete
                    ? 'bg-danger text-inverse hover:opacity-90'
                    : 'bg-surface-inverse text-inverse hover:opacity-90'
                }`}
              >
                {busy ? (
                  <LoaderCircle aria-hidden="true" className="session-activity-spin size-3.5" />
                ) : null}
                <span>
                  {isDelete
                    ? t('conversation.skill_proposal.confirm_delete')
                    : t('conversation.skill_proposal.confirm_save')}
                </span>
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={onClose}
              className="pact-pressable inline-flex h-8 cursor-pointer items-center rounded-control border border-border bg-surface-raised px-3.5 text-caption font-medium text-primary hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus"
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
  const hostKey = useWorkspaceHostKey()
  const instanceKey = `${hostKey}:${proposal.sessionId}:${proposal.id}`
  const [resolvedOverride, setResolvedOverride] = useState<
    { readonly key: string; readonly proposal: SkillChangeProposalSummary } | undefined
  >()
  const [busyKey, setBusyKey] = useState<string | undefined>()
  const [errorState, setErrorState] = useState<
    { readonly key: string; readonly message: string } | undefined
  >()
  const [detailsOpenKey, setDetailsOpenKey] = useState<string | undefined>()
  const instanceKeyRef = useRef(instanceKey)
  useEffect(() => {
    instanceKeyRef.current = instanceKey
  }, [instanceKey])
  const busy = busyKey === instanceKey
  const error = errorState?.key === instanceKey ? errorState.message : undefined
  const detailsOpen = detailsOpenKey === instanceKey
  const handleCloseDetails = useCallback(() => setDetailsOpenKey(undefined), [])

  const current =
    resolvedOverride &&
    resolvedOverride.key === instanceKey &&
    resolvedOverride.proposal.id === proposal.id &&
    resolvedOverride.proposal.sessionId === proposal.sessionId &&
    proposal.status === 'pending' &&
    resolvedOverride.proposal.status !== 'pending'
      ? resolvedOverride.proposal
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
    if (busy || !window.pact?.resolveSkillChangeProposal) return
    const requestKey = instanceKey
    setBusyKey(requestKey)
    setErrorState(undefined)
    try {
      const result = await window.pact.resolveSkillChangeProposal({
        sessionId: current.sessionId,
        proposalId: current.id,
        decision,
        targetHostKey: hostKey,
      })
      if (instanceKeyRef.current !== requestKey) return
      const expectedStatus = decision === 'confirm' ? 'applied' : 'declined'
      if (
        result.ok &&
        result.value.proposal.id === current.id &&
        result.value.proposal.sessionId === current.sessionId &&
        result.value.proposal.status === expectedStatus &&
        typeof result.value.proposal.resolvedAt === 'string' &&
        result.value.proposal.resolvedAt.length > 0
      ) {
        setResolvedOverride({ key: requestKey, proposal: result.value.proposal })
        setDetailsOpenKey(undefined)
      } else {
        setErrorState({
          key: requestKey,
          message: result.ok
            ? t('conversation.skill_proposal.action_failed')
            : result.error.message,
        })
      }
    } catch {
      if (instanceKeyRef.current !== requestKey) return
      setErrorState({ key: requestKey, message: t('conversation.skill_proposal.action_failed') })
    } finally {
      setBusyKey((active) => (active === requestKey ? undefined : active))
    }
  }

  const confirmDisabled = busy || (current.scope === 'project' && projectRunActive)

  return (
    <section
      data-pact-skill-proposal-id={current.id}
      data-pact-skill-proposal-status={current.status}
      aria-label={t('conversation.skill_proposal.aria')}
      className="rounded-card border border-border bg-surface-raised px-4 py-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        {isDelete ? (
          <Trash2 aria-hidden="true" className="size-3.5 shrink-0 text-danger" strokeWidth={1.8} />
        ) : current.status === 'applied' ? (
          <Check
            aria-hidden="true"
            className="size-3.5 shrink-0 text-status-ready-foreground"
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
              <span className="text-status-ready-foreground">+{current.addedLines}</span>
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

      {isPending && current.scope === 'project' && projectRunActive ? (
        <p className="mt-2 text-caption text-status-warning-foreground">
          {t('conversation.skill_proposal.project_busy')}
        </p>
      ) : null}

      {error ? (
        <p role="alert" className="mt-2 text-caption text-status-danger-foreground">
          {error}
        </p>
      ) : null}

      {isPending ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setDetailsOpenKey(instanceKey)}
            className="pact-pressable inline-flex h-7 cursor-pointer items-center rounded-control border border-border bg-surface px-2.5 text-caption font-medium text-secondary transition-colors hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
          >
            {t('conversation.skill_proposal.view_details')}
          </button>
          <div className="ml-auto flex items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleResolve('decline')}
              className="pact-pressable inline-flex h-7 cursor-pointer items-center rounded-control border border-border bg-surface px-2.5 text-caption font-medium text-secondary transition-colors hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t('conversation.skill_proposal.decline')}
            </button>
            <button
              type="button"
              disabled={confirmDisabled}
              onClick={() => void handleResolve('confirm')}
              className={`pact-pressable inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-control px-3 text-caption font-medium transition-opacity focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-45 ${
                isDelete
                  ? 'bg-danger text-inverse hover:opacity-90'
                  : 'bg-surface-inverse text-inverse hover:opacity-90'
              }`}
            >
              {busy ? (
                <LoaderCircle aria-hidden="true" className="session-activity-spin size-3" />
              ) : null}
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
          key={instanceKey}
          hostKey={hostKey}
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
  const hostKey = useWorkspaceHostKey()
  if (proposals.length === 0) return null
  return (
    <div className="mt-2 space-y-2">
      {proposals.map((proposal) => (
        <SkillProposalCard
          key={`${hostKey}:${proposal.sessionId}:${proposal.id}`}
          proposal={proposal}
          projectRunActive={projectRunActive}
        />
      ))}
    </div>
  )
}
