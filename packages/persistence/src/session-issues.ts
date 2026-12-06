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
      | 'rolePersistence'
    >
  >
export type SessionIssueRebuild = Pick<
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
  return item.roleId ?? `legacy:${item.agentId}`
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
  if (input.continuationState === undefined || input.continuationState === 'ready') {
    return true
  }
  return (
    input.continuationState === 'recovery_required' &&
    input.recoveryAction !== 'check' &&
    input.recoveryFailureKind !== 'unknown_delivery'
  )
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
  },
): SessionIssues {
  const isCodexArchivedSessionRejection = presentation?.isArchivedRejection ?? (() => false)
  const safeNativePermissionText = presentation?.sanitize ?? (() => '')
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
    if (run.rolePersistence === 'ephemeral_cold') {
      coldRuns.push(run)
      continue
    }
    const key = persistentBucketKey(run)
    persistentKeys.add(key)
    if (!runByKey.has(key)) runByKey.set(key, run)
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
    const roleId =
      context?.roleId ??
      latest?.roleId ??
      cursor?.roleId ??
      (key.startsWith('legacy:') ? undefined : key)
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
    if (run.controlDisposition === 'abandoned') continue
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
    const pending =
      operation && ['preparing', 'creating', 'seeding', 'unconfirmed'].includes(operation.stage)
    const state = context?.continuationState
    const uncertainWork =
      state === 'responding' ||
      state === 'waiting_user' ||
      [run, cursor].some(
        (item) =>
          item &&
          ((!['not_sent', 'rejected', 'ended'].includes(item.dispatchPhase ?? '') &&
            !item.nativeOutcome) ||
            item.nativeEffectsState === 'pending' ||
            item.nativeEffectsState === 'unknown'),
      )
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
      Boolean(pending)
    const isForegroundStopping = Boolean(
      presentation?.stoppingRunId && run?.id === presentation.stoppingRunId,
    )
    const lostForeground =
      !isForegroundStopping &&
      (state === 'responding' || state === 'waiting_user') &&
      run &&
      ['failed', 'interrupted'].includes(run.status)
    const failed = run && ['failed', 'interrupted'].includes(run.status)
    const processing = run && ['starting', 'running', 'recovering'].includes(run.status)
    const incomplete =
      !processing &&
      run?.dispatchPhase === 'ended' &&
      (!run.nativeOutcome || incompleteResults.includes(run.id))
    const unsettledEffects =
      !processing && run && ['pending', 'unknown'].includes(run.nativeEffectsState ?? '')
    const hasPendingPermission =
      Boolean(context?.hasPendingPermission) || Boolean(context?.permissionRequests?.length)
    if (isForegroundStopping && !blocked && !pending && operation?.stage !== 'failed') {
      if (inputGate === 'open') inputGate = 'send_blocked'
      stoppingAgentId = agentId
      continue
    }
    if (
      !isActiveMember &&
      isRetiredAgentRecoverySettled({
        continuationState: state,
        recoveryAction: context?.recoveryAction,
        recoveryFailureKind: context?.recoveryFailureKind,
        hasPendingPermission,
        hasPendingRebuild: Boolean(pending) || state === 'rebuilding',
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
      run.failureKind === 'user_stopped' &&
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
          run.failureKind === 'user_stopped' &&
          ((run.dispatchPhase === 'ended' &&
            (run.nativeOutcome === 'interrupted' || run.nativeOutcome === 'completed') &&
            (run.nativeEffectsState === 'settled' ||
              run.nativeEffectsState === 'not_dispatched')) ||
            ((run.dispatchPhase === 'not_sent' || run.dispatchPhase === 'rejected') &&
              (!run.nativeEffectsState ||
                run.nativeEffectsState === 'not_dispatched' ||
                run.nativeEffectsState === 'settled')))))
    if (cleanUserStop) continue
    if (!blocked && !lostForeground && !failed && !incomplete && !unsettledEffects) continue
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
    const currentFailure = context?.recoveryFailureKind ?? (!blocked ? run?.failureKind : undefined)
    const archived =
      agentId === 'codex' &&
      state === 'recovery_required' &&
      Boolean(context?.nativeSessionId) &&
      isCodexArchivedSessionRejection(
        context!.recoveryFailureMessage ?? context!.recoveryReason,
        context!.nativeSessionId!,
      )
    const repairRuntime =
      currentFailure &&
      [
        'authentication_required',
        'quota_or_rate_limit',
        'permission_blocked',
        'runtime_incompatible',
        'response_too_large',
      ].includes(currentFailure)
    let phase: SessionIssue['phase'] = 'warning'
    let action: SessionIssue['action'] = 'retry_check'
    let title = `${name} session needs attention`
    let reason =
      (pending ? operation?.failureReason : context?.recoveryFailureMessage) ??
      (operation?.stage === 'failed' && context?.recoveryAction !== 'rebuild'
        ? operation.failureReason
        : undefined) ??
      context?.recoveryReason ??
      run?.failureMessage ??
      'Couldn’t confirm the session status.'
    // Display a cause, not the transport's follow-up instructions or repeated assurances.
    reason =
      reason.replace(/^Native state check failed:\s*/u, '').split(/(?<=[.!?])\s+/u)[0] ?? reason
    if (state === 'recovery_required' && backgroundRecovery && inputGate === 'open')
      inputGate = 'send_blocked'
    if (state === 'checking' && run?.dispatchPhase === 'ended' && context?.state === 'active') {
      if (inputGate === 'open') inputGate = 'send_blocked'
    } else if (blocked || lostForeground) inputGate = 'read_only'
    if (state === 'checking') {
      phase = unsettledEffects ? 'background_checking' : 'checking'
      action = 'none'
      title = phase === 'background_checking' ? 'Checking…' : `Checking ${name} session`
      reason = ''
    } else if (pending && ['preparing', 'creating', 'seeding'].includes(operation.stage)) {
      phase = 'rebuilding'
      action = 'none'
      title = `Rebuilding ${name} session`
      reason = 'Restoring your saved conversation.'
    } else if (operation?.stage === 'unconfirmed') {
      phase = 'unconfirmed'
      title = `${name} session not confirmed`
      action =
        operation.provisionalNativeSessionId && operation.checkAction !== 'rebuild'
          ? 'inspect_rebuild'
          : 'rebuild'
      reason = 'Pact couldn’t confirm the new session.'
    } else if (
      !context &&
      run &&
      !run.nativeOutcome &&
      ['possibly_sent', 'accepted'].includes(run.dispatchPhase ?? '')
    ) {
      inputGate = 'read_only'
      phase = 'rebuild_offer'
      action = 'rebuild'
      title = `${name} session not confirmed`
      reason = 'Pact couldn’t confirm whether the session received your message.'
    } else if (
      !context &&
      run &&
      run.rolePersistence === 'ephemeral_cold' &&
      run.controlDisposition !== 'abandoned' &&
      ['pending', 'unknown'].includes(run.nativeEffectsState ?? '')
    ) {
      inputGate = 'read_only'
      phase = 'background_check'
      action = 'rebuild'
      title =
        run.nativeEffectsReason === 'pact_restarted'
          ? 'Background task status unknown'
          : `${name} background work not confirmed`
      reason =
        run.nativeEffectsReason === 'pact_restarted'
          ? 'Pact restarted before confirming this background task ended. Acknowledge to continue.'
          : 'Pact couldn’t confirm whether this background task ended. Acknowledge to continue.'
    } else if (!context && !pending) {
      action = 'none'
    } else if (
      unsettledEffects &&
      !blocked &&
      !lostForeground &&
      (!failed || (retainedCursor && run.dispatchPhase === 'ended'))
    ) {
      // Live ownership may refine the projection; pending alone proves no activity.
      // A failed root does not establish that its current background work ended.
      phase = 'background_check'
      const checked =
        run.nativeEffectsReason === 'background_check_unconfirmed' ||
        context?.recoveryAction === 'rebuild'
      action = context ? (checked ? 'rebuild' : 'retry_check') : 'none'
      title = checked
        ? 'Session needs recovery'
        : incomplete
          ? 'Background task status unknown · Reply incomplete'
          : 'Background task status unknown'
      reason = checked
        ? 'The original request ended. Rebuild to continue while earlier background work finishes.'
        : run.nativeEffectsReason === 'pact_restarted'
          ? 'Pact restarted before confirming this background task ended.'
          : 'Pact couldn’t confirm whether this background task ended.'
    } else if (operation?.stage === 'failed' && context?.recoveryAction !== 'rebuild') {
      action = context ? 'retry_check' : 'none'
      title = `${name} session setup couldn’t start`
      if (/adapter slots/iu.test(reason)) reason = 'All agent slots are currently in use.'
      else if (/interaction slots/iu.test(reason))
        reason = 'Too many requests are waiting for your response.'
      else if (/history.*(?:exceeds|limit|large)/iu.test(reason))
        reason = 'The saved conversation exceeds the restore limit.'
    } else if (!blocked && !lostForeground && inputDisposition === 'not_submitted') {
      phase = 'resolved'
      action = 'none'
      title = `${name} request was not started`
      reason = 'Your message wasn’t sent. This session is ready.'
    } else if (
      repairRuntime &&
      !(currentFailure === 'response_too_large' && context?.recoveryAction === 'rebuild')
    ) {
      action = context ? 'retry_check' : 'none'
    } else if (currentFailure === 'native_session_occupied' && (blocked || lostForeground)) {
      inputGate = 'read_only'
      phase = 'rebuild_offer'
      action = 'rebuild'
      title = `${name} session is in use`
      reason = 'Another app is using this session.'
    } else if (context?.recoveryAction === 'rebuild' || archived) {
      phase = 'rebuild_offer'
      action = 'rebuild'
      if (archived) {
        title = `${name} session is archived`
        reason = 'The saved session has been archived.'
      } else if (context?.state === 'missing') {
        title = `${name} session not found`
        reason = 'The saved session could not be found.'
      } else if (currentFailure === 'response_too_large') {
        title = `${name} response too large`
        reason = 'The response exceeds Pact’s size limit.'
      } else title = `${name} session check failed`
    } else if (
      run?.dispatchPhase === 'ended' &&
      run.nativeOutcome === 'interrupted' &&
      run.nativeEffectsState === 'settled' &&
      !uncertainWork &&
      context?.state === 'active' &&
      state === 'ready' &&
      !context.recoveryReason &&
      !context.recoveryFailureKind &&
      !context.recoveryFailureMessage &&
      (!run.failureKind || run.failureKind === 'user_stopped') &&
      (!run.failureMessage || run.failureKind === 'user_stopped')
    ) {
      // An interrupted task may never produce a final answer. Preserve that
      // fact without offering another check of an already resolved session.
      phase = 'resolved'
      action = 'none'
      title = `${name} task stopped`
      reason = 'This task was stopped. You can continue below.'
    } else if (context?.recoveryAction === 'none') {
      action = 'none'
    } else if (incomplete && !blocked) {
      phase = 'resolved'
      title = `${name} response incomplete`
      reason = 'The task finished, but part of its reply wasn’t saved.'
    }
    // A just-failed setup reports its own cause, even when the old binding still needs replacement.
    if (
      operation?.stage === 'failed' &&
      (!context || context.recoveryReason === operation.failureReason)
    ) {
      title = `${name} session setup couldn’t start`
      reason = operation.failureReason?.split(/(?<=[.!?])\s+/u)[0] ?? reason
      if (/adapter slots/iu.test(reason)) reason = 'All agent slots are currently in use.'
      else if (/interaction slots/iu.test(reason))
        reason = 'Too many requests are waiting for your response.'
      else if (/history.*(?:exceeds|limit|large)/iu.test(reason))
        reason = 'The saved conversation exceeds the restore limit.'
    } else if (phase === 'warning' && lostForeground) {
      reason =
        state === 'waiting_user'
          ? 'The previous task is waiting for your input.'
          : 'The previous task is still running.'
    } else if (phase === 'warning' && repairRuntime) {
      if (currentFailure === 'authentication_required') {
        title = `${name} authentication needed`
        reason = 'Authentication failed. Check your sign-in or API credentials.'
      } else if (currentFailure === 'quota_or_rate_limit') {
        title = `${name} limit reached`
        reason = 'A usage limit is blocking this request.'
      } else if (currentFailure === 'permission_blocked') {
        title = `${name} request blocked`
        reason = 'The current permissions blocked this request.'
      } else if (currentFailure === 'response_too_large') {
        title = `${name} response too large`
        reason = 'The response exceeds Pact’s size limit.'
      } else if (/executable.*unavailable/iu.test(reason)) {
        title = `${name} unavailable`
        reason = `Couldn’t start ${name}. Check that it is installed and available.`
      }
    } else if (phase === 'warning' && /native transport disconnected/iu.test(reason)) {
      title = `${name} connection lost`
      reason = `Lost connection to ${name}.`
    }
    if (/connection reset|ECONNRESET/iu.test(reason))
      reason = 'The connection was reset during the session check.'
    agents.push({
      agentId,
      ...(roleId ? { roleId } : {}),
      ...(roleDisplayName ? { roleDisplayName } : {}),
      generation: context?.bindingGeneration ?? run?.bindingGeneration ?? 1,
      ...(context?.nativeSessionId ? { nativeSessionId: context.nativeSessionId } : {}),
      ...(run ? { runId: run.id } : {}),
      ...(operation && !['completed', 'superseded'].includes(operation.stage)
        ? { rebuildId: operation.id }
        : {}),
      phase,
      title,
      reason: safeNativePermissionText(reason, 1024),
      inputDisposition,
      resultDisposition: incomplete
        ? 'incomplete'
        : run?.nativeOutcome === 'completed'
          ? 'complete'
          : inputDisposition === 'not_submitted'
            ? 'unavailable'
            : 'pending',
      action,
      abandon: uncertainWork,
      previousCreationUnconfirmed: operation?.stage === 'unconfirmed',
    })
  }
  const boundedAgents =
    agents.length <= MAX_NATIVE_CONTEXT_PATCH_ITEMS
      ? agents
      : [
          ...agents.filter((issue) => issue.phase !== 'resolved'),
          ...agents.filter((issue) => issue.phase === 'resolved'),
        ].slice(0, MAX_NATIVE_CONTEXT_PATCH_ITEMS)
  return {
    sessionId,
    inputGate,
    ...(stoppingAgentId ? { stoppingAgentId } : {}),
    agents: boundedAgents,
  }
}
