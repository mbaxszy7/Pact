import type { RunSessionControlPort } from '@pact/agent-runtime'

import {
  LEAD_ROLE_ID,
  enterWorktreeToolInputSchema,
  enterWorktreeToolResultSchema,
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

export function codexWorktreeCatalog(lead: boolean, port?: RunSessionControlPort) {
  return lead && canUseWorktree(port) ? [{ ...enterWorktreeTool, agyEnabled: false }] : []
}

export async function invokeEnterWorktree(
  port: RunSessionControlPort | undefined,
  args: unknown,
  nativeCallId?: string,
  signal?: AbortSignal,
) {
  try {
    if (!canUseWorktree(port) || !port?.enterWorktree || !nativeCallId || signal?.aborted)
      throw Error()
    const result = await port.enterWorktree(args, { nativeCallId, signal })
    if (signal?.aborted) throw Error()
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(result) }],
      isError: !result.ok,
    }
  } catch {
    return {
      content: [{ type: 'text' as const, text: 'Invalid or unauthorized enter_worktree call.' }],
      isError: true,
    }
  }
}

function error(code: SessionControlToolError['code'], message: string): SessionControlToolError {
  return { ok: false, code, message }
}

function eligibleSession(deps: SessionControlToolBrokerDeps, ctx: SessionControlCallerContext) {
  if (
    !ctx.canEnterWorktree ||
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
    session.worktree ||
    session.settings.lead.capability === 'read_only'
  )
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
  const initial = eligibleSession(deps, ctx)
  const manager = deps.sessionWorktrees
  if (!initial || !manager) return { canEnterWorktree: false }
  const generation = initial.workspaceGeneration ?? 0
  return {
    canEnterWorktree: true,
    enterWorktree: async (raw, options) => {
      const live = () => {
        if (
          assertActive() ||
          ctx.runSignal?.aborted ||
          options.signal?.aborted ||
          !ctx.isTurnActive()
        )
          return false
        const session = eligibleSession(deps, ctx)
        if (
          !session ||
          session.projectId !== initial.projectId ||
          (session.workspaceGeneration ?? 0) !== generation
        )
          return false
        const run = deps.conversations.findRun(ctx.runId)
        return (
          run &&
          run.sessionId === ctx.sessionId &&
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
        return error(
          'conflict',
          'The Session or pending worktree switch changed. Check the current workspace.',
        )
      }
    },
  }
}
