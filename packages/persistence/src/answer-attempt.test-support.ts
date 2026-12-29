import { eq } from 'drizzle-orm'

import type { PactDatabase } from './pact-database.js'

import { agentRunActivities, agentRuns, sessions } from './schema/index.js'

/** Seeds a persisted pre-removal answer attempt; production has no replay command. */
export function seedHistoricalAnswerAttempt(database: PactDatabase, originalRunId: string) {
  const repository = database.conversationRepository
  const original = repository.findRun(originalRunId)
  const stored = database.drizzle
    .select()
    .from(agentRuns)
    .where(eq(agentRuns.id, originalRunId))
    .get()
  if (!original || !stored) throw new Error('Missing historical Run fixture.')
  const message = repository.message(original.userMessageId, original.sessionId)
  if (!message) throw new Error('Missing historical Message fixture.')
  const current = database.sessionRepository.find(original.sessionId)!
  const id = crypto.randomUUID(),
    timestamp = new Date().toISOString()
  database.drizzle.transaction((transaction) => {
    if (original.status === 'recovering') {
      transaction
        .update(agentRuns)
        .set({ status: 'interrupted' })
        .where(eq(agentRuns.id, originalRunId))
        .run()
      transaction
        .update(agentRunActivities)
        .set({ status: 'failed' })
        .where(eq(agentRunActivities.runId, originalRunId))
        .run()
    }
    transaction
      .insert(agentRuns)
      .values({
        contextMode: 'incremental_handoff' as const,
        id,
        sessionId: original.sessionId,
        userMessageId: original.userMessageId,
        agentId: original.agentId,
        roleId: stored.roleId,
        roleSlug: stored.roleSlug,
        roleDisplayName: stored.roleDisplayName,
        roleCapability: stored.roleCapability,
        rolePersistence: stored.rolePersistence,
        turnWriteAccess: stored.turnWriteAccess,
        status: 'starting',
        attemptCount: 1,
        bindingGeneration:
          repository.nativeContext(original.sessionId, original.agentId, stored.roleId)
            ?.bindingGeneration ?? 1,
        nativeEffectsState: 'not_dispatched',
        settingsRevision: original.settingsRevision,
        permissionMode:
          (original.agentId === current.settings.lead.agentId
            ? current.settings.lead.permissionMode
            : undefined) ?? (original.agentId === 'codex' ? 'native' : 'ask'),
        model: original.model,
        effort: original.effort,
        handoffSourceIds: stored.handoffSourceIds,
        handoffMessageCount: stored.handoffMessageCount,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run()
    transaction
      .update(sessions)
      .set({ status: 'discussing', updatedAt: timestamp })
      .where(eq(sessions.id, original.sessionId))
      .run()
  })
  const run = repository.findRun(id)!
  return {
    run,
    message,
    comments: repository.commentsForMessage(message.id),
    patch: repository.runPatch(id),
  }
}
