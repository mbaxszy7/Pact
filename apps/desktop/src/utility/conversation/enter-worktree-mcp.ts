import type { RunSessionControlPort } from '@pact/agent-runtime'

import {
  LEAD_ROLE_ID,
  SESSION_WORKTREE_BRANCH_LIMIT,
  enterWorktreeToolInputSchema,
  enterWorktreeToolResultSchema,
  exitWorktreeToolInputSchema,
  exitWorktreeToolResultSchema,
  sessionWorktreeRefNameSchema,
  type SessionControlToolError,
} from '@pact/contracts'
import { canonicalizeSessionControlCallId, type WorktreePromotion } from '@pact/persistence'

import type {
  SessionControlCallerContext,
  SessionControlToolBrokerDeps,
} from './session-control-tools'

import { normalizeAgentBranchSlug } from '../session-worktree/worktree-branch-collision'

export const enterWorktreeTool = {
  name: 'enter_worktree',
  description:
    'When the user asks to isolate this session, propose a short semantic branch_slug (e.g. feat/auth-refactor). Schedules a Pact-managed switch after this turn. Use auto unless the user explicitly chose copy or clean. Stop editing and finish immediately when scheduled.',
  inputSchema: enterWorktreeToolInputSchema.toJSONSchema({ io: 'input' }),
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
}

export function canUseWorktree(port?: RunSessionControlPort) {
  return port?.canEnterWorktree === true && typeof port.enterWorktree === 'function'
}

export const exitWorktreeTool = {
  name: 'exit_worktree',
  description:
    'Switch this Session from its isolated worktree back to the Main checkout at the user’s request. Use action "auto" unless the user chose "keep" or "remove". Never pass discard_changes: true without explicit user confirmation to discard uncommitted changes. Once scheduled, stop editing and finish this turn immediately.',
  inputSchema: exitWorktreeToolInputSchema.toJSONSchema({ io: 'input' }),
  annotations: { ...enterWorktreeTool.annotations, destructiveHint: true },
}

export function canUseExitWorktree(port?: RunSessionControlPort) {
  return port?.canExitWorktree === true && typeof port.exitWorktree === 'function'
}

export function codexWorktreeCatalog(lead: boolean, port?: RunSessionControlPort) {
  if (!lead) return []
  if (canUseWorktree(port)) return [{ ...enterWorktreeTool, allowedForTurn: false }]
  return canUseExitWorktree(port) ? [{ ...exitWorktreeTool, allowedForTurn: false }] : []
}

type WorktreeControlToolName = 'enter_worktree' | 'exit_worktree'

export function isWorktreeControlToolName(name: unknown): name is WorktreeControlToolName {
  return name === 'enter_worktree' || name === 'exit_worktree'
}

export async function invokeWorktreeControlTool(
  name: WorktreeControlToolName,
  port: RunSessionControlPort | undefined,
  args: unknown,
  nativeCallId?: string,
  signal?: AbortSignal,
) {
  try {
    const invoke =
      name === 'enter_worktree'
        ? canUseWorktree(port) && port?.enterWorktree
        : canUseExitWorktree(port) && port?.exitWorktree
    if (!invoke || !nativeCallId?.trim() || signal?.aborted) throw Error()
    const result = await invoke(args, { nativeCallId, signal })
    if (signal?.aborted) throw Error()
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(result) }],
      isError: !result.ok,
    }
  } catch {
    return {
      content: [{ type: 'text' as const, text: `Invalid or unauthorized ${name} call.` }],
      isError: true,
    }
  }
}

export const invokeEnterWorktree = invokeWorktreeControlTool.bind(null, 'enter_worktree')
export const invokeExitWorktree = invokeWorktreeControlTool.bind(null, 'exit_worktree')

function error(code: SessionControlToolError['code'], message: string): SessionControlToolError {
  return { ok: false, code, message: message.slice(0, 512) }
}

function scheduleConflict(steered: boolean) {
  return error(
    'conflict',
    steered
      ? 'A newer user instruction superseded this workspace switch.'
      : 'The Session or pending worktree switch changed. Check the current workspace.',
  )
}

function eligibleSession(
  deps: SessionControlToolBrokerDeps,
  ctx: SessionControlCallerContext,
  exit: boolean,
) {
  if (
    !(exit ? ctx.canExitWorktree : ctx.canEnterWorktree) ||
    !deps.sessionWorktrees ||
    ctx.sourceReadOnly ||
    ctx.hasReviewTool ||
    ctx.roleId !== LEAD_ROLE_ID ||
    ctx.subagentDepth !== 0 ||
    ctx.isSideChat ||
    ctx.delegationId ||
    ctx.contextMode === 'clean_brief'
  )
    return undefined
  const session = deps.sessions.find(ctx.sessionId)
  if (
    !session ||
    session.status === 'archived' ||
    session.parentSessionId ||
    (exit ? session.worktree?.status !== 'active' : Boolean(session.worktree)) ||
    session.settings.lead.capability === 'read_only'
  )
    return undefined
  if (exit && !hasActiveExitSource(deps.sessionWorktrees, ctx.sessionId, session.worktree?.id))
    return undefined
  const project = deps.projects?.find(session.projectId)
  if (!project || project.archivedAt || project.kind !== 'git') return undefined
  const task = deps.conversations.collaboration(ctx.sessionId)
  if (
    deps.conversations.archives.blocksSession(ctx.sessionId) ||
    (task && task.status !== 'complete')
  )
    return undefined
  return session
}

// The public Session projection omits pendingDelivery. Read the manager's bound record
// without requiring family idleness while the requesting Lead turn is still running.
export function hasActiveExitSource(
  manager: NonNullable<SessionControlToolBrokerDeps['sessionWorktrees']>,
  sessionId: string,
  worktreeId: string | undefined,
): boolean {
  if (!worktreeId) return false
  try {
    const record = manager.assertSessionWorkspaceAdmissibleSync(sessionId, true)
    return record?.id === worktreeId && record.status === 'active' && !record.pendingDelivery
  } catch {
    return false
  }
}

function liveWorktreeTurn(
  deps: SessionControlToolBrokerDeps,
  ctx: SessionControlCallerContext,
  assertActive: () => SessionControlToolError | undefined,
  signal: AbortSignal | undefined,
  projectId: string,
  generation: number,
  worktreeId?: string,
) {
  if (assertActive() || ctx.runSignal?.aborted || signal?.aborted || !ctx.isTurnActive())
    return false
  const session = eligibleSession(deps, ctx, worktreeId !== undefined)
  if (
    !session ||
    session.projectId !== projectId ||
    session.worktree?.id !== worktreeId ||
    (session.workspaceGeneration ?? 0) !== generation
  )
    return false
  const run = deps.conversations.findRun(ctx.runId)
  return (
    run &&
    run.sessionId === ctx.sessionId &&
    !deps.conversations.worktreePromotions.isContinuationUserMessage(
      run.sessionId,
      run.userMessageId,
    ) &&
    run.roleId === LEAD_ROLE_ID &&
    !run.delegationId &&
    !run.collaboration &&
    !run.fanoutBatchId &&
    run.turnWriteAccess === 'write' &&
    run.roleCapability === 'write' &&
    (run.runPurpose ?? 'ordinary') === 'ordinary' &&
    ['starting', 'running'].includes(run.status) &&
    run.controlDisposition !== 'abandoned' &&
    deps.conversations.readRunTriggerOriginHopDepth(run.id) === 0 &&
    !deps.conversations.readRunTriggerOriginReadOnly(run.id) &&
    !deps.conversations.hasCommittedUserStop(run.id)
  )
}

function scheduled(op: WorktreePromotion) {
  return enterWorktreeToolResultSchema.parse({
    ok: true,
    status: 'scheduled',
    operationId: op.id,
    branchSlug: op.branchSlug,
    baseRef: op.baseRef,
    dirtyMode: op.dirtyMode,
    instruction:
      'The switch is scheduled. You are still on Main. Do not edit files or use more tools. Finish this turn immediately with a short confirmation. Pact will switch worktrees after settlement and continue automatically.',
  })
}

export function enterWorktreePort(
  deps: SessionControlToolBrokerDeps,
  ctx: SessionControlCallerContext,
  assertActive: () => SessionControlToolError | undefined,
): Pick<RunSessionControlPort, 'canEnterWorktree' | 'enterWorktree'> {
  const initial = eligibleSession(deps, ctx, false)
  const manager = deps.sessionWorktrees
  if (!initial || !manager) return { canEnterWorktree: false }
  const generation = initial.workspaceGeneration ?? 0
  return {
    canEnterWorktree: true,
    enterWorktree: async (raw, options) => {
      const callStartedAt = new Date().toISOString()
      const live = () =>
        liveWorktreeTurn(deps, ctx, assertActive, options.signal, initial.projectId, generation)
      const rejected = error(
        'unauthorized_caller',
        'Only a live writable Lead turn on Main can schedule a worktree.',
      )
      if (!live() || !options.nativeCallId.trim()) return rejected
      const parsed = enterWorktreeToolInputSchema.safeParse(raw)
      if (!parsed.success) return error('invalid_input', 'Invalid enter_worktree arguments.')
      const { branch_slug, dirty_mode = 'auto' } = parsed.data
      const baseRef = parsed.data.base_ref === 'HEAD' ? undefined : parsed.data.base_ref
      const summary = parsed.data.summary?.replace(/\s+/gu, ' ') ?? null
      let branchSlug: string
      try {
        branchSlug = normalizeAgentBranchSlug(branch_slug)
      } catch {
        return error('invalid_input', 'Use a short semantic branch slug.')
      }
      if (baseRef && !sessionWorktreeRefNameSchema.safeParse(baseRef).success)
        return error('invalid_input', 'Invalid base ref.')
      const nativeCallId = canonicalizeSessionControlCallId(options.nativeCallId)
      const repo = deps.conversations.worktreePromotions
      const existing = repo.findActiveForSession(ctx.sessionId)
      if (existing) {
        if (
          existing.operationKind === 'enter' &&
          existing.triggerRunId === ctx.runId &&
          existing.nativeCallId === nativeCallId &&
          existing.status === 'pending_cutover' &&
          existing.branchSlug === branchSlug &&
          existing.baseRef === (baseRef ?? null) &&
          existing.summary === summary &&
          existing.requestedDirtyMode === dirty_mode
        )
          return scheduled(existing)
        return error('conflict', 'A worktree switch is already scheduled.')
      }
      let inspectionFingerprint: string | null = null
      const inspected = await manager.inspectMainForWorktreePromotion(
        {
          sessionId: ctx.sessionId,
          target: { mode: 'new', ...(baseRef ? { baseRef } : {}) },
        },
        (value) => {
          inspectionFingerprint = value
        },
      )
      if (!live()) return rejected
      if (repo.hasSteerSince(ctx.sessionId, ctx.runId, callStartedAt)) return scheduleConflict(true)
      if (!inspected.ok) return error('unavailable', 'Main could not be inspected safely.')
      const { isDirty, mainHeadOid, targetBaseOid, ...counts } = inspected.value
      if (!targetBaseOid)
        return error('conflict', 'The selected base does not resolve to a commit.')
      if (isDirty && dirty_mode === 'auto') {
        const instruction = counts.canCopyLosslessly
          ? 'Use your native question tool. Offer two choices: copy current uncommitted changes into the worktree (recommended), or leave Main untouched and start clean from HEAD. After the user chooses, call enter_worktree again with dirty_mode "copy" or "clean".'
          : `Lossless copy is unavailable (${counts.copyBlockedReason}). Use your native question tool to ask whether to start clean on the selected base or stay on Main. Only call enter_worktree again with dirty_mode "clean" if confirmed.`
        return enterWorktreeToolResultSchema.parse({
          ok: true,
          status: 'confirmation_required',
          ...counts,
          instruction,
        })
      }
      if (isDirty && dirty_mode === 'copy' && !counts.canCopyLosslessly)
        return error('conflict', `Cannot copy Main changes (${counts.copyBlockedReason}).`)
      const dirtyMode = isDirty && dirty_mode === 'copy' ? 'copy' : 'clean'
      try {
        return scheduled(
          repo.schedulePending({
            callStartedAt,
            sessionId: ctx.sessionId,
            triggerRunId: ctx.runId,
            expectedWorkspaceGeneration: generation,
            branchSlug,
            baseRef: baseRef ?? null,
            requestedDirtyMode: dirty_mode,
            dirtyMode,
            expectedMainHeadOid: dirtyMode === 'copy' ? mainHeadOid : null,
            inspectionFingerprint,
            summary,
            nativeCallId,
          }),
        )
      } catch {
        return scheduleConflict(repo.hasSteerSince(ctx.sessionId, ctx.runId, callStartedAt))
      }
    },
  }
}

function scheduledExit(op: WorktreePromotion, mainBranch: string | null) {
  return exitWorktreeToolResultSchema.parse({
    ok: true,
    status: 'scheduled',
    operationId: op.id,
    exitAction: op.exitAction,
    discardChanges: op.discardChanges,
    mainBranch,
    instruction:
      'The switch back to Main is scheduled. You are still in the worktree. Do not edit files or use more tools. Finish this turn immediately with a short confirmation. Pact will switch back to Main after settlement and continue automatically.',
  })
}

export function exitWorktreePort(
  deps: SessionControlToolBrokerDeps,
  ctx: SessionControlCallerContext,
  assertActive: () => SessionControlToolError | undefined,
): Pick<RunSessionControlPort, 'canExitWorktree' | 'exitWorktree'> {
  const initial = eligibleSession(deps, ctx, true)
  const manager = deps.sessionWorktrees
  if (!initial?.worktree || !manager) return { canExitWorktree: false }
  const initialWorktreeId = initial.worktree.id
  const generation = initial.workspaceGeneration ?? 0
  return {
    canExitWorktree: true,
    exitWorktree: async (raw, options) => {
      const callStartedAt = new Date().toISOString()
      const live = () =>
        liveWorktreeTurn(
          deps,
          ctx,
          assertActive,
          options.signal,
          initial.projectId,
          generation,
          initialWorktreeId,
        )
      const rejected = error(
        'unauthorized_caller',
        'Only a live writable Lead turn in the active worktree can schedule an exit.',
      )
      if (!live() || !options.nativeCallId.trim()) return rejected
      const parsed = exitWorktreeToolInputSchema.safeParse(raw ?? {})
      if (!parsed.success) return error('invalid_input', 'Invalid exit_worktree arguments.')
      const { action = 'auto', discard_changes: discardChanges = false } = parsed.data
      if (discardChanges && action !== 'remove')
        return error('invalid_input', 'discard_changes is only valid with action "remove".')
      const summary = parsed.data.summary?.replace(/\s+/gu, ' ') ?? null
      const nativeCallId = canonicalizeSessionControlCallId(options.nativeCallId)
      const repo = deps.conversations.worktreePromotions
      const exitAction = action === 'keep' ? 'keep' : 'remove'
      const existing = repo.findActiveForSession(ctx.sessionId)
      if (existing) {
        if (
          existing.triggerRunId === ctx.runId &&
          existing.nativeCallId === nativeCallId &&
          existing.status === 'pending_cutover' &&
          existing.operationKind === 'exit' &&
          existing.expectedWorkspaceGeneration === generation &&
          existing.sourceWorktreeId === initialWorktreeId &&
          existing.summary === summary &&
          existing.discardChanges === discardChanges &&
          existing.exitAction === exitAction
        )
          return scheduledExit(existing, existing.resolvedBranchName ?? null)
        return error('conflict', 'A worktree switch is already scheduled.')
      }

      const inspected = await manager.inspectWorktreeForExit({ sessionId: ctx.sessionId })
      if (!live()) return rejected
      if (repo.hasSteerSince(ctx.sessionId, ctx.runId, callStartedAt)) return scheduleConflict(true)
      if (!inspected.ok)
        return error(
          'unavailable',
          inspected.error.message || 'Worktree could not be inspected safely.',
        )
      const info = inspected.value
      if (info.worktreeId !== initialWorktreeId) return rejected
      const mainBranch =
        info.mainBranch && info.mainBranch.length <= SESSION_WORKTREE_BRANCH_LIMIT
          ? info.mainBranch
          : null
      const {
        dirtyFileCount,
        aheadCommitCount,
        mergedIntoBase,
        statusUnavailableReason,
        inspectionFingerprint,
      } = info
      if (exitAction === 'remove' && !info.canAutoClean && !discardChanges) {
        const instruction =
          statusUnavailableReason !== null
            ? `Removal is unavailable. ${statusUnavailableReason} Ask the user whether to keep the worktree and return to Main (call exit_worktree with action "keep") or stay in the worktree.`
            : `Use your native question tool. Offer two choices: keep the worktree and switch back to Main (recommended), or discard uncommitted changes and remove the worktree folder. ${info.hasUnverifiedIgnoredFiles ? 'Removal also deletes local ignored files. ' : ''}The Git branch is preserved. After confirmation call exit_worktree with action "keep" or, only for explicit discard, action "remove" and discard_changes: true.`
        return exitWorktreeToolResultSchema.parse({
          ok: true,
          status: 'confirmation_required',
          dirtyFileCount,
          aheadCommitCount,
          mergedIntoBase,
          statusUnavailableReason,
          instruction,
        })
      }
      if (exitAction === 'remove' && (statusUnavailableReason !== null || !inspectionFingerprint))
        return error(
          'conflict',
          statusUnavailableReason ??
            'Worktree state could not be verified for removal. Use action "keep" instead.',
        )
      try {
        return scheduledExit(
          repo.schedulePending({
            callStartedAt,
            operationKind: 'exit',
            sessionId: ctx.sessionId,
            triggerRunId: ctx.runId,
            expectedWorkspaceGeneration: generation,
            sourceWorktreeId: initialWorktreeId,
            exitAction,
            discardChanges,
            inspectionFingerprint: exitAction === 'remove' ? inspectionFingerprint : null,
            branchSlug: null,
            baseRef: null,
            requestedDirtyMode: null,
            dirtyMode: null,
            expectedMainHeadOid: null,
            summary,
            nativeCallId,
          }),
          mainBranch,
        )
      } catch {
        return scheduleConflict(repo.hasSteerSince(ctx.sessionId, ctx.runId, callStartedAt))
      }
    },
  }
}
