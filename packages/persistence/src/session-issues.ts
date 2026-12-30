import { isStopFailure } from '@pact/contracts'
import {
  LEAD_ROLE_ID,
  MAX_NATIVE_CONTEXT_PATCH_ITEMS,
  agentDisplayName,
  type AgentRun,
  type NativeAgentContext,
  type NativeRebuildOperation,
  type RuntimeAgentId,
  type SessionIssue,
  type SessionIssues,
} from '@pact/contracts'

import { truncateUtf16Safe } from './conversation-repository/helpers.js'

export type SessionIssueRun = Pick<
  AgentRun,
  | 'id'
  | 'agentId'
  | 'status'
  | 'dispatchPhase'
  | 'nativeOutcome'
  | 'nativeEffectsState'
  | 'nativeEffectsReason'
  | 'bindingGeneration'
  | 'failureKind'
  | 'failureMessage'
> &
  Partial<
    Pick<
      AgentRun,
      | 'nativeSessionId'
      | 'executorId'
      | 'controlDisposition'
      | 'roleId'
      | 'roleDisplayName'
      | 'roleCapability'
      | 'rolePersistence'
      | 'turnWriteAccess'
      | 'createdAt'
    >
  >
type SessionIssueRebuild = Pick<
  NativeRebuildOperation,
  'id' | 'stage' | 'provisionalNativeSessionId' | 'checkAction' | 'failureReason'
>
export type SessionIssueContext = Pick<
  NativeAgentContext,
  | 'agentId'
  | 'bindingGeneration'
  | 'continuationState'
  | 'state'
  | 'recoveryFailureKind'
  | 'recoveryAction'
  | 'recoveryReason'
  | 'recoveryFailureMessage'
> &
  Partial<
    Pick<NativeAgentContext, 'roleId' | 'lastRunId' | 'executorId' | 'permissionRequests'>
  > & {
    nativeSessionId?: string | null | undefined
    roleDisplayName?: string | undefined
    rebuildOperation?: SessionIssueRebuild | undefined
    hasPendingPermission?: boolean | undefined
  }

export type SessionIssueOperationEntry = {
  roleId?: string | undefined
  agentId: RuntimeAgentId
  operation: SessionIssueRebuild
}

function persistentBucketKey(item: {
  roleId?: string | undefined
  agentId: RuntimeAgentId
}): string {
  if (!item.roleId) throw new Error('Persistent Session state requires a role identity.')
  return item.roleId
}

function isWriteCapableRun(run: SessionIssueRun): boolean {
  return (run.turnWriteAccess ?? run.roleCapability) !== 'read_only'
}

// Keep the database's rowid ordering on timestamp ties.
function supersedesRun(previous: SessionIssueRun, next: SessionIssueRun): boolean {
  const newer =
    previous.agentId === next.agentId &&
    previous.bindingGeneration === next.bindingGeneration &&
    previous.createdAt !== undefined &&
    next.createdAt !== undefined &&
    next.createdAt > previous.createdAt &&
    next.controlDisposition !== 'abandoned'
  if (!newer || previous.nativeEffectsState === 'pending') return false
  if (previous.nativeEffectsState === 'settled' || previous.nativeEffectsState === 'not_dispatched')
    return true
  if (previous.status !== 'failed' && previous.status !== 'interrupted') return false
  if (!isWriteCapableRun(previous)) return true
  if (
    next.nativeEffectsState === 'pending' ||
    ['starting', 'running', 'recovering'].includes(next.status) ||
    next.failureKind === 'authentication_required' ||
    next.failureKind === 'native_session_occupied' ||
    next.failureKind === 'quota_or_rate_limit' ||
    next.failureKind === 'permission_blocked' ||
    next.failureKind === 'response_too_large'
  )
    return true
  // A read-only successor cannot settle an earlier unconfirmed write.
  return (
    isWriteCapableRun(next) &&
    next.status === 'completed' &&
    next.dispatchPhase === 'ended' &&
    next.nativeOutcome === 'completed' &&
    next.nativeEffectsState === 'settled'
  )
}

export function isRetiredAgentRecoverySettled(input: {
  continuationState: string | undefined
  recoveryAction?: string | null | undefined
  recoveryFailureKind?: string | null | undefined
  hasPendingPermission?: boolean | undefined
  hasPendingRebuild?: boolean | undefined
  hasUnsettledRun?: boolean | undefined
}): boolean {
  if (input.hasPendingPermission || input.hasPendingRebuild || input.hasUnsettledRun) {
    return false
  }
  if (
    input.continuationState === undefined ||
    input.continuationState === 'ready' ||
    input.continuationState === 'recovery_required'
  ) {
    return true
  }
  return false
}

function issueDisplayPriority(
  issue: SessionIssue,
  liveBackgroundRunIds?: ReadonlySet<string>,
  priorityRunIds?: ReadonlySet<string>,
  pendingRunIds?: ReadonlySet<string>,
): number {
  if (issue.runId && priorityRunIds?.has(issue.runId)) return 0
  if (
    issue.phase === 'background_working' ||
    issue.phase === 'background_stopping' ||
    (issue.runId && (liveBackgroundRunIds?.has(issue.runId) || pendingRunIds?.has(issue.runId)))
  ) {
    return 1
  }
  if (issue.phase === 'background_check' || issue.phase === 'background_checking') {
    return 2
  }
  return issue.phase === 'resolved' ? 4 : 3
}

function defaultIsCodexArchivedSessionRejection(error: unknown, nativeSessionId: string): boolean {
  if (typeof error !== 'string' || !nativeSessionId) return false
  const prefix = 'Codex thread/resume rejected: '
  if (!error.startsWith(prefix) || error.length > 1024) return false
  const rest = error.slice(prefix.length)
  let message = rest
  try {
    const parsed: unknown = JSON.parse(rest)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const candidate = Reflect.get(parsed, 'message')
      if (typeof candidate === 'string') message = candidate
    }
  } catch {
    /* Non-JSON rejection string; check raw statement directly. */
  }
  return ['session', 'thread'].some((subject) => {
    const statement = `${subject} ${nativeSessionId} is archived`
    return (
      message === statement || message === `${statement}.` || message.startsWith(`${statement}. `)
    )
  })
}

/** Pure, bounded projection of durable facts; never dispatches or infers an ending. */
export function projectSessionIssues(
  sessionId: string,
  contexts: SessionIssueContext[],
  runs: Array<SessionIssueRun | undefined>,
  cursors: Array<SessionIssueRun | undefined> = [],
  incompleteResults: string[] = [],
  operations: SessionIssueOperationEntry[] = [],
  presentation?: {
    isArchivedRejection?: (error: unknown, nativeSessionId: string) => boolean
    sanitize?: (value: string, maximum: number) => string
    activeRoleIds?: readonly string[] | undefined
    roleDisplayNames?: ReadonlyMap<string, string> | undefined
    stoppingRunId?: string | undefined
    drainingStopRunIds?: ReadonlySet<string> | undefined
    liveBackgroundRunIds?: ReadonlySet<string> | undefined
    priorityRunIds?: ReadonlySet<string> | undefined
  },
): SessionIssues {
  const isCodexArchivedSessionRejection =
    presentation?.isArchivedRejection ?? defaultIsCodexArchivedSessionRejection
  const safeNativePermissionText = presentation?.sanitize
  const activeRoleSet = presentation?.activeRoleIds
    ? new Set(presentation.activeRoleIds)
    : undefined
  const agents: SessionIssue[] = []
  let inputGate: SessionIssues['inputGate'] = 'open'
  let stoppingAgentId: RuntimeAgentId | undefined

  interface IssueBucket {
    readonly key: string
    readonly roleId: string | undefined
    readonly agentId: RuntimeAgentId
    readonly isColdRun: boolean
    readonly context: SessionIssueContext | undefined
    readonly latest: SessionIssueRun | undefined
    readonly cursor: SessionIssueRun | undefined
    readonly savedOperation: SessionIssueRebuild | undefined
  }

  const persistentKeys = new Set<string>()
  const contextByKey = new Map<string, SessionIssueContext>()
  const runByKey = new Map<string, SessionIssueRun>()
  const cursorByKey = new Map<string, SessionIssueRun>()
  const opByKey = new Map<string, SessionIssueRebuild>()
  const coldRuns: SessionIssueRun[] = []

  for (const ctx of contexts) {
    const key = persistentBucketKey(ctx)
    persistentKeys.add(key)
    contextByKey.set(key, ctx)
  }
  for (const run of runs) {
    if (!run) continue
    // An unbound replacement has no generation cursor to hide its retired writer.
    if (
      run.controlDisposition === 'abandoned' &&
      run.nativeEffectsState !== 'pending' &&
      !presentation?.liveBackgroundRunIds?.has(run.id)
    )
      continue
    if (run.rolePersistence === 'ephemeral_cold') {
      coldRuns.push(run)
      continue
    }
    const key = persistentBucketKey(run)
    persistentKeys.add(key)
    const previous = runByKey.get(key)
    if (!previous || supersedesRun(previous, run)) runByKey.set(key, run)
  }
  for (const cursor of cursors) {
    if (!cursor) continue
    const key = persistentBucketKey(cursor)
    persistentKeys.add(key)
    if (!cursorByKey.has(key)) cursorByKey.set(key, cursor)
  }
  for (const entry of operations) {
    const key = persistentBucketKey(entry)
    persistentKeys.add(key)
    if (!opByKey.has(key)) opByKey.set(key, entry.operation)
  }

  const orderedKeys = [...persistentKeys].toSorted((left, right) => {
    if (left === LEAD_ROLE_ID) return -1
    if (right === LEAD_ROLE_ID) return 1
    const leftActive = activeRoleSet ? activeRoleSet.has(left) : true
    const rightActive = activeRoleSet ? activeRoleSet.has(right) : true
    if (leftActive !== rightActive) return leftActive ? -1 : 1
    return left.localeCompare(right)
  })

  const buckets: IssueBucket[] = []
  for (const key of orderedKeys) {
    const context = contextByKey.get(key)
    const latest = runByKey.get(key)
    const cursor = cursorByKey.get(key)
    const savedOperation = context?.rebuildOperation ?? opByKey.get(key)
    const agentId =
      context?.agentId ??
      latest?.agentId ??
      cursor?.agentId ??
      operations.find((entry) => persistentBucketKey(entry) === key)?.agentId
    if (!agentId) continue
    const roleId = key
    buckets.push({
      key,
      roleId,
      agentId,
      isColdRun: false,
      context,
      latest,
      cursor,
      savedOperation,
    })
  }
  for (const run of coldRuns) {
    buckets.push({
      key: `cold:${run.id}`,
      roleId: run.roleId,
      agentId: run.agentId,
      isColdRun: true,
      context: undefined,
      latest: run,
      cursor: undefined,
      savedOperation: undefined,
    })
  }

  for (const bucket of buckets) {
    const { roleId, agentId, context, latest, cursor, savedOperation } = bucket
    const isActiveMember = bucket.isColdRun
      ? true
      : !activeRoleSet || !roleId || activeRoleSet.has(roleId)
    const retainedCursor =
      cursor &&
      Boolean(context?.nativeSessionId) &&
      context?.lastRunId === cursor.id &&
      context.nativeSessionId === cursor.nativeSessionId &&
      context.bindingGeneration === cursor.bindingGeneration &&
      cursor.controlDisposition !== 'abandoned' &&
      ['pending', 'unknown'].includes(cursor.nativeEffectsState ?? '') &&
      (!latest ||
        latest.id === cursor.id ||
        (['failed', 'interrupted'].includes(latest.status) &&
          ['not_sent', 'rejected'].includes(latest.dispatchPhase ?? '') &&
          latest.bindingGeneration === cursor.bindingGeneration))
    const run = retainedCursor ? cursor : latest
    const operation =
      context?.continuationState === 'ready' && savedOperation?.stage === 'failed'
        ? undefined
        : savedOperation
    const liveRebuild = Boolean(
      operation && ['preparing', 'creating', 'seeding'].includes(operation.stage),
    )
    const pending = liveRebuild || operation?.stage === 'unconfirmed'
    const state = context?.continuationState
    const draining = run && presentation?.drainingStopRunIds?.has(run.id)
    const pendingDrain = draining && run?.nativeEffectsState === 'pending'
    const failed = run && ['failed', 'interrupted'].includes(run.status)
    const incompleteOutput =
      run && run.nativeOutcome !== 'failed' && incompleteResults.includes(run.id)
    // Failed turns without a retained cursor carry a failure notice of their own.
    const suppressBackgroundCheck =
      (!failed || retainedCursor) &&
      run?.nativeEffectsState === 'unknown' &&
      ['completed', 'failed', 'interrupted'].includes(run.status) &&
      run.dispatchPhase === 'ended' &&
      run.nativeOutcome != null &&
      !incompleteOutput &&
      !presentation?.liveBackgroundRunIds?.has(run.id) &&
      state !== 'checking'
    // Only a retained cursor can represent current work. A stale cursor must not
    // turn a newer settled result into an interruption warning.
    const uncertainWork =
      state === 'responding' ||
      state === 'waiting_user' ||
      (run &&
        ((!['not_sent', 'rejected', 'ended'].includes(run.dispatchPhase ?? '') &&
          !run.nativeOutcome) ||
          (run.nativeEffectsState === 'pending' && !pendingDrain) ||
          (run.nativeEffectsState === 'unknown' && !suppressBackgroundCheck)))
    const backgroundRecovery =
      retainedCursor &&
      run?.dispatchPhase === 'ended' &&
      context?.state === 'active' &&
      context.recoveryFailureKind !== 'native_session_occupied' &&
      !pending
    const blocked =
      (state === 'recovery_required' && !backgroundRecovery) ||
      state === 'rebuilding' ||
      state === 'checking' ||
      pending
    const isForegroundStopping = Boolean(
      presentation?.stoppingRunId && run?.id === presentation.stoppingRunId,
    )
    const lostForeground =
      !isForegroundStopping &&
      (state === 'responding' || state === 'waiting_user') &&
      run &&
      ['failed', 'interrupted'].includes(run.status)
    const processing = run && ['starting', 'running', 'recovering'].includes(run.status)
    const incomplete =
      !processing && run?.dispatchPhase === 'ended' && (!run.nativeOutcome || incompleteOutput)
    const unsettledEffects =
      !processing &&
      !suppressBackgroundCheck &&
      run &&
      ['pending', 'unknown'].includes(run.nativeEffectsState ?? '')
    const hasPendingPermission =
      Boolean(context?.hasPendingPermission) || Boolean(context?.permissionRequests?.length)
    if (!blocked && !pending && operation?.stage !== 'failed') {
      if (isForegroundStopping) {
        if (inputGate === 'open') inputGate = 'send_blocked'
        stoppingAgentId = agentId
      }
      // A terminal result can precede physical exit. Keep failure and incomplete-output notices.
      if (
        run &&
        (draining ?? isForegroundStopping) &&
        run.nativeEffectsState !== 'unknown' &&
        !hasPendingPermission &&
        !incomplete &&
        !context?.recoveryFailureKind &&
        ((!run.failureKind && run.status !== 'failed') || isStopFailure(run.failureKind))
      )
        continue
    }
    if (
      !isActiveMember &&
      isRetiredAgentRecoverySettled({
        continuationState: state,
        recoveryAction: context?.recoveryAction,
        recoveryFailureKind: context?.recoveryFailureKind,
        hasPendingPermission,
        hasPendingRebuild: pending || state === 'rebuilding',
        hasUnsettledRun:
          Boolean(processing || uncertainWork || unsettledEffects || lostForeground) || incomplete,
      })
    )
      continue
    if (!isActiveMember && !blocked && !lostForeground && !uncertainWork && !unsettledEffects)
      continue
    const contextHealthy =
      !context ||
      ((context.state === 'active' ||
        (context.state === 'superseded' && !context.nativeSessionId)) &&
        state === 'ready' &&
        !context.recoveryReason &&
        !context.recoveryFailureKind &&
        !context.recoveryFailureMessage &&
        (!context.recoveryAction || context.recoveryAction === 'none'))
    const cleanWithheldGuard =
      run?.status === 'failed' &&
      isStopFailure(run.failureKind) &&
      (run.dispatchPhase === 'not_sent' || run.dispatchPhase === 'rejected') &&
      (run.nativeEffectsState === 'not_dispatched' ||
        (run.nativeEffectsState === 'settled' &&
          (run.nativeEffectsReason === 'workflow_input_withheld' ||
            run.nativeEffectsReason === 'native_turn_not_started')))
    const cleanUserStop =
      !blocked &&
      !lostForeground &&
      !uncertainWork &&
      !unsettledEffects &&
      !incomplete &&
      !hasPendingPermission &&
      operation?.stage !== 'failed' &&
      contextHealthy &&
      (cleanWithheldGuard ||
        (run?.status === 'interrupted' &&
          isStopFailure(run.failureKind) &&
          ((run.dispatchPhase === 'ended' &&
            (run.nativeOutcome === 'interrupted' || run.nativeOutcome === 'completed') &&
            (run.nativeEffectsState === 'settled' ||
              run.nativeEffectsState === 'not_dispatched')) ||
            ((run.dispatchPhase === 'not_sent' || run.dispatchPhase === 'rejected') &&
              (!run.nativeEffectsState ||
                run.nativeEffectsState === 'not_dispatched' ||
                run.nativeEffectsState === 'settled')))))
    if (cleanUserStop) continue
    const supersededPreDispatchRun = Boolean(
      contextHealthy &&
      context &&
      context.bindingGeneration !== undefined &&
      run &&
      run.bindingGeneration !== undefined &&
      run.bindingGeneration < context.bindingGeneration &&
      !blocked &&
      !lostForeground &&
      !uncertainWork &&
      !unsettledEffects &&
      !incomplete &&
      !hasPendingPermission &&
      ['not_sent', 'rejected'].includes(run.dispatchPhase ?? ''),
    )
    if (supersededPreDispatchRun) continue
    const contextNoticeFailure = [
      'native_session_occupied',
      'authentication_required',
      'quota_or_rate_limit',
      'permission_blocked',
      'response_too_large',
    ].includes(context?.recoveryFailureKind ?? '')
    const isArchivedCodexNotice = Boolean(
      agentId === 'codex' &&
      context?.nativeSessionId &&
      isCodexArchivedSessionRejection(
        context.recoveryFailureMessage ?? context.recoveryReason,
        context.nativeSessionId,
      ),
    )
    const hasNonBlockingNotice = contextNoticeFailure || isArchivedCodexNotice
    if (
      !blocked &&
      !lostForeground &&
      !failed &&
      !incomplete &&
      !unsettledEffects &&
      !hasNonBlockingNotice
    )
      continue
    const roleDisplayName =
      roleId && roleId !== LEAD_ROLE_ID
        ? (presentation?.roleDisplayNames?.get(roleId) ??
          run?.roleDisplayName ??
          context?.roleDisplayName)
        : undefined
    const name = roleDisplayName ?? agentDisplayName(agentId)
    const inputDisposition: SessionIssue['inputDisposition'] =
      !run || run.dispatchPhase === 'not_sent' || run.dispatchPhase === 'rejected'
        ? 'not_submitted'
        : run.dispatchPhase === 'possibly_sent'
          ? 'possibly_submitted'
          : 'submitted'
    const currentFailure = context?.recoveryFailureKind ?? run?.failureKind
    const canHaveUnconfirmedEffects =
      !run ||
      (!suppressBackgroundCheck &&
        isWriteCapableRun(run) &&
        run.nativeEffectsState !== 'settled' &&
        run.nativeEffectsState !== 'not_dispatched' &&
        run.controlDisposition !== 'abandoned' &&
        (context?.bindingGeneration === undefined ||
          run.bindingGeneration === undefined ||
          run.bindingGeneration === context.bindingGeneration))
    let phase: SessionIssue['phase'] = 'notice'
    let noticeTone: SessionIssue['noticeTone'] = 'neutral'
    let action: SessionIssue['action'] = 'none'
    let title = `${name} session needs attention`
    let titleKey: SessionIssue['titleKey']
    let titleParams: SessionIssue['titleParams']
    let reason =
      context?.recoveryFailureMessage ?? context?.recoveryReason ?? run?.failureMessage ?? ''
    let reasonKey: SessionIssue['reasonKey']
    if (reason) {
      reason =
        reason.replace(/^Native state check failed:\s*/u, '').split(/(?<=[.!?])\s+/u)[0] ?? reason
    }
    // Recovery NEVER locks the Composer to read_only; only unready Native Fork sets read_only.
    if (state === 'checking') {
      phase = unsettledEffects ? 'background_checking' : 'checking'
      noticeTone = undefined
      action = 'none'
      title = phase === 'background_checking' ? 'Checking…' : `Checking ${name} session`
      titleKey =
        phase === 'background_checking'
          ? 'conversation.issue.background_checking.title'
          : 'conversation.issue.session_checking.title'
      if (phase !== 'background_checking') titleParams = { agent: name }
      reason = ''
    } else if (currentFailure === 'native_session_occupied') {
      if (!context && run?.rolePersistence === 'ephemeral_cold') continue
      phase = 'notice'
      noticeTone = 'warn'
      action = agentId === 'codex' && context?.nativeSessionId ? 'fork_continue' : 'none'
      title = `${name} is busy in another window.`
      titleKey = 'conversation.notice.session_occupied'
      titleParams = { agent: name }
      reason = ''
    } else if (isArchivedCodexNotice) {
      phase = 'notice'
      noticeTone = 'warn'
      action = 'continue_fresh'
      title = `This ${name} thread is archived.`
      titleKey = 'conversation.notice.session_archived'
      titleParams = { agent: name }
      reason = ''
    } else if (currentFailure === 'authentication_required') {
      phase = 'notice'
      noticeTone = 'warn'
      action = 'open_setup'
      title = `${name} sign-in expired. Sign in again to continue this session.`
      titleKey = 'conversation.notice.auth_expired'
      titleParams = { agent: name }
      reason = ''
    } else if (currentFailure === 'quota_or_rate_limit') {
      phase = 'notice'
      noticeTone = 'warn'
      action = 'none'
      title = `${name} usage limit reached. Send again once it resets to continue this session.`
      titleKey = 'conversation.notice.quota_limit'
      titleParams = { agent: name }
      reason = ''
    } else if (
      unsettledEffects &&
      !pendingDrain &&
      !lostForeground &&
      (run?.nativeEffectsState === 'pending' ||
        !failed ||
        (run?.dispatchPhase === 'ended' &&
          (retainedCursor || incomplete || presentation?.liveBackgroundRunIds?.has(run.id))))
    ) {
      phase = 'background_check'
      noticeTone = undefined
      action = 'none'
      title = incomplete
        ? 'Background task status unknown · Reply incomplete'
        : 'Background task status unknown'
      titleKey = incomplete
        ? 'conversation.issue.background_unknown_incomplete.title'
        : 'conversation.issue.background_unknown.title'
      reason =
        run.nativeEffectsReason === 'pact_restarted'
          ? 'Pact restarted before confirming this background task ended.'
          : 'Pact couldn’t confirm whether this background task ended.'
      reasonKey =
        run.nativeEffectsReason === 'pact_restarted'
          ? 'conversation.issue.background_unknown_restarted.reason'
          : 'conversation.issue.background_unknown.reason'
    } else if (currentFailure === 'permission_blocked') {
      phase = 'notice'
      noticeTone = 'warn'
      action = 'none'
      title = `${name} request blocked`
      titleKey = 'conversation.notice.permission_blocked'
      titleParams = { agent: name }
      reason = ''
    } else if (currentFailure === 'response_too_large') {
      phase = 'notice'
      noticeTone = 'warn'
      action = 'none'
      title = `${name} response too large`
      titleKey = 'conversation.notice.response_too_large'
      titleParams = { agent: name }
      reason = ''
    } else if (
      failed &&
      !incomplete &&
      inputDisposition === 'not_submitted' &&
      (currentFailure === 'agent_process_crash' || currentFailure === 'runtime_incompatible')
    ) {
      phase = 'notice'
      noticeTone = 'warn'
      action = 'none'
      title = `${name} couldn’t start before sending. Your message wasn’t sent — try again.`
      titleKey = 'conversation.notice.start_failed'
      titleParams = { agent: name }
    } else if (state === 'rebuilding' || liveRebuild) {
      phase = 'checking'
      noticeTone = undefined
      title = `Recovering ${name}`
      titleKey = 'conversation.issue.session_recovering.title'
      titleParams = { agent: name }
      reason = ''
    } else if (operation?.stage === 'unconfirmed') {
      titleKey = 'conversation.notice.session_needs_attention'
      titleParams = { agent: name }
      reason = ''
    } else if (
      currentFailure !== 'context_limit' &&
      canHaveUnconfirmedEffects &&
      (uncertainWork ||
        (run?.nativeEffectsReason === 'pact_restarted' && run.nativeEffectsState === 'unknown'))
    ) {
      noticeTone = 'warn'
      title =
        'The previous run was interrupted before finishing and won’t be re-sent automatically. You can continue below.'
      titleKey = 'conversation.notice.interrupted_unconfirmed'
      reason = ''
    } else if (lostForeground || (blocked && context?.state !== 'missing')) {
      if (currentFailure === 'context_limit' && !lostForeground) continue
      if (canHaveUnconfirmedEffects && currentFailure !== 'context_limit') {
        title =
          'Connection interrupted before a complete reply arrived. Session context is kept — send a message to continue.'
        titleKey = 'conversation.notice.interrupted_network'
      } else {
        title = `${name} session needs attention`
        titleKey = 'conversation.notice.session_needs_attention'
        titleParams = { agent: name }
      }
      reason = ''
    } else {
      continue
    }
    agents.push({
      agentId,
      ...(roleId ? { roleId } : {}),
      ...(roleDisplayName ? { roleDisplayName } : {}),
      generation: context?.bindingGeneration ?? run?.bindingGeneration ?? 1,
      ...(context?.nativeSessionId ? { nativeSessionId: context.nativeSessionId } : {}),
      ...(run ? { runId: run.id } : {}),
      phase,
      ...(noticeTone ? { noticeTone } : {}),
      title: truncateUtf16Safe(title, 120),
      ...(titleKey ? { titleKey } : {}),
      ...(titleParams ? { titleParams } : {}),
      // Only keyed, fixed background copy is safe without the live diagnostic sanitizer.
      reason: safeNativePermissionText?.(reason, 1024) ?? (reasonKey ? reason : ''),
      ...(reasonKey ? { reasonKey } : {}),
      inputDisposition,
      resultDisposition: incomplete
        ? 'incomplete'
        : run?.nativeOutcome === 'completed'
          ? 'complete'
          : inputDisposition === 'not_submitted'
            ? 'unavailable'
            : 'pending',
      action,
    })
  }
  const pendingRunIds = new Set<string>()
  for (const runEntry of [...runs, ...cursors]) {
    if (runEntry && runEntry.nativeEffectsState === 'pending') {
      pendingRunIds.add(runEntry.id)
    }
  }
  const boundedAgents =
    agents.length <= MAX_NATIVE_CONTEXT_PATCH_ITEMS
      ? agents
      : [...agents]
          .toSorted(
            (left, right) =>
              issueDisplayPriority(
                left,
                presentation?.liveBackgroundRunIds,
                presentation?.priorityRunIds,
                pendingRunIds,
              ) -
              issueDisplayPriority(
                right,
                presentation?.liveBackgroundRunIds,
                presentation?.priorityRunIds,
                pendingRunIds,
              ),
          )
          .slice(0, MAX_NATIVE_CONTEXT_PATCH_ITEMS)
  return {
    sessionId,
    inputGate,
    ...(stoppingAgentId ? { stoppingAgentId } : {}),
    agents: boundedAgents,
  }
}
