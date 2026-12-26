import type { ErrorMessageParams } from './locale.js'

import { COLLABORATION_PLAN_SYNC_FAILURE_NOTICE } from './collaboration.js'
import { decodeDelegationResumeFailure, type DelegationResumeFailureCode } from './roles.js'

export interface ClassifiedCollaborationNotice {
  readonly messageKey: string
  readonly messageParams?: ErrorMessageParams
}

const DELEGATION_FAILURE_CODE_NOTICES: Readonly<Record<DelegationResumeFailureCode, string>> = {
  loop_breaker_paused: 'conversation.delegation.resume_reason_loop_breaker',
  restart_interrupted: 'conversation.delegation.resume_reason_restart',
  upgrade_backfill: 'conversation.delegation.resume_reason_upgrade',
  workspace_record_failed: 'conversation.delegation.resume_reason_workspace_record',
  dispatch_not_started: 'conversation.delegation.resume_reason_dispatch_not_started',
  native_recovery_required: 'conversation.delegation.resume_reason_native_recovery',
  background_work_active: 'conversation.delegation.resume_reason_background_work',
  background_work_unconfirmed: 'collaboration.notice.background_work_unconfirmed',
}

const EXACT_COLLABORATION_NOTICES: Readonly<Record<string, string>> = {
  [COLLABORATION_PLAN_SYNC_FAILURE_NOTICE]: 'collaboration.notice.plan_sync_failed',
  'Background changes from the last turn didn’t finish saving.':
    'collaboration.notice.effects_unavailable',
  'Full response text isn’t available.': 'collaboration.notice.source_unavailable',
  'Couldn’t confirm whether this turn finished.': 'collaboration.notice.turn_unconfirmed',
  'The latest plan hasn’t finished syncing to Pact.': 'collaboration.notice.plan_sync_pending',
  'The agent finished without saving a plan.': 'collaboration.notice.plan_not_saved',
  'The review returned conflicting results.': 'collaboration.notice.review_verdict_conflict',
  'The review didn’t return a complete result.': 'collaboration.notice.review_incomplete',
  'Couldn’t confirm your reply.': 'collaboration.notice.reply_unconfirmed',
  'A newer message was cancelled.': 'collaboration.notice.newer_message_cancelled',
  'An input was withdrawn. Confirm the current scope before continuing collaboration.':
    'collaboration.notice.input_withdrawn',
  'A later message was withdrawn. Check the previous reply and send a follow-up if its input still needs confirmation.':
    'collaboration.notice.later_message_withdrawn',
  'Automatic collaboration is paused. Your message will be answered next.':
    'collaboration.notice.paused_user_message',
  'Collaboration is paused. Continue when ready.': 'collaboration.notice.paused',
  'Your question will be answered next.': 'collaboration.notice.question_next',
  'Your message will be answered before collaboration continues.':
    'collaboration.notice.message_before_continue',
  'Check the original question before continuing.': 'collaboration.notice.check_original_question',
  'The question did not complete.': 'collaboration.notice.question_incomplete',
  'The question did not complete with its original sources.':
    'collaboration.notice.question_sources_incomplete',
  'The requested role changed before delegation started. Continue planning when ready.':
    'collaboration.notice.delegation_role_changed',
  'Workspace files were undone after the last code review. Review code again before continuing.':
    'collaboration.notice.workspace_undone_after_review',
  'Workspace files were restored after the last code review. Review code again before continuing.':
    'collaboration.notice.workspace_restored_after_review',
  'Workspace files were undone after the last accepted code review. Review code again before treating these changes as accepted.':
    'collaboration.notice.workspace_undone_after_accepted_review',
  'Workspace files were restored after the last accepted code review. Review code again before treating these changes as accepted.':
    'collaboration.notice.workspace_restored_after_accepted_review',
  'Collaboration could not continue.': 'collaboration.notice.could_not_continue',
  'Background work could not be confirmed before continuing this workflow. Resume when ready.':
    'collaboration.notice.background_work_unconfirmed',
}

/**
 * Classifies canonical host-authored collaboration notice strings without adding lines to
 * `collaboration.ts` or translating dynamic provider diagnostics.
 */
export function classifyCollaborationNotice(
  notice: string | undefined,
): ClassifiedCollaborationNotice | undefined {
  if (!notice) return undefined
  const messageKey = Object.hasOwn(EXACT_COLLABORATION_NOTICES, notice)
    ? EXACT_COLLABORATION_NOTICES[notice]
    : undefined
  if (messageKey) return { messageKey }
  const decoded = decodeDelegationResumeFailure(notice)
  if (decoded.code && !decoded.detail) {
    return { messageKey: DELEGATION_FAILURE_CODE_NOTICES[decoded.code] }
  }
  return undefined
}
