import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

import {
  DEFAULT_COLLABORATION_LIMITS,
  advanceAutomaticCollaboration,
  collaborationTaskSchema,
  defaultBuiltInAdvisorRole,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

/** Uses normal publication, review and terminal settlement, never synthetic workflow rows. */
export async function planRevisionFixture(
  options: {
    filePath?: string
    owner?: 'codex' | 'claude'
    nativeSessionId?: string
    task?: string
    plan?: string
    review?: string
  } = {},
) {
  const planOwner = options.owner ?? 'codex'
  const selectedSettings = {
    lead: { agentId: planOwner, model: null, effort: null },
    roles: [defaultBuiltInAdvisorRole(planOwner === 'codex' ? 'claude' : 'codex')],
  }
  const nativeSessionId = (agent: 'codex' | 'claude' | 'agy') =>
    agent === planOwner && options.nativeSessionId ? options.nativeSessionId : `fixture-${agent}`
  const db = await PactDatabase.open({
    filePath: options.filePath ?? ':memory:',
    migrationsFolder: resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle'),
  })
  const repo = db.conversationRepository,
    sessionId = randomUUID(),
    projectId = randomUUID(),
    messageId = randomUUID(),
    now = new Date().toISOString()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Plan revision',
    directoryPath: '/fixture',
    kind: 'directory',
    createdAt: now,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Plan revision', createdAt: now },
    selectedSettings,
  )
  const initial = collaborationTaskSchema.parse({
    id: randomUUID(),
    sessionId,
    kind: 'plan',
    revision: 0,
    protocol: 'native-workflow-v1',
    owner: planOwner,
    reviewer: planOwner === 'codex' ? 'claude' : 'codex',
    automation: 'active',
    inputSequence: 0,
    handledInputSequence: 0,
    task: options.task ?? 'Review cancellation.',
    taskMessageId: messageId,
    stage: 'plan',
    actor: planOwner,
    status: 'running',
    runId: messageId,
    planVersion: 0,
    discussionRounds: 0,
    reviewCycles: 0,
    repairAttempts: 0,
  })
  const first = repo.beginRun({
    sessionId,
    clientMessageId: messageId,
    content: `/plan ${initial.task}`,
    expectedCommentsRevision: 0,
    commentIds: [],
    agentId: planOwner,
    settingsRevision: 1,
    model: null,
    effort: null,
    collaboration: initial,
  })
  const finish = (
    runId: string,
    result: { plan?: string; verdict?: 'changes_requested' | 'accepted'; answer?: string } = {},
  ) => {
    const run = repo.findRun(runId)!
    repo.applyEvent(sessionId, runId, {
      type: 'session.started',
      agentId: run.agentId,
      nativeSessionId: nativeSessionId(run.agentId),
    })
    repo.applyEvent(sessionId, runId, {
      type: 'turn.started',
      agentId: run.agentId,
      turnId: `turn-${runId}`,
    })
    if (result.plan)
      repo.recordWorkflowPlan(runId, { nativeId: `plan-${runId}`, text: result.plan })
    if (result.verdict) repo.recordWorkflowReview(runId, { verdict: result.verdict })
    repo.applyEvent(sessionId, runId, {
      type: 'text.completed',
      agentId: run.agentId,
      turnId: `turn-${runId}`,
      outputId: `answer-${runId}`,
      text: result.answer ?? 'Checked current scope.',
    })
    repo.recordNativeEvidence({
      kind: 'ended',
      source: 'stored_terminal',
      outcome: 'completed',
      identity: {
        sessionId,
        agentId: run.agentId,
        requestId: runId,
        runId,
        nativeSessionId: nativeSessionId(run.agentId),
        nativeTurnId: `turn-${runId}`,
        bindingGeneration: run.bindingGeneration ?? 1,
      },
    })
    repo.recordNativeEffects(runId, 'settled')
    repo.applyEvent(sessionId, runId, {
      type: 'turn.completed',
      agentId: run.agentId,
      turnId: `turn-${runId}`,
      outcome: 'completed',
    })
    repo.recordNativeEffects(runId, 'settled')
  }
  finish(first.run.id, { plan: options.plan ?? 'Scope and acceptance.' })
  const taskAfterPlan = repo.collaboration(sessionId)!
  const next = advanceAutomaticCollaboration(taskAfterPlan, DEFAULT_COLLABORATION_LIMITS)
  const drafts = repo.readPage({ scope: 'drafts', sessionId })
  if (drafts.scope !== 'drafts') throw Error('Missing drafts')
  const reviewRun = repo.beginRun({
    sessionId,
    clientMessageId: randomUUID(),
    content: 'Continue authorized work.',
    commentIds: [],
    expectedCommentsRevision: drafts.commentsRevision,
    agentId: next.actor,
    settingsRevision: 1,
    model: null,
    effort: null,
    preserveDraftComments: true,
    expectedCollaborationRevision: taskAfterPlan.revision,
    collaboration: next,
  }).run
  finish(reviewRun.id, {
    verdict: 'changes_requested',
    answer: options.review ?? 'Handle cancellation before completing the Plan.',
  })
  return { db, repo, sessionId, projectId, messageId }
}
