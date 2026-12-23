import type { PactCatalogKey } from '@pact/i18n'

import {
  decodeDelegationResumeFailure,
  fanoutTerminationReason,
  holdsFanoutBatch,
  USER_SKIPPED_QUEUED_REASON,
  type AgentRun,
  type DelegationOutcomeCode,
  type DelegationResumeFailureCode,
  type FanoutMemberProjection,
  type IncrementalTriage,
  type RoleDelegationDeclineCode,
  type RoleDelegationSummary,
  type RunFailureKind,
} from '@pact/contracts'

import type { useI18n } from '../../i18n/LocaleProvider'

import { formatLeadCancelLabel } from './conversation-view-helpers'

type TranslatorFn = ReturnType<typeof useI18n>['t']

const ACTIVE_RUN_STATUSES = new Set<AgentRun['status']>(['starting', 'running', 'recovering'])
const RAW_ENUM_TOKEN_RE = /^[a-z0-9_:-]+$/u

export const DECLINE_CODE_KEYS = {
  role_cli_unavailable: 'conversation.delegation.decline.role_cli_unavailable',
  prep_timeout: 'conversation.delegation.decline.prep_timeout',
  handoff_failed: 'conversation.delegation.decline.handoff_failed',
  dispatch_failed: 'conversation.delegation.decline.dispatch_failed',
  user_declined: 'conversation.fanout.declined',
  user_skipped_queued: 'conversation.fanout.default_skipped_summary',
  user_stopped: 'conversation.delegation.decline.user_stopped',
  user_stopped_session: 'conversation.fanout.session_stopped',
  user_stopped_specialist: 'conversation.fanout.default_stopped_summary',
  triage_redundant: 'conversation.fanout.triage_redundant',
  lead_cancelled: 'conversation.fanout.lead_cancelled',
  user_stopped_role: 'conversation.fanout.role_stopped',
  native_binding_rebuilt: 'conversation.delegation.decline.native_binding_rebuilt',
  parent_background_stopped: 'conversation.delegation.decline.parent_background_stopped',
  authorization_revoked: 'conversation.fanout.authorization_revoked',
  superseded_by_user_input: 'conversation.delegation.decline.superseded_by_user_input',
  superseded_by_plan_submission: 'conversation.delegation.decline.superseded_by_plan_submission',
  superseded_by_plan_capture_failure:
    'conversation.delegation.decline.superseded_by_plan_capture_failure',
  role_definition_changed: 'conversation.fanout.role_changed',
  role_retired: 'conversation.fanout.role_retired',
  lead_turn_not_completed: 'conversation.delegation.decline.lead_turn_not_completed',
  turn_superseded: 'conversation.fanout.turn_superseded',
  application_restarted: 'conversation.delegation.decline.application_restarted',
  pact_restarted: 'conversation.delegation.decline.pact_restarted',
  write_role_forbidden_in_plan: 'conversation.delegation.decline.write_role_forbidden_in_plan',
  git_required_for_write: 'conversation.delegation.decline.git_required_for_write',
  worktree_unavailable: 'conversation.delegation.decline.worktree_unavailable',
  concurrent_write_conflict: 'conversation.delegation.decline.concurrent_write_conflict',
  workspace_archived: 'conversation.delegation.decline.workspace_archived',
  workspace_changes_record_failed:
    'conversation.delegation.decline.workspace_changes_record_failed',
  workspace_record_failed: 'conversation.delegation.decline.workspace_changes_record_failed',
  background_effects_uncertain: 'conversation.delegation.decline.background_effects_uncertain',
  background_work_active: 'conversation.delegation.decline.background_work_active',
  background_work_unconfirmed: 'conversation.delegation.decline.background_effects_uncertain',
  native_recovery_required: 'conversation.delegation.decline.native_recovery_required',
  loop_breaker_paused: 'conversation.delegation.decline.loop_breaker_paused',
  specialist_tail_unavailable: 'conversation.delegation.decline.specialist_tail_unavailable',
  specialist_execution_failed: 'conversation.delegation.decline.specialist_execution_failed',
  windows_codex_sandbox_blocked: 'conversation.delegation.decline.windows_codex_sandbox_blocked',
  execution_stopped: 'conversation.delegation.decline.execution_stopped',
  automatic_delivery_prep_failed: 'conversation.delegation.decline.automatic_delivery_prep_failed',
  transient_transport: 'conversation.delegation.decline.transient_transport',
  agent_process_crash: 'conversation.delegation.decline.agent_process_crash',
  authentication_required: 'conversation.delegation.decline.authentication_required',
  quota_or_rate_limit: 'conversation.delegation.decline.quota_or_rate_limit',
  runtime_incompatible: 'conversation.delegation.decline.runtime_incompatible',
  native_session_occupied: 'conversation.delegation.decline.native_session_occupied',
  protocol_error: 'conversation.delegation.decline.protocol_error',
  response_too_large: 'conversation.delegation.decline.response_too_large',
  permission_blocked: 'conversation.delegation.decline.permission_blocked',
  unknown_delivery: 'conversation.delegation.decline.unknown_delivery',
  context_resume_failed: 'conversation.delegation.resume_thread_unavailable',
  context_limit: 'conversation.delegation.decline.context_limit',
} as const satisfies Record<RoleDelegationDeclineCode, PactCatalogKey>

export const RUN_FAILURE_KIND_KEYS = {
  transient_transport: 'conversation.delegation.decline.transient_transport',
  agent_process_crash: 'conversation.delegation.decline.agent_process_crash',
  authentication_required: 'conversation.delegation.decline.authentication_required',
  quota_or_rate_limit: 'conversation.delegation.decline.quota_or_rate_limit',
  runtime_incompatible: 'conversation.delegation.decline.runtime_incompatible',
  native_session_occupied: 'conversation.delegation.decline.native_session_occupied',
  protocol_error: 'conversation.delegation.decline.protocol_error',
  response_too_large: 'conversation.delegation.decline.response_too_large',
  permission_blocked: 'conversation.delegation.decline.permission_blocked',
  unknown_delivery: 'conversation.delegation.decline.unknown_delivery',
  context_resume_failed: 'conversation.delegation.resume_thread_unavailable',
  context_limit: 'conversation.delegation.decline.context_limit',
  user_stopped: 'conversation.delegation.decline.user_stopped',
  lead_cancelled: 'conversation.fanout.lead_cancelled',
} as const satisfies Record<RunFailureKind, PactCatalogKey>

export const RESUME_FAILURE_CODE_KEYS = {
  loop_breaker_paused: 'conversation.delegation.resume_reason_loop_breaker',
  restart_interrupted: 'conversation.delegation.resume_reason_restart',
  upgrade_backfill: 'conversation.delegation.resume_reason_upgrade',
  workspace_record_failed: 'conversation.delegation.resume_reason_workspace_record',
  dispatch_not_started: 'conversation.delegation.resume_reason_dispatch_not_started',
  native_recovery_required: 'conversation.delegation.resume_reason_native_recovery',
  background_work_active: 'conversation.delegation.resume_reason_background_work',
  background_work_unconfirmed: 'conversation.delegation.resume_reason_background_unconfirmed',
} as const satisfies Record<DelegationResumeFailureCode, PactCatalogKey>

export const OUTCOME_CODE_KEYS = {
  brief_conflict: 'conversation.delegation.outcome_code.brief_conflict',
} as const satisfies Record<DelegationOutcomeCode, PactCatalogKey>

export type SpecialistSemanticState =
  | 'running'
  | 'queued'
  | 'waiting'
  | 'waiting_to_edit'
  | 'done'
  | 'partial'
  | 'blocked'
  | 'failed'
  | 'stopped'
  | 'cancelled'
  | 'declined'
  | 'skipped'

export type SpecialistSemanticTone = 'info' | 'ready' | 'warning' | 'danger' | 'neutral'

export interface SpecialistOutcomePresentation {
  readonly state: SpecialistSemanticState
  readonly tone: SpecialistSemanticTone
  readonly isTerminal: boolean
  readonly isAbnormalTerminal: boolean
  readonly badgeLabel: string
  readonly stripTitle?: string | undefined
  readonly reasonText?: string | undefined
  readonly diagnosticDetail?: string | undefined
}

export function cleanUntrustedDiagnosticText(raw: string | null | undefined): string | undefined {
  const trimmed = raw?.trim()
  if (!trimmed || RAW_ENUM_TOKEN_RE.test(trimmed)) return undefined
  return trimmed
}

/** Model-authored outcome reasons can legitimately be a single lowercase word (e.g. "timeout"). */
export function cleanOutcomeReasonText(raw: string | null | undefined): string | undefined {
  const trimmed = raw?.trim()
  return trimmed ? trimmed : undefined
}

/** Reject reusing settlement/failure fields from a delegation or member unbound (re-queued/pre-start) or bound to another Run. */
export function matchDelegationSettlementForRun<
  T extends {
    readonly specialistRunId?: string | null | undefined
    readonly status?: RoleDelegationSummary['status'] | undefined
  },
>(runId: string | undefined, item: T | undefined): T | undefined {
  if (!item) return undefined
  if (runId) {
    if (item.specialistRunId) {
      return item.specialistRunId === runId ? item : undefined
    }
    if (item.status && item.status !== 'completed') return undefined
  }
  return item
}

export type RetryableDelegationTarget = Pick<
  RoleDelegationSummary,
  | 'id'
  | 'resumeFailedAt'
  | 'resumeLeadRunId'
  | 'resumeFailureCode'
  | 'resumeFailureReason'
  | 'declineCode'
>

/** Select the authoritative Retry target: skip batch-blocked or cleared members; prioritize batch holds. */
export function selectFanoutRetryTarget(
  entries: readonly {
    readonly delegation?: RoleDelegationSummary | undefined
    readonly member?: FanoutMemberProjection | undefined
  }[],
): RetryableDelegationTarget | undefined {
  let firstOrdinary: RetryableDelegationTarget | undefined
  for (const entry of entries) {
    const { delegation, member } = entry
    if (member?.retryBlockedByBatch || member?.resumeFailedAt === null) continue
    let candidate: RetryableDelegationTarget | undefined
    if (delegation?.resumeFailedAt && !delegation.resumeLeadRunId) {
      candidate = delegation
    } else if (member?.resumeFailedAt) {
      candidate = {
        id: member.delegationId,
        resumeFailedAt: member.resumeFailedAt,
        resumeLeadRunId: null,
        resumeFailureCode: member.resumeFailureCode ?? null,
        resumeFailureReason: member.resumeFailureReason ?? null,
        declineCode: member.terminationReason,
      }
    }
    if (!candidate) continue
    const isBatchHold = holdsFanoutBatch({
      resumeFailedAt: candidate.resumeFailedAt ?? null,
      resumeLeadRunId: candidate.resumeLeadRunId ?? null,
      resumeFailureCode: candidate.resumeFailureCode ?? null,
      resumeFailureReason: candidate.resumeFailureReason ?? null,
    })
    if (isBatchHold) return candidate
    firstOrdinary ??= candidate
  }
  return firstOrdinary
}

export function localizeDeclineCode(code: RoleDelegationDeclineCode, t: TranslatorFn): string {
  return t(DECLINE_CODE_KEYS[code])
}

export function localizeRunFailureKind(kind: RunFailureKind, t: TranslatorFn): string {
  return t(RUN_FAILURE_KIND_KEYS[kind])
}

export function localizeResumeFailureCode(
  code: DelegationResumeFailureCode,
  t: TranslatorFn,
): string {
  return t(RESUME_FAILURE_CODE_KEYS[code])
}

export function localizeOutcomeCode(code: DelegationOutcomeCode, t: TranslatorFn): string {
  return t(OUTCOME_CODE_KEYS[code])
}

export function resolveDelegationResumeFailureReason(
  delegation: Pick<
    RoleDelegationSummary,
    'resumeFailureCode' | 'resumeFailureReason' | 'declineCode'
  >,
  t: TranslatorFn,
): { readonly isLoopPaused: boolean; readonly reason: string } {
  const decoded = decodeDelegationResumeFailure(delegation.resumeFailureReason)
  const effectiveCode: DelegationResumeFailureCode | undefined =
    delegation.resumeFailureCode ?? decoded.code
  const isLoopPaused =
    effectiveCode === 'loop_breaker_paused' || delegation.declineCode === 'loop_breaker_paused'
  const localizedCodeReason = effectiveCode
    ? localizeResumeFailureCode(effectiveCode, t)
    : undefined
  const diagnosticDetail = cleanUntrustedDiagnosticText(decoded.detail)
  const reason =
    localizedCodeReason && diagnosticDetail
      ? `${localizedCodeReason} (${diagnosticDetail})`
      : (localizedCodeReason ??
        diagnosticDetail ??
        t('conversation.delegation.resume_failed_default'))
  return { isLoopPaused, reason }
}

function resolveEffectiveDeclineCode(input: {
  readonly run?: AgentRun | undefined
  readonly delegation?: RoleDelegationSummary | undefined
  readonly member?: FanoutMemberProjection | undefined
}): RoleDelegationDeclineCode | undefined {
  if (input.member?.skipped || input.delegation?.declineCode === USER_SKIPPED_QUEUED_REASON) {
    return USER_SKIPPED_QUEUED_REASON
  }
  const direct =
    fanoutTerminationReason(input.delegation?.declineCode) ??
    input.member?.terminationReason ??
    fanoutTerminationReason(input.delegation?.declineReason)
  if (direct) return direct
  if (input.delegation?.cancelledBy === 'lead' || input.member?.cancelledBy === 'lead') {
    return 'lead_cancelled'
  }
  if (input.run?.status === 'interrupted' && input.run.failureKind === 'lead_cancelled') {
    return 'lead_cancelled'
  }
  if (input.run?.status === 'interrupted' && input.run.failureKind === 'user_stopped') {
    return 'user_stopped'
  }
  return undefined
}

function isUserStopDeclineCode(code: RoleDelegationDeclineCode | undefined): boolean {
  return (
    code === 'user_stopped' ||
    code === 'user_stopped_session' ||
    code === 'user_stopped_role' ||
    code === 'user_stopped_specialist' ||
    code === 'execution_stopped'
  )
}

export type SettledSpecialistState =
  | 'done'
  | 'partial'
  | 'blocked'
  | 'stopped'
  | 'skipped'
  | 'failed'
  | 'cancelled'
  | 'declined'

export function classifySettledSpecialistState(input: {
  readonly run?: AgentRun | undefined
  readonly delegation?: RoleDelegationSummary | undefined
  readonly member?: FanoutMemberProjection | undefined
}): SettledSpecialistState {
  const { run, delegation, member } = input
  const memberStatus = delegation?.status ?? member?.status
  const declineCode = resolveEffectiveDeclineCode(input)
  if (
    memberStatus === 'declined' &&
    (Boolean(member?.skipped) || delegation?.declineCode === USER_SKIPPED_QUEUED_REASON)
  ) {
    return 'skipped'
  }
  const isCompleted =
    memberStatus === 'completed' || (memberStatus === undefined && run?.status === 'completed')
  if (isCompleted) {
    const outcomeKind = delegation?.outcomeKind ?? member?.outcomeKind
    if (outcomeKind === 'blocked') return 'blocked'
    if (outcomeKind === 'partial') return 'partial'
    return 'done'
  }
  if (memberStatus === 'declined') return 'declined'
  if (
    (memberStatus === 'cancelled' && isUserStopDeclineCode(declineCode)) ||
    (memberStatus === undefined &&
      run?.status === 'interrupted' &&
      run.failureKind === 'user_stopped')
  ) {
    return 'stopped'
  }
  if (
    memberStatus === 'cancelled' ||
    (memberStatus === undefined &&
      run?.status === 'interrupted' &&
      run.failureKind === 'lead_cancelled')
  ) {
    return 'cancelled'
  }
  return 'failed'
}

export function resolveSpecialistOutcomePresentation(
  input: {
    readonly run?: AgentRun | undefined
    readonly delegation?: RoleDelegationSummary | undefined
    readonly member?: FanoutMemberProjection | undefined
  },
  t: TranslatorFn,
): SpecialistOutcomePresentation {
  const { run, delegation, member } = input
  const memberStatus = delegation?.status ?? member?.status
  const declineCode = resolveEffectiveDeclineCode(input)
  const rawDiagnostic =
    cleanUntrustedDiagnosticText(delegation?.declineReason) ??
    cleanUntrustedDiagnosticText(run?.failureMessage)

  const isRunning =
    memberStatus !== undefined
      ? memberStatus === 'running'
      : Boolean(run && ACTIVE_RUN_STATUSES.has(run.status))

  if (isRunning) {
    return {
      state: 'running',
      tone: 'info',
      isTerminal: false,
      isAbnormalTerminal: false,
      badgeLabel: t('conversation.fanout.status.running'),
    }
  }
  if (memberStatus === 'awaiting_approval') {
    return {
      state: 'waiting',
      tone: 'warning',
      isTerminal: false,
      isAbnormalTerminal: false,
      badgeLabel: t('conversation.fanout.status.needs_approval'),
    }
  }
  if (memberStatus === 'queued_on_turn' || memberStatus === 'approved') {
    if (delegation?.waitingForWriteLease || member?.waitingForWriteLease) {
      return {
        state: 'waiting_to_edit',
        tone: 'info',
        isTerminal: false,
        isAbnormalTerminal: false,
        badgeLabel: t('conversation.fanout.status.waiting_to_edit'),
        reasonText: t('conversation.fanout.waiting_to_edit_detail'),
      }
    }
    return {
      state: 'queued',
      tone: 'neutral',
      isTerminal: false,
      isAbnormalTerminal: false,
      badgeLabel: t('conversation.fanout.status.queued'),
    }
  }

  const settledState = classifySettledSpecialistState(input)
  if (settledState === 'skipped') {
    return {
      state: 'skipped',
      tone: 'neutral',
      isTerminal: true,
      isAbnormalTerminal: true,
      badgeLabel: t('conversation.fanout.status.skipped'),
      stripTitle: t('conversation.specialist_pane.strip_title.skipped'),
      reasonText: t('conversation.fanout.default_skipped_summary'),
    }
  }

  if (settledState === 'blocked' || settledState === 'partial' || settledState === 'done') {
    const outcomeReason = cleanOutcomeReasonText(delegation?.outcomeReason ?? member?.outcomeReason)
    if (settledState === 'blocked') {
      const codeText = delegation?.outcomeCode
        ? localizeOutcomeCode(delegation.outcomeCode, t)
        : undefined
      const reasonText =
        codeText ?? outcomeReason ?? t('conversation.delegation.outcome_fallback.blocked')
      const diagnosticDetail =
        codeText && outcomeReason && outcomeReason !== codeText ? outcomeReason : undefined
      return {
        state: 'blocked',
        tone: 'warning',
        isTerminal: true,
        isAbnormalTerminal: true,
        badgeLabel: t('conversation.fanout.status.blocked'),
        stripTitle: t('conversation.specialist_pane.strip_title.blocked'),
        reasonText,
        ...(diagnosticDetail ? { diagnosticDetail } : {}),
      }
    }
    if (settledState === 'partial') {
      return {
        state: 'partial',
        tone: 'warning',
        isTerminal: true,
        isAbnormalTerminal: true,
        badgeLabel: t('conversation.fanout.status.partial'),
        stripTitle: t('conversation.specialist_pane.strip_title.partial'),
        reasonText: outcomeReason ?? t('conversation.delegation.outcome_fallback.partial'),
      }
    }
    return {
      state: 'done',
      tone: 'ready',
      isTerminal: true,
      isAbnormalTerminal: false,
      badgeLabel: t('conversation.fanout.status.done'),
    }
  }

  if (settledState === 'declined') {
    const localized = declineCode ? localizeDeclineCode(declineCode, t) : undefined
    const reasonText = localized ?? rawDiagnostic ?? t('conversation.fanout.declined')
    const diagnosticDetail =
      localized && rawDiagnostic && rawDiagnostic !== localized ? rawDiagnostic : undefined
    return {
      state: 'declined',
      tone: 'neutral',
      isTerminal: true,
      isAbnormalTerminal: true,
      badgeLabel: t('conversation.fanout.status.declined'),
      stripTitle: t('conversation.specialist_pane.strip_title.declined'),
      reasonText,
      ...(diagnosticDetail ? { diagnosticDetail } : {}),
    }
  }

  if (settledState === 'stopped') {
    const localized = declineCode
      ? localizeDeclineCode(declineCode, t)
      : t('conversation.fanout.default_stopped_summary')
    const diagnosticDetail =
      rawDiagnostic && rawDiagnostic !== localized ? rawDiagnostic : undefined
    return {
      state: 'stopped',
      tone: 'neutral',
      isTerminal: true,
      isAbnormalTerminal: true,
      badgeLabel: t('conversation.fanout.status.stopped'),
      stripTitle: t('conversation.specialist_pane.strip_title.stopped'),
      reasonText: localized,
      ...(diagnosticDetail ? { diagnosticDetail } : {}),
    }
  }

  if (settledState === 'cancelled') {
    const cancelReason = delegation?.cancelReason ?? member?.cancelReason
    const localized =
      declineCode === 'lead_cancelled' ||
      delegation?.cancelledBy === 'lead' ||
      member?.cancelledBy === 'lead'
        ? formatLeadCancelLabel(cancelReason, t)
        : declineCode
          ? localizeDeclineCode(declineCode, t)
          : t('conversation.fanout.cancelled')
    const diagnosticDetail =
      rawDiagnostic && rawDiagnostic !== localized && rawDiagnostic !== cancelReason?.trim()
        ? rawDiagnostic
        : undefined
    return {
      state: 'cancelled',
      tone: 'neutral',
      isTerminal: true,
      isAbnormalTerminal: true,
      badgeLabel: t('conversation.fanout.status.cancelled'),
      stripTitle: t('conversation.specialist_pane.strip_title.cancelled'),
      reasonText: localized,
      ...(diagnosticDetail ? { diagnosticDetail } : {}),
    }
  }

  // Failed (or interrupted with non-stop failureKind)
  const localizedFromCode = declineCode
    ? localizeDeclineCode(declineCode, t)
    : run?.failureKind
      ? localizeRunFailureKind(run.failureKind, t)
      : undefined
  const reasonText =
    localizedFromCode ?? rawDiagnostic ?? t('conversation.fanout.default_failed_summary')
  const diagnosticDetail =
    localizedFromCode && rawDiagnostic && rawDiagnostic !== localizedFromCode
      ? rawDiagnostic
      : undefined
  return {
    state: 'failed',
    tone: 'danger',
    isTerminal: true,
    isAbnormalTerminal: true,
    badgeLabel: t('conversation.fanout.status.failed'),
    stripTitle: t('conversation.specialist_pane.strip_title.failed'),
    reasonText,
    ...(diagnosticDetail ? { diagnosticDetail } : {}),
  }
}

export function resolvePreStartDelegationReason(
  delegation: RoleDelegationSummary,
  t: TranslatorFn,
): { readonly reasonText: string; readonly diagnosticDetail?: string | undefined } {
  const isWaitingToEdit = Boolean(
    delegation.waitingForWriteLease && ['queued_on_turn', 'approved'].includes(delegation.status),
  )
  if (isWaitingToEdit) {
    return { reasonText: t('conversation.fanout.waiting_to_edit_detail') }
  }
  const isLeadCancelled =
    delegation.cancelledBy === 'lead' || delegation.declineCode === 'lead_cancelled'
  const rawDetail = cleanUntrustedDiagnosticText(delegation.declineReason)
  if (isLeadCancelled) {
    return {
      reasonText: formatLeadCancelLabel(delegation.cancelReason, t),
      ...(rawDetail && rawDetail !== delegation.cancelReason?.trim()
        ? { diagnosticDetail: rawDetail }
        : {}),
    }
  }
  const code =
    fanoutTerminationReason(delegation.declineCode) ??
    fanoutTerminationReason(delegation.declineReason)
  if (code) {
    const localized = localizeDeclineCode(code, t)
    return {
      reasonText: localized,
      ...(rawDetail && rawDetail !== localized ? { diagnosticDetail: rawDetail } : {}),
    }
  }
  if (rawDetail) return { reasonText: rawDetail }
  if (delegation.status === 'failed') {
    return { reasonText: t('conversation.delegation.pre_start.no_reason_failed') }
  }
  if (delegation.status === 'declined') {
    return { reasonText: t('conversation.delegation.pre_start.no_reason_declined') }
  }
  return { reasonText: t('conversation.delegation.pre_start.no_reason_cancelled') }
}

export interface FanoutFooterState {
  readonly kind: 'early_delivered' | 'analyzing' | 'escalated' | 'waiting' | 'aggregate'
  readonly tone: 'info' | 'neutral'
  readonly pulse: boolean
  readonly text: string
}

/**
 * Pure 6-priority single-line footer state machine for ParallelFanoutCard:
 * 1. All members settled -> null (hidden; recovery bar still owns resume failures)
 * 2. Confirmed early delivery (acceptedCount > 0 with remaining unsettled members; unknown/deliveryUncertain excluded)
 * 3. Incremental triage analyzing
 * 4. Incremental triage escalated
 * 5. Fresh incremental triage waiting (settledCount === arrivedCount)
 * 6. Honest aggregate progress fallback when 0 < settledCount < totalCount
 */
export function resolveFanoutFooter(
  input: {
    readonly totalCount: number
    readonly settledCount: number
    readonly nonDoneSettledCount: number
    readonly acceptedCount?: number | undefined
    readonly deliveryUncertain?: boolean | undefined
    readonly incrementalTriage?: IncrementalTriage | undefined
  },
  t: TranslatorFn,
): FanoutFooterState | null {
  const { totalCount, settledCount, nonDoneSettledCount, acceptedCount, incrementalTriage } = input
  // Priority 1: All settled -> hide interim footer
  if (totalCount <= 0 || settledCount >= totalCount) return null

  const remaining = Math.max(0, totalCount - settledCount)

  // Priority 2: Confirmed partial/early delivery while remaining members are still active
  if (typeof acceptedCount === 'number' && acceptedCount > 0 && remaining > 0) {
    const delivered = Math.min(acceptedCount, totalCount)
    return {
      kind: 'early_delivered',
      tone: 'info',
      pulse: false,
      text: t('conversation.fanout.footer.early_delivered', {
        delivered,
        total: totalCount,
        remaining,
      }),
    }
  }

  // Priority 3: Incremental triage analyzing
  if (incrementalTriage?.phase === 'analyzing') {
    return {
      kind: 'analyzing',
      tone: 'info',
      pulse: true,
      text: t('conversation.fanout.incremental.analyzing', {
        arrived: incrementalTriage.arrivedCount,
        total: incrementalTriage.totalCount,
      }),
    }
  }

  // Priority 4: Incremental triage escalated
  if (incrementalTriage?.phase === 'escalated') {
    const summary = incrementalTriage.summary?.trim()
    return {
      kind: 'escalated',
      tone: 'info',
      pulse: false,
      text: summary
        ? t('conversation.fanout.incremental.escalated_summary', {
            arrived: incrementalTriage.arrivedCount,
            total: incrementalTriage.totalCount,
            summary,
          })
        : t('conversation.fanout.incremental.escalated', {
            arrived: incrementalTriage.arrivedCount,
            total: incrementalTriage.totalCount,
          }),
    }
  }

  // Priority 5: Fresh incremental triage waiting (only when settledCount matches arrivedCount)
  if (incrementalTriage?.phase === 'waiting' && settledCount === incrementalTriage.arrivedCount) {
    const summary = incrementalTriage.summary?.trim()
    return {
      kind: 'waiting',
      tone: 'neutral',
      pulse: false,
      text: summary
        ? t('conversation.fanout.incremental.waiting_summary', {
            arrived: incrementalTriage.arrivedCount,
            total: incrementalTriage.totalCount,
            summary,
          })
        : t('conversation.fanout.incremental.waiting', {
            arrived: incrementalTriage.arrivedCount,
            total: incrementalTriage.totalCount,
          }),
    }
  }

  // Priority 6: Honest aggregate progress fallback when some (but not all) members have settled
  if (settledCount > 0 && remaining > 0) {
    return {
      kind: 'aggregate',
      tone: 'neutral',
      pulse: false,
      text:
        nonDoneSettledCount > 0
          ? t('conversation.fanout.footer.aggregate_attention', {
              settled: settledCount,
              total: totalCount,
              attention: nonDoneSettledCount,
              remaining,
            })
          : t('conversation.fanout.footer.aggregate_done_only', {
              settled: settledCount,
              total: totalCount,
              remaining,
            }),
    }
  }

  return null
}
