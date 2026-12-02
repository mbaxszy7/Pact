import { eq, sql } from 'drizzle-orm'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  advanceAutomaticCollaboration,
  COLLABORATION_BYTES,
  collaborationTaskSchema,
  parseCollaborationReviewInput,
  type CollaborationReviewObservation,
  type CollaborationTask,
} from '@pact/contracts'

import { appendAgentEvent } from './agent-event-journal.js'
import { NON_GIT_RECORDING_UNAVAILABLE_REASON } from './conversation-repository/collaboration-stage-queries.js'
import { PactDatabase } from './pact-database.js'
import {
  agentRuns,
  sessionWorktrees,
  sessions,
  workflowReviewFindings,
  workspaceChangeSets,
  workspaceFileChanges,
  workspaceRestoreOps,
} from './schema/index.js'

const databases: PactDatabase[] = []
const directories: string[] = []

afterEach(async () => {
  databases.splice(0).forEach((db) => db.close())
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

const settings = {
  primaryAgentId: 'codex',
  secondaryAgentId: 'claude',
  agents: {
    codex: { model: null, effort: null },
    claude: { model: null, effort: null },
    agy: { model: null, effort: null },
  },
  maxDiscussionRounds: 6,
  maxReviewCycles: 3,
  maxRepairAttempts: 3,
} as const

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')

async function createReviewFixture(
  stage: 'plan_review' | 'code_review',
  options?: { projectKind?: 'git' | 'directory' },
) {
  const dir = await mkdtemp(join(tmpdir(), 'pact-review-findings-'))
  directories.push(dir)
  const db = await PactDatabase.open({
    filePath: ':memory:',
    migrationsFolder: resolve(import.meta.dirname, '../drizzle'),
  })
  databases.push(db)
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const now = new Date().toISOString()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Review Findings Fixture',
    directoryPath: dir,
    kind: options?.projectKind ?? 'git',
    createdAt: now,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Review test', createdAt: now },
    settings,
  )
  const repo = db.conversationRepository

  const messageId = randomUUID()
  const initial = collaborationTaskSchema.parse({
    id: randomUUID(),
    sessionId,
    protocol: 'native-workflow-v1',
    revision: 0,
    kind: stage === 'plan_review' ? 'plan' : 'review',
    owner: 'codex',
    reviewer: 'claude',
    automation: stage === 'plan_review' ? 'active' : 'paused',
    openMode: stage === 'code_review',
    inputSequence: 0,
    handledInputSequence: 0,
    task: 'Audit implementation.',
    taskMessageId: messageId,
    stage: stage === 'plan_review' ? 'plan' : 'code_review',
    actor: stage === 'plan_review' ? 'codex' : 'claude',
    status: 'running',
    runId: messageId,
    planVersion: 0,
    discussionRounds: 0,
    reviewCycles: 0,
    repairAttempts: 0,
  })

  const completeTurn = (
    runId: string,
    opts: {
      plan?: string
      review?: CollaborationReviewObservation
      answer?: string
      outcome?: 'completed' | 'interrupted'
    },
  ) => {
    const run = repo.findRun(runId)!
    const nativeSessionId = `fixture-${run.agentId}`
    const nativeTurnId = `turn-${runId}`
    repo.applyEvent(sessionId, runId, {
      type: 'session.started',
      agentId: run.agentId,
      nativeSessionId,
    })
    repo.applyEvent(sessionId, runId, {
      type: 'turn.started',
      agentId: run.agentId,
      turnId: nativeTurnId,
    })
    if (opts.plan) {
      repo.recordWorkflowPlan(runId, { nativeId: `plan-${runId}`, text: opts.plan })
    }
    if (opts.review) {
      repo.recordWorkflowReview(runId, opts.review)
    }
    repo.applyEvent(sessionId, runId, {
      type: 'text.completed',
      agentId: run.agentId,
      turnId: nativeTurnId,
      outputId: `answer-${runId}`,
      text: opts.answer ?? 'Detailed natural-language review report.',
    })
    repo.recordNativeEvidence({
      kind: 'ended',
      source: 'stored_terminal',
      outcome: opts.outcome ?? 'completed',
      identity: {
        sessionId,
        agentId: run.agentId,
        requestId: runId,
        runId,
        nativeSessionId,
        nativeTurnId,
        bindingGeneration: run.bindingGeneration ?? 1,
      },
      output: {
        outputId: `answer-${runId}`,
        text: opts.answer ?? 'Detailed natural-language review report.',
        completeness: (opts.outcome ?? 'completed') === 'completed' ? 'complete' : 'partial',
        ...(opts.review ? { reviewResult: opts.review } : {}),
      },
    })
    repo.recordNativeEffects(runId, 'settled')
    repo.applyEvent(sessionId, runId, {
      type: 'turn.completed',
      agentId: run.agentId,
      turnId: nativeTurnId,
      outcome: opts.outcome ?? 'completed',
    })
    repo.recordNativeEffects(runId, 'settled')
    repo.settleKnownNativeEnding(runId)
  }

  let reviewRunId: string
  if (stage === 'plan_review') {
    const planBegin = repo.beginRun({
      sessionId,
      clientMessageId: messageId,
      content: '/plan Audit implementation.',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
      collaboration: initial,
    })
    completeTurn(planBegin.run.id, { plan: '# Plan v1\n\nStep 1: ship safely.' })
    const task = repo.collaboration(sessionId)!
    const nextReviewTask: CollaborationTask = advanceAutomaticCollaboration(task, {
      maxDiscussionRounds: settings.maxDiscussionRounds,
      maxReviewCycles: settings.maxReviewCycles,
      maxRepairAttempts: settings.maxRepairAttempts,
    })
    const drafts = repo.readPage({ scope: 'drafts', sessionId })
    if (drafts.scope !== 'drafts') throw new Error('expected drafts')
    const reviewBegin = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: '@claude Review Plan v1.',
      expectedCommentsRevision: drafts.commentsRevision,
      commentIds: [],
      agentId: 'claude',
      settingsRevision: 1,
      model: null,
      effort: null,
      collaboration: nextReviewTask,
      expectedCollaborationRevision: task.revision,
    })
    reviewRunId = reviewBegin.run.id
  } else {
    const reviewBegin = repo.beginRun({
      sessionId,
      clientMessageId: messageId,
      content: '/review Audit implementation.',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'claude',
      settingsRevision: 1,
      model: null,
      effort: null,
      collaboration: initial,
    })
    reviewRunId = reviewBegin.run.id
  }

  return { db, repo, projectId, sessionId, reviewRunId, completeTurn }
}

describe('Workflow review findings persistence, fork, and T1 currency (Iteration B1)', () => {
  it('persists settled code_review findings 1-to-1, preserves 4 KiB action receipt budget, and serves compact summary + findings page', async () => {
    const { db, repo, sessionId, reviewRunId, completeTurn } =
      await createReviewFixture('code_review')
    const parsed = parseCollaborationReviewInput({
      verdict: 'changes_requested',
      findings: [
        {
          severity: 'critical',
          blocking: true,
          title: 'Missing root containment check',
          body: 'Trigger: symlink outside effectiveCwd. Consequence: arbitrary file read.',
          recommendation: 'Verify realpath containment inside effectiveCwd.',
          confidence: 0.95,
          location: { file: 'src/reader.ts', startLine: 42, endLine: 48 },
        },
        {
          severity: 'medium',
          blocking: false,
          title: 'Invalid path should degrade honestly',
          body: 'Model supplied an escaping path.',
          location: { file: '../escape.ts', startLine: 1 },
        },
        {
          severity: 'low',
          blocking: false,
          title: 'Missing body dropped item',
        },
      ],
    })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return

    // Unsettled verdict (before finishCollaboration seals report) must NOT expose verdict.
    const unsettledBefore = repo.readPage({
      scope: 'collaboration-findings',
      sessionId,
      runId: reviewRunId,
    })
    if (unsettledBefore.scope !== 'collaboration-findings') return
    expect(unsettledBefore.verdict).toBeUndefined()

    // Replaying identical observation is idempotent (no verdictConflict).
    repo.recordWorkflowReview(reviewRunId, parsed.data)
    repo.recordWorkflowReview(reviewRunId, parsed.data)
    const afterObservedOnly = repo.readPage({
      scope: 'collaboration-findings',
      sessionId,
      runId: reviewRunId,
    })
    if (afterObservedOnly.scope !== 'collaboration-findings') return
    expect(afterObservedOnly.verdict).toBeUndefined()

    completeTurn(reviewRunId, { review: parsed.data })

    // CollaborationView stays compact and omits findings[] from CollaborationTask.review.
    const viewPage = repo.readPage({
      scope: 'collaboration',
      sessionId,
      runId: reviewRunId,
      projection: 'report',
    })
    expect(viewPage.scope).toBe('collaboration')
    if (viewPage.scope !== 'collaboration') return
    expect(new TextEncoder().encode(JSON.stringify(viewPage.view)).byteLength).toBeLessThanOrEqual(
      COLLABORATION_BYTES,
    )
    expect(viewPage.view.reviewFindings).toEqual({
      runId: reviewRunId,
      totalCount: 2,
      blockingCount: 1,
      truncated: false,
      droppedCount: 1,
    })
    expect('findings' in (viewPage.view.task?.review ?? {})).toBe(false)

    // Preparing action: 'fix' stays well under the 4 KiB authorityJson budget.
    const preparedFix = repo.prepareCollaborationAction(
      {
        sessionId,
        taskId: viewPage.view.task!.id,
        revision: viewPage.view.task!.revision,
        action: 'fix',
        clientMessageId: randomUUID(),
      },
      {
        maxDiscussionRounds: settings.maxDiscussionRounds,
        maxReviewCycles: settings.maxReviewCycles,
        maxRepairAttempts: settings.maxRepairAttempts,
      },
    )
    expect(Buffer.byteLength(preparedFix.receipt.basisJson, 'utf8')).toBeLessThanOrEqual(4096)
    repo.cancelPreparedCollaborationAction(preparedFix.receipt.id)

    // Settled findings page shows f1=unverified (syntax-valid relative path), f2=invalid_location.
    const page = repo.readPage({
      scope: 'collaboration-findings',
      sessionId,
      runId: reviewRunId,
    })
    expect(page.scope).toBe('collaboration-findings')
    if (page.scope !== 'collaboration-findings') return
    expect(page.stage).toBe('code_review')
    expect(page.verdict).toBe('changes_requested')
    expect(page.currency).toBe('current')
    expect(page.workspaceState).toBe('available')
    expect(page.droppedCount).toBe(1)
    expect(page.findings.map((f) => [f.id, f.locationStatus])).toEqual([
      ['f1', 'unverified'],
      ['f2', 'invalid_location'],
    ])

    // Cross-session access is rejected.
    expect(() =>
      repo.readPage({
        scope: 'collaboration-findings',
        sessionId: randomUUID(),
        runId: reviewRunId,
      }),
    ).toThrow(/Session not found|Review run not found/u)

    const storedRow = db.drizzle
      .select()
      .from(workflowReviewFindings)
      .where(eq(workflowReviewFindings.runId, reviewRunId))
      .get()
    expect(storedRow?.settledJournalSeq).toBeTypeOf('number')
  })

  it('persists explicit incomplete findings while suppressing rows on verdictConflict and interrupted turns', async () => {
    // 1. Explicit verdict='incomplete' with findings on a completed review with non-empty report
    //    MUST persist findings, appear in CollaborationView summary, and copy cleanly on Fork.
    const incompleteFixture = await createReviewFixture('code_review')
    const explicitIncomplete = parseCollaborationReviewInput({
      verdict: 'incomplete',
      findings: [
        {
          severity: 'high',
          blocking: true,
          title: 'Verified partial defect before hitting scope limit',
          body: 'Confirmed auth check bypass on route handler.',
          location: { file: 'src/auth.ts', startLine: 15, endLine: 20 },
        },
      ],
    })
    expect(explicitIncomplete.ok).toBe(true)
    if (!explicitIncomplete.ok) return
    incompleteFixture.completeTurn(incompleteFixture.reviewRunId, {
      review: explicitIncomplete.data,
      answer: 'Partial review report covering verified auth findings.',
    })

    const incompleteView = incompleteFixture.repo.readPage({
      scope: 'collaboration',
      sessionId: incompleteFixture.sessionId,
      runId: incompleteFixture.reviewRunId,
      projection: 'report',
    })
    if (incompleteView.scope !== 'collaboration') return
    expect(incompleteView.view.task?.automation).toBe('paused')
    expect(incompleteView.view.reviewFindings).toEqual({
      runId: incompleteFixture.reviewRunId,
      totalCount: 1,
      blockingCount: 1,
      truncated: false,
      droppedCount: 0,
    })

    const incompletePage = incompleteFixture.repo.readPage({
      scope: 'collaboration-findings',
      sessionId: incompleteFixture.sessionId,
      runId: incompleteFixture.reviewRunId,
    })
    if (incompletePage.scope !== 'collaboration-findings') return
    expect(incompletePage.verdict).toBe('incomplete')
    expect(incompletePage.findings).toHaveLength(1)
    expect(incompletePage.findings[0]?.title).toBe(
      'Verified partial defect before hitting scope limit',
    )

    // Fork copies explicit incomplete findings 1-to-1 under remapped runId (after both agents have history).
    const incDrafts = incompleteFixture.repo.readPage({
      scope: 'drafts',
      sessionId: incompleteFixture.sessionId,
    })
    if (incDrafts.scope !== 'drafts') return
    const incCodexTurn = incompleteFixture.repo.beginRun({
      sessionId: incompleteFixture.sessionId,
      clientMessageId: randomUUID(),
      content: 'Follow-up note.',
      expectedCommentsRevision: incDrafts.commentsRevision,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    incompleteFixture.completeTurn(incCodexTurn.run.id, { answer: 'Acknowledged.' })
    const incMessages = incompleteFixture.repo.readPage({
      scope: 'messages',
      sessionId: incompleteFixture.sessionId,
    })
    if (incMessages.scope !== 'messages') return
    const incAssistantMsg = incMessages.messages.find(
      (entry) =>
        entry.kind === 'complete' &&
        entry.message.runId === incompleteFixture.reviewRunId &&
        entry.message.role === 'assistant',
    )
    const incCodexMsg = incMessages.messages.find(
      (entry) =>
        entry.kind === 'complete' &&
        entry.message.runId === incCodexTurn.run.id &&
        entry.message.role === 'assistant',
    )
    expect(incAssistantMsg).toBeDefined()
    expect(incCodexMsg).toBeDefined()
    const incSession = incompleteFixture.db.sessionRepository.find(incompleteFixture.sessionId)!
    const incSelection = incompleteFixture.repo.selectForkSource(
      incompleteFixture.sessionId,
      incCodexMsg!.message.id,
      incSession.settings,
      incSession.settingsRevision,
    )
    const incFork = incompleteFixture.repo.commitFork(
      randomUUID(),
      incSelection,
      {
        claude: {
          nativeSessionId: 'fixture-claude',
          nativeCutId: `turn-${incompleteFixture.reviewRunId}`,
          nativeTurnId: `turn-${incompleteFixture.reviewRunId}`,
          bindingGeneration: 1,
          throughSequence: incAssistantMsg!.message.sequence,
          deliveryCursor: Math.max(0, incAssistantMsg!.message.sequence - 1),
          prefixHash: sha256('inc-claude-prefix'),
          prefixRecords: 2,
          prefixBytes: 100,
        },
        codex: {
          nativeSessionId: 'fixture-codex',
          nativeCutId: `turn-${incCodexTurn.run.id}`,
          nativeTurnId: `turn-${incCodexTurn.run.id}`,
          bindingGeneration: 1,
          throughSequence: incCodexMsg!.message.sequence,
          deliveryCursor: Math.max(0, incCodexMsg!.message.sequence - 1),
          prefixHash: sha256('inc-codex-prefix'),
          prefixRecords: 2,
          prefixBytes: 100,
        },
      },
      [],
    )
    const forkedIncMsgs = incompleteFixture.repo.readPage({
      scope: 'messages',
      sessionId: incFork.sessionId,
    })
    if (forkedIncMsgs.scope !== 'messages') return
    const forkedIncRunId = forkedIncMsgs.messages.find(
      (entry) =>
        entry.kind === 'complete' &&
        entry.message.role === 'assistant' &&
        entry.message.agentId === 'claude',
    )?.message.runId
    expect(forkedIncRunId).toBeTruthy()
    const forkedIncPage = incompleteFixture.repo.readPage({
      scope: 'collaboration-findings',
      sessionId: incFork.sessionId,
      runId: forkedIncRunId!,
    })
    if (forkedIncPage.scope !== 'collaboration-findings') return
    expect(forkedIncPage.verdict).toBe('incomplete')
    expect(forkedIncPage.currency).toBe('historical')
    expect(forkedIncPage.findings).toHaveLength(1)

    // 2. Plan review findings + newer Plan version supersession -> currency='historical'.
    const { db, repo, sessionId, reviewRunId, completeTurn } =
      await createReviewFixture('plan_review')
    const parsed = parseCollaborationReviewInput({
      verdict: 'changes_requested',
      findings: [
        {
          severity: 'high',
          blocking: true,
          title: 'Missing migration rollback note',
          body: 'Plan omits forward-only migration constraint.',
        },
        {
          severity: 'medium',
          blocking: false,
          title: 'Existing interface claim mismatch',
          body: 'Referenced helper does not accept AbortSignal.',
          location: { file: 'packages/contracts/src/collaboration.ts', startLine: 10, endLine: 14 },
        },
      ],
    })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    completeTurn(reviewRunId, { review: parsed.data })

    const page = repo.readPage({
      scope: 'collaboration-findings',
      sessionId,
      runId: reviewRunId,
    })
    expect(page.scope).toBe('collaboration-findings')
    if (page.scope !== 'collaboration-findings') return
    expect(page.stage).toBe('plan_review')
    expect(page.currency).toBe('current')
    expect(page.findings.map((f) => [f.id, f.locationStatus, f.location?.file])).toEqual([
      ['f1', 'none', undefined],
      ['f2', 'unverified', 'packages/contracts/src/collaboration.ts'],
    ])

    const taskAfterReview = repo.collaboration(sessionId)!
    const nextPlanTask = advanceAutomaticCollaboration(taskAfterReview, {
      maxDiscussionRounds: settings.maxDiscussionRounds,
      maxReviewCycles: settings.maxReviewCycles,
      maxRepairAttempts: settings.maxRepairAttempts,
    })
    const draftsBeforePlan2 = repo.readPage({ scope: 'drafts', sessionId })
    if (draftsBeforePlan2.scope !== 'drafts') throw new Error('expected drafts')
    const plan2Begin = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: '@codex Update Plan v1 based on the review.',
      expectedCommentsRevision: draftsBeforePlan2.commentsRevision,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
      collaboration: nextPlanTask,
      expectedCollaborationRevision: taskAfterReview.revision,
    })
    completeTurn(plan2Begin.run.id, { plan: '# Plan v2\n\nUpdated with rollback notes.' })
    const afterPlan2 = repo.readPage({
      scope: 'collaboration-findings',
      sessionId,
      runId: reviewRunId,
    })
    if (afterPlan2.scope !== 'collaboration-findings') return
    expect(afterPlan2.currency).toBe('historical')

    // 3. Interrupted review after observing verdict='accepted' MUST NOT expose verdict or persist rows.
    const stoppedFixture = await createReviewFixture('code_review')
    stoppedFixture.repo.recordWorkflowReview(stoppedFixture.reviewRunId, {
      verdict: 'accepted',
      findings: [{ id: 'f1', severity: 'low', blocking: false, title: 'Note', body: 'Detail' }],
    })
    stoppedFixture.repo.finishCollaboration(stoppedFixture.reviewRunId, false, 'Stopped by user.')
    const stoppedPage = stoppedFixture.repo.readPage({
      scope: 'collaboration-findings',
      sessionId: stoppedFixture.sessionId,
      runId: stoppedFixture.reviewRunId,
    })
    if (stoppedPage.scope !== 'collaboration-findings') return
    expect(stoppedPage.verdict).toBeUndefined()
    expect(stoppedPage.currency).toBe('historical')
    expect(stoppedPage.findings).toEqual([])

    // 4. Conflicting findings settle as incomplete with zero persisted rows.
    const conflictFixture = await createReviewFixture('code_review')
    const first = parseCollaborationReviewInput({
      verdict: 'changes_requested',
      findings: [{ severity: 'high', blocking: true, title: 'Bug A', body: 'Details A' }],
    })
    const second = parseCollaborationReviewInput({
      verdict: 'changes_requested',
      findings: [{ severity: 'high', blocking: true, title: 'Bug B', body: 'Details B' }],
    })
    expect(first.ok && second.ok).toBe(true)
    if (!first.ok || !second.ok) return
    conflictFixture.repo.recordWorkflowReview(conflictFixture.reviewRunId, first.data)
    conflictFixture.repo.recordWorkflowReview(conflictFixture.reviewRunId, second.data)
    conflictFixture.completeTurn(conflictFixture.reviewRunId, {})

    const conflictRow = conflictFixture.db.drizzle
      .select()
      .from(workflowReviewFindings)
      .where(eq(workflowReviewFindings.runId, conflictFixture.reviewRunId))
      .get()
    expect(conflictRow).toBeUndefined()
    const emptyPage = conflictFixture.repo.readPage({
      scope: 'collaboration-findings',
      sessionId: conflictFixture.sessionId,
      runId: conflictFixture.reviewRunId,
    })
    if (emptyPage.scope !== 'collaboration-findings') return
    expect(emptyPage.verdict).toBe('incomplete')
    expect(emptyPage.findings).toEqual([])
    expect(db.drizzle.select().from(workflowReviewFindings).all()).toHaveLength(1)
  })

  it('supersedes non-Git code_review after Fix issues advances codeRunId while keeping pure Plan updates current', async () => {
    const { db, repo, sessionId, reviewRunId, completeTurn } = await createReviewFixture(
      'code_review',
      { projectKind: 'directory' },
    )
    const parsed = parseCollaborationReviewInput({
      verdict: 'changes_requested',
      findings: [
        {
          severity: 'high',
          blocking: true,
          title: 'Missing guard in non-Git repo',
          body: 'Should exit current after Fix issues advances codeRunId.',
          location: { file: 'src/app.ts', startLine: 10 },
        },
      ],
    })
    if (!parsed.ok) throw new Error('expected ok')
    completeTurn(reviewRunId, { review: parsed.data })

    // 1. Control: a non-Git Plan-only collaborate update MUST NOT supersede code_review or fake code changes.
    const taskBeforePlan = repo.collaboration(sessionId)!
    const drafts0 = repo.readPage({ scope: 'drafts', sessionId })
    if (drafts0.scope !== 'drafts') throw new Error('expected drafts')
    const planOnlyBegin = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: '@codex Update the plan text only.',
      expectedCommentsRevision: drafts0.commentsRevision,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
      collaboration: {
        ...taskBeforePlan,
        revision: taskBeforePlan.revision + 1,
        stage: 'collaborate',
        actor: 'codex',
        status: 'running',
        openMode: true,
      },
      expectedCollaborationRevision: taskBeforePlan.revision,
    })
    db.drizzle
      .update(agentRuns)
      .set({ workspaceRecordingUnavailableReason: NON_GIT_RECORDING_UNAVAILABLE_REASON })
      .where(eq(agentRuns.id, planOnlyBegin.run.id))
      .run()
    completeTurn(planOnlyBegin.run.id, { plan: '# Updated Plan\n\nNo code edits.' })

    const afterPlanOnly = repo.readPage({
      scope: 'collaboration-findings',
      sessionId,
      runId: reviewRunId,
    })
    if (afterPlanOnly.scope !== 'collaboration-findings') return
    expect(afterPlanOnly.currency).toBe('current')
    expect(afterPlanOnly.findings[0]?.changedAfterReview).toBeUndefined()

    // 2. Non-Git bound Fix issues action advances task.codeRunId with zero workspace_change_sets rows.
    const fixFixture = await createReviewFixture('code_review', { projectKind: 'directory' })
    fixFixture.completeTurn(fixFixture.reviewRunId, { review: parsed.data })
    const taskBeforeFix = fixFixture.repo.collaboration(fixFixture.sessionId)!
    const fixClientMsgId = randomUUID()
    const preparedFix = fixFixture.repo.prepareCollaborationAction(
      {
        sessionId: fixFixture.sessionId,
        taskId: taskBeforeFix.id,
        revision: taskBeforeFix.revision,
        action: 'fix',
        clientMessageId: fixClientMsgId,
      },
      {
        maxDiscussionRounds: settings.maxDiscussionRounds,
        maxReviewCycles: settings.maxReviewCycles,
        maxRepairAttempts: settings.maxRepairAttempts,
      },
    )
    const drafts1 = fixFixture.repo.readPage({ scope: 'drafts', sessionId: fixFixture.sessionId })
    if (drafts1.scope !== 'drafts') throw new Error('expected drafts')
    const admittedFix = fixFixture.repo.beginRun({
      sessionId: fixFixture.sessionId,
      clientMessageId: fixClientMsgId,
      content: '@codex Fix the review findings.',
      expectedCommentsRevision: drafts1.commentsRevision,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
      collaboration: preparedFix.next,
      collaborationActionReceiptId: preparedFix.receipt.id,
      expectedCollaborationRevision: taskBeforeFix.revision,
    })
    fixFixture.db.drizzle
      .update(agentRuns)
      .set({ workspaceRecordingUnavailableReason: NON_GIT_RECORDING_UNAVAILABLE_REASON })
      .where(eq(agentRuns.id, admittedFix.run.id))
      .run()
    fixFixture.completeTurn(admittedFix.run.id, {
      answer: 'Fixed src/app.ts in non-Git directory.',
    })

    const afterNonGitFix = fixFixture.repo.readPage({
      scope: 'collaboration-findings',
      sessionId: fixFixture.sessionId,
      runId: fixFixture.reviewRunId,
    })
    if (afterNonGitFix.scope !== 'collaboration-findings') return
    expect(afterNonGitFix.currency).toBe('superseded_by_changes')
    // No workspace_file_changes rows exist -> must NOT fabricate per-file changedAfterReview.
    expect(afterNonGitFix.findings[0]?.changedAfterReview).toBeUndefined()
  })

  it('matches changed files without truncation across >48 repeated edits, renames, undone files, restores, worktrees, and Fork', async () => {
    const { db, repo, projectId, sessionId, reviewRunId, completeTurn } =
      await createReviewFixture('code_review')
    const parsed = parseCollaborationReviewInput({
      verdict: 'changes_requested',
      findings: [
        {
          severity: 'high',
          blocking: true,
          title: 'Bug in hot-alpha.ts',
          body: 'Repeatedly edited after review.',
          location: { file: 'src/hot-alpha.ts', startLine: 5, endLine: 8 },
        },
        {
          severity: 'high',
          blocking: true,
          title: 'Bug in renamed-beta.ts',
          body: 'Renamed once after 55 edits to hot-alpha.ts.',
          location: { file: 'src/beta-old.ts', startLine: 1, endLine: 2 },
        },
        {
          severity: 'medium',
          blocking: false,
          title: 'Bug in undone-gamma.ts',
          body: 'Only modified in an undone file change.',
          location: { file: 'src/gamma.ts', startLine: 3, endLine: 4 },
        },
      ],
    })
    if (!parsed.ok) throw new Error('expected ok')
    completeTurn(reviewRunId, { review: parsed.data })
    const initialMessages = repo.readPage({ scope: 'messages', sessionId })
    if (initialMessages.scope !== 'messages') return
    const reviewMsg = initialMessages.messages.find(
      (entry) =>
        entry.kind === 'complete' &&
        entry.message.runId === reviewRunId &&
        entry.message.role === 'assistant',
    )
    expect(reviewMsg).toBeDefined()

    // 1. Insert 55 separate post-review change sets modifying src/hot-alpha.ts (exceeding old 48-row cap),
    //    plus 1 rename from src/beta-old.ts -> src/beta-new.ts, plus 1 undone change on src/gamma.ts.
    let lastRunId = reviewRunId
    const baseMs = Date.now() + 2_000
    for (let i = 0; i < 55; i++) {
      const drafts = repo.readPage({ scope: 'drafts', sessionId })
      if (drafts.scope !== 'drafts') throw new Error('expected drafts')
      const editRun = repo.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        content: `Edit hot-alpha #${i + 1}`,
        expectedCommentsRevision: drafts.commentsRevision,
        commentIds: [],
        agentId: 'codex',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      const ts = new Date(baseMs + i * 10).toISOString()
      db.drizzle
        .insert(workspaceChangeSets)
        .values({
          id: editRun.run.id,
          runId: editRun.run.id,
          sessionId,
          projectId,
          agentId: 'codex',
          root: '/tmp/repo',
          state: 'ready',
          fileCount: 1,
          additions: 1,
          deletions: 0,
          createdAt: ts,
          finalizedAt: ts,
          projectionPending: false,
        })
        .run()
      db.drizzle
        .insert(workspaceFileChanges)
        .values({
          changeSetId: editRun.run.id,
          path: 'src/hot-alpha.ts',
          kind: 'modified',
          beforeBytes: 10,
          beforeMode: 0o100644,
          afterBytes: 20,
          afterMode: 0o100644,
        })
        .run()
      completeTurn(editRun.run.id, { answer: `Edited hot-alpha #${i + 1}.` })
      lastRunId = editRun.run.id
    }

    const draftsBeforeRename = repo.readPage({ scope: 'drafts', sessionId })
    if (draftsBeforeRename.scope !== 'drafts') throw new Error('expected drafts')
    const renameRun = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Rename beta-old to beta-new and undo gamma.',
      expectedCommentsRevision: draftsBeforeRename.commentsRevision,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    const renameTs = new Date(baseMs + 5_000).toISOString()
    db.drizzle
      .insert(workspaceChangeSets)
      .values({
        id: renameRun.run.id,
        runId: renameRun.run.id,
        sessionId,
        projectId,
        agentId: 'codex',
        root: '/tmp/repo',
        state: 'mixed',
        fileCount: 1,
        additions: 1,
        deletions: 1,
        createdAt: renameTs,
        finalizedAt: renameTs,
        projectionPending: false,
      })
      .run()
    db.drizzle
      .insert(workspaceFileChanges)
      .values([
        {
          changeSetId: renameRun.run.id,
          path: 'src/beta-new.ts',
          previousPath: 'src/beta-old.ts',
          kind: 'renamed',
          beforeBytes: 10,
          beforeMode: 0o100644,
          afterBytes: 10,
          afterMode: 0o100644,
          undone: false,
        },
        {
          changeSetId: renameRun.run.id,
          path: 'src/gamma.ts',
          kind: 'modified',
          beforeBytes: 10,
          beforeMode: 0o100644,
          afterBytes: 15,
          afterMode: 0o100644,
          undone: true,
        },
      ])
      .run()
    completeTurn(renameRun.run.id, { answer: 'Renamed beta.' })
    lastRunId = renameRun.run.id

    const afterChanges = repo.readPage({
      scope: 'collaboration-findings',
      sessionId,
      runId: reviewRunId,
    })
    if (afterChanges.scope !== 'collaboration-findings') return
    expect(afterChanges.currency).toBe('superseded_by_changes')
    expect(afterChanges.findings[0]?.changedAfterReview).toBe(true)
    expect(afterChanges.findings[1]?.changedAfterReview).toBe(true)
    expect(afterChanges.findings[2]?.changedAfterReview).toBeUndefined()

    // 2. Checkpoint Restore marks currency='superseded_by_restore' even after later review-run events.
    appendAgentEvent(db.drizzle, {
      sessionId,
      runId: `checkpoint:${randomUUID()}`,
      eventType: 'workspace.checkpoint_restored',
      payload: JSON.stringify({ appliedFileCount: 2 }),
      createdAt: new Date(baseMs + 7_000).toISOString(),
    })
    appendAgentEvent(db.drizzle, {
      sessionId,
      runId: reviewRunId,
      eventType: 'native.state_evidence',
      payload: JSON.stringify({ kind: 'ended' }),
      createdAt: new Date(baseMs + 8_000).toISOString(),
    })
    const afterRestore = repo.readPage({
      scope: 'collaboration-findings',
      sessionId,
      runId: reviewRunId,
    })
    if (afterRestore.scope !== 'collaboration-findings') return
    expect(afterRestore.currency).toBe('superseded_by_restore')

    // 3. Creating/removed worktree marks workspaceState='worktree_removed'.
    const worktreeId = randomUUID()
    const now = new Date().toISOString()
    db.drizzle
      .insert(sessionWorktrees)
      .values({
        id: worktreeId,
        projectId,
        canonicalPath: '/tmp/creating-wt',
        branchName: 'pact/creating-wt',
        baseRef: 'main',
        status: 'creating',
        createdAt: now,
        updatedAt: now,
      })
      .run()
    db.drizzle.update(sessions).set({ worktreeId }).where(eq(sessions.id, sessionId)).run()
    const whileCreating = repo.readPage({
      scope: 'collaboration-findings',
      sessionId,
      runId: reviewRunId,
    })
    if (whileCreating.scope !== 'collaboration-findings') return
    expect(whileCreating.workspaceState).toBe('worktree_removed')
    db.drizzle.update(sessions).set({ worktreeId: null }).where(eq(sessions.id, sessionId)).run()

    // 4. Fork copies workflow_review_findings 1-to-1 under remapped runId with currency='historical'.
    const messages = repo.readPage({ scope: 'messages', sessionId })
    if (messages.scope !== 'messages') return
    const laterMsg = messages.messages.find(
      (entry) =>
        entry.kind === 'complete' &&
        entry.message.runId === lastRunId &&
        entry.message.role === 'assistant',
    )
    expect(laterMsg).toBeDefined()
    const sourceSession = db.sessionRepository.find(sessionId)!
    const selection = repo.selectForkSource(
      sessionId,
      laterMsg!.message.id,
      sourceSession.settings,
      sourceSession.settingsRevision,
    )
    const forkOp = repo.commitFork(
      randomUUID(),
      selection,
      {
        claude: {
          nativeSessionId: 'fixture-claude',
          nativeCutId: `turn-${reviewRunId}`,
          nativeTurnId: `turn-${reviewRunId}`,
          bindingGeneration: 1,
          throughSequence: reviewMsg!.message.sequence,
          deliveryCursor: Math.max(0, reviewMsg!.message.sequence - 1),
          prefixHash: sha256('claude-prefix'),
          prefixRecords: 2,
          prefixBytes: 100,
        },
        codex: {
          nativeSessionId: 'fixture-codex',
          nativeCutId: `turn-${lastRunId}`,
          nativeTurnId: `turn-${lastRunId}`,
          bindingGeneration: 1,
          throughSequence: laterMsg!.message.sequence,
          deliveryCursor: Math.max(0, laterMsg!.message.sequence - 1),
          prefixHash: sha256('codex-prefix'),
          prefixRecords: 2,
          prefixBytes: 100,
        },
      },
      [],
    )
    const forkedRow = db.drizzle
      .select({ runId: workflowReviewFindings.runId })
      .from(workflowReviewFindings)
      .innerJoin(agentRuns, eq(agentRuns.id, workflowReviewFindings.runId))
      .where(eq(agentRuns.sessionId, forkOp.sessionId))
      .get()
    expect(forkedRow?.runId).toBeTruthy()
    const forkedRunId = forkedRow!.runId
    expect(forkedRunId).not.toBe(reviewRunId)

    const forkedFindings = repo.readPage({
      scope: 'collaboration-findings',
      sessionId: forkOp.sessionId,
      runId: forkedRunId,
    })
    if (forkedFindings.scope !== 'collaboration-findings') return
    expect(forkedFindings.currency).toBe('historical')
    expect(forkedFindings.findings.map((f) => f.title)).toEqual([
      'Bug in hot-alpha.ts',
      'Bug in renamed-beta.ts',
      'Bug in undone-gamma.ts',
    ])
  })

  it('tracks Side-chat shared-checkout edits/restores while isolating independent worktrees and preserves restore currency across stopped retries', async () => {
    const { db, repo, projectId, sessionId, reviewRunId, completeTurn } =
      await createReviewFixture('code_review')
    const sharedWorktreeId = randomUUID()
    const otherWorktreeId = randomUUID()
    const now = new Date().toISOString()
    db.drizzle
      .insert(sessionWorktrees)
      .values([
        {
          id: sharedWorktreeId,
          projectId,
          canonicalPath: '/tmp/shared-wt',
          branchName: 'pact/shared-wt',
          baseRef: 'main',
          status: 'active',
          createdAt: now,
          updatedAt: now,
        },
        {
          id: otherWorktreeId,
          projectId,
          canonicalPath: '/tmp/isolated-wt',
          branchName: 'pact/isolated-wt',
          baseRef: 'main',
          status: 'active',
          createdAt: now,
          updatedAt: now,
        },
      ])
      .run()
    db.drizzle
      .update(sessions)
      .set({ worktreeId: sharedWorktreeId })
      .where(eq(sessions.id, sessionId))
      .run()

    const parsed = parseCollaborationReviewInput({
      verdict: 'changes_requested',
      findings: [
        {
          severity: 'high',
          blocking: true,
          title: 'Defect in shared file',
          body: 'Should detect Side-chat edits on the same worktree.',
          location: { file: 'src/shared.ts', startLine: 10 },
        },
      ],
    })
    if (!parsed.ok) throw new Error('expected ok')
    completeTurn(reviewRunId, { review: parsed.data })

    // 1. Another session on an independent worktree modifying src/shared.ts MUST stay isolated.
    const otherSessionId = randomUUID()
    db.sessionRepository.create(
      { id: otherSessionId, projectId, title: 'Other worktree', createdAt: now },
      settings,
    )
    db.drizzle
      .update(sessions)
      .set({ worktreeId: otherWorktreeId })
      .where(eq(sessions.id, otherSessionId))
      .run()
    const otherRun = repo.beginRun({
      sessionId: otherSessionId,
      clientMessageId: randomUUID(),
      content: 'Edit on isolated worktree.',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    const t1 = new Date(Date.now() + 2_000).toISOString()
    db.drizzle
      .insert(workspaceChangeSets)
      .values({
        id: otherRun.run.id,
        runId: otherRun.run.id,
        sessionId: otherSessionId,
        projectId,
        agentId: 'codex',
        root: '/tmp/isolated-wt',
        state: 'ready',
        fileCount: 1,
        additions: 1,
        deletions: 0,
        createdAt: t1,
        finalizedAt: t1,
        projectionPending: false,
      })
      .run()
    db.drizzle
      .insert(workspaceFileChanges)
      .values({
        changeSetId: otherRun.run.id,
        path: 'src/shared.ts',
        kind: 'modified',
        beforeBytes: 10,
        beforeMode: 0o100644,
        afterBytes: 20,
        afterMode: 0o100644,
      })
      .run()

    const afterIsolatedEdit = repo.readPage({
      scope: 'collaboration-findings',
      sessionId,
      runId: reviewRunId,
    })
    if (afterIsolatedEdit.scope !== 'collaboration-findings') return
    expect(afterIsolatedEdit.currency).toBe('current')
    expect(afterIsolatedEdit.findings[0]?.changedAfterReview).toBeUndefined()

    // 2. Side chat inheriting parent worktree modifies src/shared.ts -> parent sees superseded_by_changes + changedAfterReview.
    const sideChatId = randomUUID()
    db.sessionRepository.create(
      { id: sideChatId, projectId, title: 'Side chat', createdAt: now },
      settings,
    )
    db.drizzle
      .update(sessions)
      .set({
        parentSessionId: sessionId,
        sideChatOrigin: 'btw',
        anchorCutoffId: randomUUID(),
        worktreeId: null,
      })
      .where(eq(sessions.id, sideChatId))
      .run()
    const sideRun = repo.beginRun({
      sessionId: sideChatId,
      clientMessageId: randomUUID(),
      content: 'Edit shared file from Side chat.',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    const t2 = new Date(Date.now() + 4_000).toISOString()
    db.drizzle
      .insert(workspaceChangeSets)
      .values({
        id: sideRun.run.id,
        runId: sideRun.run.id,
        sessionId: sideChatId,
        projectId,
        agentId: 'codex',
        root: '/tmp/shared-wt',
        state: 'ready',
        fileCount: 1,
        additions: 2,
        deletions: 0,
        createdAt: t2,
        finalizedAt: t2,
        projectionPending: false,
      })
      .run()
    db.drizzle
      .insert(workspaceFileChanges)
      .values({
        changeSetId: sideRun.run.id,
        path: 'src/shared.ts',
        kind: 'modified',
        beforeBytes: 10,
        beforeMode: 0o100644,
        afterBytes: 24,
        afterMode: 0o100644,
      })
      .run()

    const afterSideChatEdit = repo.readPage({
      scope: 'collaboration-findings',
      sessionId,
      runId: reviewRunId,
    })
    if (afterSideChatEdit.scope !== 'collaboration-findings') return
    expect(afterSideChatEdit.currency).toBe('superseded_by_changes')
    expect(afterSideChatEdit.findings[0]?.changedAfterReview).toBe(true)

    // 3. Side chat completes an effective Restore on /tmp/shared-wt -> parent sees superseded_by_restore.
    const t3 = new Date(Date.now() + 6_000).toISOString()
    db.drizzle
      .insert(workspaceRestoreOps)
      .values({
        id: randomUUID(),
        projectId,
        sessionId: sideChatId,
        kind: 'checkpoint_restore',
        status: 'completed',
        root: '/tmp/shared-wt',
        targetsJson: '[]',
        createdAt: t3,
        updatedAt: t3,
      })
      .run()
    appendAgentEvent(db.drizzle, {
      sessionId: sideChatId,
      runId: `checkpoint:${randomUUID()}`,
      eventType: 'workspace.checkpoint_restored',
      payload: JSON.stringify({ appliedFileCount: 1 }),
      createdAt: t3,
    })
    const afterSideChatRestore = repo.readPage({
      scope: 'collaboration-findings',
      sessionId,
      runId: reviewRunId,
    })
    if (afterSideChatRestore.scope !== 'collaboration-findings') return
    expect(afterSideChatRestore.currency).toBe('superseded_by_restore')

    // 4. Same-content Plan re-publication (new sourceRunId/document.id with identical text/sha256)
    //    MUST supersede earlier plan_review -> currency='historical'.
    const planFixture = await createReviewFixture('plan_review')
    const planReviewObs = parseCollaborationReviewInput({
      verdict: 'changes_requested',
      findings: [
        { severity: 'high', blocking: true, title: 'Need detail', body: 'Expand step 1.' },
      ],
    })
    if (!planReviewObs.ok) throw new Error('expected ok')
    planFixture.completeTurn(planFixture.reviewRunId, { review: planReviewObs.data })
    const taskAfterPlanReview = planFixture.repo.collaboration(planFixture.sessionId)!
    const nextPlanTurnTask = advanceAutomaticCollaboration(taskAfterPlanReview, {
      maxDiscussionRounds: settings.maxDiscussionRounds,
      maxReviewCycles: settings.maxReviewCycles,
      maxRepairAttempts: settings.maxRepairAttempts,
    })
    const planDrafts = planFixture.repo.readPage({
      scope: 'drafts',
      sessionId: planFixture.sessionId,
    })
    if (planDrafts.scope !== 'drafts') throw new Error('expected drafts')
    const republishBegin = planFixture.repo.beginRun({
      sessionId: planFixture.sessionId,
      clientMessageId: randomUUID(),
      content: '@codex Republish same plan text.',
      expectedCommentsRevision: planDrafts.commentsRevision,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
      collaboration: nextPlanTurnTask,
      expectedCollaborationRevision: taskAfterPlanReview.revision,
    })
    // Identical markdown body as Plan v1 -> same version & sha256, but new sourceRunId & document.id.
    planFixture.completeTurn(republishBegin.run.id, { plan: '# Plan v1\n\nStep 1: ship safely.' })
    const afterSameContentRepublish = planFixture.repo.readPage({
      scope: 'collaboration-findings',
      sessionId: planFixture.sessionId,
      runId: planFixture.reviewRunId,
    })
    if (afterSameContentRepublish.scope !== 'collaboration-findings') return
    expect(afterSameContentRepublish.currency).toBe('historical')

    // 5. After Restore clears an accepted code_review, a stopped retry without a sealed report
    //    MUST preserve currency='superseded_by_restore' instead of flipping to 'historical'.
    const restoreRetryFixture = await createReviewFixture('code_review')
    const acceptedReview = parseCollaborationReviewInput({
      verdict: 'accepted',
      findings: [{ severity: 'low', blocking: false, title: 'Minor note', body: 'Optional note.' }],
    })
    if (!acceptedReview.ok) throw new Error('expected ok')
    restoreRetryFixture.completeTurn(restoreRetryFixture.reviewRunId, {
      review: acceptedReview.data,
    })
    const restoreAt = new Date(Date.now() + 8_000).toISOString()
    appendAgentEvent(restoreRetryFixture.db.drizzle, {
      sessionId: restoreRetryFixture.sessionId,
      runId: `checkpoint:${randomUUID()}`,
      eventType: 'workspace.checkpoint_restored',
      payload: JSON.stringify({ appliedFileCount: 1 }),
      createdAt: restoreAt,
    })
    restoreRetryFixture.repo.recordWorkspaceRestoreOutcome({
      sessionId: restoreRetryFixture.sessionId,
      targetCheckpointId: randomUUID(),
      protectiveCheckpointId: null,
      appliedFileCount: 1,
    })
    const taskAfterRestore = restoreRetryFixture.repo.collaboration(restoreRetryFixture.sessionId)!
    expect(taskAfterRestore.review).toBeUndefined()
    const retryMsgId = randomUUID()
    const preparedReviewRetry = restoreRetryFixture.repo.prepareCollaborationAction(
      {
        sessionId: restoreRetryFixture.sessionId,
        taskId: taskAfterRestore.id,
        revision: taskAfterRestore.revision,
        action: 'review_code',
        clientMessageId: retryMsgId,
      },
      {
        maxDiscussionRounds: settings.maxDiscussionRounds,
        maxReviewCycles: settings.maxReviewCycles,
        maxRepairAttempts: settings.maxRepairAttempts,
      },
    )
    const retryDrafts = restoreRetryFixture.repo.readPage({
      scope: 'drafts',
      sessionId: restoreRetryFixture.sessionId,
    })
    if (retryDrafts.scope !== 'drafts') throw new Error('expected drafts')
    const stoppedRetry = restoreRetryFixture.repo.beginRun({
      sessionId: restoreRetryFixture.sessionId,
      clientMessageId: retryMsgId,
      content: '@claude Review code again.',
      expectedCommentsRevision: retryDrafts.commentsRevision,
      commentIds: [],
      agentId: 'claude',
      settingsRevision: 1,
      model: null,
      effort: null,
      collaboration: preparedReviewRetry.next,
      collaborationActionReceiptId: preparedReviewRetry.receipt.id,
      expectedCollaborationRevision: taskAfterRestore.revision,
    })
    restoreRetryFixture.repo.finishCollaboration(stoppedRetry.run.id, false, 'Stopped by user.')
    const afterStoppedRetry = restoreRetryFixture.repo.readPage({
      scope: 'collaboration-findings',
      sessionId: restoreRetryFixture.sessionId,
      runId: restoreRetryFixture.reviewRunId,
    })
    if (afterStoppedRetry.scope !== 'collaboration-findings') return
    expect(afterStoppedRetry.currency).toBe('superseded_by_restore')

    // 6. Squash-merging a linked worktree into the project's Main checkout marks Main-checkout
    //    review findings as superseded_by_changes without fabricating per-file changedAfterReview.
    const mainMergeFixture = await createReviewFixture('code_review')
    mainMergeFixture.completeTurn(mainMergeFixture.reviewRunId, { review: parsed.data })
    const mergeAt = new Date(Date.now() + 10_000).toISOString()
    mainMergeFixture.db.drizzle
      .insert(sessionWorktrees)
      .values({
        id: randomUUID(),
        projectId: mainMergeFixture.projectId,
        canonicalPath: '/tmp/merged-wt',
        branchName: 'pact/merged-wt',
        baseRef: 'main',
        status: 'preserved',
        mergedCommitOid: sha256('merged-commit').slice(0, 40),
        mergedAt: mergeAt,
        createdAt: now,
        updatedAt: mergeAt,
      })
      .run()
    const afterMainMerge = mainMergeFixture.repo.readPage({
      scope: 'collaboration-findings',
      sessionId: mainMergeFixture.sessionId,
      runId: mainMergeFixture.reviewRunId,
    })
    if (afterMainMerge.scope !== 'collaboration-findings') return
    expect(afterMainMerge.currency).toBe('superseded_by_changes')
    expect(afterMainMerge.findings[0]?.changedAfterReview).toBeUndefined()

    // 7. Undo Merge (clearing merged_at to NULL OR restoring an earlier previousMerge < reviewBaselineAt)
    //    must keep Main-checkout findings superseded via monotonic last_main_delivery_at,
    //    without invalidating a newer review completed after the undo.
    await Promise.all(
      (['clear_null', 'restore_previous'] as const).map(async (mode) => {
        const undoFixture = await createReviewFixture('code_review')
        const t0PriorMerge = new Date(Date.now() - 20_000).toISOString()
        const t1SquashMerge = new Date(Date.now() - 10_000).toISOString()
        const wtId = randomUUID()
        undoFixture.db.drizzle
          .insert(sessionWorktrees)
          .values({
            id: wtId,
            projectId: undoFixture.projectId,
            canonicalPath: `/tmp/undo-wt-${mode}`,
            branchName: `pact/undo-wt-${mode}`,
            baseRef: 'main',
            status: 'active',
            createdAt: t0PriorMerge,
            updatedAt: t0PriorMerge,
          })
          .run()
        if (mode === 'restore_previous') {
          undoFixture.db.sessionWorktreeRepository.recordMergeResult(wtId, {
            preMergeBaseOid: sha256(`base0-${mode}`).slice(0, 40),
            mergedCommitOid: sha256(`merge0-${mode}`).slice(0, 40),
            mergedWorktreeHeadOid: sha256(`wt0-${mode}`).slice(0, 40),
            mergedAt: t0PriorMerge,
          })
        }
        undoFixture.db.sessionWorktreeRepository.recordMergeResult(wtId, {
          preMergeBaseOid: sha256(`base1-${mode}`).slice(0, 40),
          mergedCommitOid: sha256(`merge1-${mode}`).slice(0, 40),
          mergedWorktreeHeadOid: sha256(`wt1-${mode}`).slice(0, 40),
          mergedAt: t1SquashMerge,
        })
        // T2 > T1: Main-checkout code_review runs on merged code -> initially 'current'.
        undoFixture.completeTurn(undoFixture.reviewRunId, { review: parsed.data })
        const beforeUndo = undoFixture.repo.readPage({
          scope: 'collaboration-findings',
          sessionId: undoFixture.sessionId,
          runId: undoFixture.reviewRunId,
        })
        if (beforeUndo.scope !== 'collaboration-findings') return
        expect(beforeUndo.currency).toBe('current')

        // T3 > T2: Undo Merge physically rolls back Main checkout and clears/rewinds merged_at.
        const t3Undo = new Date(Date.now() + 5_000).toISOString()
        const cleared = undoFixture.db.sessionWorktreeRepository.clearMergeResult(wtId, {
          deliveredAt: t3Undo,
        })
        expect(cleared?.lastMainDeliveryAt).toBe(t3Undo)
        expect(cleared?.mergedAt).toBe(mode === 'clear_null' ? null : t0PriorMerge)

        const afterUndo = undoFixture.repo.readPage({
          scope: 'collaboration-findings',
          sessionId: undoFixture.sessionId,
          runId: undoFixture.reviewRunId,
        })
        if (afterUndo.scope !== 'collaboration-findings') return
        expect(afterUndo.currency).toBe('superseded_by_changes')
        expect(afterUndo.findings[0]?.changedAfterReview).toBeUndefined()

        // T4 > T3: A fresh Main-checkout review after the undo must remain 'current'.
        const freshFixture = await createReviewFixture('code_review')
        const freshWtId = randomUUID()
        const tBeforeFresh = new Date(Date.now() - 5_000).toISOString()
        freshFixture.db.drizzle
          .insert(sessionWorktrees)
          .values({
            id: freshWtId,
            projectId: freshFixture.projectId,
            canonicalPath: `/tmp/post-undo-wt-${mode}`,
            branchName: `pact/post-undo-wt-${mode}`,
            baseRef: 'main',
            status: 'active',
            createdAt: t0PriorMerge,
            updatedAt: t0PriorMerge,
          })
          .run()
        freshFixture.db.sessionWorktreeRepository.recordMergeResult(freshWtId, {
          preMergeBaseOid: sha256(`fbase-${mode}`).slice(0, 40),
          mergedCommitOid: sha256(`fmerge-${mode}`).slice(0, 40),
          mergedWorktreeHeadOid: sha256(`fwt-${mode}`).slice(0, 40),
          mergedAt: t1SquashMerge,
        })
        freshFixture.db.sessionWorktreeRepository.clearMergeResult(freshWtId, {
          deliveredAt: tBeforeFresh,
        })
        freshFixture.completeTurn(freshFixture.reviewRunId, { review: parsed.data })
        const afterFreshReview = freshFixture.repo.readPage({
          scope: 'collaboration-findings',
          sessionId: freshFixture.sessionId,
          runId: freshFixture.reviewRunId,
        })
        if (afterFreshReview.scope !== 'collaboration-findings') return
        expect(afterFreshReview.currency).toBe('current')
      }),
    )
  })

  it('uses covering/partial SQLite indexes for restore, subsequent-change, and changed-file queries with zero full-table scans', async () => {
    const { db, sessionId, reviewRunId } = await createReviewFixture('code_review')
    const restorePlan = db.drizzle
      .all<{ detail: string }>(
        sql`EXPLAIN QUERY PLAN
          SELECT sequence, created_at
          FROM agent_event_journal
          WHERE session_id = ${sessionId}
            AND event_type IN ('workspace.checkpoint_restored', 'workspace.round_undone')
            AND CAST(json_extract(payload, '$.appliedFileCount') AS INTEGER) > 0
          ORDER BY sequence DESC
          LIMIT 1`,
      )
      .map((row) => row.detail)
      .join(' | ')
    expect(restorePlan).toContain('agent_event_journal_workspace_sync_idx')

    const crossRestorePlan = db.drizzle
      .all<{ detail: string }>(
        sql`EXPLAIN QUERY PLAN
          SELECT wro.session_id AS sessionId
          FROM workspace_restore_ops wro
          WHERE wro.root = ${'/tmp/shared-wt'}
            AND wro.status = 'completed'
            AND wro.session_id != ${sessionId}
            AND wro.updated_at > ${'2026-01-01T00:00:00.000Z'}
            AND EXISTS (
              SELECT 1
              FROM agent_event_journal aej
              WHERE aej.session_id = wro.session_id
                AND aej.event_type IN ('workspace.checkpoint_restored', 'workspace.round_undone')
                AND CAST(json_extract(aej.payload, '$.appliedFileCount') AS INTEGER) > 0
                AND aej.created_at > ${'2026-01-01T00:00:00.000Z'}
            )
          ORDER BY wro.updated_at DESC
          LIMIT 1`,
      )
      .map((row) => row.detail)
      .join(' | ')
    expect(crossRestorePlan).toContain('workspace_restore_ops_root_completed_idx')
    expect(crossRestorePlan).toContain('agent_event_journal_workspace_sync_idx')

    const rootChangesPlan = db.drizzle
      .all<{ detail: string }>(
        sql`EXPLAIN QUERY PLAN
          SELECT wcs.id AS id
          FROM workspace_change_sets wcs
          WHERE wcs.root = ${'/tmp/shared-wt'}
            AND wcs.state != 'undone'
            AND wcs.file_count > 0
            AND wcs.finalized_at IS NOT NULL
            AND wcs.finalized_at > ${'2026-01-01T00:00:00.000Z'}
            AND wcs.run_id != ${reviewRunId}
          LIMIT 1`,
      )
      .map((row) => row.detail)
      .join(' | ')
    expect(rootChangesPlan).toContain('workspace_change_sets_root_finalized_idx')
    expect(rootChangesPlan).not.toContain('SCAN ')

    const sessionChangesPlan = db.drizzle
      .all<{ detail: string }>(
        sql`EXPLAIN QUERY PLAN
          SELECT wcs.id AS id
          FROM workspace_change_sets wcs
          WHERE wcs.session_id = ${sessionId}
            AND wcs.state != 'undone'
            AND wcs.file_count > 0
            AND wcs.run_id != ${reviewRunId}
          ORDER BY wcs.created_at DESC
          LIMIT 1`,
      )
      .map((row) => row.detail)
      .join(' | ')
    expect(sessionChangesPlan).toContain('workspace_change_sets_session_active_created_idx')
    expect(sessionChangesPlan).not.toContain('SCAN ')

    const changedFilesPlan = db.drizzle
      .all<{ detail: string }>(
        sql`EXPLAIN QUERY PLAN
          WITH post_sets(id) AS MATERIALIZED (
            SELECT wcs.id AS id
            FROM workspace_change_sets wcs
            WHERE wcs.root = ${'/tmp/shared-wt'}
              AND wcs.state != 'undone'
              AND wcs.file_count > 0
              AND wcs.finalized_at IS NOT NULL
              AND wcs.finalized_at > ${'2026-01-01T00:00:00.000Z'}
              AND wcs.run_id != ${reviewRunId}
            UNION
            SELECT wcs.id AS id
            FROM workspace_change_sets wcs
            WHERE wcs.session_id = ${sessionId}
              AND wcs.state != 'undone'
              AND wcs.file_count > 0
              AND wcs.created_at >= ${'2026-01-01T00:00:00.000Z'}
              AND wcs.run_id != ${reviewRunId}
          )
          SELECT DISTINCT wfc.path AS file
          FROM post_sets ps
          CROSS JOIN workspace_file_changes wfc ON wfc.change_set_id = ps.id
          WHERE wfc.undone = 0
            AND wfc.path IN (${'src/a.ts'}, ${'src/b.ts'})
          UNION
          SELECT DISTINCT wfc.previous_path AS file
          FROM post_sets ps
          CROSS JOIN workspace_file_changes wfc ON wfc.change_set_id = ps.id
          WHERE wfc.undone = 0
            AND wfc.previous_path IS NOT NULL
            AND wfc.previous_path IN (${'src/a.ts'}, ${'src/b.ts'})`,
      )
      .map((row) => row.detail)
      .join(' | ')
    expect(changedFilesPlan).toContain('workspace_change_sets_root_finalized_idx')
    expect(changedFilesPlan).toContain('workspace_change_sets_session_active_created_idx')
    expect(changedFilesPlan).toContain('workspace_file_changes_changeset_previous_path_idx')
  })
})
