import { eq } from 'drizzle-orm'
import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

import { defaultBuiltInAdvisorRole, type DefaultSessionSettings } from '@pact/contracts'

import { hasCompletedRunOutput } from './conversation-output-snapshots.js'
import { createQueueFixture } from './conversation-queue.test-helper.js'
import { PactDatabase } from './pact-database.js'
import {
  agentRuns,
  conversationBodyInputs,
  conversationMessages,
  roleDelegations,
} from './schema/index.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')
const settings: DefaultSessionSettings = {
  lead: { agentId: 'codex', model: null, effort: null },
  roles: [defaultBuiltInAdvisorRole('claude')],
}

describe('Modules 1–3 persistence regressions (Segmented Steer, Work Log summaries, Pre-launch delegations)', () => {
  it('handles emoji surrogate-pair seam stripping across text.delta and >128 KiB sealed text.completed without duplication', async () => {
    const f = await createQueueFixture()
    try {
      const run = f.root()
      // Append emoji prefix to segment 0 before steer
      f.repo.applyEvent(f.sessionId, run.id, {
        type: 'text.delta',
        agentId: 'codex',
        turnId: run.nativeTurnId,
        outputId: 'answer',
        text: ' 😀🚀',
      })
      f.consume(run, 'Steer with emoji boundary')

      // Post-steer leading \n\n seam-only delta produces no empty bubble, records seamChars = 2
      f.repo.applyEvent(f.sessionId, run.id, {
        type: 'text.delta',
        agentId: 'codex',
        turnId: run.nativeTurnId,
        outputId: 'answer',
        text: '\n\n',
      })
      const midRun = f.repo.findRun(run.id)!
      expect(midRun.steerSummary?.hasActiveSegmentBody).toBe(false)

      // Sealed >128 KiB cumulative text.completed slices strictly by SQLite Unicode code points
      const m1Body = 'Initial response. 😀🚀'
      const m2Body = `Post-steer 😀 ${'x'.repeat(132 * 1024)}`
      const fullCumulative = `${m1Body}\n\n${m2Body}`
      await f.repo.completeAnswer(
        run.id,
        {
          type: 'text.completed',
          agentId: 'codex',
          turnId: run.nativeTurnId,
          outputId: 'answer',
        },
        async function* () {
          for (let offset = 0; offset < fullCumulative.length; offset += 16_384) {
            yield fullCumulative.slice(offset, offset + 16_384)
          }
        },
        new AbortController().signal,
      )
      f.repo.recordNativeEvidence({
        kind: 'ended',
        source: 'live_terminal',
        outcome: 'completed',
        identity: { ...f.proof(run), agentId: 'codex', requestId: run.id },
      })
      f.repo.applyEvent(f.sessionId, run.id, {
        type: 'turn.completed',
        agentId: 'codex',
        turnId: run.nativeTurnId,
        outcome: 'completed',
      })
      f.repo.settleKnownNativeEnding(run.id)
      f.repo.recordNativeEffects(run.id, 'settled')

      const segments = f.db.drizzle
        .select({
          content: conversationMessages.content,
          state: conversationMessages.state,
          sequence: conversationMessages.sequence,
        })
        .from(conversationMessages)
        .where(eq(conversationMessages.runId, run.id))
        .all()
        .filter(
          (row) => row.content !== 'Review scope.' && row.content !== 'Steer with emoji boundary',
        )
        .toSorted((a, b) => a.sequence - b.sequence)

      expect(segments).toHaveLength(2)
      expect(segments[0]).toMatchObject({ content: m1Body, state: 'complete' })
      expect(segments[1]).toMatchObject({ content: m2Body, state: 'complete' })
    } finally {
      f.close()
    }
  })

  it('keeps hasCompletedRunOutput accurate for unfinished post-steer cuts, zero-prose sealed plans, and fork cutoffs', async () => {
    const f = await createQueueFixture()
    try {
      // 1. Steered run with frozen M1 but no M2 yet is NOT completed output while running/interrupted
      const steered = f.root()
      f.consume(steered, 'Follow up')
      expect(hasCompletedRunOutput(f.db.drizzle, steered.id)).toBe(false)

      f.repo.failRun(steered.id, 'user_stopped', 'Stopped by user.', true, { userStopped: true })
      expect(hasCompletedRunOutput(f.db.drizzle, steered.id)).toBe(false)

      const sessionSettings = f.db.sessionRepository.findSettingsRevision(f.sessionId, 1)!
      // Interrupted run cannot be forked via selectForkSource
      const m1Msg = f
        .page()
        .messages.find(
          (entry) => entry.message.runId === steered.id && entry.message.role === 'assistant',
        )!
      expect(() =>
        f.repo.selectForkSource(f.sessionId, m1Msg.message.id, sessionSettings, 1),
      ).toThrow(/complete|completed|fork|interrupted/i)

      // 2. Completed run with legacy nativeOutcome = null remains fork-eligible (OT-5b-1)
      const legacyCompleted = f.root()
      f.finish(legacyCompleted)
      f.repo.recordNativeEffects(legacyCompleted.id, 'settled')
      f.db.drizzle
        .update(agentRuns)
        .set({ nativeOutcome: null })
        .where(eq(agentRuns.id, legacyCompleted.id))
        .run()
      const legacyReply = f
        .page()
        .messages.find(
          (entry) =>
            entry.message.runId === legacyCompleted.id && entry.message.role === 'assistant',
        )!
      expect(
        f.repo.selectForkSource(f.sessionId, legacyReply.message.id, sessionSettings, 1).prepared
          .messageId,
      ).toBe(legacyReply.message.id)
    } finally {
      f.close()
    }
  })

  it('computes independent per-segment Work Log summaries and isolates scope:activities by segmentOrdinal', async () => {
    const f = await createQueueFixture()
    try {
      const run = f.root()
      f.repo.applyEvent(f.sessionId, run.id, {
        type: 'reasoning.summary.completed',
        agentId: 'codex',
        turnId: run.nativeTurnId,
        activityId: 'r-seg0',
        text: 'Segment 0 thinking',
      })
      f.repo.applyEvent(f.sessionId, run.id, {
        type: 'tool.started',
        agentId: 'codex',
        turnId: run.nativeTurnId,
        toolCallId: 't-seg0-ok',
        toolName: 'read_file',
        title: 'Read a.ts',
      })
      f.repo.applyEvent(f.sessionId, run.id, {
        type: 'tool.completed',
        agentId: 'codex',
        turnId: run.nativeTurnId,
        toolCallId: 't-seg0-ok',
        toolName: 'read_file',
        title: 'Read a.ts',
        outcome: 'completed',
      })
      f.repo.applyEvent(f.sessionId, run.id, {
        type: 'tool.started',
        agentId: 'codex',
        turnId: run.nativeTurnId,
        toolCallId: 't-seg0-fail',
        toolName: 'run_command',
        title: 'Run pnpm test',
      })
      f.repo.applyEvent(f.sessionId, run.id, {
        type: 'tool.completed',
        agentId: 'codex',
        turnId: run.nativeTurnId,
        toolCallId: 't-seg0-fail',
        toolName: 'run_command',
        title: 'Run pnpm test',
        outcome: 'failed',
      })

      // Steer starts segment 1
      f.consume(run, 'Continue with fix')
      f.repo.applyEvent(f.sessionId, run.id, {
        type: 'tool.started',
        agentId: 'codex',
        turnId: run.nativeTurnId,
        toolCallId: 't-seg1-edit',
        toolName: 'edit',
        title: 'Edit a.ts',
      })
      f.repo.applyEvent(f.sessionId, run.id, {
        type: 'tool.completed',
        agentId: 'codex',
        turnId: run.nativeTurnId,
        toolCallId: 't-seg1-edit',
        toolName: 'edit',
        title: 'Edit a.ts',
        outcome: 'completed',
      })
      f.finish(run, 'Segment 1 final answer.')
      f.repo.recordNativeEffects(run.id, 'settled')

      const page = f.page()
      const assistantEntries = page.messages.filter(
        (entry) => entry.message.runId === run.id && entry.message.role === 'assistant',
      )
      expect(assistantEntries).toHaveLength(2)
      expect(assistantEntries[0]!.workLogSummary).toMatchObject({
        segmentOrdinal: 0,
        toolSteps: 2,
        failedSteps: 1,
        hasThinking: true,
      })
      expect(assistantEntries[1]!.workLogSummary).toMatchObject({
        segmentOrdinal: 1,
        toolSteps: 1,
        failedSteps: 0,
        hasThinking: false,
      })

      const seg0Activities = f.repo.readPage({
        scope: 'activities',
        sessionId: f.sessionId,
        runId: run.id,
        segmentOrdinal: 0,
      })
      const seg1Activities = f.repo.readPage({
        scope: 'activities',
        sessionId: f.sessionId,
        runId: run.id,
        segmentOrdinal: 1,
      })
      expect(seg0Activities.scope === 'activities' && seg0Activities.activities).toHaveLength(3)
      expect(seg1Activities.scope === 'activities' && seg1Activities.activities).toHaveLength(1)
    } finally {
      f.close()
    }
  })

  it('keeps pre-launch terminal delegations out of header.delegations, attaches them on cold pages, and delivers via real-time patch', async () => {
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    try {
      const now = new Date().toISOString()
      const projectId = randomUUID()
      const sessionId = randomUUID()
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'Prestart Delegation Test',
        directoryPath: '/tmp/prestart-delegation-test',
        kind: 'directory',
        createdAt: now,
      })
      db.sessionRepository.create(
        { id: sessionId, projectId, title: 'Prestart Delegations', createdAt: now },
        settings,
      )
      const repo = db.conversationRepository
      const { run } = repo.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'Delegate work to advisor',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'codex',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      repo.recordExecutor(run.id, randomUUID())
      repo.recordDispatch(run.id, 'accepted', 'native-sid-1', run.id)
      repo.applyEvent(sessionId, run.id, {
        type: 'text.completed',
        agentId: 'codex',
        turnId: 'turn-1',
        outputId: 'answer',
        text: 'Lead summary.',
      })
      repo.applyEvent(sessionId, run.id, {
        type: 'turn.completed',
        agentId: 'codex',
        turnId: 'turn-1',
        outcome: 'completed',
      })

      const delegationId = randomUUID()
      db.drizzle
        .insert(roleDelegations)
        .values({
          id: delegationId,
          sessionId,
          rootUserMessageId: run.userMessageId,
          parentRunId: run.id,
          nativeCallId: 'call-fail-1',
          turnSequenceOrdinal: 1,
          targetRoleId: settings.roles[0]!.id,
          targetRoleSlug: 'advisor',
          targetRoleDisplayName: 'Advisor',
          targetRoleRevision: 1,
          targetAgentId: 'claude',
          capability: 'read_only',
          turnWriteAccess: 'read_only',
          rolePersistence: 'persistent',
          contextMode: 'clean_brief',
          goal: 'Inspect CSP sandbox',
          doneCriteria: 'Report findings',
          status: 'failed',
          specialistRunId: null,
          declineReason: 'CLI unavailable',
          createdAt: now,
          updatedAt: now,
        })
        .run()

      const page = repo.readPage({ scope: 'messages', sessionId })
      if (page.scope !== 'messages') throw new Error('Expected messages page')
      // Must NEVER pollute header.delegations (only active/launched delegations belong there)
      expect(page.header.delegations ?? []).toHaveLength(0)
      expect(page.terminalPreStartDelegations).toHaveLength(1)
      expect(page.terminalPreStartDelegations![0]).toMatchObject({
        id: delegationId,
        status: 'failed',
        targetRoleSlug: 'advisor',
        declineReason: 'CLI unavailable',
      })

      // Real-time metadata patch also carries recent pre-launch terminal delegations
      const patch = repo.metadataPatch(sessionId)
      expect(patch.terminalPreStartDelegations?.some((item) => item.id === delegationId)).toBe(true)
    } finally {
      db.close()
    }
  })

  it('closes Astra R1 persistence invariants: restart before M2, hidden post-Stop archive, >128 KiB M2 messageDocument, NUL slicing, and retracted draft', async () => {
    const f = await createQueueFixture()
    try {
      // 1. Restart settlement of native completed BEFORE M2 must NOT close hasCompletedRunOutput
      const r1 = f.root()
      f.consume(r1, 'Wait for M2 after crash')
      f.repo.recordNativeEvidence({
        kind: 'ended',
        source: 'live_terminal',
        outcome: 'completed',
        identity: { ...f.proof(r1), agentId: 'codex', requestId: r1.id },
      })
      f.repo.settleKnownNativeEnding(r1.id)
      expect(hasCompletedRunOutput(f.db.drizzle, r1.id)).toBe(false)
      // Real M2 readback still succeeds once and closes output completeness
      f.repo.recordNativeOutput(r1.id, {
        outputId: 'answer',
        completeness: 'complete',
        text: 'Initial response.\n\nRecovered M2 after restart.',
      })
      expect(hasCompletedRunOutput(f.db.drizzle, r1.id)).toBe(true)

      // 2. Post-Stop hidden archive must NEVER steal visible M2 cut sourceMessageId or mutate M2 state
      const r2 = f.root()
      f.consume(r2, 'Steer then stop mid-M2')
      f.repo.applyEvent(f.sessionId, r2.id, {
        type: 'text.delta',
        agentId: 'codex',
        turnId: r2.nativeTurnId,
        outputId: 'answer',
        text: 'Partial M2',
      })
      f.repo.failRun(r2.id, 'user_stopped', 'Stopped by user.', true, { userStopped: true })
      const m2Before = f
        .page()
        .messages.find(
          (entry) => entry.message.runId === r2.id && entry.message.segmentOrdinal === 1,
        )
      expect(m2Before?.message.state).toBe('incomplete')
      f.repo.recordNativeOutput(r2.id, {
        outputId: 'answer',
        completeness: 'complete',
        text: 'Initial response.\n\nFull late M2 archive.',
      })
      const m2After = f
        .page()
        .messages.find(
          (entry) => entry.message.runId === r2.id && entry.message.segmentOrdinal === 1,
        )
      expect(m2After?.message.id).toBe(m2Before?.message.id)
      expect(m2After?.message.state).toBe('incomplete')

      // 3. >128 KiB sealed M2 with embedded U+0000 produces exact M2 messageDocument (no M1 prefix)
      const r3 = f.root()
      f.repo.applyEvent(f.sessionId, r3.id, {
        type: 'text.delta',
        agentId: 'codex',
        turnId: r3.nativeTurnId,
        outputId: 'answer',
        text: ' A\u0000B',
      })
      f.consume(r3, 'Large NUL-prefixed steer')
      const m1Nul = 'Initial response. A\u0000B'
      const m2Large = `Exact-M2-body-${'z'.repeat(132 * 1024)}`
      const fullNul = `${m1Nul}\n\n${m2Large}`
      await f.repo.completeAnswer(
        r3.id,
        { type: 'text.completed', agentId: 'codex', turnId: r3.nativeTurnId, outputId: 'answer' },
        async function* () {
          for (let i = 0; i < fullNul.length; i += 16_384) yield fullNul.slice(i, i + 16_384)
        },
        new AbortController().signal,
      )
      const m2Msg = f.db.drizzle
        .select({ id: conversationMessages.id, content: conversationMessages.content })
        .from(conversationMessages)
        .where(eq(conversationMessages.runId, r3.id))
        .all()
        .find((row) => row.content.startsWith('Exact-M2-body-'))
      expect(m2Msg?.content).toBe(m2Large)
      const segDoc = f.db.drizzle
        .select({
          bytes: conversationBodyInputs.bytes,
          hash: conversationBodyInputs.hash,
          sealed: conversationBodyInputs.sealed,
        })
        .from(conversationBodyInputs)
        .where(eq(conversationBodyInputs.committedMessageId, m2Msg!.id))
        .get()
      expect(segDoc).toEqual({
        bytes: Buffer.byteLength(m2Large, 'utf8'),
        hash: createHash('sha256').update(m2Large, 'utf8').digest('hex'),
        sealed: true,
      })
      f.repo.applyEvent(f.sessionId, r3.id, {
        type: 'turn.completed',
        agentId: 'codex',
        turnId: r3.nativeTurnId,
        outcome: 'completed',
      })
      f.repo.recordNativeEffects(r3.id, 'settled')

      // 4. Authoritative empty text.completed retracts incomplete draft M2 & blocks frozen M1 fork
      const r4 = f.root()
      f.consume(r4, 'Empty tail steer')
      f.repo.applyEvent(f.sessionId, r4.id, {
        type: 'text.delta',
        agentId: 'codex',
        turnId: r4.nativeTurnId,
        outputId: 'answer',
        text: 'Temporary draft M2',
      })
      f.repo.applyEvent(f.sessionId, r4.id, {
        type: 'text.completed',
        agentId: 'codex',
        turnId: r4.nativeTurnId,
        outputId: 'answer',
        text: 'Initial response.',
      })
      f.repo.recordNativeEvidence({
        kind: 'ended',
        source: 'live_terminal',
        outcome: 'completed',
        identity: { ...f.proof(r4), agentId: 'codex', requestId: r4.id },
      })
      f.repo.applyEvent(f.sessionId, r4.id, {
        type: 'turn.completed',
        agentId: 'codex',
        turnId: r4.nativeTurnId,
        outcome: 'completed',
      })
      f.repo.settleKnownNativeEnding(r4.id)
      f.repo.recordNativeEffects(r4.id, 'settled')
      const r4VisibleAssistants = f
        .page()
        .messages.filter(
          (entry) => entry.message.runId === r4.id && entry.message.role === 'assistant',
        )
      expect(r4VisibleAssistants).toHaveLength(1)
      expect(r4VisibleAssistants[0]!.message.segmentFrozen).toBe(true)
      const sessionSettings = f.db.sessionRepository.findSettingsRevision(f.sessionId, 1)!
      expect(() =>
        f.repo.selectForkSource(
          f.sessionId,
          r4VisibleAssistants[0]!.message.id,
          sessionSettings,
          1,
        ),
      ).toThrow(/final completed reply/u)
    } finally {
      f.close()
    }
  })

  it('persists final_segment_offset across inline and sealed answers, clears it on Steer cuts, and reads UTF-16 CJK/emoji conclusions identically (M2a 07-09, N07-N08)', async () => {
    const f = await createQueueFixture()
    try {
      const preamble = '先列出文件😀与日志🚀\n\n中间过程：正在核查 8 个构建…'
      const verdict = 'Verdict: 全部 6 项检查通过🎉，无合并缺陷。'
      const rawAnswer = `${preamble}\n\n${verdict}\n<pact_outcome status="done"/>`
      const expectedOffset = `${preamble}\n\n`.length

      // 1. Inline answer with CJK + emoji + trailing protocol tag.
      const rInline = f.root()
      f.repo.applyEvent(f.sessionId, rInline.id, {
        type: 'text.completed',
        agentId: 'codex',
        turnId: rInline.nativeTurnId,
        outputId: 'answer',
        text: rawAnswer,
        finalSegmentOffset: expectedOffset,
      })
      const inlineMsg = f
        .page()
        .messages.find((m) => m.message.runId === rInline.id && m.message.role === 'assistant')!
      // Public ConversationMessage must NOT expose internal finalSegmentOffset.
      expect('finalSegmentOffset' in inlineMsg.message).toBe(false)
      // Before turn.completed settles m.state = 'complete', readAssistantSection returns undefined.
      expect(
        f.repo.readAssistantSection({
          sessionId: f.sessionId,
          runId: rInline.id,
          messageId: inlineMsg.message.id,
          section: 'conclusion',
          maxChars: 2048,
        }),
      ).toBeUndefined()
      // Identical-content replay without offset before turn.completed preserves existing valid final_segment_offset (N08 / A6).
      f.repo.applyEvent(f.sessionId, rInline.id, {
        type: 'text.completed',
        agentId: 'codex',
        turnId: rInline.nativeTurnId,
        outputId: 'answer',
        text: rawAnswer,
      })
      const preservedOffset = f.db.drizzle
        .select({ offset: conversationMessages.finalSegmentOffset })
        .from(conversationMessages)
        .where(eq(conversationMessages.id, inlineMsg.message.id))
        .get()
      expect(preservedOffset?.offset).toBe(expectedOffset)
      f.repo.applyEvent(f.sessionId, rInline.id, {
        type: 'turn.completed',
        agentId: 'codex',
        turnId: rInline.nativeTurnId,
        outcome: 'completed',
      })
      const inlineSection = f.repo.readAssistantSection({
        sessionId: f.sessionId,
        runId: rInline.id,
        messageId: inlineMsg.message.id,
        section: 'conclusion',
        maxChars: 2048,
      })
      expect(inlineSection?.text).toBe(verdict)
      expect(inlineSection?.nextOffset).toBeNull()

      // 2. Sealed oversized answer with identical UTF-16 coordinates (split across body parts).
      const rSealed = f.root()
      const largePrefix = `${preamble}${'x'.repeat(280_000)}\n\n`
      const sealedAnswer = `${largePrefix}${verdict}\n<pact_outcome status="done"/>`
      const sealedOffset = largePrefix.length
      await f.repo.completeAnswer(
        rSealed.id,
        {
          agentId: 'codex',
          type: 'text.completed',
          turnId: rSealed.nativeTurnId,
          outputId: 'answer',
          finalSegmentOffset: sealedOffset,
        },
        async function* () {
          for (let i = 0; i < sealedAnswer.length; i += 32_768) {
            yield sealedAnswer.slice(i, i + 32_768)
          }
        },
        new AbortController().signal,
      )
      const sealedRow = f.db.drizzle
        .select({ id: conversationMessages.id, offset: conversationMessages.finalSegmentOffset })
        .from(conversationMessages)
        .where(eq(conversationMessages.runId, rSealed.id))
        .all()
        .find((row) => row.offset === sealedOffset)!
      expect(sealedRow).toBeDefined()
      f.repo.applyEvent(f.sessionId, rSealed.id, {
        type: 'turn.completed',
        agentId: 'codex',
        turnId: rSealed.nativeTurnId,
        outcome: 'completed',
      })
      const sealedSection = f.repo.readAssistantSection({
        sessionId: f.sessionId,
        runId: rSealed.id,
        messageId: sealedRow.id,
        section: 'conclusion',
        maxChars: 2048,
      })
      expect(sealedSection?.text).toBe(verdict)
      expect(sealedSection?.nextOffset).toBeNull()

      // UTF-16 paging parity between inline and sealed (safe around surrogate pair 😀).
      const inlinePage1 = f.repo.readAssistantSection({
        sessionId: f.sessionId,
        runId: rInline.id,
        messageId: inlineMsg.message.id,
        section: 'conclusion',
        offset: 0,
        maxChars: 18,
      })!
      const sealedPage1 = f.repo.readAssistantSection({
        sessionId: f.sessionId,
        runId: rSealed.id,
        messageId: sealedRow.id,
        section: 'conclusion',
        offset: 0,
        maxChars: 18,
      })!
      expect(sealedPage1.text).toBe(inlinePage1.text)
      expect(sealedPage1.nextOffset).toBe(inlinePage1.nextOffset)
      expect(inlinePage1.nextOffset).not.toBeNull()
      const inlinePage2 = f.repo.readAssistantSection({
        sessionId: f.sessionId,
        runId: rInline.id,
        messageId: inlineMsg.message.id,
        section: 'conclusion',
        offset: inlinePage1.nextOffset!,
        maxChars: 64,
      })!
      expect(`${inlinePage1.text}${inlinePage2.text}`).toBe(verdict)

      // 3. Steer cut with multibyte UTF-8 prefix -> conservatively sets final_segment_offset to NULL (never subtracts UTF-8 bytes from UTF-16).
      const rSteer = f.root()
      f.repo.applyEvent(f.sessionId, rSteer.id, {
        type: 'text.delta',
        agentId: 'codex',
        turnId: rSteer.nativeTurnId,
        outputId: 'answer',
        text: '中文前缀😀\n\n',
      })
      f.consume(rSteer, 'Steer now')
      f.repo.applyEvent(f.sessionId, rSteer.id, {
        type: 'text.completed',
        agentId: 'codex',
        turnId: rSteer.nativeTurnId,
        outputId: 'answer',
        text: '中文前缀😀\n\nSteered suffix answer.',
        finalSegmentOffset: '中文前缀😀\n\n'.length,
      })
      f.repo.applyEvent(f.sessionId, rSteer.id, {
        type: 'turn.completed',
        agentId: 'codex',
        turnId: rSteer.nativeTurnId,
        outcome: 'completed',
      })
      const steeredMsg = f
        .page()
        .messages.findLast((m) => m.message.runId === rSteer.id && m.message.role === 'assistant')!
      const storedSteer = f.db.drizzle
        .select({ offset: conversationMessages.finalSegmentOffset })
        .from(conversationMessages)
        .where(eq(conversationMessages.id, steeredMsg.message.id))
        .get()
      expect(storedSteer?.offset).toBeNull()
      // Bounded fallback still reads valid text when final_segment_offset is NULL.
      expect(
        f.repo.readAssistantSection({
          sessionId: f.sessionId,
          runId: rSteer.id,
          messageId: steeredMsg.message.id,
          section: 'conclusion',
          maxChars: 256,
        })?.text,
      ).toContain('Steered suffix answer.')

      // 4. Pure protocol-tag answer yields clean empty string.
      const rTag = f.root()
      f.repo.applyEvent(f.sessionId, rTag.id, {
        type: 'text.completed',
        agentId: 'codex',
        turnId: rTag.nativeTurnId,
        outputId: 'answer',
        text: '<pact_outcome status="partial" reason="trace missing"/>',
      })
      f.repo.applyEvent(f.sessionId, rTag.id, {
        type: 'turn.completed',
        agentId: 'codex',
        turnId: rTag.nativeTurnId,
        outcome: 'completed',
      })
      const tagMsg = f
        .page()
        .messages.find((m) => m.message.runId === rTag.id && m.message.role === 'assistant')!
      expect(
        f.repo.readAssistantSection({
          sessionId: f.sessionId,
          runId: rTag.id,
          messageId: tagMsg.message.id,
          section: 'conclusion',
          maxChars: 256,
        })?.text,
      ).toBe('')
    } finally {
      f.close()
    }
  })
})
