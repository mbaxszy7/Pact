import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  collaborationTaskSchema,
  DEFAULT_COLLABORATION_LIMITS,
  defaultBuiltInAdvisorRole,
  type DefaultSessionSettings,
} from '@pact/contracts'

import { PactDatabase } from './pact-database.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')
const databases: PactDatabase[] = []
const settings: DefaultSessionSettings = {
  lead: { agentId: 'codex', model: null, effort: null },
  roles: [defaultBuiltInAdvisorRole('claude')],
}

afterEach(() => {
  databases.splice(0).forEach((database) => database.close())
})

function finish(
  db: PactDatabase,
  runId: string,
  outcome: 'completed' | 'interrupted' = 'completed',
  verdict?: 'changes_requested' | 'accepted',
) {
  const repo = db.conversationRepository,
    run = repo.findRun(runId)!,
    executorId = randomUUID(),
    nativeSessionId =
      run.nativeSessionId ??
      repo.nativeContext(run.sessionId, run.agentId)?.nativeSessionId ??
      `${run.sessionId}-${run.agentId}`,
    turnId = `turn-${runId}`
  repo.recordExecutor(runId, executorId)
  repo.recordDispatch(runId, 'accepted', nativeSessionId, executorId)
  repo.applyEvent(run.sessionId, runId, {
    type: 'session.started',
    agentId: run.agentId,
    nativeSessionId,
  })
  repo.applyEvent(run.sessionId, runId, { type: 'turn.started', agentId: run.agentId, turnId })
  if (verdict) {
    repo.writes.save({
      runId,
      checkoutId: 'fixture',
      formal: true,
      verified: true,
      completion: '{}',
    })
    repo.recordWorkflowReview(runId, { verdict })
  }
  repo.applyEvent(run.sessionId, runId, {
    type: 'text.completed',
    agentId: run.agentId,
    turnId,
    outputId: `answer-${runId}`,
    text: 'Complete report within the unchanged original write scope.',
  })
  repo.recordNativeEvidence({
    kind: 'ended',
    source: 'stored_terminal',
    outcome,
    identity: {
      sessionId: run.sessionId,
      agentId: run.agentId,
      requestId: runId,
      runId,
      nativeSessionId,
      nativeTurnId: turnId,
      bindingGeneration: run.bindingGeneration ?? 1,
      executorId,
    },
  })
  repo.recordNativeEffects(runId, 'settled')
  repo.applyEvent(run.sessionId, runId, {
    type: 'turn.completed',
    agentId: run.agentId,
    turnId,
    outcome,
  })
  repo.recordNativeEffects(runId, 'settled')
  repo.reconcileCompletedCollaboration(runId)
}

function resume(
  f: { db: PactDatabase; repo: PactDatabase['conversationRepository']; sessionId: string },
  clientMessageId = randomUUID(),
) {
  const task = f.repo.collaboration(f.sessionId)!
  const input = {
    sessionId: f.sessionId,
    taskId: task.id,
    revision: task.revision,
    clientMessageId,
    action: 'retry' as const,
  }
  const prepared = f.repo.prepareCollaborationAction(input, DEFAULT_COLLABORATION_LIMITS)
  if (!prepared.task || !prepared.next) throw Error('Missing retry continuation')
  const admission = {
    sessionId: f.sessionId,
    clientMessageId,
    content: 'Retry the interrupted Open Mode write.',
    commentIds: [],
    expectedCommentsRevision: 0,
    agentId: prepared.next.actor,
    settingsRevision: 1,
    model: null,
    effort: null,
    preserveDraftComments: true,
    expectedCollaborationRevision: prepared.task.revision,
    collaboration: prepared.next,
    collaborationActionReceiptId: prepared.receipt.id,
  }
  return { input, admission, result: f.repo.beginRun(admission) }
}

describe('interrupted Open Mode write retry authority', () => {
  it('settles interrupted Open Mode work and retries with a fresh action receipt', async () => {
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    databases.push(db)
    const repo = db.conversationRepository,
      projectId = randomUUID(),
      sessionId = randomUUID(),
      taskMessageId = randomUUID(),
      now = new Date().toISOString()
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Open mode retry',
      directoryPath: '/fixture/open-retry',
      kind: 'directory',
      createdAt: now,
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Open mode retry', createdAt: now },
      settings,
    )
    const initial = collaborationTaskSchema.parse({
      id: randomUUID(),
      sessionId,
      kind: 'plan',
      revision: 0,
      protocol: 'native-workflow-v1',
      owner: 'codex',
      reviewer: 'claude',
      automation: 'active',
      inputSequence: 0,
      handledInputSequence: 0,
      task: 'Implement Open Mode cleanup.',
      taskMessageId,
      stage: 'plan',
      actor: 'codex',
      status: 'running',
      runId: taskMessageId,
      planVersion: 0,
      discussionRounds: 0,
      reviewCycles: 0,
      repairAttempts: 0,
    })
    const planRun = repo.beginRun({
      sessionId,
      clientMessageId: taskMessageId,
      content: '/plan Implement Open Mode cleanup.',
      commentIds: [],
      expectedCommentsRevision: 0,
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
      collaboration: initial,
    }).run
    repo.recordWorkflowPlan(planRun.id, {
      nativeId: 'open-plan',
      text: '# Plan\nOpen Mode cleanup',
    })
    finish(db, planRun.id, 'completed')
    const plannedTask = repo.collaboration(sessionId)!
    const reviewNext = {
      ...plannedTask,
      revision: plannedTask.revision + 1,
      stage: 'plan_review' as const,
      actor: plannedTask.reviewer,
      status: 'running' as const,
      discussionRounds: 1,
    }
    const reviewRun = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Review plan.',
      commentIds: [],
      expectedCommentsRevision: 0,
      agentId: reviewNext.actor,
      settingsRevision: 1,
      model: null,
      effort: null,
      preserveDraftComments: true,
      collaboration: reviewNext,
      expectedCollaborationRevision: plannedTask.revision,
    }).run
    finish(db, reviewRun.id, 'completed', 'accepted')
    const readyTask = repo.collaboration(sessionId)!
    const execNonce = randomUUID()
    const preparedExec = repo.prepareCollaborationAction(
      {
        sessionId,
        taskId: readyTask.id,
        revision: readyTask.revision,
        clientMessageId: execNonce,
        action: 'execute',
      },
      DEFAULT_COLLABORATION_LIMITS,
    )
    const first = repo.beginRun({
      sessionId,
      clientMessageId: execNonce,
      content: 'Execute Open Mode cleanup.',
      commentIds: [],
      expectedCommentsRevision: 0,
      agentId: preparedExec.next!.actor,
      settingsRevision: 1,
      model: null,
      effort: null,
      preserveDraftComments: true,
      collaboration: preparedExec.next!,
      expectedCollaborationRevision: readyTask.revision,
      collaborationActionReceiptId: preparedExec.receipt.id,
    }).run
    finish(db, first.id, 'interrupted')
    const afterInterrupt = repo.collaboration(sessionId)!
    expect(afterInterrupt).toMatchObject({
      openMode: true,
      status: 'failed',
      automation: 'paused',
      stage: 'implement',
    })
    const retried = resume({ db, repo, sessionId })
    expect(retried.result.created).toBe(true)
    expect(repo.collaborationTurnAuthorization(retried.result.run.id)?.userAuthority).toMatchObject(
      {
        purpose: 'action',
      },
    )
  })
})
