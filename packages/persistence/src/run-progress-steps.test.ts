import { eq } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'

import { createQueueFixture } from './conversation-queue.test-helper.js'
import { agentEventJournal, agentRunActivities, agentRuns } from './schema/index.js'

describe('Lead run progress steps persistence', () => {
  it('persists and clears progressSteps without appending agent_event_journal or agent_run_activities rows', async () => {
    const f = await createQueueFixture()
    try {
      const run = f.root()
      const journalBefore = f.db.drizzle
        .select()
        .from(agentEventJournal)
        .where(eq(agentEventJournal.runId, run.id))
        .all().length

      const patch = f.repo.applyEvent(f.sessionId, run.id, {
        agentId: 'codex',
        type: 'run.steps.updated',
        turnId: run.nativeTurnId,
        steps: [
          { title: 'Inspect contracts', status: 'completed' },
          { title: 'Update SQLite schema', status: 'in_progress' },
        ],
      })

      expect(patch.runs[0]?.progressSteps).toEqual([
        { title: 'Inspect contracts', status: 'completed' },
        { title: 'Update SQLite schema', status: 'in_progress' },
      ])
      expect(
        f.db.drizzle
          .select()
          .from(agentEventJournal)
          .where(eq(agentEventJournal.runId, run.id))
          .all().length,
      ).toBe(journalBefore)
      expect(
        f.db.drizzle
          .select()
          .from(agentRunActivities)
          .where(eq(agentRunActivities.runId, run.id))
          .all(),
      ).toHaveLength(0)

      // Clear via empty steps snapshot -> NULL in SQLite and undefined on AgentRun
      const cleared = f.repo.applyEvent(f.sessionId, run.id, {
        agentId: 'codex',
        type: 'run.steps.updated',
        turnId: run.nativeTurnId,
        steps: [],
      })
      expect(cleared.runs[0]?.progressSteps).toBeUndefined()
      const stored = f.db.drizzle
        .select({ progressStepsJson: agentRuns.progressStepsJson })
        .from(agentRuns)
        .where(eq(agentRuns.id, run.id))
        .get()
      expect(stored?.progressStepsJson).toBeNull()
    } finally {
      f.close()
    }
  })

  it('ignores archive=true, non-Lead runs, and Side Chat sessions, and survives corrupt JSON gracefully', async () => {
    const f = await createQueueFixture()
    try {
      const leadRun = f.root()

      // Archive path must never persist progress steps
      f.repo.applyArchivedEvent(f.sessionId, leadRun.id, {
        agentId: 'codex',
        type: 'run.steps.updated',
        turnId: leadRun.nativeTurnId,
        steps: [{ title: 'Should not persist', status: 'in_progress' }],
      })
      expect(f.repo.findRun(leadRun.id)?.progressSteps).toBeUndefined()

      // Finish leadRun before starting specialistRun in the same session
      f.repo.applyEvent(f.sessionId, leadRun.id, {
        agentId: 'codex',
        type: 'turn.completed',
        turnId: leadRun.nativeTurnId,
        outcome: 'completed',
      })

      // Non-Lead role run must never persist progress steps
      const specialistRun = f.repo.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: '@advisor check this',
        expectedCommentsRevision: f.drafts().commentsRevision,
        commentIds: [],
        agentId: 'claude',
        roleId: 'builtin:advisor',
        roleSlug: 'advisor',
        roleDisplayName: 'Advisor',
        roleCapability: 'read_only',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      f.repo.applyEvent(f.sessionId, specialistRun.id, {
        agentId: 'claude',
        type: 'run.steps.updated',
        turnId: 'turn-spec',
        steps: [{ title: 'Specialist step', status: 'in_progress' }],
      })
      expect(f.repo.findRun(specialistRun.id)?.progressSteps).toBeUndefined()

      // Side Chat session must never persist progress steps
      const sideChatId = f.repo.createSideChat({
        origin: 'btw',
        operationId: randomUUID(),
        parentSessionId: f.sessionId,
      }).sideChat.id
      const sideRun = f.repo.beginRun({
        sessionId: sideChatId,
        clientMessageId: randomUUID(),
        content: 'Quick side question',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'codex',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      f.repo.applyEvent(sideChatId, sideRun.id, {
        agentId: 'codex',
        type: 'run.steps.updated',
        turnId: 'turn-side',
        steps: [{ title: 'Side chat step', status: 'in_progress' }],
      })
      expect(f.repo.findRun(sideRun.id)?.progressSteps).toBeUndefined()

      // Corrupt JSON degrades cleanly to undefined instead of crashing readPage
      f.db.drizzle
        .update(agentRuns)
        .set({ progressStepsJson: '{invalid-json' })
        .where(eq(agentRuns.id, leadRun.id))
        .run()
      expect(f.repo.findRun(leadRun.id)?.progressSteps).toBeUndefined()
      expect(() => f.page()).not.toThrow()
    } finally {
      f.close()
    }
  })

  it('retains stopped 0-text Lead runs carrying progressSteps inside readPage across subsequent turns', async () => {
    const f = await createQueueFixture()
    try {
      const stoppedRun = f.root()
      f.repo.applyEvent(f.sessionId, stoppedRun.id, {
        agentId: 'codex',
        type: 'run.steps.updated',
        turnId: stoppedRun.nativeTurnId,
        steps: [
          { title: 'Step 1', status: 'completed' },
          { title: 'Step 2', status: 'in_progress' },
        ],
      })
      // Stop before any text.delta / assistant message is written
      f.repo.applyEvent(f.sessionId, stoppedRun.id, {
        agentId: 'codex',
        type: 'turn.completed',
        turnId: stoppedRun.nativeTurnId,
        outcome: 'interrupted',
      })

      // Start and complete a subsequent turn so stoppedRun is no longer header.latestRun
      const nextRun = f.root()
      f.repo.applyEvent(f.sessionId, nextRun.id, {
        agentId: 'codex',
        type: 'text.completed',
        turnId: nextRun.nativeTurnId,
        outputId: 'out-2',
        text: 'Completed follow-up turn.',
      })
      f.repo.applyEvent(f.sessionId, nextRun.id, {
        agentId: 'codex',
        type: 'turn.completed',
        turnId: nextRun.nativeTurnId,
        outcome: 'completed',
      })

      const page = f.page()
      const recovered = page.runs.find((candidate) => candidate.id === stoppedRun.id)
      expect(recovered?.status).toBe('interrupted')
      expect(recovered?.progressSteps).toEqual([
        { title: 'Step 1', status: 'completed' },
        { title: 'Step 2', status: 'in_progress' },
      ])
    } finally {
      f.close()
    }
  })
})
