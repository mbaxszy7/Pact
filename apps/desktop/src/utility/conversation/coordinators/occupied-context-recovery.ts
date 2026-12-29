import { createHash } from 'node:crypto'

import type { AgentAdapter } from '@pact/agent-runtime'

import {
  LEAD_ROLE_ID,
  type AgentRun,
  type ConversationPatch,
  type RecoverOccupiedContextInput,
  type RpcResult,
} from '@pact/contracts'

import type { ConversationRuntimeCore } from '../conversation-runtime-core'

import { recordDiagnostic } from '../../../diagnostics/utility-log'
import { CodexAgentAdapter } from '../codex-agent-adapter'
import { CodexWriterReleaseTracker } from '../codex/writer-release-tracker'
import { patchReply } from '../conversation-patch-budget'
import { persistentRoleSuffix } from '../conversation-types'
import { resolveSessionRoleConfig } from '../conversation-types'

const OCCUPIED_RECOVERY_TIMEOUT_MS = 15_000

export function createCodexWriterReleaseTrackerForCore(
  adapters: ConversationRuntimeCore['adapters'],
): CodexWriterReleaseTracker {
  return new CodexWriterReleaseTracker({
    releaseIdleHolder: async (threadId, excludeExecutorId, signal) => {
      let released = false
      for (const entry of adapters.values()) {
        if (signal.aborted) break
        if (!(entry.adapter instanceof CodexAgentAdapter)) continue
        if (entry.adapter.executorId === excludeExecutorId) continue
        // oxlint-disable-next-line no-await-in-loop -- Bounded small adapter pool (<= 12 slots).
        const ok = await entry.adapter.releaseIdleLoadedThread(threadId, signal)
        if (ok) released = true
      }
      return released
    },
  })
}

export function createCommitOccupiedForkRebind(
  core: Pick<ConversationRuntimeCore, 'conversations' | 'disposed'> & {
    publish(patch: ConversationPatch): void
  },
  run: AgentRun,
  signal: AbortSignal,
  ownsUndeliveredRun: () => boolean,
):
  | ((input: {
      readonly oldNativeSessionId: string
      readonly newNativeSessionId: string
      readonly executorId: string
    }) => { readonly ok: true; readonly bindingGeneration: number } | { readonly ok: false })
  | undefined {
  // Ephemeral read-only runs (including resumed review threads) never own a row in
  // `native_agent_contexts`; skip Codex auto-fork rebind so occupied threads fail cleanly
  // without spawning orphan rollouts.
  if (run.rolePersistence !== 'persistent') return undefined
  return (input) => {
    if (core.disposed || signal.aborted || !ownsUndeliveredRun()) return { ok: false }
    const saved = core.conversations.findRun(run.id)
    if (
      saved?.dispatchPhase !== 'not_sent' ||
      saved.nativeTurnId !== undefined ||
      saved.executorId !== input.executorId
    ) {
      return { ok: false }
    }
    const result = core.conversations.rebindOccupiedThreadToFork({
      sessionId: run.sessionId,
      agentId: run.agentId,
      roleId: run.roleId,
      expectedGeneration: run.bindingGeneration ?? 1,
      expectedNativeSessionId: input.oldNativeSessionId,
      newNativeSessionId: input.newNativeSessionId,
      executorId: input.executorId,
      activeRunId: run.id,
      continuationState: 'responding',
    })
    if (!result.committed || result.bindingGeneration === undefined) {
      return { ok: false }
    }
    run.nativeSessionId = input.newNativeSessionId
    run.bindingGeneration = result.bindingGeneration
    if (result.patch) {
      try {
        core.publish(result.patch)
      } catch {
        // Post-commit projection publish is non-authoritative; keep committed run identity.
      }
    }
    return { ok: true, bindingGeneration: result.bindingGeneration }
  }
}

function validateRecoveryEligibility(
  core: ConversationRuntimeCore,
  input: RecoverOccupiedContextInput,
  targetRoleId: string,
  expectedNativeSessionId?: string,
):
  | {
      readonly ok: true
      readonly session: NonNullable<ReturnType<ConversationRuntimeCore['sessions']['find']>>
      readonly project: NonNullable<ReturnType<ConversationRuntimeCore['projects']['find']>>
      readonly nativeSessionId: string
    }
  | { readonly ok: false; readonly result: RpcResult<ConversationPatch> } {
  if (core.disposed) {
    return {
      ok: false,
      result: {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Pact is shutting down.' },
      },
    }
  }
  if (core.gate.nativeQuitSealed()) {
    return {
      ok: false,
      result: {
        ok: false,
        error: { code: 'CONFLICT', message: 'Pact is preparing to exit.' },
      },
    }
  }
  const session = core.sessions.find(input.sessionId)
  const project = session ? core.projects.find(session.projectId) : undefined
  if (!session || session.status === 'archived' || !project || project.archivedAt) {
    return {
      ok: false,
      result: {
        ok: false,
        error: { code: 'VALIDATION', message: 'This Session is unavailable.' },
      },
    }
  }
  if (core.activeExecutions.hasAnyExecution(input.sessionId)) {
    return {
      ok: false,
      result: {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'Wait for active work in this Session to finish first.',
        },
      },
    }
  }
  const context = core.conversations.nativeContext(input.sessionId, input.agentId, targetRoleId)
  if (!context || !context.nativeSessionId) {
    return {
      ok: false,
      result: {
        ok: false,
        error: { code: 'CONFLICT', message: 'This thread is already detached or unavailable.' },
      },
    }
  }
  if (
    context.bindingGeneration !== input.expectedGeneration ||
    (expectedNativeSessionId !== undefined && context.nativeSessionId !== expectedNativeSessionId)
  ) {
    return {
      ok: false,
      result: {
        ok: false,
        error: { code: 'CONFLICT', message: 'This thread state has already changed.' },
      },
    }
  }
  const lastRun = context.lastRunId ? core.conversations.findRun(context.lastRunId) : undefined
  const hasUnsettledEffects = Boolean(
    lastRun &&
    lastRun.bindingGeneration === context.bindingGeneration &&
    (lastRun.nativeEffectsState === 'pending' || lastRun.nativeEffectsState === 'unknown'),
  )
  const hasLiveObservation = [...core.nativeObservations.entries()].some(([runId, obs]) => {
    if (obs.sessionId !== input.sessionId) return false
    const obsRun = core.conversations.findRun(runId)
    return !obsRun || (obsRun.roleId ?? LEAD_ROLE_ID) === targetRoleId
  })
  if (
    hasUnsettledEffects ||
    hasLiveObservation ||
    context.continuationState === 'responding' ||
    context.continuationState === 'waiting_user' ||
    context.continuationState === 'checking' ||
    context.continuationState === 'rebuilding'
  ) {
    return {
      ok: false,
      result: {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'Wait for current native work to settle before recovering this thread.',
        },
      },
    }
  }

  const currentFailureKind =
    context.recoveryFailureKind ??
    (lastRun && lastRun.bindingGeneration === context.bindingGeneration
      ? lastRun.failureKind
      : undefined)
  const hasOccupiedFact = currentFailureKind === 'native_session_occupied'
  const hasArchivedOrMissingFact =
    context.state === 'missing' || currentFailureKind === 'context_resume_failed'
  if (input.mode === 'fork' ? !hasOccupiedFact : !hasOccupiedFact && !hasArchivedOrMissingFact) {
    return {
      ok: false,
      result: {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'This thread no longer needs occupied or archived recovery.',
        },
      },
    }
  }

  return { ok: true, session, project, nativeSessionId: context.nativeSessionId }
}

export async function executeRecoverOccupiedNativeContext(
  core: ConversationRuntimeCore,
  activeRecoveries: Set<string>,
  input: RecoverOccupiedContextInput,
): Promise<RpcResult<ConversationPatch>> {
  const targetRoleId = input.roleId ?? LEAD_ROLE_ID
  const recoveryKey = `${input.sessionId}:${targetRoleId}`
  if (activeRecoveries.has(recoveryKey)) {
    return {
      ok: false,
      error: { code: 'CONFLICT', message: 'Recovery is already in progress for this thread.' },
    }
  }

  const initialCheck = validateRecoveryEligibility(core, input, targetRoleId)
  if (!initialCheck.ok) return initialCheck.result

  const { session, project, nativeSessionId: expectedNativeSessionId } = initialCheck
  const sessionHash = createHash('sha256')
    .update(expectedNativeSessionId)
    .digest('hex')
    .slice(0, 16)

  activeRecoveries.add(recoveryKey)
  try {
    if (input.mode === 'carryover') {
      const detached = core.conversations.detachNativeContextForCarryover({
        sessionId: input.sessionId,
        agentId: input.agentId,
        roleId: targetRoleId,
        expectedGeneration: input.expectedGeneration,
        expectedNativeSessionId,
      })
      if (!detached.committed || !detached.patch) {
        return {
          ok: false,
          error: { code: 'CONFLICT', message: 'This thread state has already changed.' },
        }
      }
      recordDiagnostic({
        operation: 'native_check',
        phase: 'completed',
        level: 'info',
        scope: 'request',
        sessionId: input.sessionId,
        agentId: input.agentId,
        codexOccupied: {
          nativeSessionHash: sessionHash,
          bindingGeneration: detached.bindingGeneration,
          occupiedRecoveryMode: 'carryover_detach',
        },
      })
      return patchReply(core.publish(detached.patch))
    }

    if (input.agentId !== 'codex') {
      return {
        ok: false,
        error: {
          code: 'VALIDATION',
          message: 'Lossless thread forking is only supported for Codex threads.',
        },
      }
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), OCCUPIED_RECOVERY_TIMEOUT_MS)
    let held: AgentAdapter | undefined
    try {
      const effectiveCwd = core.resolveSessionWorkspaceRoot(session, project).effectiveCwd
      const executable = await core.runtimePreparation.findRecoveryExecutable(
        'codex',
        controller.signal,
      )
      if (!executable) {
        return {
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'Codex CLI is currently unavailable.' },
        }
      }
      const adapter = await core.adapterFor(
        input.sessionId,
        'codex',
        executable,
        controller.signal,
        effectiveCwd,
        (acquired) => {
          held = acquired
          core.occupiedRecoveryAdapters.add(acquired)
        },
        persistentRoleSuffix(targetRoleId),
      )
      if (!(adapter instanceof CodexAgentAdapter)) {
        return {
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'Codex adapter is unavailable.' },
        }
      }

      if (controller.signal.aborted) {
        return {
          ok: false,
          error: { code: 'TIMEOUT', message: 'Recovering the Codex thread timed out.' },
        }
      }
      const preForkCheck = validateRecoveryEligibility(
        core,
        input,
        targetRoleId,
        expectedNativeSessionId,
      )
      if (!preForkCheck.ok) return preForkCheck.result

      const roleConfig = resolveSessionRoleConfig(
        preForkCheck.session.settings,
        'codex',
        targetRoleId,
      )
      let uncommittedForkedThreadId: string | undefined
      let rebindAttempted = false
      try {
        const forked = await adapter.forkOccupiedThread(
          {
            nativeSessionId: expectedNativeSessionId,
            cwd: effectiveCwd,
            roleId: targetRoleId,
            sideChat: Boolean(preForkCheck.session.parentSessionId),
            model: roleConfig.model,
            effort: roleConfig.effort,
            permissionMode: roleConfig.permissionMode,
            readOnly: roleConfig.roleCapability === 'read_only',
            ...(roleConfig.roleId === LEAD_ROLE_ID
              ? { leadInstructions: roleConfig.instructions.trim() }
              : {}),
            canDispatch: () =>
              !controller.signal.aborted &&
              validateRecoveryEligibility(core, input, targetRoleId, expectedNativeSessionId).ok,
          },
          controller.signal,
        )
        uncommittedForkedThreadId = forked.forkedThreadId

        if (controller.signal.aborted) {
          return {
            ok: false,
            error: { code: 'TIMEOUT', message: 'Recovering the Codex thread timed out.' },
          }
        }
        const preCommitCheck = validateRecoveryEligibility(
          core,
          input,
          targetRoleId,
          expectedNativeSessionId,
        )
        if (!preCommitCheck.ok) {
          return preCommitCheck.result
        }

        rebindAttempted = true
        const rebound = core.conversations.rebindOccupiedThreadToFork({
          sessionId: input.sessionId,
          agentId: 'codex',
          roleId: targetRoleId,
          expectedGeneration: input.expectedGeneration,
          expectedNativeSessionId,
          newNativeSessionId: forked.forkedThreadId,
          executorId: forked.executorId,
          continuationState: 'ready',
        })
        if (!rebound.committed) {
          return {
            ok: false,
            error: { code: 'CONFLICT', message: 'This thread state has already changed.' },
          }
        }
        // Persistence now owns the rebound thread; never unsubscribe it even if publish() throws.
        uncommittedForkedThreadId = undefined
        recordDiagnostic({
          operation: 'native_check',
          phase: 'completed',
          level: 'info',
          scope: 'request',
          sessionId: input.sessionId,
          agentId: 'codex',
          codexOccupied: {
            nativeSessionHash: sessionHash,
            bindingGeneration: rebound.bindingGeneration,
            occupiedRecoveryMode: 'manual_fork',
          },
        })
        const patch = rebound.patch ?? core.conversations.contextPatch(input.sessionId)
        return patchReply(core.publish(patch))
      } finally {
        if (uncommittedForkedThreadId) {
          let ownedByPersistence = false
          if (rebindAttempted) {
            try {
              const latestBinding = core.conversations.nativeContext(
                input.sessionId,
                'codex',
                targetRoleId,
              )
              ownedByPersistence = latestBinding?.nativeSessionId === uncommittedForkedThreadId
            } catch {
              /* Cannot prove ownership; skip destructive cleanup when DB read fails. */
              ownedByPersistence = true
            }
          }
          if (!ownedByPersistence) {
            void adapter
              .unsubscribeThreadBestEffort(uncommittedForkedThreadId)
              .catch(() => undefined)
          }
        }
      }
    } catch (error) {
      if (controller.signal.aborted) {
        return {
          ok: false,
          error: { code: 'TIMEOUT', message: 'Recovering the Codex thread timed out.' },
        }
      }
      return core.sendFailure(error)
    } finally {
      clearTimeout(timer)
      if (held) {
        core.occupiedRecoveryAdapters.delete(held)
        core.trimIdleAdapters()
      }
    }
  } finally {
    activeRecoveries.delete(recoveryKey)
  }
}
