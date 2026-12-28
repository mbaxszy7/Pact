import { AlertCircle, Clock, GitFork, Info, LoaderCircle, Square, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import {
  agentDisplayName,
  LEAD_ROLE_ID,
  type BackgroundStopTarget,
  type RecoverOccupiedContextInput,
  type RuntimeAgentId,
  type SessionIssue,
  type SessionIssues,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { formatLocalizedError, isRemoteConnectionFailure } from '../../rpc-result'

function issueKeyOf(sessionId: string, issue: SessionIssue): string {
  return `${sessionId}:${issue.roleId ?? 'lead'}:${issue.agentId}:${issue.generation}:${issue.runId ?? ''}:${issue.phase}:${issue.titleKey ?? issue.title}`
}

function noticeDismissKeyOf(sessionId: string, issue: SessionIssue): string {
  return `${sessionId}:${issue.roleId ?? 'lead'}:${issue.generation}:${issue.runId ?? ''}:${issue.titleKey ?? issue.title}`
}

/** Deterministic mm:ss elapsed formatter (zero ambient Intl / toLocale*). */
function formatElapsedMmSs(startedAt: string | undefined, nowMs: number): string | undefined {
  if (!startedAt) return undefined
  const startMs = Date.parse(startedAt)
  if (!Number.isFinite(startMs)) return undefined
  const totalSeconds = Math.max(0, Math.floor((nowMs - startMs) / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

/** Presentation only: action availability and input gating are owned by Conversation. */
export function SessionWarningCard({
  value,
  enabled,
  suppressedUnconfirmedRoleIds,
  suppressedAuthAgentIds,
  suppressedCollaborationRunId,
  stoppingBackgroundRunId,
  onStopBackground,
  onOpenSetup,
  onRecoverOccupiedContext,
  onNotice: _onNotice,
  onRemoteConnectionBlocked,
}: {
  value: SessionIssues
  enabled: boolean
  suppressedUnconfirmedRoleIds?: ReadonlySet<string> | undefined
  suppressedAuthAgentIds?: ReadonlySet<RuntimeAgentId> | undefined
  suppressedCollaborationRunId?: string | undefined
  stoppingBackgroundRunId?: string | undefined
  onStopBackground?: ((target: BackgroundStopTarget) => Promise<boolean>) | undefined
  onOpenSetup?: (() => void) | undefined
  onRecoverOccupiedContext?: ((input: RecoverOccupiedContextInput) => Promise<boolean>) | undefined
  onNotice?: ((message: string) => void) | undefined
  onRemoteConnectionBlocked?: (() => void) | undefined
}): React.JSX.Element | null {
  const { t, tKey } = useI18n()
  const [dismissedState, setDismissedState] = useState<{
    readonly sessionId: string
    readonly keys: ReadonlySet<string>
  }>(() => ({ sessionId: value.sessionId, keys: new Set() }))
  const [stoppingTargetKey, setStoppingTargetKey] = useState<string>()
  const [recoveringKey, setRecoveringKey] = useState<string>()
  const [error, setError] = useState<string>()
  const inFlight = useRef(false)
  const dismissedNotices =
    dismissedState.sessionId === value.sessionId ? dismissedState.keys : undefined

  const visibleIssues = value.agents.filter((issue) => {
    if (issue.phase !== 'notice') return true
    if (
      issue.titleKey === 'conversation.notice.interrupted_unconfirmed' &&
      issue.roleId &&
      suppressedUnconfirmedRoleIds?.has(issue.roleId)
    ) {
      return false
    }
    if (
      issue.titleKey === 'conversation.notice.auth_expired' &&
      suppressedAuthAgentIds?.has(issue.agentId)
    ) {
      return false
    }
    if (
      suppressedCollaborationRunId &&
      issue.runId === suppressedCollaborationRunId &&
      (issue.titleKey === 'conversation.notice.interrupted_network' ||
        issue.titleKey === 'conversation.notice.session_needs_attention')
    ) {
      return false
    }
    return !dismissedNotices?.has(noticeDismissKeyOf(value.sessionId, issue))
  })

  const hasLiveTimer = visibleIssues.some(
    (issue) => issue.phase === 'background_working' && Boolean(issue.backgroundStartedAt),
  )
  const [nowMs, setNowMs] = useState(() => Date.now())
  useEffect(() => {
    if (!hasLiveTimer) return undefined
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [hasLiveTimer])

  if (!visibleIssues.length) return null

  const performStopBackground = async (
    issue: SessionIssue,
    target: BackgroundStopTarget,
  ): Promise<void> => {
    if (inFlight.current || !onStopBackground) return
    inFlight.current = true
    const key = issueKeyOf(value.sessionId, issue)
    setStoppingTargetKey(key)
    setError(undefined)
    try {
      await onStopBackground(target)
    } catch (failure) {
      setError(
        failure instanceof Error ? failure.message : t('conversation.warning.request_failed'),
      )
    } finally {
      inFlight.current = false
      setStoppingTargetKey(undefined)
    }
  }

  const performRecoverOccupied = async (
    issue: SessionIssue,
    mode: 'fork' | 'carryover',
  ): Promise<void> => {
    if (inFlight.current) return
    const key = issueKeyOf(value.sessionId, issue)
    const payload: RecoverOccupiedContextInput = {
      sessionId: value.sessionId,
      agentId: issue.agentId,
      ...(issue.roleId ? { roleId: issue.roleId } : {}),
      expectedGeneration: issue.generation,
      mode,
    }
    inFlight.current = true
    setRecoveringKey(key)
    setError(undefined)
    try {
      if (onRecoverOccupiedContext) {
        await onRecoverOccupiedContext(payload)
        return
      }
      if (typeof window === 'undefined' || !window.pact?.recoverOccupiedNativeContext) {
        setError(t('conversation.warning.request_failed'))
        return
      }
      const result = await window.pact.recoverOccupiedNativeContext(payload)
      if (!result.ok) {
        const remoteConnErr = isRemoteConnectionFailure(result.error)
        if (remoteConnErr) {
          onRemoteConnectionBlocked?.()
        }
        if (!remoteConnErr || result.error.code === 'UNCERTAIN') {
          setError(
            formatLocalizedError(result.error, tKey, t('conversation.warning.request_failed')),
          )
        }
        return
      }
    } catch (failure) {
      const remoteConnErr = isRemoteConnectionFailure(failure)
      if (remoteConnErr) {
        onRemoteConnectionBlocked?.()
      }
      const code = failure && typeof failure === 'object' ? Reflect.get(failure, 'code') : undefined
      if (!remoteConnErr || code === 'UNCERTAIN') {
        setError(formatLocalizedError(failure, tKey, t('conversation.warning.request_failed')))
      }
    } finally {
      inFlight.current = false
      setRecoveringKey(undefined)
    }
  }

  const busy =
    Boolean(stoppingTargetKey) ||
    Boolean(recoveringKey) ||
    visibleIssues.some((issue) => ['checking', 'background_checking'].includes(issue.phase))
  const allBackground = visibleIssues.every((issue) => issue.phase.startsWith('background_'))

  return (
    <section
      className="flex flex-col gap-1.5 text-caption"
      aria-label={
        allBackground
          ? t('conversation.warning.background_aria')
          : t('conversation.warning.recovery_aria')
      }
      data-pact-session-warning
      aria-busy={busy}
    >
      {visibleIssues.map((issue) => {
        const key = issueKeyOf(value.sessionId, issue)
        const titleText = issue.titleKey
          ? (tKey(issue.titleKey, issue.titleParams) ?? issue.title)
          : issue.title
        const reasonText = issue.reasonKey
          ? (tKey(issue.reasonKey, issue.reasonParams) ?? issue.reason)
          : issue.reason
        const displayAgentLabel = issue.roleDisplayName ?? agentDisplayName(issue.agentId)
        const titleIncludesRoleName = issue.titleParams?.agent === displayAgentLabel
        const showRolePrefix =
          !titleIncludesRoleName && (visibleIssues.length > 1 || Boolean(issue.roleDisplayName))
        const rolePrefix = showRolePrefix ? `${displayAgentLabel} · ` : ''

        if (issue.phase === 'background_working' || issue.phase === 'background_stopping') {
          const stopping =
            issue.phase === 'background_stopping' ||
            stoppingTargetKey === key ||
            Boolean(stoppingBackgroundRunId && issue.runId === stoppingBackgroundRunId)
          const elapsed = !stopping
            ? formatElapsedMmSs(issue.backgroundStartedAt, nowMs)
            : undefined
          const stopTarget = issue.backgroundStop
          const stopTooltip =
            issue.waitingWriteRoleSlugs?.length && issue.runningReadOnlyRoleSlugs?.length
              ? t('conversation.background.stop_tooltip_waiting_write_and_running_readonly', {
                  waitingRoles: issue.waitingWriteRoleSlugs.map((slug) => `@${slug}`).join(', '),
                  runningRoles: issue.runningReadOnlyRoleSlugs.map((slug) => `@${slug}`).join(', '),
                })
              : issue.waitingWriteRoleSlugs?.length
                ? t('conversation.background.stop_tooltip_waiting_write', {
                    roles: issue.waitingWriteRoleSlugs.map((slug) => `@${slug}`).join(', '),
                  })
                : issue.runningReadOnlyRoleSlugs?.length
                  ? t('conversation.background.stop_tooltip_running_readonly', {
                      roles: issue.runningReadOnlyRoleSlugs.map((slug) => `@${slug}`).join(', '),
                    })
                  : t('conversation.background.stop_button')
          return (
            <output
              key={key}
              data-pact-background-strip={stopping ? 'stopping' : 'working'}
              className="flex min-h-9 items-center gap-2.5 rounded-xl border border-border bg-surface-muted px-3 py-1.5 text-secondary"
            >
              <div className="flex min-w-0 flex-1 items-center gap-2">
                {stopping ? (
                  <LoaderCircle
                    aria-hidden="true"
                    className="size-3.5 shrink-0 animate-spin text-focus motion-reduce:animate-none"
                    strokeWidth={1.9}
                  />
                ) : (
                  <span
                    aria-hidden="true"
                    className="size-2 shrink-0 rounded-full bg-focus ring-4 ring-focus/20"
                  />
                )}
                <span className="shrink-0 font-medium text-primary">
                  {rolePrefix}
                  {stopping ? t('conversation.issue.background_stopping.title') : titleText}
                </span>
                {elapsed ? (
                  <span
                    data-pact-background-elapsed
                    className="shrink-0 font-mono text-[11.5px] tabular-nums text-tertiary"
                  >
                    {elapsed}
                  </span>
                ) : null}
                {!stopping ? (
                  <span
                    className="min-w-0 flex-1 truncate text-tertiary"
                    title={
                      reasonText ||
                      (stopTarget ? t('conversation.background.strip_hint') : undefined)
                    }
                  >
                    {reasonText
                      ? `· ${reasonText}`
                      : stopTarget
                        ? `· ${t('conversation.background.strip_hint')}`
                        : null}
                  </span>
                ) : null}
              </div>
              {!stopping && stopTarget && onStopBackground ? (
                <button
                  type="button"
                  data-pact-stop-background
                  title={stopTooltip}
                  disabled={!enabled || busy}
                  onClick={() => void performStopBackground(issue, stopTarget)}
                  className="inline-flex h-[26px] shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 text-[12px] font-medium text-primary transition-colors hover:border-danger/30 hover:bg-danger-muted hover:text-status-danger-foreground focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
                >
                  <Square
                    aria-hidden="true"
                    className="size-2.5 shrink-0"
                    fill="currentColor"
                    strokeWidth={1.5}
                  />
                  <span>{t('conversation.background.stop_button')}</span>
                </button>
              ) : null}
            </output>
          )
        }

        if (issue.phase === 'background_check' || issue.phase === 'background_checking') {
          const checking = issue.phase === 'background_checking'
          return (
            <output
              key={key}
              data-pact-background-strip={checking ? 'checking' : 'unknown'}
              className="flex min-h-9 items-center gap-2 rounded-xl border border-border bg-surface-muted px-3 py-1.5 text-secondary"
            >
              {checking ? (
                <LoaderCircle
                  aria-hidden="true"
                  className="size-3.5 shrink-0 animate-spin text-tertiary motion-reduce:animate-none"
                  strokeWidth={1.85}
                />
              ) : (
                <Clock
                  aria-hidden="true"
                  className="size-3.5 shrink-0 text-tertiary"
                  strokeWidth={1.85}
                />
              )}
              <span className="min-w-0 flex-1 truncate" title={reasonText || titleText}>
                <span className="font-medium text-primary">
                  {rolePrefix}
                  {titleText}
                </span>
                {!checking && reasonText ? (
                  <span className="text-tertiary"> · {reasonText}</span>
                ) : null}
              </span>
            </output>
          )
        }

        if (issue.phase === 'notice') {
          const isWarn = issue.noticeTone === 'warn'
          const isCarryover = issue.titleKey === 'conversation.notice.context_carryover_pending'
          const dismissKey = noticeDismissKeyOf(value.sessionId, issue)
          return (
            <output
              key={key}
              data-pact-session-notice={isWarn ? 'warn' : 'neutral'}
              className={`flex min-h-9 items-center gap-2.5 rounded-xl border px-3 py-1.5 leading-snug ${
                isWarn
                  ? 'border-status-warning/25 bg-status-warning-muted text-status-warning-foreground'
                  : 'border-border bg-surface-muted text-secondary'
              }`}
            >
              {isCarryover ? (
                <Info
                  aria-hidden="true"
                  className="size-3.5 shrink-0 text-secondary"
                  strokeWidth={1.85}
                />
              ) : (
                <AlertCircle
                  aria-hidden="true"
                  className={`size-3.5 shrink-0 ${isWarn ? '' : 'text-status-warning-foreground'}`}
                  strokeWidth={1.85}
                />
              )}
              <span className="min-w-0 flex-1 break-words">
                {issue.roleDisplayName && !titleIncludesRoleName
                  ? `${issue.roleDisplayName} · `
                  : null}
                <span className={reasonText ? 'font-medium' : undefined}>{titleText}</span>
                {reasonText ? <span className="opacity-80"> · {reasonText}</span> : null}
              </span>
              {(issue.action === 'fork_continue' || issue.action === 'continue_fresh') &&
              (onRecoverOccupiedContext ||
                (typeof window !== 'undefined' &&
                  typeof window.pact?.recoverOccupiedNativeContext === 'function')) ? (
                <button
                  type="button"
                  data-pact-notice-recover={issue.action}
                  disabled={!enabled || busy}
                  onClick={() =>
                    void performRecoverOccupied(
                      issue,
                      issue.action === 'fork_continue' ? 'fork' : 'carryover',
                    )
                  }
                  className="pact-pressable inline-flex h-[26px] shrink-0 cursor-pointer items-center gap-1.5 rounded-lg bg-surface-inverse px-2.5 text-[12px] font-medium text-inverse transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
                >
                  {recoveringKey === key ? (
                    <LoaderCircle
                      aria-hidden="true"
                      className="size-3 shrink-0 animate-spin motion-reduce:animate-none"
                      strokeWidth={2}
                    />
                  ) : issue.action === 'fork_continue' ? (
                    <GitFork aria-hidden="true" className="size-3 shrink-0" strokeWidth={2} />
                  ) : null}
                  <span>
                    {recoveringKey === key
                      ? issue.action === 'fork_continue'
                        ? t('conversation.notice.fork_continue_pending')
                        : t('conversation.notice.continue_fresh_pending')
                      : issue.action === 'fork_continue'
                        ? t('conversation.notice.fork_continue_button')
                        : t('conversation.notice.continue_fresh_button')}
                  </span>
                </button>
              ) : null}
              {issue.action === 'open_setup' && onOpenSetup ? (
                <button
                  type="button"
                  data-pact-notice-open-setup
                  onClick={onOpenSetup}
                  className="inline-flex h-[26px] shrink-0 cursor-pointer items-center rounded-lg border border-current/25 px-2.5 text-[12px] font-medium transition-colors hover:bg-current/10 focus-visible:outline-2 focus-visible:outline-focus"
                >
                  {t('conversation.notice.check_setup')}
                </button>
              ) : null}
              {!(isCarryover && (!issue.roleId || issue.roleId === LEAD_ROLE_ID)) ? (
                <button
                  type="button"
                  data-pact-notice-dismiss
                  aria-label={t('conversation.notice.dismiss_aria')}
                  title={t('conversation.notice.dismiss_aria')}
                  onClick={() =>
                    setDismissedState((prev) => {
                      const next =
                        prev.sessionId === value.sessionId ? new Set(prev.keys) : new Set<string>()
                      while (next.size >= 64) {
                        const oldest = next.values().next().value
                        if (!oldest) break
                        next.delete(oldest)
                      }
                      next.add(dismissKey)
                      return { sessionId: value.sessionId, keys: next }
                    })
                  }
                  className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-md opacity-70 transition-colors hover:bg-surface-hover hover:opacity-100 focus-visible:outline-2 focus-visible:outline-focus"
                >
                  <X aria-hidden="true" className="size-3.5" strokeWidth={1.9} />
                </button>
              ) : null}
            </output>
          )
        }

        const isChecking = issue.phase === 'checking'
        return (
          <output
            key={key}
            className="flex min-h-9 items-center gap-2.5 rounded-xl border border-border bg-surface-muted px-3 py-1.5 text-secondary"
          >
            {isChecking ? (
              <LoaderCircle
                aria-hidden="true"
                className="size-3.5 shrink-0 animate-spin text-tertiary motion-reduce:animate-none"
                strokeWidth={1.85}
              />
            ) : (
              <Info
                aria-hidden="true"
                className="size-3.5 shrink-0 text-tertiary"
                strokeWidth={1.85}
              />
            )}
            <span className="min-w-0 flex-1 break-words">
              <span className="font-medium text-primary">
                {rolePrefix}
                {titleText}
              </span>
              {reasonText ? <span className="text-tertiary"> · {reasonText}</span> : null}
            </span>
          </output>
        )
      })}
      {error ? (
        <p className="px-1 break-words text-status-danger-foreground" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  )
}
