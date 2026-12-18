import { and, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm'

import { LEAD_ROLE_ID, type ConversationPatch, type RuntimeAgentId } from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import { agentRuns, conversationMessages, nativeAgentContexts, sessions } from '../schema/index.js'
import { buildResetRoleNativeContextValues } from '../session-repository/session-role-queries.js'
import { truncateUtf16Safe } from './helpers.js'
import { nativeMetadataTransaction, resolvePersistentRoleId } from './native-control-queries.js'

export interface RebindOccupiedThreadToForkInput {
  readonly sessionId: string
  readonly agentId: RuntimeAgentId
  readonly roleId?: string | undefined
  readonly expectedGeneration: number
  readonly expectedNativeSessionId: string
  readonly newNativeSessionId: string
  readonly executorId?: string | undefined
  readonly activeRunId?: string | undefined
  readonly continuationState: 'responding' | 'ready'
}

export interface RebindOccupiedThreadToForkResult {
  readonly committed: boolean
  readonly bindingGeneration?: number | undefined
  readonly patch?: ConversationPatch | undefined
}

/**
 * Atomically rebinds an occupied Codex native thread to a freshly forked thread owned exclusively
 * by Pact, setting `forkThroughSequence` to the last accepted sequence of the original thread so
 * the context engine preserves 100% lossless native history without redundant text carryover.
 */
export function rebindOccupiedThreadToFork(
  repo: ConversationRepositoryHost,
  input: RebindOccupiedThreadToForkInput,
): RebindOccupiedThreadToForkResult {
  const now = new Date().toISOString()
  let committed = false
  let nextGeneration: number | undefined
  nativeMetadataTransaction(repo, input.sessionId, (transaction) => {
    const sessionRow = transaction
      .select({ status: sessions.status, archivedAt: sessions.archivedAt })
      .from(sessions)
      .where(eq(sessions.id, input.sessionId))
      .get()
    if (!sessionRow || sessionRow.status === 'archived' || sessionRow.archivedAt !== null) {
      return
    }
    const targetRoleId =
      resolvePersistentRoleId(transaction, input.sessionId, input.agentId, input.roleId) ??
      input.roleId ??
      LEAD_ROLE_ID
    const existing = transaction
      .select({
        agentId: nativeAgentContexts.agentId,
        nativeSessionId: nativeAgentContexts.nativeSessionId,
        bindingGeneration: nativeAgentContexts.bindingGeneration,
        continuationState: nativeAgentContexts.continuationState,
        rebuiltThroughSequence: nativeAgentContexts.rebuiltThroughSequence,
        forkThroughSequence: nativeAgentContexts.forkThroughSequence,
        occupiedFromGeneration: nativeAgentContexts.occupiedFromGeneration,
        executorId: nativeAgentContexts.executorId,
      })
      .from(nativeAgentContexts)
      .where(
        and(
          eq(nativeAgentContexts.sessionId, input.sessionId),
          eq(nativeAgentContexts.roleId, targetRoleId),
        ),
      )
      .get()
    if (
      !existing ||
      existing.agentId !== input.agentId ||
      existing.bindingGeneration !== input.expectedGeneration ||
      existing.nativeSessionId !== input.expectedNativeSessionId
    ) {
      return
    }
    if (input.activeRunId) {
      const activeRun = transaction
        .select({
          id: agentRuns.id,
          roleId: agentRuns.roleId,
          bindingGeneration: agentRuns.bindingGeneration,
          dispatchPhase: agentRuns.dispatchPhase,
          nativeEffectsState: agentRuns.nativeEffectsState,
          nativeTurnId: agentRuns.nativeTurnId,
          status: agentRuns.status,
        })
        .from(agentRuns)
        .where(and(eq(agentRuns.id, input.activeRunId), eq(agentRuns.sessionId, input.sessionId)))
        .get()
      if (
        !activeRun ||
        activeRun.roleId !== targetRoleId ||
        activeRun.bindingGeneration !== existing.bindingGeneration ||
        activeRun.nativeTurnId !== null ||
        activeRun.dispatchPhase !== 'not_sent' ||
        activeRun.nativeEffectsState !== 'not_dispatched' ||
        (activeRun.status !== 'starting' &&
          activeRun.status !== 'running' &&
          activeRun.status !== 'recovering')
      ) {
        return
      }
      const otherBlockingRun = transaction
        .select({ id: agentRuns.id })
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.sessionId, input.sessionId),
            eq(agentRuns.roleId, targetRoleId),
            ne(agentRuns.id, input.activeRunId),
            or(
              inArray(agentRuns.status, ['starting', 'running', 'recovering']),
              inArray(agentRuns.nativeEffectsState, ['pending', 'unknown']),
            ),
          ),
        )
        .limit(1)
        .get()
      if (otherBlockingRun) {
        return
      }
    } else {
      if (
        existing.continuationState === 'responding' ||
        existing.continuationState === 'waiting_user' ||
        existing.continuationState === 'checking' ||
        existing.continuationState === 'rebuilding'
      ) {
        return
      }
      const blockingRun = transaction
        .select({ id: agentRuns.id })
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.sessionId, input.sessionId),
            eq(agentRuns.roleId, targetRoleId),
            or(
              inArray(agentRuns.status, ['starting', 'running', 'recovering']),
              inArray(agentRuns.nativeEffectsState, ['pending', 'unknown']),
            ),
          ),
        )
        .limit(1)
        .get()
      if (blockingRun) {
        return
      }
    }

    const lastAccepted = transaction
      .select({ sequence: conversationMessages.sequence })
      .from(agentRuns)
      .innerJoin(conversationMessages, eq(conversationMessages.id, agentRuns.userMessageId))
      .where(
        and(
          eq(agentRuns.sessionId, input.sessionId),
          eq(agentRuns.roleId, targetRoleId),
          eq(agentRuns.rolePersistence, 'persistent'),
          isNull(agentRuns.forkSourceRunId),
          eq(agentRuns.nativeSessionId, existing.nativeSessionId),
          eq(agentRuns.bindingGeneration, existing.bindingGeneration),
          isNotNull(agentRuns.nativeTurnId),
          eq(agentRuns.contextMode, 'incremental_handoff'),
          or(
            sql`${agentRuns.failureKind} IS NULL`,
            sql`${agentRuns.failureKind} NOT IN ('context_limit', 'unknown_delivery')`,
          ),
        ),
      )
      .orderBy(desc(agentRuns.createdAt), desc(conversationMessages.sequence))
      .limit(1)
      .get()

    const preservedSequence = Math.max(
      lastAccepted?.sequence ?? -1,
      existing.rebuiltThroughSequence ?? -1,
      existing.forkThroughSequence ?? -1,
    )
    nextGeneration = existing.bindingGeneration + 1

    transaction
      .update(nativeAgentContexts)
      .set({
        nativeSessionId: input.newNativeSessionId,
        bindingGeneration: nextGeneration,
        state: 'active',
        continuationState: input.continuationState,
        recoveryReason: null,
        recoveryAction: null,
        recoveryFailureKind: null,
        recoveryFailureMessage: null,
        occupiedFromGeneration: existing.occupiedFromGeneration ?? existing.bindingGeneration,
        forkThroughSequence: preservedSequence >= 0 ? preservedSequence : null,
        executorId: input.executorId ?? existing.executorId ?? null,
        updatedAt: now,
      })
      .where(
        and(
          eq(nativeAgentContexts.sessionId, input.sessionId),
          eq(nativeAgentContexts.roleId, targetRoleId),
          eq(nativeAgentContexts.bindingGeneration, input.expectedGeneration),
        ),
      )
      .run()

    if (input.activeRunId) {
      transaction
        .update(agentRuns)
        .set({
          nativeSessionId: input.newNativeSessionId,
          bindingGeneration: nextGeneration,
        })
        .where(and(eq(agentRuns.id, input.activeRunId), eq(agentRuns.sessionId, input.sessionId)))
        .run()
    }

    transaction
      .update(sessions)
      .set({ updatedAt: now })
      .where(eq(sessions.id, input.sessionId))
      .run()
    committed = true
  })

  if (!committed || nextGeneration === undefined) {
    return { committed: false }
  }
  let patch: ConversationPatch | undefined
  try {
    patch = repo.createPatch(input.sessionId)
  } catch {
    // SQLite transaction already committed; caller must keep committed identity and resync later.
    patch = undefined
  }
  return {
    committed: true,
    bindingGeneration: nextGeneration,
    ...(patch ? { patch } : {}),
  }
}

export interface DetachNativeContextForCarryoverInput {
  readonly sessionId: string
  readonly agentId: RuntimeAgentId
  readonly roleId?: string | undefined
  readonly expectedGeneration: number
  readonly expectedNativeSessionId: string
  readonly reason?: string | undefined
}

export interface DetachNativeContextForCarryoverResult {
  readonly committed: boolean
  readonly bindingGeneration?: number | undefined
  readonly patch?: ConversationPatch | undefined
}

/**
 * Explicitly detaches an un-forkable/archived/occupied native binding so the next send opens a
 * fresh native thread seeded with SQLite carryover while preserving any restored composer draft.
 */
export function detachNativeContextForCarryover(
  repo: ConversationRepositoryHost,
  input: DetachNativeContextForCarryoverInput,
): DetachNativeContextForCarryoverResult {
  const now = new Date().toISOString()
  let committed = false
  let nextGeneration: number | undefined
  let retired: string | undefined
  nativeMetadataTransaction(repo, input.sessionId, (transaction) => {
    const sessionRow = transaction
      .select({ status: sessions.status, archivedAt: sessions.archivedAt })
      .from(sessions)
      .where(eq(sessions.id, input.sessionId))
      .get()
    if (!sessionRow || sessionRow.status === 'archived' || sessionRow.archivedAt !== null) {
      return
    }
    const targetRoleId =
      resolvePersistentRoleId(transaction, input.sessionId, input.agentId, input.roleId) ??
      input.roleId ??
      LEAD_ROLE_ID
    const existing = transaction
      .select({
        agentId: nativeAgentContexts.agentId,
        nativeSessionId: nativeAgentContexts.nativeSessionId,
        bindingGeneration: nativeAgentContexts.bindingGeneration,
        continuationState: nativeAgentContexts.continuationState,
      })
      .from(nativeAgentContexts)
      .where(
        and(
          eq(nativeAgentContexts.sessionId, input.sessionId),
          eq(nativeAgentContexts.roleId, targetRoleId),
        ),
      )
      .get()
    if (
      !existing ||
      existing.agentId !== input.agentId ||
      existing.bindingGeneration !== input.expectedGeneration ||
      existing.nativeSessionId !== input.expectedNativeSessionId ||
      existing.continuationState === 'responding' ||
      existing.continuationState === 'waiting_user' ||
      existing.continuationState === 'checking' ||
      existing.continuationState === 'rebuilding'
    ) {
      return
    }
    const blockingRun = transaction
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.sessionId, input.sessionId),
          eq(agentRuns.roleId, targetRoleId),
          or(
            inArray(agentRuns.status, ['starting', 'running', 'recovering']),
            inArray(agentRuns.nativeEffectsState, ['pending', 'unknown']),
          ),
        ),
      )
      .limit(1)
      .get()
    if (blockingRun) {
      return
    }
    retired = repo.retirePendingRoute(input.sessionId, 'native_session_detached')
    nextGeneration = existing.bindingGeneration + 1
    transaction
      .update(nativeAgentContexts)
      .set(
        buildResetRoleNativeContextValues(input.agentId, nextGeneration, now, {
          state: 'missing',
          recoveryReason: 'context_carryover_pending',
          recoveryFailureKind: null,
          recoveryFailureMessage: truncateUtf16Safe(
            input.reason ?? 'Previous thread was detached; next send continues in a new thread.',
            2048,
          ),
        }),
      )
      .where(
        and(
          eq(nativeAgentContexts.sessionId, input.sessionId),
          eq(nativeAgentContexts.roleId, targetRoleId),
          eq(nativeAgentContexts.bindingGeneration, input.expectedGeneration),
        ),
      )
      .run()
    transaction
      .update(sessions)
      .set({ updatedAt: now })
      .where(eq(sessions.id, input.sessionId))
      .run()
    committed = true
  })

  if (!committed || nextGeneration === undefined) {
    return { committed: false }
  }
  return {
    committed: true,
    bindingGeneration: nextGeneration,
    patch: repo.createPatch(
      input.sessionId,
      retired ? { messages: [repo.messageChange(retired, 'metadata')] } : {},
    ),
  }
}
