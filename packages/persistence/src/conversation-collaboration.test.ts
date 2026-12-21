import { and, eq, sql } from 'drizzle-orm'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  advanceAutomaticCollaboration,
  advanceCollaboration,
  COLLABORATION_PLAN_SYNC_FAILURE_NOTICE,
  collaborationActionBasisSchema,
  collaborationAvailableActions,
  collaborationDocumentSchema,
  CONVERSATION_PATCH_BYTES,
  CONVERSATION_PATCH_TEXT_BYTES,
  conversationPatchSchema,
  collaborationTaskSchema,
  DEFAULT_COLLABORATION_LIMITS,
  defaultBuiltInAdvisorRole,
  deriveCollaborationDecision,
  isCollaborationOpenMode,
  type CollaborationDocument,
  type ConversationSendInput,
  type CollaborationTask,
} from '@pact/contracts'

import type { HandoffSourceRef } from './conversation-repository.js'

import { appendAgentEvent } from './agent-event-journal.js'
import { NON_GIT_RECORDING_UNAVAILABLE_REASON } from './conversation-repository/collaboration-stage-queries.js'
import { PactDatabase } from './pact-database.js'
import {
  agentRuns,
  anchoredComments,
  collaborationInputs,
  collaborationTasks,
  conversationBodyInputs,
  conversationImageAssets,
  conversationInputBatchMembers,
  conversationRunSourceRefs,
  workflowTurns,
  collaborationActionReceipts,
  agentEventJournal,
} from './schema/index.js'

const databases: PactDatabase[] = [],
  directories: string[] = []
afterEach(async () => {
  databases.splice(0).forEach((db) => db.close())
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})
const hash = (text: string) => createHash('sha256').update(text).digest('hex')

async function fixture(
  filePath = ':memory:',
  onOpened?: () => void,
  roles: {
    primary: 'codex' | 'claude'
    inputSequence?: number
    nativeSessionId?: string
    maxDiscussionRounds?: number
  } = {
    primary: 'codex',
  },
) {
  const db = await PactDatabase.open({
    filePath,
    migrationsFolder: resolve(import.meta.dirname, '../drizzle'),
  })
  databases.push(db)
  onOpened?.()
  const repo = db.conversationRepository,
    projectId = randomUUID(),
    sessionId = randomUUID(),
    now = new Date().toISOString(),
    messageId = randomUUID(),
    owner = randomUUID()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Collaboration',
    directoryPath: '/fixture',
    kind: 'directory',
    createdAt: now,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Collaboration', createdAt: now },
    {
      lead: { agentId: roles.primary, model: null, effort: null },
      roles: [defaultBuiltInAdvisorRole(roles.primary === 'codex' ? 'claude' : 'codex')],
    },
  )
  const initial = collaborationTaskSchema.parse({
    id: randomUUID(),
    sessionId,
    kind: 'plan',
    revision: 0,
    protocol: 'native-workflow-v1',
    owner: roles.primary,
    reviewer: roles.primary === 'codex' ? 'claude' : 'codex',
    automation: 'active',
    inputSequence: roles.inputSequence ?? 0,
    handledInputSequence: 0,
    task: 'Review cancellation.',
    taskMessageId: messageId,
    stage: 'plan',
    actor: roles.primary,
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
    content: '/plan Review cancellation.',
    expectedCommentsRevision: 0,
    commentIds: [],
    agentId: roles.primary,
    settingsRevision: 1,
    model: null,
    effort: null,
    collaboration: initial,
  })
  const finish = (
    runId = first.run.id,
    result: {
      plan?: string
      proof?: 'pending' | 'missing'
      verdict?: 'accepted' | 'changes_requested' | 'needs_user' | 'incomplete'
      questions?: import('@pact/contracts').CollaborationQuestions
      inputOutcome?: import('@pact/contracts').CollaborationInputOutcome
      inputObservations?: import('@pact/contracts').CollaborationInputOutcome[]
      outcome?: 'completed' | 'interrupted'
      answer?: string
    } = { plan: 'Scope and acceptance.' },
    settleEffects = true,
  ) => {
    const run = repo.findRun(runId)!,
      nativeSessionId = roles.nativeSessionId ?? `fixture-${run.agentId}`,
      nativeTurnId = roles.nativeSessionId ? runId : `turn-${runId}`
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
    if (result.plan)
      repo.recordWorkflowPlan(runId, { nativeId: `plan-${runId}`, text: result.plan })
    if (result.verdict && result.proof !== 'missing') {
      const pending = result.proof === 'pending'
      repo.writes.save({
        runId,
        checkoutId: 'fixture',
        formal: true,
        verified: !pending,
        completion: pending ? null : '{}',
      })
    }
    if (result.verdict)
      repo.recordWorkflowReview(runId, {
        verdict: result.verdict,
        ...(result.questions ? { questions: result.questions } : {}),
      })
    for (const outcome of result.inputObservations ??
      (result.inputOutcome ? [result.inputOutcome] : []))
      repo.recordWorkflowInputResult(runId, {
        outcome,
        ...(result.questions ? { questions: result.questions } : {}),
      })
    repo.applyEvent(sessionId, runId, {
      type: 'text.completed',
      agentId: run.agentId,
      turnId: nativeTurnId,
      outputId: `answer-${runId}`,
      text: result.answer ?? 'Checked current scope.',
    })
    repo.recordNativeEvidence({
      kind: 'ended',
      source: 'stored_terminal',
      outcome: result.outcome ?? 'completed',
      identity: {
        sessionId,
        agentId: run.agentId,
        requestId: runId,
        runId,
        nativeSessionId,
        nativeTurnId,
        bindingGeneration: run.bindingGeneration ?? 1,
      },
    })
    if (settleEffects) repo.recordNativeEffects(runId, 'settled')
    repo.applyEvent(sessionId, runId, {
      type: 'turn.completed',
      agentId: run.agentId,
      turnId: nativeTurnId,
      outcome: result.outcome ?? 'completed',
    })
    if (settleEffects) repo.recordNativeEffects(runId, 'settled')
  }
  const drafts = () => {
    const value = repo.readPage({ scope: 'drafts', sessionId })
    if (value.scope !== 'drafts') throw Error('Draft page unavailable')
    return value
  }
  const input = (
    content = 'Latest user decision',
    commentIds: string[] = [],
    imageIds: string[] = [],
  ): ConversationSendInput => ({
    sessionId,
    clientMessageId: randomUUID(),
    content,
    commentIds,
    imageIds,
    expectedCommentsRevision: drafts().commentsRevision,
    route: { type: 'primary' },
  })
  const receive = (send = input(), actor?: 'codex' | 'claude') => {
    const body = repo.writeConversationInput(
      { type: 'begin', sessionId, clientMessageId: send.clientMessageId },
      owner,
    )
    for (let offset = 0; offset < send.content.length; offset += 8192)
      repo.writeConversationInput(
        {
          type: 'append',
          sessionId,
          inputId: body.inputId,
          offset,
          text: send.content.slice(offset, offset + 8192),
        },
        owner,
      )
    repo.writeConversationInput({ type: 'seal', sessionId, inputId: body.inputId }, owner)
    const patch = repo.receiveCollaborationInput(
      send,
      body.inputId,
      actor ?? repo.collaborationReplyActor(repo.collaboration(sessionId)!, send.replyToDecision),
      'immediate_safe_point',
      owner,
    )
    return { send, body, patch }
  }
  const materialize = () => {
    const received = repo.readReceivedInput(sessionId)!,
      task = repo.collaboration(sessionId)!
    const next = repo.workflowReply(task, received.actor)
    next.latestUserMessageId = received.id
    return repo.beginRun({
      sessionId,
      clientMessageId: received.id,
      content: received.content,
      commentIds: received.metadata.commentIds,
      imageIds: received.metadata.imageIds,
      expectedCommentsRevision: drafts().commentsRevision,
      agentId: received.actor,
      settingsRevision: db.sessionRepository.find(sessionId)!.settingsRevision,
      model: null,
      effort: null,
      preserveDraftComments: true,
      receivedInputId: received.id,
      expectedCollaborationRevision: task.revision,
      collaboration: next,
    })
  }
  return {
    db,
    repo,
    sessionId,
    projectId,
    owner,
    initial,
    first,
    now,
    input,
    receive,
    materialize,
    finish,
    drafts,
  }
}

function recordCodeChange(
  f: Awaited<ReturnType<typeof fixture>>,
  runId: string,
  path = 'src/change.ts',
  after = `after-${runId}`,
) {
  const run = f.repo.findRun(runId)!
  const ws = f.db.workspaceChangesRepository
  ws.begin({
    runId,
    sessionId: f.sessionId,
    projectId: f.projectId,
    agentId: run.agentId,
    root: '/fixture',
    preCheckpointId: null,
    preTreeOid: hash('pre-tree'),
  })
  const beforeVer = { hash: hash('before'), bytes: 6, mode: 0o644 }
  const afterVer = { hash: hash(after), bytes: Buffer.byteLength(after), mode: 0o644 }
  const summary = ws.settle({
    id: runId,
    postCheckpointId: null,
    postTreeOid: hash('post-tree'),
    files: [
      {
        path,
        previousPath: null,
        kind: 'modified',
        before: beforeVer,
        after: afterVer,
        beforeBlobOid: beforeVer.hash,
        afterBlobOid: afterVer.hash,
        beforeAvailable: true,
        afterAvailable: true,
        modeKnown: true,
        undoStrategy: 'three_way',
        additions: 1,
        deletions: 1,
        hidden: false,
        reason: null,
      },
    ],
  })
  f.repo.recordWorkspaceChanges(summary)
}

function readDocument(
  f: Awaited<ReturnType<typeof fixture>>,
  source: CollaborationDocument,
): string {
  let offset = 0,
    text = ''
  const run = f.db.drizzle
    .select()
    .from(conversationBodyInputs)
    .where(eq(conversationBodyInputs.id, source.id))
    .get()!.sourceRunId!
  for (;;) {
    const page = f.repo.readPage({
      scope: 'collaboration-text',
      sessionId: f.sessionId,
      runId: run,
      document: source,
      offset,
    })
    if (page.scope !== 'collaboration-text') throw Error('Source unavailable')
    text += page.text
    if (page.nextOffset === null) break
    offset = page.nextOffset
  }
  expect(hash(text)).toBe(source.sha256)
  return text
}

describe('Durable collaboration receipt and phase ownership', () => {
  it('defers formal settlement across terminal and effects receipts until verified T1 is recorded', async () => {
    const f = await fixture()
    f.finish()
    const review = advance(f)
    f.finish(review.id, { verdict: 'accepted', proof: 'pending' })
    expect(f.repo.reconcileCompletedCollaboration(review.id)).toBeUndefined()
    expect(f.repo.collaboration(f.sessionId)?.status).toBe('running')
    f.repo.writes.save({
      runId: review.id,
      checkoutId: 'fixture',
      formal: true,
      verified: true,
      completion: '{}',
    })
    expect(f.repo.reconcileCompletedCollaboration(review.id)).toBeDefined()
    expect(f.repo.collaboration(f.sessionId)?.status).toBe('ready')
    expect(f.repo.reconcileCompletedCollaboration(review.id)).toBeUndefined()
  })
  it('cannot approve a formal review without a proof row even on a second reconciliation', async () => {
    const f = await fixture()
    f.finish()
    const review = advance(f)
    f.finish(review.id, { verdict: 'accepted', proof: 'missing' })
    f.repo.reconcileCompletedCollaboration(review.id)
    expect(f.repo.collaboration(f.sessionId)?.status).toBe('failed')
    expect(f.repo.collaboration(f.sessionId)?.review?.verdict).not.toBe('accepted')
  })
  it('rejects declared information before reading a queued body or changing its receipt', async () => {
    const f = await fixture()
    const input = f.input()
    input.userInformation = {
      version: 'user-information-v1',
      id: randomUUID(),
      kind: 'user_supplied_value',
      question: 'Target?',
      input: 'text',
      options: [],
      state: { status: 'answered', value: 'desktop' },
    }
    const before = f.repo.queueState(f.sessionId)
    expect(() =>
      f.repo.receiveQueuedInput(input, randomUUID(), 'codex', f.owner, f.first.run.id),
    ).toThrow(/Reserved information/)
    expect(f.repo.queueState(f.sessionId)).toEqual(before)
  })

  it('ACKs a body without creating a placeholder User/Run and deduplicates before released temporary input resolution', async () => {
    const f = await fixture()
    f.finish()
    const before = f.repo.read(f.sessionId),
      received = f.receive()
    expect(received.patch.receivedInputIds).toEqual([received.send.clientMessageId])
    expect(f.repo.read(f.sessionId).messages).toEqual(before.messages)
    f.repo.releaseConversationInputs(f.owner)
    expect(
      f.repo.receivedInputReceipt(f.sessionId, received.send.clientMessageId, received.send)
        ?.receivedInputIds,
    ).toEqual([received.send.clientMessageId])
    expect(() =>
      f.repo.receivedInputReceipt(f.sessionId, received.send.clientMessageId, {
        ...received.send,
        route: { type: 'agent', agentId: 'claude' },
      }),
    ).toThrow(/different input/)
    expect(f.repo.readReceivedInput(f.sessionId)?.content).toBe(received.send.content)
  })

  it('materializes received Comments/images exactly once while preserving later draft Comments', async () => {
    const f = await fixture()
    f.finish()
    const anchor = {
      type: 'message' as const,
      messageId: f.first.run.userMessageId,
      contentHash: hash('/plan Review cancellation.'),
      textBasis: 'markdown-visible-v2' as const,
      startOffset: 0,
      endOffset: 5,
      quote: '/plan',
    }
    const oldId = randomUUID(),
      newId = randomUUID(),
      imageId = randomUUID()
    f.repo.saveCommentDraft({
      mode: 'create',
      sessionId: f.sessionId,
      commentId: oldId,
      expectedCommentsRevision: f.drafts().commentsRevision,
      body: 'Original observation',
      anchor,
    })
    f.repo.beginImage(f.sessionId, imageId, 'capture.png', f.owner)
    f.repo.advanceImage(imageId, f.sessionId, f.owner, 0, 128)
    f.repo.sealImage(
      imageId,
      f.sessionId,
      f.owner,
      {
        id: imageId,
        name: 'capture.png',
        bytes: 128,
        mediaType: 'image/png',
        width: 10,
        height: 10,
        sha256: hash(imageId),
      },
      64,
    )
    const received = f.receive(f.input('Scope update', [oldId], [imageId]))
    f.repo.saveCommentDraft({
      mode: 'create',
      sessionId: f.sessionId,
      commentId: newId,
      expectedCommentsRevision: f.drafts().commentsRevision,
      body: 'Later unsent observation',
      anchor,
    })
    const started = f.materialize()
    expect(
      f.repo.commentsForMessage(received.send.clientMessageId).map((comment) => comment.id),
    ).toEqual([oldId])
    expect(f.drafts().comments.map((comment) => comment.id)).toEqual([newId])
    expect(f.repo.imagesForMessage(received.send.clientMessageId).map((image) => image.id)).toEqual(
      [imageId],
    )
    expect(f.repo.readReceivedInput(f.sessionId)).toBeUndefined()
    expect(
      f.repo.receivedInputReceipt(f.sessionId, received.send.clientMessageId, received.send),
    ).toBeDefined()
    expect(f.db.drizzle.select().from(collaborationInputs).get()).toMatchObject({
      state: 'materialized',
      materializedRunId: started.run.id,
    })
    expect(
      f.db.drizzle
        .select()
        .from(conversationImageAssets)
        .where(eq(conversationImageAssets.id, imageId))
        .get()?.pendingReceiptId,
    ).toBeNull()
  })

  it('cancelled A releases the active slot and cannot be revived when blocked B continues', async () => {
    const f = await fixture()
    f.finish()
    const a = f.receive()
    f.repo.setReceivedInputState(f.sessionId, 'cancelled', a.send.clientMessageId)
    const b = f.receive(f.input('Only B should run'))
    f.repo.setReceivedInputState(f.sessionId, 'blocked', b.send.clientMessageId)
    expect(() =>
      f.repo.setReceivedInputState(f.sessionId, 'accepted', a.send.clientMessageId),
    ).toThrow(/Cancelled/)
    expect(() =>
      f.repo.setReceivedInputState(f.sessionId, 'blocked', a.send.clientMessageId),
    ).toThrow(/Cancelled/)
    f.repo.setReceivedInputState(f.sessionId, 'accepted', b.send.clientMessageId)
    const queue = f.repo.queueState(f.sessionId)
    expect(queue.input?.state).toBe('paused')
    f.repo.resumeConversationQueue({
      sessionId: f.sessionId,
      inputId: b.send.clientMessageId,
      operationId: randomUUID(),
      expectedRevision: queue.revision,
    })
    f.materialize()
    expect(
      f.db.drizzle
        .select()
        .from(collaborationInputs)
        .where(eq(collaborationInputs.id, a.send.clientMessageId))
        .get()?.state,
    ).toBe('cancelled')
    expect(
      f.repo.read(f.sessionId).messages.some((message) => message.id === a.send.clientMessageId),
    ).toBe(false)
    expect(
      f.repo.read(f.sessionId).messages.filter((message) => message.id === b.send.clientMessageId),
    ).toHaveLength(1)
  })

  it('restart retains received body and attachments, but does not materialize unknown original work', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pact-collaboration-restart-'))
    directories.push(directory)
    const path = join(directory, 'pact.sqlite'),
      f = await fixture(path)
    const received = f.receive(f.input('Durable update '.repeat(1000)))
    f.repo.releaseConversationInputs(f.owner)
    f.db.close()
    databases.splice(databases.indexOf(f.db), 1)
    const db = await PactDatabase.open({
      filePath: path,
      migrationsFolder: resolve(import.meta.dirname, '../drizzle'),
    })
    databases.push(db)
    db.conversationRepository.recoverCollaborationTasks()
    expect(db.conversationRepository.collaboration(f.sessionId)).toMatchObject({
      status: 'running',
      automation: 'paused',
      pauseReason: 'restart',
    })
    expect(db.conversationRepository.readReceivedInput(f.sessionId)?.content).toBe(
      received.send.content,
    )
    expect(
      db.conversationRepository
        .read(f.sessionId)
        .messages.some((message) => message.id === received.send.clientMessageId),
    ).toBe(false)
    expect(
      db.drizzle
        .select()
        .from(conversationBodyInputs)
        .where(eq(conversationBodyInputs.id, received.body.inputId))
        .get()?.pendingReceiptId,
    ).toBe(received.send.clientMessageId)
  })

  it('refunds a proved unsent reservation and preserves possibly delivered counts', async () => {
    const f = await fixture()
    f.finish()
    const next = advanceAutomaticCollaboration(
      f.repo.collaboration(f.sessionId)!,
      DEFAULT_COLLABORATION_LIMITS,
    )
    const started = f.repo.beginRun({
      sessionId: f.sessionId,
      clientMessageId: randomUUID(),
      content: 'Review plan',
      commentIds: [],
      expectedCommentsRevision: f.drafts().commentsRevision,
      agentId: next.actor,
      settingsRevision: 1,
      model: null,
      effort: null,
      preserveDraftComments: true,
      expectedCollaborationRevision: f.repo.collaboration(f.sessionId)!.revision,
      collaboration: next,
    })
    expect(f.repo.collaboration(f.sessionId)?.discussionRounds).toBe(1)
    f.repo.finishCollaboration(started.run.id, false)
    f.repo.failRun(started.run.id, 'protocol_error', 'Proved not dispatched', false)
    expect(f.repo.collaboration(f.sessionId)).toMatchObject({
      discussionRounds: 0,
      status: 'failed',
    })
    const retried = advanceCollaboration(
      f.repo.collaboration(f.sessionId)!,
      'retry',
      DEFAULT_COLLABORATION_LIMITS,
    )
    expect(retried.discussionRounds).toBe(1)
    const again = advance(f, 'retry')
    f.db.drizzle
      .update(agentRuns)
      .set({ dispatchPhase: 'possibly_sent' })
      .where(eq(agentRuns.id, again.id))
      .run()
    f.repo.finishCollaboration(again.id, false)
    expect(f.repo.collaboration(f.sessionId)).toMatchObject({
      discussionRounds: 1,
    })
  })

  it('rejects stale phase CAS without partially materializing its received source', async () => {
    const f = await fixture()
    f.finish()
    const received = f.receive()
    const frozen = f.repo.collaboration(f.sessionId)!,
      next = f.repo.workflowReply(frozen, 'codex')
    f.repo.setReceivedInputState(f.sessionId, 'blocked', received.send.clientMessageId)
    f.repo.setReceivedInputState(f.sessionId, 'accepted', received.send.clientMessageId)
    f.repo.resumeConversationQueue({
      sessionId: f.sessionId,
      inputId: received.send.clientMessageId,
      operationId: randomUUID(),
      expectedRevision: f.repo.queueState(f.sessionId).revision,
    })
    expect(() =>
      f.repo.beginRun({
        sessionId: f.sessionId,
        clientMessageId: received.send.clientMessageId,
        content: received.send.content,
        commentIds: [],
        expectedCommentsRevision: f.drafts().commentsRevision,
        agentId: 'codex',
        settingsRevision: 1,
        model: null,
        effort: null,
        preserveDraftComments: true,
        receivedInputId: received.send.clientMessageId,
        collaboration: next,
      }),
    ).toThrow(/changed/)
    expect(f.repo.readReceivedInput(f.sessionId)?.id).toBe(received.send.clientMessageId)
    expect(
      f.repo
        .read(f.sessionId)
        .messages.some((message) => message.id === received.send.clientMessageId),
    ).toBe(false)
  })

  it('queries active and cancelled receipt projections through their bounded indexes', async () => {
    const f = await fixture()
    f.finish()
    f.receive()
    const current = f.db.drizzle.select().from(collaborationInputs).get()!
    f.db.drizzle
      .insert(collaborationInputs)
      .values(
        Array.from({ length: 1000 }, () => ({
          ...current,
          id: randomUUID(),
          state: 'cancelled' as const,
        })),
      )
      .run()
    const plan = f.db.drizzle.all<{ detail: string }>(
      sql`EXPLAIN QUERY PLAN SELECT id FROM collaboration_inputs WHERE session_id=${f.sessionId} AND state IN ('accepted','blocked')`,
    )
    const history = f.db.drizzle.all<{ detail: string }>(
      sql`EXPLAIN QUERY PLAN SELECT id FROM collaboration_inputs WHERE session_id=${f.sessionId} AND state <> 'materialized' ORDER BY created_at DESC LIMIT 1`,
    )
    expect(plan.map((row) => row.detail).join(' ')).toContain(
      'collaboration_inputs_pending_session',
    )
    expect(history.map((row) => row.detail).join(' ')).toContain(
      'collaboration_inputs_session_created',
    )
    const ids = f.repo.readReceivedInput(f.sessionId)!.metadata.commentIds
    expect(ids).toHaveLength(0)
    expect(f.db.drizzle.select().from(anchoredComments).all()).toHaveLength(0)
  })
})

it('receives one hundred explicit legacy draft IDs during a running Turn with durable receipt, full Batch and bounded ACK', async () => {
  const f = await fixture()
  const ids: string[] = []
  const anchor = {
    type: 'message' as const,
    messageId: f.first.run.userMessageId,
    contentHash: hash('/plan Review cancellation.'),
    textBasis: 'markdown-visible-v2' as const,
    startOffset: 0,
    endOffset: 5,
    quote: '/plan',
  }
  for (let index = 0; index < 100; index++) {
    const id = randomUUID()
    ids.push(id)
    f.repo.saveCommentDraft({
      mode: 'create',
      sessionId: f.sessionId,
      commentId: id,
      expectedCommentsRevision: f.drafts().commentsRevision,
      body: `Independent requested check ${index}`,
      anchor,
    })
  }
  const before = f.repo.collaboration(f.sessionId)!
  expect(before.status).toBe('running')
  const revision = f.drafts().commentsRevision
  expect(() =>
    f.receive({
      ...f.input('Rejected stale receipt.', ids),
      expectedCommentsRevision: revision - 1,
    }),
  ).toThrow(/drafts changed/)
  expect(f.drafts().commentsRevision).toBe(revision)
  expect(f.repo.collaboration(f.sessionId)?.revision).toBe(before.revision)
  expect(f.repo.readReceivedInput(f.sessionId)).toBeUndefined()
  const send = f.input('Receive the full running input.', ids)
  const received = f.receive(send)
  expect(conversationPatchSchema.parse(received.patch)).toEqual(received.patch)
  expect(Buffer.byteLength(JSON.stringify(received.patch))).toBeLessThanOrEqual(
    CONVERSATION_PATCH_BYTES,
  )
  expect(received.patch.resync?.drafts).toBe(true)
  expect(received.patch.comments?.removedIds).toEqual([])
  expect(ids.every((id) => !JSON.stringify(received.patch).includes(id))).toBe(true)
  const batch = f.repo.readReceivedInput(f.sessionId)!.inputBatchRef!
  expect(batch.memberCount).toBe(100)
  expect(
    f.db.drizzle
      .select({ id: conversationInputBatchMembers.commentId })
      .from(conversationInputBatchMembers)
      .where(eq(conversationInputBatchMembers.batchId, batch.id))
      .orderBy(conversationInputBatchMembers.ordinal)
      .all()
      .map((member) => member.id),
  ).toEqual(ids)
  expect(
    f.db.drizzle
      .select({ id: anchoredComments.id })
      .from(anchoredComments)
      .where(eq(anchoredComments.pendingReceiptId, send.clientMessageId))
      .orderBy(anchoredComments.position)
      .all()
      .map((comment) => comment.id),
  ).toEqual(ids)
  expect(() => f.repo.readFrozenInputBatch(f.first.run.id, batch.id)).toThrow(
    /outside this Run authorization/,
  )
  const laterId = randomUUID()
  f.repo.saveCommentDraft({
    mode: 'create',
    sessionId: f.sessionId,
    commentId: laterId,
    expectedCommentsRevision: f.drafts().commentsRevision,
    body: 'A later unsent draft must remain local.',
    anchor,
  })
  const afterLater = f.repo.collaboration(f.sessionId)!,
    afterRevision = f.drafts().commentsRevision
  const repeated = f.repo.receivedInputReceipt(f.sessionId, send.clientMessageId, send, true)!
  expect(conversationPatchSchema.parse(repeated)).toEqual(repeated)
  expect(Buffer.byteLength(JSON.stringify(repeated))).toBeLessThanOrEqual(CONVERSATION_PATCH_BYTES)
  expect(repeated.receivedInputIds).toEqual([send.clientMessageId])
  expect(f.repo.collaboration(f.sessionId)?.revision).toBe(afterLater.revision)
  expect(f.drafts().commentsRevision).toBe(afterRevision)
  expect(f.repo.readReceivedInput(f.sessionId)?.inputBatchRef?.id).toBe(batch.id)
  expect(() =>
    f.repo.receivedInputReceipt(f.sessionId, send.clientMessageId, {
      ...send,
      content: 'Another payload.',
    }),
  ).toThrow(/different input/)
  f.finish()
  const materialized = f.materialize()
  expect(materialized.created).toBe(true)
  const readIds: string[] = []
  let cursor = -1
  for (;;) {
    const page = f.repo.readFrozenInputBatch(materialized.run.id, batch.id, cursor)
    expect(page.members.length).toBeLessThanOrEqual(24)
    readIds.push(...page.members.map((member) => member.commentId))
    if (!page.hasMore) break
    cursor = page.nextOrdinal
  }
  expect(readIds).toEqual(ids)
  expect(f.repo.commentsForMessage(send.clientMessageId).map((comment) => comment.id)).toEqual(ids)
  expect(f.drafts().comments.map((comment) => comment.id)).toEqual([laterId])
  expect(f.repo.read(f.sessionId).runs).toHaveLength(2)
  expect(
    f.repo.receivedInputReceipt(f.sessionId, send.clientMessageId, send)?.receivedInputIds,
  ).toEqual([send.clientMessageId])
})

function advance(
  f: Awaited<ReturnType<typeof fixture>>,
  action: 'auto' | 'execute' | 'review_code' | 'review_plan' | 'fix' | 'resume' | 'retry' = 'auto',
  handoffSourceRefs?: HandoffSourceRef[],
) {
  const current = f.repo.collaboration(f.sessionId)!
  const clientMessageId = randomUUID()
  const useAutomatic = action === 'auto' && !isCollaborationOpenMode(current)
  const prepared = useAutomatic
    ? undefined
    : f.repo.prepareCollaborationAction(
        {
          sessionId: f.sessionId,
          taskId: current.id,
          revision: current.revision,
          clientMessageId,
          action: action === 'auto' ? 'retry' : action,
        },
        DEFAULT_COLLABORATION_LIMITS,
      )
  const next =
    prepared?.next ?? advanceAutomaticCollaboration(current, DEFAULT_COLLABORATION_LIMITS)
  return f.repo.beginRun({
    sessionId: f.sessionId,
    clientMessageId,
    content: 'Continue authorized work.',
    commentIds: [],
    expectedCommentsRevision: f.drafts().commentsRevision,
    agentId: next.actor,
    settingsRevision: f.db.sessionRepository.find(f.sessionId)!.settingsRevision,
    model: null,
    effort: null,
    preserveDraftComments: true,
    expectedCollaborationRevision: current.revision,
    ...(handoffSourceRefs ? { handoffSourceRefs } : {}),
    collaboration: next,
    ...(prepared ? { collaborationActionReceiptId: prepared.receipt.id } : {}),
  }).run
}

it('binds native plan/review facts to their actual actor and exact version, then requires explicit implementation', async () => {
  const f = await fixture()
  f.finish()
  const planned = f.repo.collaboration(f.sessionId)!
  expect(planned).toMatchObject({
    status: 'waiting',
    nextStage: 'plan_review',
    planVersion: 1,
    planInputSequence: 1,
  })
  expect(readDocument(f, planned.planReference!.document)).toBe('Scope and acceptance.')
  const review = advance(f)
  expect(() =>
    f.repo.recordWorkflowPlan(review.id, { nativeId: 'foreign', text: 'Foreign plan' }),
  ).toThrow(/plan author/)
  f.finish(review.id, { verdict: 'accepted' })
  expect(f.repo.collaboration(f.sessionId)).toMatchObject({
    status: 'ready',
    review: { actor: 'claude', verdict: 'accepted', planReference: planned.planReference },
  })
  expect(() => advance(f)).toThrow(/no next|Plan accepted/)
  const ready = f.repo.collaboration(f.sessionId)!
  expect(() =>
    f.repo.beginRun({
      sessionId: f.sessionId,
      clientMessageId: randomUUID(),
      content: 'An unreceipted implementation must not start.',
      commentIds: [],
      expectedCommentsRevision: f.drafts().commentsRevision,
      agentId: ready.owner,
      settingsRevision: 1,
      model: null,
      effort: null,
      preserveDraftComments: true,
      expectedCollaborationRevision: ready.revision,
      collaboration: advanceCollaboration(ready, 'execute', DEFAULT_COLLABORATION_LIMITS),
    }),
  ).toThrow('original concrete user receipt')
  const work = advance(f, 'execute')
  expect(work.agentId).toBe('codex')
  recordCodeChange(f, work.id, 'src/impl-work.ts')
  f.finish(work.id, { answer: 'Implemented cancellation.' })
  const codeReview = advance(f, 'review_code')
  f.finish(codeReview.id, { verdict: 'accepted' })
  expect(f.repo.collaboration(f.sessionId)).toMatchObject({
    openMode: true,
    status: 'waiting',
    codeRunId: work.id,
    reviewCycles: 1,
    review: { stage: 'code_review', verdict: 'accepted' },
  })
})

it.each(['valid', 'source_owner', 'source_binding', 'changed_input', 'changed_body'] as const)(
  'authenticates only the current Claude planner frozen published checkpoint: %s',
  async (mode) => {
    const nativeSessionId = randomUUID(),
      f = await fixture(undefined, undefined, { primary: 'claude', nativeSessionId })
    expect(f.repo.workflowPlanCheckpoint(f.first.run.id, nativeSessionId)).toBeUndefined()
    f.finish()
    const basis = f.repo.collaboration(f.sessionId)!.planReference!
    const review = advance(f)
    f.finish(review.id, { verdict: 'accepted' })
    f.receive()
    const reply = f.materialize()
    const source = f.repo.workflowPlanCheckpoint(reply.run.id, nativeSessionId)!
    expect(source.checkpoint).toMatchObject({
      targetRunId: reply.run.id,
      targetNativeTurnId: reply.run.id,
      nativeSessionId,
      bindingGeneration: 1,
      basis,
      sourceNativeTurnId: f.first.run.id,
    })
    expect(f.repo.workflowPlanCheckpoint(reply.run.id, randomUUID())).toBeUndefined()
    if (mode === 'source_owner')
      f.db.drizzle
        .update(conversationBodyInputs)
        .set({ ownerKey: `collaboration:${randomUUID()}` })
        .where(eq(conversationBodyInputs.id, basis.document.id))
        .run()
    if (mode === 'source_binding')
      f.db.drizzle
        .update(agentRuns)
        .set({ bindingGeneration: 2 })
        .where(eq(agentRuns.id, f.first.run.id))
        .run()
    if (mode === 'changed_input') f.receive(f.input('A newer decision.'))
    if (mode === 'changed_body')
      f.db.drizzle.run(
        sql`UPDATE conversation_body_parts SET text='Corrupted saved source' WHERE input_id=${basis.document.id}`,
      )
    const result = await source.read(new AbortController().signal).then(
      (text) => ({ text }),
      (error: unknown) => ({ error }),
    )
    const failure = {
      error: expect.objectContaining({
        message: expect.stringMatching(/source changed|body changed/iu),
      }),
    }
    expect(result).toEqual(mode === 'valid' ? { text: 'Scope and acceptance.' } : failure)
  },
)

it('keeps the full natural plan and report in handoff/rebuild sources without an envelope', async () => {
  const f = await fixture()
  const full = 'Complete scope with ownership and cleanup.\n'.repeat(5000)
  f.finish(undefined, { plan: full, answer: 'Natural response.' })
  const plan = f.repo.collaboration(f.sessionId)!.planReference!
  expect(plan.document.bytes).toBe(Buffer.byteLength(full))
  expect(readDocument(f, plan.document)).toBe(full)
  const sources = []
  for await (const source of f.repo.readHandoffSources(
    f.sessionId,
    'claude',
    -1,
    100,
    new AbortController().signal,
  ))
    sources.push(source)
  const response = sources.find((source) => source.speaker === 'codex')!
  expect(response.contextVersion).toBe('native_workflow_v1')
  expect(response.content).toContain(plan.document.id)
  expect(f.repo.internalMessage(response.messageId, f.sessionId)?.content).toBe('Natural response.')
  const chunks = []
  for await (const chunk of f.repo.nativeContextRebuildSource(
    f.sessionId,
    new AbortController().signal,
  ))
    chunks.push(chunk)
  expect(
    chunks
      .filter((chunk) => chunk.kind === 'message')
      .map((chunk) => chunk.content)
      .join(''),
  ).toContain(plan.document.id)
})

it('preserves paused native completion and applies the original plan once', async () => {
  const f = await fixture()
  f.repo.pauseCollaboration(f.sessionId, 'stopped')
  f.finish()
  const settled = f.repo.collaboration(f.sessionId)!
  expect(settled).toMatchObject({ automation: 'paused', planVersion: 1, status: 'waiting' })
  f.repo.finishCollaboration(f.first.run.id, true)
  expect(f.repo.collaboration(f.sessionId)).toEqual(settled)
  expect(() =>
    f.repo.recordWorkflowPlan(f.first.run.id, { nativeId: 'replacement', text: 'Changed' }),
  ).toThrow(/cannot be replaced/)
  expect(f.repo.findRun(f.first.run.id)?.responseMessageId).toBe(settled.sourceMessageId)
})

it('does not settle stale planning over a newer acknowledged input', async () => {
  const f = await fixture(),
    received = f.receive()
  f.finish()
  expect(f.repo.collaboration(f.sessionId)).toMatchObject({
    planVersion: 0,
    inputSequence: 2,
    automation: 'active',
    status: 'waiting',
    inputProcessing: { pending: { inputId: received.send.clientMessageId, inputSequence: 2 } },
  })
  const reply = f.materialize()
  f.finish(reply.run.id, { plan: 'Updated plan respecting the new decision.' })
  expect(f.repo.collaboration(f.sessionId)).toMatchObject({
    planVersion: 1,
    planInputSequence: 2,
    automation: 'active',
    inputProcessing: { settled: { runId: reply.run.id, inputSequence: 2 } },
  })
  expect(f.repo.collaboration(f.sessionId)!.inputProcessing?.pending).toBeUndefined()
  expect(advance(f).collaboration?.stage).toBe('plan_review')
})

it('waits for the latest reply before automatically reviewing its exact plan', async () => {
  const f = await fixture()
  f.finish()
  f.receive(f.input('First correction.'))
  const first = f.materialize()
  const latest = f.receive(f.input('Second correction.'))
  f.finish(first.run.id, { plan: 'Only the first correction.' })
  const pending = f.repo.collaboration(f.sessionId)!
  expect(pending).toMatchObject({
    status: 'waiting',
    automation: 'active',
    planVersion: 1,
    inputProcessing: {
      pending: { inputId: latest.send.clientMessageId, inputSequence: 3 },
    },
  })
  expect(() => advance(f)).toThrow(/Reply/)
  const last = f.materialize()
  f.finish(last.run.id, { plan: 'Both corrections, complete current plan.' })
  const settled = f.repo.collaboration(f.sessionId)!
  expect(settled).toMatchObject({
    status: 'waiting',
    automation: 'active',
    planVersion: 2,
    planInputSequence: 3,
    inputProcessing: { settled: { runId: last.run.id, inputSequence: 3 } },
  })
  const review = advance(f)
  expect(review.collaboration?.stage).toBe('plan_review')
  expect(f.repo.collaborationTurnAuthorization(review.id)?.planReference).toEqual(
    settled.planReference,
  )
})

it('does not hide a failed native plan capture behind newer input', async () => {
  const f = await fixture()
  f.repo.recordWorkflowPlanUnavailable(f.first.run.id)
  f.receive()
  expect(f.repo.workflowPlanCaptureFailed(f.first.run.id)).toBe(true)
  f.finish(f.first.run.id, { answer: 'The native plan capture failed.' })
  expect(f.repo.workflowPlanCaptureFailed(f.first.run.id)).toBe(true)
  expect(f.repo.collaboration(f.sessionId)).toMatchObject({
    status: 'failed',
    automation: 'paused',
    pauseReason: 'failure',
    planVersion: 0,
  })
  const reply = f.materialize()
  f.finish(reply.run.id, { plan: 'Confirmed current plan.' })
  expect(f.repo.collaboration(f.sessionId)).toMatchObject({
    status: 'waiting',
    automation: 'paused',
    pauseReason: 'failure',
    planVersion: 1,
  })
  expect(() => advance(f)).toThrow(/not ready for implementation|Continue collaboration/)
})

it.each(['user', 'stopped', 'failure', 'restart', 'limit', 'user_message', 'needs_user'] as const)(
  'preserves an existing %s pause through new input and successful plan settlement',
  async (reason) => {
    const f = await fixture()
    f.finish()
    f.repo.pauseCollaboration(f.sessionId, reason)
    f.receive()
    const reply = f.materialize()
    f.finish(reply.run.id, { plan: 'Updated complete plan.' })
    const task = f.repo.collaboration(f.sessionId)!
    expect(task).toMatchObject({ automation: 'paused', pauseReason: reason, planVersion: 2 })
    expect(task.inputProcessing?.pending).toBeUndefined()
    expect(() => advance(f)).toThrow(/not ready for implementation|Continue collaboration/)
  },
)

it.each(['user', 'stopped', 'restart'] as const)(
  'preserves a concurrent %s pause while the reply completes or asks another question',
  async (reason) => {
    const f = await fixture()
    f.finish()
    f.receive()
    const reply = f.materialize()
    f.repo.pauseCollaboration(f.sessionId, reason)
    f.finish(reply.run.id, {
      inputOutcome: 'needs_user',
      questions: [{ prompt: 'Which remaining scope?', selection: 'single' }],
    })
    expect(f.repo.collaboration(f.sessionId)).toMatchObject({
      status: 'questions',
      automation: 'paused',
      pauseReason: reason,
    })
    f.receive(decisionInput(f, 'Current scope.'))
    const followup = f.materialize()
    f.finish(followup.run.id, { plan: 'Current complete plan.' })
    expect(f.repo.collaboration(f.sessionId)).toMatchObject({
      status: 'waiting',
      automation: 'paused',
      pauseReason: reason,
    })
    expect(() => advance(f)).toThrow(/not ready for implementation|Continue collaboration/)
  },
)

it.each(['remove', 'return', 'cancel'] as const)(
  'requires reconciliation when %s withdraws a newer workflow input',
  async (action) => {
    const f = await fixture()
    f.finish()
    const queued = f.receive()
    const request = {
      sessionId: f.sessionId,
      inputId: queued.send.clientMessageId,
      expectedRevision: f.repo.queueState(f.sessionId).revision,
      operationId: randomUUID(),
    }
    if (action === 'remove') f.repo.removeQueuedConversationMessage(request)
    else if (action === 'return')
      f.repo.returnQueuedConversationMessage({ ...request, phase: 'return' })
    else f.repo.setReceivedInputState(f.sessionId, 'cancelled', request.inputId)
    const task = f.repo.collaboration(f.sessionId)!
    expect(task).toMatchObject({ automation: 'paused', pauseReason: 'failure', inputSequence: 2 })
    expect(task.planInputSequence).toBe(1)
    expect(f.repo.pendingWorkflowTasks()).toEqual([])
    expect(() => advance(f)).toThrow(/not ready for implementation|Continue collaboration/)
    expect(f.repo.read(f.sessionId).runs).toHaveLength(1)
  },
)

it.each(['missing', 'conflicting'] as const)(
  'keeps %s native review conclusions from accepting the plan',
  async (kind) => {
    const f = await fixture()
    f.finish()
    const run = advance(f)
    if (kind === 'conflicting') {
      f.repo.recordWorkflowReview(run.id, { verdict: 'accepted' })
      f.repo.recordWorkflowReview(run.id, { verdict: 'changes_requested' })
    }
    f.finish(run.id, { answer: 'The natural report is not acceptance authority.' })
    expect(f.repo.collaboration(f.sessionId)).toMatchObject({
      status: 'failed',
      automation: 'paused',
      review: { verdict: 'incomplete' },
    })
    expect(() => advance(f, 'execute')).toThrow(
      /not ready for implementation|Continue collaboration/,
    )
  },
)

it('persists structured questions with host IDs and requires a settled native reply before resuming', async () => {
  const f = await fixture()
  f.finish()
  const review = advance(f)
  const questions = [
    {
      prompt: 'Which scope?',
      selection: 'single' as const,
      options: [{ label: 'Current' }, { label: 'All' }],
    },
  ]
  f.finish(review.id, { verdict: 'needs_user', questions })
  const decision = f.repo.collaboration(f.sessionId)!.inputProcessing!.decision!
  expect(decision).toMatchObject({
    runId: review.id,
    actor: 'claude',
    questions: [
      {
        id: 'q1',
        prompt: 'Which scope?',
        options: [
          { id: 'o1', label: 'Current' },
          { id: 'o2', label: 'All' },
        ],
      },
    ],
  })
  expect(() =>
    advanceCollaboration(
      f.repo.collaboration(f.sessionId)!,
      'resume',
      DEFAULT_COLLABORATION_LIMITS,
    ),
  ).toThrow(/Reply/)
  f.receive(decisionInput(f, 'Only current scope.'))
  const reply = f.materialize()
  expect(reply.run.agentId).toBe('claude')
  f.finish(reply.run.id, { inputOutcome: 'processed' })
  const settled = f.repo.collaboration(f.sessionId)!
  expect(settled.inputProcessing?.decision).toBeUndefined()
  expect(settled.inputProcessing?.pending).toBeUndefined()
  expect(settled).toMatchObject({
    automation: 'active',
    planInputSequence: 1,
    inputProcessing: { settled: { runId: reply.run.id, inputSequence: 2 } },
  })
  expect(advance(f).collaboration?.stage).toBe('plan')
})

it('retains unresolved questions when a reply fails to provide its authenticated plan', async () => {
  const f = await fixture()
  f.finish(undefined, {
    inputOutcome: 'needs_user',
    questions: [{ prompt: 'Choose scope', selection: 'single' }],
  })
  const decision = f.repo.collaboration(f.sessionId)!.inputProcessing!.decision!
  f.receive(decisionInput(f, 'Current scope.'))
  const reply = f.materialize()
  f.finish(reply.run.id, { answer: 'Acknowledged, without a native plan.' })
  const current = f.repo.collaboration(f.sessionId)!
  expect(current.inputProcessing?.decision).toEqual(decision)
  expect(current.inputProcessing?.pending).toMatchObject({ inputSequence: 2 })
  expect(current).toMatchObject({ status: 'failed', automation: 'paused' })
  expect(() => advanceCollaboration(current, 'resume', DEFAULT_COLLABORATION_LIMITS)).toThrow(
    /Reply/,
  )
})

it('cold-reads exact documents and pauses automation without losing acceptance', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pact-workflow-cold-'))
  directories.push(directory)
  const filePath = join(directory, 'pact.sqlite'),
    f = await fixture(filePath)
  f.finish(undefined, { plan: 'Durable plan.\n'.repeat(9000) })
  const review = advance(f)
  f.finish(review.id, { verdict: 'accepted' })
  const before = f.repo.collaboration(f.sessionId)!
  f.db.close()
  databases.splice(databases.indexOf(f.db), 1)
  const db = await PactDatabase.open({
    filePath,
    migrationsFolder: resolve(import.meta.dirname, '../drizzle'),
  })
  databases.push(db)
  db.conversationRepository.recoverCollaborationTasks()
  const cold = db.conversationRepository.collaboration(f.sessionId)!
  expect(cold).toMatchObject({
    status: 'ready',
    automation: 'paused',
    planReference: before.planReference,
    review: before.review,
  })
  expect(
    readDocument({ ...f, db, repo: db.conversationRepository }, cold.planReference!.document),
  ).toBe('Durable plan.\n'.repeat(9000))
})

function decisionInput(
  f: Awaited<ReturnType<typeof fixture>>,
  content: string,
): ConversationSendInput {
  const current = f.repo.collaboration(f.sessionId)!,
    decision = current.inputProcessing!.decision!
  return {
    sessionId: f.sessionId,
    clientMessageId: randomUUID(),
    content,
    commentIds: [],
    freezeDrafts: false,
    expectedCommentsRevision: f.drafts().commentsRevision,
    replyToDecision: {
      taskId: current.id,
      runId: decision.runId,
      decisionInputSequence: decision.inputSequence,
      expectedInputSequence: current.inputSequence,
    },
  }
}

it.each(['identical', 'changed', 'retained'] as const)(
  'settles %s native plan updates without inventing a version or reusing old acceptance',
  async (kind) => {
    const f = await fixture()
    f.finish()
    const original = f.repo.collaboration(f.sessionId)!.planReference!
    const review = advance(f)
    f.finish(review.id, { verdict: 'accepted' })
    f.receive()
    const reply = f.materialize()
    if (kind === 'retained')
      f.repo.recordWorkflowPlanRetained(reply.run.id, {
        nativeId: 'retained-source',
        confirmation: 'native_root_settled_v1',
        sha256: original.document.sha256,
        bytes: original.document.bytes,
        chars: original.document.chars,
      })
    f.finish(
      reply.run.id,
      kind === 'retained'
        ? { answer: 'The same plan remains appropriate.' }
        : { plan: kind === 'changed' ? 'Changed exact scope.' : 'Scope and acceptance.' },
    )
    const current = f.repo.collaboration(f.sessionId)!
    expect(current.planVersion).toBe(kind === 'changed' ? 2 : 1)
    expect(current.planInputSequence).toBe(2)
    expect(current.inputProcessing?.pending).toBeUndefined()
    expect(current.automation).toBe('active')
    expect(current.review?.inputSequence).toBe(1)
    expect(current.nextStage).toBe('plan_review')
    expect(() => advanceCollaboration(current, 'execute', DEFAULT_COLLABORATION_LIMITS)).toThrow(
      /not ready for implementation|not been accepted/,
    )
    expect(current.planReference?.sourceRunId).toBe(
      kind === 'retained' ? original.sourceRunId : reply.run.id,
    )
  },
)

it.each(['confirmed', 'legacy', 'missing'] as const)(
  'cold reply settlement requires a final retention confirmation: %s',
  async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), 'pact-retained-plan-cold-'))
    directories.push(directory)
    const filePath = join(directory, 'pact.sqlite')
    const f = await fixture(filePath)
    f.finish()
    const reference = f.repo.collaboration(f.sessionId)!.planReference!
    const review = advance(f)
    f.finish(review.id, { verdict: 'accepted' })
    f.receive()
    const reply = f.materialize()
    const hasCandidate = mode === 'confirmed'
    if (mode !== 'missing')
      f.repo.recordWorkflowPlanRetained(reply.run.id, {
        nativeId: 'authenticated-retention',
        ...(hasCandidate ? { confirmation: 'native_root_settled_v1' as const } : {}),
        sha256: reference.document.sha256,
        bytes: reference.document.bytes,
        chars: reference.document.chars,
      })
    if (hasCandidate) {
      f.repo.recordWorkflowPlanRetained(reply.run.id, {
        nativeId: 'stale-cold-candidate',
        sha256: 'f'.repeat(64),
        bytes: 1,
        chars: 1,
      })
    }
    f.finish(reply.run.id, { answer: 'The frozen plan remains appropriate.' }, false)
    expect(f.repo.collaboration(f.sessionId)!.inputProcessing?.pending).toBeDefined()
    f.db.close()
    databases.splice(databases.indexOf(f.db), 1)
    const cold = await PactDatabase.open({
      filePath,
      migrationsFolder: resolve(import.meta.dirname, '../drizzle'),
    })
    databases.push(cold)
    const repo = cold.conversationRepository
    repo.recoverCollaborationTasks()
    // A saved native ending alone cannot establish that effects have finished.
    expect(repo.collaboration(f.sessionId)!.inputProcessing?.pending).toBeDefined()
    repo.recordNativeEffects(reply.run.id, 'settled')
    repo.reconcileCompletedCollaboration(reply.run.id)
    const settled = repo.collaboration(f.sessionId)!
    expect(settled.planReference).toEqual(reference)
    expect(settled.automation).toBe('paused')
    expect(settled.inputProcessing?.pending === undefined).toBe(hasCandidate)
    expect(settled.planInputSequence).toBe(hasCandidate ? 2 : 1)
    expect(settled.review?.inputSequence).toBe(1)
    expect(repo.read(f.sessionId).runs).toHaveLength(3)
    repo.reconcileCompletedCollaboration(reply.run.id)
    expect(repo.collaboration(f.sessionId)).toEqual(settled)
    const facts = cold.drizzle.get<{ count: number }>(
      sql`select count(*) as count from agent_event_journal where run_id=${reply.run.id} and event_type='workflow.plan_settled'`,
    )
    expect(facts?.count).toBe(hasCandidate ? 1 : 0)
  },
)

it('records capture failure, restores the original native source once, and never resends user input', async () => {
  const f = await fixture()
  f.repo.recordWorkflowPlanUnavailable(f.first.run.id)
  f.finish(undefined, { answer: 'The native plan was saved outside the response.' })
  const failed = f.repo.collaboration(f.sessionId)!,
    run = f.repo.findRun(f.first.run.id)!
  expect(failed).toMatchObject({ status: 'failed', planVersion: 0, automation: 'paused' })
  expect(f.repo.needsWorkflowPlanRecovery(run.id)).toBe(true)
  f.repo.recordWorkflowPlan(run.id, {
    nativeId: 'saved-plan',
    text: 'Recovered exact native plan.',
  })
  f.repo.reconcileCompletedCollaboration(run.id)
  const recovered = f.repo.collaboration(f.sessionId)!
  expect(recovered).toMatchObject({
    status: 'waiting',
    automation: 'paused',
    planVersion: 1,
    nextStage: 'plan_review',
  })
  expect(readDocument(f, recovered.planReference!.document)).toBe('Recovered exact native plan.')
  expect(f.repo.findRun(run.id)?.responseMessageId).toBe(run.responseMessageId)
  expect(f.repo.read(f.sessionId).runs).toHaveLength(1)
  f.repo.reconcileCompletedCollaboration(run.id)
  expect(f.repo.collaboration(f.sessionId)).toEqual(recovered)
})

it('does not let late plan recovery authorize a newer acknowledged input', async () => {
  const f = await fixture()
  f.repo.recordWorkflowPlanUnavailable(f.first.run.id)
  f.finish(undefined, { answer: 'Saved native source.' })
  f.receive()
  const before = f.repo.collaboration(f.sessionId)!
  f.repo.recordWorkflowPlan(f.first.run.id, { nativeId: 'late-plan', text: 'Previous scope only.' })
  f.repo.reconcileCompletedCollaboration(f.first.run.id)
  expect(f.repo.collaboration(f.sessionId)).toEqual(before)
  expect(before.planVersion).toBe(0)
  expect(before.inputProcessing?.pending).toBeDefined()
})

it('rejects stale question-card identities and mixed composer drafts atomically', async () => {
  const f = await fixture()
  f.finish(undefined, {
    inputOutcome: 'needs_user',
    questions: [{ prompt: 'Which scope?', selection: 'single' }],
  })
  const valid = decisionInput(f, 'Current scope.'),
    before = f.repo.collaboration(f.sessionId)!,
    messageCount = f.repo.read(f.sessionId).messages.length
  const candidates = [
    { ...valid, replyToDecision: { ...valid.replyToDecision!, runId: randomUUID() } },
    { ...valid, replyToDecision: { ...valid.replyToDecision!, expectedInputSequence: 0 } },
    { ...valid, freezeDrafts: true },
    { ...valid, route: { type: 'primary' as const } },
    { ...valid, content: '/plan execute now' },
  ]
  for (const send of candidates) {
    expect(() => f.receive({ ...send, clientMessageId: randomUUID() })).toThrow(
      /questions changed|card answers|could not be verified/,
    )
    expect(f.repo.collaboration(f.sessionId)).toEqual(before)
    expect(f.repo.readReceivedInput(f.sessionId)).toBeUndefined()
    expect(f.repo.read(f.sessionId).messages).toHaveLength(messageCount)
  }
  const accepted = f.receive(valid)
  expect(accepted.patch.receivedInputIds).toEqual([valid.clientMessageId])
  expect(() => f.receive({ ...valid, clientMessageId: randomUUID() })).toThrow(
    /could not be verified/,
  )
})

it('rejects changed review questions as conflicting rather than silently replacing the decision', async () => {
  const f = await fixture()
  f.finish()
  const run = advance(f)
  f.repo.recordWorkflowReview(run.id, {
    verdict: 'needs_user',
    questions: [{ prompt: 'First decision?', selection: 'single' }],
  })
  f.repo.recordWorkflowReview(run.id, {
    verdict: 'needs_user',
    questions: [{ prompt: 'Different decision?', selection: 'single' }],
  })
  f.finish(run.id, { answer: 'Review source.' })
  expect(f.repo.collaboration(f.sessionId)).toMatchObject({
    status: 'failed',
    review: { verdict: 'incomplete' },
  })
  expect(f.repo.collaboration(f.sessionId)!.inputProcessing?.decision).toBeUndefined()
})

it('fails a plan with no native result without inventing questions or a restore source', async () => {
  const f = await fixture()
  f.finish(undefined, { answer: 'I cannot provide a plan yet.' })
  const current = f.repo.collaboration(f.sessionId)!
  expect(current).toMatchObject({
    status: 'failed',
    automation: 'paused',
    pauseReason: 'failure',
    planVersion: 0,
  })
  expect(current.inputProcessing?.decision).toBeUndefined()
  expect(f.repo.needsWorkflowPlanRecovery(f.first.run.id)).toBe(false)
})

it.each(['present', 'legacy'] as const)(
  'verifies the decision source actor when its stored actor is %s',
  async (kind) => {
    const f = await fixture()
    f.finish()
    const review = advance(f)
    f.finish(review.id, {
      verdict: 'needs_user',
      questions: [{ prompt: 'Which scope?', selection: 'single' }],
    })
    const current = f.repo.collaboration(f.sessionId)!
    const decision = current.inputProcessing!.decision!
    if (kind !== 'present') {
      f.repo.setCollaborationState({
        ...current,
        revision: current.revision + 1,
        inputProcessing: {
          ...current.inputProcessing,
          decision: { ...decision, actor: undefined },
        },
      })
    }
    f.receive(decisionInput(f, 'Current scope.'))
    expect(f.repo.readReceivedInput(f.sessionId)?.actor).toBe('claude')
    const reply = f.materialize()
    expect(reply.run.agentId).toBe('claude')
    expect(() =>
      f.repo.recordWorkflowPlan(reply.run.id, {
        nativeId: 'foreign-plan',
        text: 'Cannot write a plan',
      }),
    ).toThrow(/plan author/)
    f.finish(reply.run.id, { inputOutcome: 'processed' })
    expect(f.repo.collaboration(f.sessionId)).toMatchObject({
      status: 'waiting',
      automation: 'active',
      planVersion: 1,
      inputProcessing: { settled: { runId: reply.run.id, inputSequence: 2 } },
    })
  },
)

it('restores the exact author reply and settles its answer once without rerunning it', async () => {
  const f = await fixture()
  f.finish(undefined, {
    inputOutcome: 'needs_user',
    questions: [{ prompt: 'Scope?', selection: 'single' }],
  })
  f.receive(decisionInput(f, 'Current scope.'))
  const reply = f.materialize()
  f.repo.recordWorkflowPlanUnavailable(reply.run.id)
  f.finish(reply.run.id, { answer: 'Saved the plan but submission failed.' })
  expect(f.repo.needsWorkflowPlanRecovery(reply.run.id)).toBe(true)
  expect(f.repo.collaboration(f.sessionId)!.inputProcessing?.pending).toBeDefined()
  f.repo.recordWorkflowPlan(reply.run.id, {
    nativeId: 'recovered-author-plan',
    text: 'Current scope.',
  })
  f.repo.reconcileCompletedCollaboration(reply.run.id)
  const restored = f.repo.collaboration(f.sessionId)!
  expect(restored).toMatchObject({
    status: 'waiting',
    automation: 'paused',
    planInputSequence: 2,
    inputProcessing: { settled: { runId: reply.run.id, inputSequence: 2 } },
  })
  expect(restored.inputProcessing?.decision).toBeUndefined()
  expect(restored.inputProcessing?.pending).toBeUndefined()
  expect(f.repo.read(f.sessionId).runs).toHaveLength(2)
  f.repo.reconcileCompletedCollaboration(reply.run.id)
  expect(f.repo.collaboration(f.sessionId)).toEqual(restored)
})

it('does not clear real unanswered questions when a native plan is recovered', async () => {
  const f = await fixture()
  f.finish(undefined, {
    inputOutcome: 'needs_user',
    questions: [{ prompt: 'Scope?', selection: 'single' }],
  })
  const before = f.repo.collaboration(f.sessionId)!
  f.repo.recordWorkflowPlan(f.first.run.id, {
    nativeId: 'late-with-questions',
    text: 'Draft awaiting scope.',
  })
  f.repo.reconcileCompletedCollaboration(f.first.run.id)
  const current = f.repo.collaboration(f.sessionId)!
  expect(current).toMatchObject({ status: 'questions', planVersion: 0, automation: 'active' })
  expect(current.inputProcessing?.decision).toEqual(before.inputProcessing?.decision)
  expect(f.repo.needsWorkflowPlanRecovery(f.first.run.id)).toBe(false)
  expect(() => advanceCollaboration(current, 'resume', DEFAULT_COLLABORATION_LIMITS)).toThrow(
    /Reply/,
  )
})

it('keeps a reviewer reply incomplete until its late authenticated result arrives', async () => {
  const f = await fixture()
  f.finish()
  const review = advance(f)
  f.finish(review.id, {
    verdict: 'needs_user',
    questions: [{ prompt: 'Scope?', selection: 'single' }],
  })
  const decision = f.repo.collaboration(f.sessionId)!.inputProcessing!.decision!
  f.receive(decisionInput(f, 'Current scope.'))
  const reply = f.materialize()
  f.finish(reply.run.id, { answer: 'Natural language is not settlement evidence.' })
  const failed = f.repo.collaboration(f.sessionId)!
  expect(failed).toMatchObject({ status: 'failed', automation: 'paused' })
  expect(failed.inputProcessing?.decision).toEqual(decision)
  expect(failed.inputProcessing?.pending).toMatchObject({ inputSequence: 2 })
  expect(() => advanceCollaboration(failed, 'resume', DEFAULT_COLLABORATION_LIMITS)).toThrow(
    /Reply/,
  )
  f.repo.recordWorkflowInputResult(reply.run.id, { outcome: 'processed' })
  f.repo.reconcileCompletedCollaboration(reply.run.id)
  const settled = f.repo.collaboration(f.sessionId)!
  expect(settled).toMatchObject({
    status: 'waiting',
    automation: 'paused',
    nextStage: 'plan',
    inputProcessing: { settled: { runId: reply.run.id, inputSequence: 2 } },
  })
  expect(settled.inputProcessing?.pending).toBeUndefined()
  expect(settled.inputProcessing?.decision).toBeUndefined()
  f.repo.reconcileCompletedCollaboration(reply.run.id)
  expect(f.repo.collaboration(f.sessionId)).toEqual(settled)
})

it('rejects a decision whose recorded actor conflicts with its authorized source', async () => {
  const f = await fixture()
  f.finish()
  const review = advance(f)
  f.finish(review.id, {
    verdict: 'needs_user',
    questions: [{ prompt: 'Scope?', selection: 'single' }],
  })
  const current = f.repo.collaboration(f.sessionId)!
  f.repo.setCollaborationState({
    ...current,
    revision: current.revision + 1,
    inputProcessing: {
      ...current.inputProcessing,
      decision: { ...current.inputProcessing!.decision!, actor: 'codex' },
    },
  })
  const before = f.repo.collaboration(f.sessionId)!
  expect(() => f.receive(decisionInput(f, 'Current scope.'))).toThrow(/could not be verified/)
  expect(f.repo.collaboration(f.sessionId)).toEqual(before)
  expect(f.repo.readReceivedInput(f.sessionId)).toBeUndefined()
})

it('does not settle a recovered author reply over a newer received answer', async () => {
  const f = await fixture()
  f.finish(undefined, {
    inputOutcome: 'needs_user',
    questions: [{ prompt: 'Scope?', selection: 'single' }],
  })
  f.receive(decisionInput(f, 'Current scope.'))
  const reply = f.materialize()
  f.repo.recordWorkflowPlanUnavailable(reply.run.id)
  f.finish(reply.run.id, { answer: 'Saved source awaiting recovery.' })
  const newer = f.receive(decisionInput(f, 'Actually include all scopes.'))
  const before = f.repo.collaboration(f.sessionId)!
  f.repo.recordWorkflowPlan(reply.run.id, { nativeId: 'stale-reply-plan', text: 'Current scope.' })
  f.repo.reconcileCompletedCollaboration(reply.run.id)
  expect(f.repo.collaboration(f.sessionId)).toEqual(before)
  expect(f.repo.collaboration(f.sessionId)!.inputProcessing?.settled).toBeUndefined()
  expect(f.repo.readReceivedInput(f.sessionId)?.id).toBe(newer.send.clientMessageId)
  expect(f.repo.needsWorkflowPlanRecovery(reply.run.id)).toBe(false)
})

describe('Collaboration stage responsibilities', () => {
  it.each(['codex', 'claude'] as const)(
    'retains owner/reviewer duties when %s is the owner',
    async (primary) => {
      const secondary = primary === 'codex' ? 'claude' : 'codex'
      const f = await fixture(':memory:', undefined, { primary })
      f.finish()
      const planReview = advance(f)
      expect(planReview.agentId).toBe(secondary)
      f.finish(planReview.id, { verdict: 'accepted' })
      const implementation = advance(f, 'execute')
      expect(implementation.agentId).toBe(primary)
      const auth = f.repo.collaborationTurnAuthorization(implementation.id)!
      const receipt = f.db.drizzle
        .select()
        .from(collaborationActionReceipts)
        .where(eq(collaborationActionReceipts.id, auth.userAuthority!.receiptId))
        .get()!
      expect(JSON.parse(receipt.basisJson)).not.toHaveProperty('rolePolicy')
      recordCodeChange(f, implementation.id, 'src/legacy-impl.ts')
      f.finish(implementation.id, { answer: 'Owner completed authorized implementation.' })
      const codeReview = advance(f, 'review_code')
      expect(codeReview.agentId).toBe(secondary)
      f.finish(codeReview.id, { verdict: 'accepted' })
    },
  )
})

function seedLegacyWrite(
  f: Awaited<ReturnType<typeof fixture>>,
  writeRunId: string,
  stage: 'implement' | 'repair' = 'implement',
) {
  const current = f.repo.collaboration(f.sessionId)!
  const turn = f.db.drizzle
    .select()
    .from(workflowTurns)
    .where(eq(workflowTurns.runId, writeRunId))
    .get()!
  const auth = f.repo.collaborationTurnAuthorization(writeRunId)!
  auth.stage = stage
  const preOpen = collaborationTaskSchema.parse({
    ...current,
    openMode: false,
    stage,
    authorization: auth,
    pendingWork: {
      stage,
      runId: writeRunId,
      inputSequence: auth.inputSequence,
      ...(auth.planReference ? { planReference: auth.planReference } : {}),
    },
  })
  const frozen = JSON.parse(turn.stateJson)
  frozen.openMode = false
  frozen.stage = stage
  frozen.authorization = auth
  frozen.pendingWork = preOpen.pendingWork
  f.db.drizzle
    .update(collaborationTasks)
    .set({ stateJson: JSON.stringify(preOpen) })
    .where(eq(collaborationTasks.id, preOpen.id))
    .run()
  f.db.drizzle
    .update(workflowTurns)
    .set({ stage, authorizationJson: JSON.stringify(auth), stateJson: JSON.stringify(frozen) })
    .where(eq(workflowTurns.runId, writeRunId))
    .run()
  f.db.drizzle
    .update(agentRuns)
    .set({ collaborationStage: stage })
    .where(eq(agentRuns.id, writeRunId))
    .run()
  if (stage === 'repair' && auth.userAuthority?.receiptId) {
    const receipt = f.db.drizzle
      .select()
      .from(collaborationActionReceipts)
      .where(eq(collaborationActionReceipts.id, auth.userAuthority.receiptId))
      .get()!
    const basis = collaborationActionBasisSchema.parse(JSON.parse(receipt.basisJson))
    f.db.drizzle
      .update(collaborationActionReceipts)
      .set({
        action: 'repair',
        basisJson: JSON.stringify({ ...basis, stage: 'repair' }),
      })
      .where(eq(collaborationActionReceipts.id, receipt.id))
      .run()
  }
}

function seedHistoricalPlanRevision(
  f: Awaited<ReturnType<typeof fixture>>,
  runId: string,
  opts?: {
    questions?: import('@pact/contracts').CollaborationQuestions
    observations?: import('@pact/contracts').CollaborationInputOutcome[]
  },
) {
  const current = f.repo.collaboration(f.sessionId)!
  const auth = f.repo.collaborationTurnAuthorization(runId)!
  const writeRunId = current.pendingWork?.runId ?? current.codeRunId!
  const revision: NonNullable<CollaborationTask['planRevision']> = {
    origin: 'agent',
    requestRunId: runId,
    inputSequence: auth.inputSequence,
    writeRunId,
    planReference: auth.planReference ?? current.planReference!,
    ...(current.planInputSequence !== undefined
      ? { priorPlanInputSequence: current.planInputSequence }
      : {}),
    ...(current.review ? { priorReviewRunId: current.review.runId } : {}),
  }
  const updated = collaborationTaskSchema.parse({
    ...current,
    planRevision: revision,
    automation: 'paused',
    pauseReason: current.pauseReason ?? 'user',
    revision: current.revision + 1,
  })
  f.db.drizzle
    .update(collaborationTasks)
    .set({ stateJson: JSON.stringify(updated) })
    .where(eq(collaborationTasks.id, updated.id))
    .run()
  appendAgentEvent(f.db.drizzle, {
    sessionId: f.sessionId,
    runId,
    eventType: 'workflow.plan_revision_required',
    payload: JSON.stringify(revision),
    createdAt: new Date().toISOString(),
  })
  const outcomes = opts?.observations ?? ['plan_revision_required']
  const payload =
    outcomes.length > 1
      ? { outcome: 'incomplete' }
      : {
          outcome: outcomes[0],
          ...(opts?.questions ? { questions: opts.questions } : {}),
        }
  appendAgentEvent(f.db.drizzle, {
    sessionId: f.sessionId,
    runId,
    eventType: 'workflow.input_result_observed',
    payload: JSON.stringify(payload),
    createdAt: new Date().toISOString(),
  })
}

async function legacyRetainedPlan() {
  const f = await fixture(':memory:', undefined, { primary: 'codex' })
  f.finish()
  const review = advance(f)
  f.finish(review.id, { verdict: 'accepted' })
  const write = advance(f, 'execute')
  const original = f.repo.collaborationTurnAuthorization(write.id)!
  seedLegacyWrite(f, write.id)
  f.finish(write.id, { outcome: 'interrupted' })
  f.receive(f.input('Check and retain the original plan.'), 'codex')
  const reply = f.materialize()
  // Replay the pre-replyMode persisted shape: this historical planner already ran in native Plan mode.
  const turn = f.db.drizzle
    .select()
    .from(workflowTurns)
    .where(eq(workflowTurns.runId, reply.run.id))
    .get()!
  const authorization = f.repo.collaborationTurnAuthorization(reply.run.id)!
  delete authorization.replyMode
  const frozen = JSON.parse(turn.stateJson)
  frozen.authorization = authorization
  f.db.drizzle
    .update(workflowTurns)
    .set({ authorizationJson: JSON.stringify(authorization), stateJson: JSON.stringify(frozen) })
    .where(eq(workflowTurns.runId, reply.run.id))
    .run()
  expect(f.repo.workflowPlanSourceExpected(reply.run.id)).toBe(true)
  f.repo.recordWorkflowPlanRetained(reply.run.id, {
    nativeId: 'legacy-retained-plan',
    confirmation: 'native_root_settled_v1',
    sha256: original.planReference!.document.sha256,
    bytes: original.planReference!.document.bytes,
    chars: original.planReference!.document.chars,
  })
  f.finish(reply.run.id, { answer: 'The original plan is retained.' })
  const retained = f.repo.collaboration(f.sessionId)!
  expect(retained).toMatchObject({
    planReference: original.planReference,
    nextStage: 'plan_review',
    automation: 'paused',
  })
  return { f, original, retained }
}

it.each(['pending', 'rejected'] as const)(
  'does not erase a %s legacy retained Plan review after another processed reply',
  async (scenario) => {
    const { f } = await legacyRetainedPlan()
    if (scenario === 'rejected') {
      f.finish(advance(f, 'review_plan').id, { verdict: 'changes_requested' })
    }
    f.receive(f.input('Status only; keep the original scope.'))
    const status = f.materialize()
    f.finish(status.run.id, { inputOutcome: 'processed' })
    const current = f.repo.collaboration(f.sessionId)!
    const nextPlan =
      scenario === 'pending'
        ? f.repo.prepareCollaborationAction(
            {
              sessionId: f.sessionId,
              taskId: current.id,
              revision: current.revision,
              clientMessageId: randomUUID(),
              action: 'resume',
            },
            DEFAULT_COLLABORATION_LIMITS,
          ).next
        : advanceAutomaticCollaboration(current, DEFAULT_COLLABORATION_LIMITS)
    expect(nextPlan?.stage).toBe('plan')
  },
)

it.each(['direct', 'accepted_reply'] as const)(
  'preserves legacy planning reply settlement and reacceptance before resuming an unfinished write: %s',
  async (scenario) => {
    const { f, original } = await legacyRetainedPlan()
    const rereview = advance(f, 'review_plan')
    expect(rereview.collaboration?.stage).toBe('plan_review')
    f.finish(rereview.id, { verdict: 'accepted' })
    if (scenario === 'accepted_reply') {
      f.receive(f.input('Status only; keep the reviewed original scope.'))
      const status = f.materialize()
      f.finish(status.run.id, { inputOutcome: 'processed' })
    }
    const resumed = advance(f, 'retry')
    expect(f.repo.collaborationTurnAuthorization(resumed.id)).toMatchObject({
      stage: 'implement',
      actor: 'codex',
      planReference: original.planReference,
      userAuthority: {
        purpose: 'write_continuation',
        rootReceiptId: original.userAuthority!.rootReceiptId,
      },
    })
  },
)

it('keeps a requirement revision through its questions, another Stop and cold recovery', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pact-plan-revision-'))
  directories.push(directory)
  const filePath = join(directory, 'pact.sqlite')
  const f = await fixture(filePath)
  f.finish()
  f.finish(advance(f).id, { verdict: 'accepted' })
  const write = advance(f, 'execute')
  seedLegacyWrite(f, write.id)
  f.finish(write.id, { outcome: 'interrupted' })
  f.receive(f.input('The goal now includes offline cancellation.'))
  const reply = f.materialize().run
  seedHistoricalPlanRevision(f, reply.id, {
    questions: [{ prompt: 'What should cancel while offline?', selection: 'single' }],
  })
  f.finish(reply.id, { answer: 'Need clarification on offline cancellation scope.' })
  const blocked = f.repo.collaboration(f.sessionId)!
  expect(blocked.inputProcessing?.decision).toMatchObject({ runId: reply.id })
  expect(() => advance(f, 'resume')).toThrow(/Reply/)
  f.receive(decisionInput(f, 'Cancel only the in-flight operation.'))
  const answer = f.materialize().run
  expect(f.repo.collaborationTurnAuthorization(answer.id)?.replyMode).toBe('read_only')
  f.finish(answer.id, { inputOutcome: 'processed' })
  f.repo.pauseCollaboration(f.sessionId, 'stopped')
  f.receive(f.input('Can you explain the change before I continue?'))
  const status = f.materialize().run
  expect(status.agentId).toBe(blocked.owner)
  f.finish(status.id, { inputOutcome: 'processed' })
  expect(f.repo.collaboration(f.sessionId)?.planRevision).toEqual(blocked.planRevision)
  f.db.close()
  databases.splice(databases.indexOf(f.db), 1)
  const reopened = await PactDatabase.open({
    filePath,
    migrationsFolder: resolve(import.meta.dirname, '../drizzle'),
  })
  databases.push(reopened)
  const repo = reopened.conversationRepository
  repo.recoverCollaborationTasks()
  const restored = repo.collaboration(f.sessionId)!
  expect(restored).toMatchObject({
    automation: 'paused',
    pendingWork: { runId: write.id },
    planRevision: blocked.planRevision,
  })
  const resumed = advanceCollaboration(restored, 'resume', DEFAULT_COLLABORATION_LIMITS)
  expect(() => repo.setCollaborationState({ ...resumed, planRevision: undefined })).toThrow(
    /changed/,
  )
  expect(() =>
    repo.setCollaborationState({
      ...resumed,
      planRevision: { ...restored.planRevision!, writeRunId: randomUUID() },
    }),
  ).toThrow(/changed/)
  expect(
    repo.prepareCollaborationAction(
      {
        sessionId: f.sessionId,
        taskId: restored.id,
        revision: restored.revision,
        clientMessageId: randomUUID(),
        action: 'resume',
      },
      DEFAULT_COLLABORATION_LIMITS,
    ).next,
  ).toMatchObject({ stage: 'plan', actor: restored.owner })
})

it('preserves an authenticated revision observed after a later reply was queued', async () => {
  const f = await fixture()
  f.finish()
  f.finish(advance(f).id, { verdict: 'accepted' })
  const write = advance(f, 'execute')
  seedLegacyWrite(f, write.id)
  f.finish(write.id, { outcome: 'interrupted' })
  f.receive(f.input('Change acceptance to cover offline cancellation.'))
  const first = f.materialize().run
  const later = f.receive(f.input('Please also explain the current status.'))
  seedHistoricalPlanRevision(f, first.id)
  f.finish(first.id, { answer: 'Acceptance revision required.' })
  const superseded = f.repo.collaboration(f.sessionId)!
  expect(superseded).toMatchObject({
    automation: 'paused',
    planRevision: { requestRunId: first.id, writeRunId: write.id },
    inputProcessing: { pending: { inputId: later.send.clientMessageId } },
  })
  const followup = f.materialize().run
  f.finish(followup.id, { inputOutcome: 'processed' })
  expect(f.repo.collaboration(f.sessionId)).toMatchObject({
    planRevision: superseded.planRevision,
    inputProcessing: { settled: { runId: followup.id } },
  })
  expect(advance(f, 'resume').collaboration?.stage).toBe('plan')
})

it.each(['processed', 'plan_revision_required'] as const)(
  'retains the write fence when successful input outcomes conflict, starting with %s',
  async (first) => {
    const f = await fixture()
    f.finish()
    f.finish(advance(f).id, { verdict: 'accepted' })
    const write = advance(f, 'execute')
    seedLegacyWrite(f, write.id)
    f.finish(write.id, { outcome: 'interrupted' })
    f.receive(f.input('Use the new acceptance conditions.'))
    const reply = f.materialize().run
    seedHistoricalPlanRevision(f, reply.id, {
      observations: [first, first === 'processed' ? 'plan_revision_required' : 'processed'],
    })
    f.finish(reply.id, { answer: 'Conflicting plan revision observations.' })
    const current = f.repo.collaboration(f.sessionId)!
    expect(current).toMatchObject({
      status: 'failed',
      automation: 'paused',
      planRevision: { requestRunId: reply.id, writeRunId: write.id },
    })
    expect(current.inputProcessing?.pending).toBeDefined()
    expect(() => advance(f, 'resume')).toThrow(/Reply/)
  },
)

async function collidingPlanSourceGrants() {
  const f = await fixture()
  f.finish()
  f.finish(advance(f).id, { verdict: 'accepted' })
  const plan = f.repo.collaboration(f.sessionId)!.planReference!
  const handoff = f.repo.readHandoffPage(f.sessionId, 'claude', -1, Number.MAX_SAFE_INTEGER)
  const originalMessage = handoff.messages.find((item) => item.messageId === plan.sourceMessageId)!
  const write = advance(f, 'execute', [
    {
      id: originalMessage.messageId,
      revision: originalMessage.contentRevision,
      digest: originalMessage.digest,
    },
  ])
  const prior = f.repo
    .readRunSources(write.id)
    .items.find((item) => item.messageId === originalMessage.messageId)!
  expect(prior.documents.length).toBeGreaterThan(1)
  seedLegacyWrite(f, write.id)
  f.finish(write.id, { outcome: 'interrupted' })
  f.receive(f.input('Change acceptance to cover offline operation.'))
  const reply = f.materialize().run
  seedHistoricalPlanRevision(f, reply.id)
  f.finish(reply.id, { answer: 'Plan revision needed for offline operation.' })
  const planner = advance(f, 'resume')
  f.repo.recordWorkflowPlanRetained(planner.id, {
    nativeId: 'retain-accepted-plan-for-new-review',
    confirmation: 'native_root_settled_v1',
    sha256: plan.document.sha256,
    bytes: plan.document.bytes,
    chars: plan.document.chars,
  })
  f.finish(planner.id, { answer: 'The exact Plan already describes offline operation.' })
  f.finish(advance(f).id, { verdict: 'accepted' })
  return { f, plan, write, prior, originalMessage }
}

it('retains every inherited source when a new action also grants the same message', async () => {
  const { f, prior, originalMessage } = await collidingPlanSourceGrants()
  const next = advance(f, 'execute')
  const inherited = f.repo
    .readRunSources(next.id)
    .items.find((item) => item.messageId === originalMessage.messageId)!
  expect(inherited.documents.map((item) => item.source)).toEqual(
    expect.arrayContaining(prior.documents.map((item) => item.source)),
  )
})

it.each(['revision', 'batch', 'document', 'capacity'] as const)(
  'keeps the old Run and revision fence if frozen source %s cannot be merged',
  async (failure) => {
    const { f, plan, write, prior, originalMessage } = await collidingPlanSourceGrants()
    const before = f.repo.collaboration(f.sessionId)!
    const authorization = f.repo.collaborationTurnAuthorization(write.id)
    const key = and(
      eq(conversationRunSourceRefs.runId, write.id),
      eq(conversationRunSourceRefs.sourceMessageId, originalMessage.messageId),
    )
    const old = f.db.drizzle.select().from(conversationRunSourceRefs).where(key).get()!
    const report = prior.documents.find((entry) => entry.key === 'message')!.source
    const item = {
      messageId: prior.messageId,
      revision: prior.revision,
      documents: [{ key: '', source: report }],
    }
    const remaining = 48 * 1024 - 2048 - Buffer.byteLength(JSON.stringify(item)) - 16
    const cases = {
      revision: { sourceRevision: old.sourceRevision + 1 },
      batch: { batchId: authorization!.inputBatchRef!.id },
      document: {
        documentsJson: JSON.stringify([
          {
            key: 'plan',
            source: { ...plan.document, sha256: '0'.repeat(64) },
          },
        ]),
      },
      capacity: { documentsJson: JSON.stringify([{ key: 'x'.repeat(remaining), source: report }]) },
    }
    f.db.drizzle.update(conversationRunSourceRefs).set(cases[failure]).where(key).run()
    const perturbed = f.db.drizzle.select().from(conversationRunSourceRefs).where(key).get()!
    let page = f.repo.readRunSources(write.id)
    while (
      page.nextOffset !== null &&
      !page.items.some((entry) => entry.messageId === prior.messageId)
    )
      page = f.repo.readRunSources(write.id, page.nextOffset)
    expect(page.items.some((entry) => entry.messageId === prior.messageId)).toBe(true)
    const runCount = f.repo.read(f.sessionId).runs.length
    expect(() => advance(f, 'execute')).toThrow(/conflicts|does not belong|metadata budget/i)
    expect(f.repo.read(f.sessionId).runs).toHaveLength(runCount)
    expect(f.repo.collaboration(f.sessionId)).toEqual(before)
    expect(f.repo.collaborationTurnAuthorization(write.id)).toEqual(authorization)
    expect(f.db.drizzle.select().from(conversationRunSourceRefs).where(key).get()).toEqual(
      perturbed,
    )
  },
)

it('grants exact previous Plan and repair scope after newer documents supersede them', async () => {
  const f = await fixture()
  f.repo.recordWorkflowPlan(f.first.run.id, {
    nativeId: 'unselected-original-plan-draft',
    text: 'An unselected sibling document that was never part of the accepted Plan.',
  })
  f.finish()
  const unselected = f.db.drizzle.get<{ source: string }>(
    sql`SELECT json_extract(payload,'$.source') AS source FROM agent_event_journal WHERE run_id=${f.first.run.id} AND event_type='workflow.plan_observed' ORDER BY sequence LIMIT 1`,
  )
  const unselectedPlan = collaborationDocumentSchema.parse(JSON.parse(unselected.source))
  f.finish(advance(f).id, { verdict: 'accepted' })
  const initialImpl = advance(f, 'execute')
  recordCodeChange(f, initialImpl.id, 'src/initial-impl.ts')
  f.finish(initialImpl.id, { answer: 'Earlier implementation.' })
  const codeReviewRun = advance(f, 'review_code')
  f.finish(codeReviewRun.id, {
    verdict: 'changes_requested',
    answer: 'The original repair findings.',
  })
  const findings = f.repo.collaboration(f.sessionId)!.review!
  const reviewMsgId = f.repo.findRun(codeReviewRun.id)!.responseMessageId!
  const findingsMessage = f.repo
    .readHandoffPage(
      f.sessionId,
      codeReviewRun.agentId === 'codex' ? 'claude' : 'codex',
      -1,
      Number.MAX_SAFE_INTEGER,
    )
    .messages.find((item) => item.messageId === reviewMsgId)!
  const repair = advance(f, 'fix', [
    {
      id: findingsMessage.messageId,
      revision: findingsMessage.contentRevision,
      digest: findingsMessage.digest,
    },
  ])
  seedLegacyWrite(f, repair.id, 'repair')
  const old = f.repo.collaborationTurnAuthorization(repair.id)!
  const originalGrants = f.repo.readRunSources(repair.id)
  expect(
    originalGrants.items.flatMap((item) => item.documents.map((entry) => entry.source.id)),
  ).toContain(findings.document.id)
  f.finish(repair.id, { outcome: 'interrupted' })
  f.receive(f.input('Change acceptance to include operation cancellation while offline.'))
  const reply = f.materialize().run
  seedHistoricalPlanRevision(f, reply.id)
  f.finish(reply.id, { answer: 'Offline cancellation changes acceptance.' })
  const planner = advance(f, 'resume')
  f.finish(planner.id, { plan: 'P2 is different and covers offline cancellation.' })
  const planReview = advance(f)
  f.finish(planReview.id, { verdict: 'accepted' })
  const implementation = advance(f, 'execute')
  recordCodeChange(f, implementation.id, 'src/revised-impl.ts')
  f.finish(implementation.id, { answer: 'Revised implementation.' })
  const codeReview = advance(f, 'review_code')
  const current = f.repo.collaborationTurnAuthorization(codeReview.id)!
  expect(current.planReference?.document.sha256).not.toBe(old.planReference?.document.sha256)
  expect(current.reviewScopeRef?.sha256).not.toBe(old.reviewScopeRef?.sha256)
  for (const run of [planner, planReview, implementation, codeReview]) {
    expect(f.repo.sourceDocumentAuthorized(run.id, unselectedPlan)).toBe(false)
    expect(f.repo.sourceDocumentAuthorized(run.id, findings.document)).toBe(true)
    expect(
      f.repo
        .readRunSources(run.id)
        .items.flatMap((item) => item.documents.map((entry) => entry.source.id)),
    ).toContain(findings.document.id)
    for (const document of [old.planReference!.document, old.reviewScopeRef!]) {
      const source = f.repo
        .readRunSources(run.id)
        .items.find((item) => item.messageId === repair.userMessageId)
      expect(source?.documents.some((entry) => entry.source.id === document.id)).toBe(true)
      expect(f.repo.sourceDocumentAuthorized(run.id, document)).toBe(true)
      expect(readDocument(f, document)).not.toBe('')
    }
  }
  expect(f.repo.readRunSources(repair.id)).toEqual(originalGrants)
})

it('keeps the original write sources in a verified native planning answer', async () => {
  const f = await fixture()
  f.finish()
  f.finish(advance(f).id, { verdict: 'accepted' })
  const earlierImpl = advance(f, 'execute')
  recordCodeChange(f, earlierImpl.id, 'src/earlier-impl.ts')
  f.finish(earlierImpl.id, { answer: 'The earlier implementation completed.' })
  f.finish(advance(f, 'review_code').id, { verdict: 'changes_requested' })
  const write = advance(f, 'fix')
  seedLegacyWrite(f, write.id, 'repair')
  const original = f.repo.collaborationTurnAuthorization(write.id)!
  f.finish(write.id, { outcome: 'interrupted' })
  f.receive(f.input('Change the target to offline cancellation.'))
  const reply = f.materialize().run
  seedHistoricalPlanRevision(f, reply.id)
  f.finish(reply.id, { answer: 'Offline cancellation plan revision needed.' })
  const planner = advance(f, 'resume')
  f.finish(planner.id, {
    inputOutcome: 'needs_user',
    questions: [{ prompt: 'Which offline cases?', selection: 'single' }],
  })
  f.receive(decisionInput(f, 'Cover requests already in progress.'))
  const answer = f.materialize().run
  const auth = f.repo.collaborationTurnAuthorization(answer.id)!
  expect(auth).toMatchObject({ actor: planner.agentId, replyMode: 'plan' })
  expect(auth.planRevisionContextRef).toBeDefined()
  expect(f.repo.sourceDocumentAuthorized(answer.id, auth.planRevisionContextRef!)).toBe(true)
  const exact = f.repo
    .readRunSources(answer.id)
    .items.find((item) => item.messageId === write.userMessageId)
  expect(exact?.documents.map((item) => item.source.id)).toEqual(
    expect.arrayContaining([original.planReference!.document.id, original.reviewScopeRef!.id]),
  )
  expect(f.repo.readFrozenInputBatch(answer.id, original.inputBatchRef!.id).batch).toMatchObject(
    original.inputBatchRef!,
  )
  f.finish(answer.id, { plan: 'Handle in-progress requests when offline.' })
  expect(advance(f).collaboration?.stage).toBe('plan_review')
})

it('keeps the revision fence and input gate while the native reply effects are unknown', async () => {
  const f = await fixture()
  f.finish()
  f.finish(advance(f).id, { verdict: 'accepted' })
  const write = advance(f, 'execute')
  seedLegacyWrite(f, write.id)
  f.finish(write.id, { outcome: 'interrupted' })
  f.receive(f.input('Change the acceptance to require offline operation.'))
  const reply = f.materialize().run
  f.repo.recordNativeEffects(reply.id, 'pending')
  seedHistoricalPlanRevision(f, reply.id)
  f.finish(reply.id, { answer: 'Offline requirement changes plan.' }, false)
  f.repo.recordNativeEffects(reply.id, 'unknown')
  const current = f.repo.collaboration(f.sessionId)!
  expect(current).toMatchObject({
    automation: 'paused',
    planRevision: { requestRunId: reply.id, writeRunId: write.id },
    inputProcessing: { pending: { inputId: reply.userMessageId } },
  })
  expect(() => advance(f, 'resume')).toThrow(/reply|native recovery/i)
  expect(f.repo.collaboration(f.sessionId)?.planRevision).toEqual(current.planRevision)
})

it('rolls back a revised Implement when the original frozen write source is missing', async () => {
  const f = await fixture()
  f.finish()
  f.finish(advance(f).id, { verdict: 'accepted' })
  const original = advance(f, 'execute')
  const originalBatch = f.repo.collaborationTurnAuthorization(original.id)!.inputBatchRef!
  const source = f.repo.readFrozenInputBatch(original.id, originalBatch.id).body!
  seedLegacyWrite(f, original.id)
  f.finish(original.id, { outcome: 'interrupted' })
  f.receive(f.input('Revise the acceptance to cover offline cancellation.'))
  const reply = f.materialize().run
  seedHistoricalPlanRevision(f, reply.id)
  f.finish(reply.id, { answer: 'Acceptance revised for offline cancellation.' })
  const planner = advance(f, 'resume')
  f.finish(planner.id, { plan: 'An updated Plan for offline cancellation.' })
  f.finish(advance(f).id, { verdict: 'accepted' })
  const ready = f.repo.collaboration(f.sessionId)!
  const prepared = f.repo.prepareCollaborationAction(
    {
      sessionId: f.sessionId,
      taskId: ready.id,
      revision: ready.revision,
      clientMessageId: randomUUID(),
      action: 'execute',
    },
    DEFAULT_COLLABORATION_LIMITS,
  )
  const input = {
    sessionId: f.sessionId,
    clientMessageId: prepared.receipt.clientNonce,
    content: 'Implement the newly accepted scope.',
    commentIds: [],
    expectedCommentsRevision: f.drafts().commentsRevision,
    agentId: prepared.next!.actor,
    settingsRevision: f.db.sessionRepository.find(f.sessionId)!.settingsRevision,
    model: null,
    effort: null,
    preserveDraftComments: true,
    expectedCollaborationRevision: ready.revision,
    collaboration: prepared.next!,
    collaborationActionReceiptId: prepared.receipt.id,
  }
  f.db.drizzle
    .update(conversationBodyInputs)
    .set({ sealed: false })
    .where(eq(conversationBodyInputs.id, source.id))
    .run()
  expect(() => f.repo.beginRun(input)).toThrow(/source|document/i)
  expect(f.repo.collaboration(f.sessionId)).toEqual(ready)
  expect(
    f.repo.collaborationActionReceipt({
      sessionId: f.sessionId,
      taskId: ready.id,
      revision: ready.revision,
      clientMessageId: prepared.receipt.clientNonce,
      action: 'execute',
    }),
  ).toMatchObject({ state: 'available', boundRunId: null })
  f.db.drizzle
    .update(conversationBodyInputs)
    .set({ sealed: true })
    .where(eq(conversationBodyInputs.id, source.id))
    .run()
  const admitted = f.repo.beginRun(input)
  expect(admitted.created).toBe(true)
  expect(f.repo.collaboration(f.sessionId)?.planRevision).toBeUndefined()
  expect(f.repo.beginRun(input)).toMatchObject({ created: false, run: { id: admitted.run.id } })
})

describe('Open Mode workflow transitions and review finding regressions', () => {
  it('derives Open Mode mixed code+plan actions and clears unreviewedPlanActor only when plan_review accepts', async () => {
    const f = await fixture(':memory:', undefined, { primary: 'codex' })
    f.finish()
    f.finish(advance(f).id, { verdict: 'accepted' })
    const impl = advance(f, 'execute')
    recordCodeChange(f, impl.id, 'src/open-init.ts')
    f.finish(impl.id, { answer: 'Initial open implementation.' })

    f.receive(f.input('Update the implementation and publish a revised plan.'))
    const colab = f.materialize().run
    expect(colab.collaboration?.stage).toBe('collaborate')
    recordCodeChange(f, colab.id, 'src/open-mixed.ts')
    f.finish(colab.id, {
      plan: 'Open Mode revised plan v2.',
      answer: 'Updated both code and plan.',
    })

    const mixed = f.repo.collaboration(f.sessionId)!
    expect(mixed).toMatchObject({
      openMode: true,
      status: 'waiting',
      unreviewedCodeActor: colab.agentId,
      unreviewedPlanActor: colab.agentId,
    })
    expect(
      deriveCollaborationDecision(mixed, DEFAULT_COLLABORATION_LIMITS).availableActions,
    ).toEqual(['review_plan', 'review_code'])

    const rejectedPlanReview = advance(f, 'review_plan')
    f.finish(rejectedPlanReview.id, { verdict: 'changes_requested', answer: 'Needs adjustment.' })
    const afterReject = f.repo.collaboration(f.sessionId)!
    expect(afterReject.unreviewedPlanActor).toBe(colab.agentId)
    expect(afterReject.unreviewedCodeActor).toBe(colab.agentId)

    const acceptedPlanReview = advance(f, 'review_plan')
    f.finish(acceptedPlanReview.id, { verdict: 'accepted' })
    const afterAcceptPlan = f.repo.collaboration(f.sessionId)!
    expect(afterAcceptPlan.unreviewedPlanActor).toBeUndefined()
    expect(afterAcceptPlan.unreviewedCodeActor).toBe(colab.agentId)
    expect(
      deriveCollaborationDecision(afterAcceptPlan, DEFAULT_COLLABORATION_LIMITS).availableActions,
    ).toContain('execute')

    const codeReview = advance(f, 'review_code')
    f.finish(codeReview.id, { verdict: 'accepted' })
    const finalTask = f.repo.collaboration(f.sessionId)!
    expect(finalTask.unreviewedCodeActor).toBeUndefined()
    expect(finalTask.status).toBe('waiting')
  })

  it('leaves pendingWork undefined on interrupted Open Mode execute and supports retry -> review_code', async () => {
    const f = await fixture()
    f.finish()
    f.finish(advance(f).id, { verdict: 'accepted' })
    const execRun = advance(f, 'execute')
    f.finish(execRun.id, { outcome: 'interrupted', answer: 'Stopped midway in Open Mode.' })

    const interrupted = f.repo.collaboration(f.sessionId)!
    expect(interrupted).toMatchObject({
      openMode: true,
      status: 'failed',
      automation: 'paused',
      pauseReason: 'stopped',
    })
    expect(interrupted.pendingWork).toBeUndefined()

    const retried = advance(f, 'retry')
    recordCodeChange(f, retried.id, 'src/open-retried.ts')
    f.finish(retried.id, { answer: 'Completed retried Open Mode write.' })
    const review = advance(f, 'review_code')
    f.finish(review.id, { verdict: 'accepted' })
    expect(f.repo.collaboration(f.sessionId)?.unreviewedCodeActor).toBeUndefined()
  })

  it('clears stale pause and notice in Open Mode workflowReply and collaborate settlement', async () => {
    const f = await fixture()
    f.finish()
    f.finish(advance(f).id, { verdict: 'accepted' })
    const impl = advance(f, 'execute')
    recordCodeChange(f, impl.id, 'src/pause-reset.ts')
    f.finish(impl.id, { answer: 'Initial open write.' })

    f.repo.pauseCollaboration(f.sessionId, 'failure')
    const pausedTask = f.repo.collaboration(f.sessionId)!
    f.repo.setCollaborationState({
      ...pausedTask,
      revision: pausedTask.revision + 1,
      notice: 'Previous stale notice.',
    })
    f.receive(f.input('Continue collaborating cleanly.'))
    const nextRun = f.materialize().run
    const during = f.repo.collaboration(f.sessionId)!
    expect(during).toMatchObject({
      stage: 'collaborate',
      automation: 'active',
    })
    expect(during.pauseReason).toBeUndefined()
    expect(during.notice).toBeUndefined()

    f.finish(nextRun.id, { answer: 'Clean completion.' })
    const settled = f.repo.collaboration(f.sessionId)!
    expect(settled).toMatchObject({ status: 'waiting', automation: 'active' })
    expect(settled.pauseReason).toBeUndefined()
    expect(settled.notice).toBeUndefined()
  })

  it('preserves newerPending queued input on Open Mode needs_user review and collaborate settlement', async () => {
    const f = await fixture()
    f.finish()
    f.finish(advance(f).id, { verdict: 'accepted' })
    const impl = advance(f, 'execute')
    recordCodeChange(f, impl.id, 'src/pending-keep.ts')
    f.finish(impl.id, { answer: 'Implemented feature.' })

    const review = advance(f, 'review_code')
    const queuedDuringReview = f.receive(f.input('Newer follow-up queued during code_review.'))
    f.finish(review.id, {
      verdict: 'needs_user',
      questions: [{ prompt: 'Keep edge case check?', selection: 'single' }],
    })
    const afterNeedsUser = f.repo.collaboration(f.sessionId)!
    expect(afterNeedsUser.status).toBe('questions')
    expect(afterNeedsUser.inputProcessing?.pending).toMatchObject({
      inputId: queuedDuringReview.send.clientMessageId,
    })

    const f2 = await fixture()
    f2.finish()
    f2.finish(advance(f2).id, { verdict: 'accepted' })
    const impl2 = advance(f2, 'execute')
    recordCodeChange(f2, impl2.id, 'src/pending-keep-collab.ts')
    f2.finish(impl2.id, { answer: 'Implemented feature 2.' })
    f2.receive(f2.input('Start open collaborate turn.'))
    const c1 = f2.materialize().run
    const queuedDuringCollab = f2.receive(f2.input('Second newer input queued during collaborate.'))
    f2.finish(c1.id, { answer: 'Answered first follow-up.' })
    const afterCollab = f2.repo.collaboration(f2.sessionId)!
    expect(afterCollab.status).toBe('waiting')
    expect(afterCollab.inputProcessing?.pending).toMatchObject({
      inputId: queuedDuringCollab.send.clientMessageId,
    })
  })

  it('marks openMode and unreviewedCodeActor on late workspace changes without erasing unreviewedPlanActor', async () => {
    const f = await fixture()
    f.finish()
    f.finish(advance(f).id, { verdict: 'accepted' })
    const impl = advance(f, 'execute')
    recordCodeChange(f, impl.id, 'src/initial-undo.ts')
    f.finish(impl.id, { answer: 'Implemented cleanly.' })
    f.finish(advance(f, 'review_code').id, { verdict: 'accepted' })

    f.receive(f.input('Publish an open plan draft before a late workspace change.'))
    const colab = f.materialize().run
    f.finish(colab.id, { plan: 'Open plan draft expecting preservation.', answer: 'Drafted plan.' })
    expect(f.repo.collaboration(f.sessionId)).toMatchObject({
      openMode: true,
      unreviewedPlanActor: colab.agentId,
    })
    expect(f.repo.collaboration(f.sessionId)?.unreviewedCodeActor).toBeUndefined()

    recordCodeChange(f, colab.id, 'src/late-after-finish.ts')
    const updated = f.repo.collaboration(f.sessionId)!
    expect(updated.openMode).toBe(true)
    expect(updated.unreviewedCodeActor).toBe(colab.agentId)
    expect(updated.unreviewedPlanActor).toBe(colab.agentId)
  })

  it('reconciles completed Open Mode collaborate runs and recovers needs_user decision runId', async () => {
    const f = await fixture()
    f.finish()
    f.finish(advance(f).id, { verdict: 'accepted' })
    const impl = advance(f, 'execute')
    recordCodeChange(f, impl.id, 'src/reconcile-init.ts')
    f.finish(impl.id, { answer: 'Ready.' })

    f.receive(f.input('Run a collaborate turn with transient projection failure.'))
    const colab = f.materialize().run
    f.finish(colab.id, { answer: 'Completed open answer.' }, false)
    f.repo.finishCollaboration(colab.id, false, 'Projection glitch.')
    f.repo.recordNativeEffects(colab.id, 'settled')
    f.repo.reconcileCompletedCollaboration(colab.id)
    expect(f.repo.collaboration(f.sessionId)).toMatchObject({
      openMode: true,
      status: 'waiting',
      automation: 'active',
    })

    const review = advance(f, 'review_code')
    f.finish(
      review.id,
      {
        verdict: 'needs_user',
        questions: [{ prompt: 'Confirm approach?', selection: 'single' }],
      },
      false,
    )
    f.repo.finishCollaboration(review.id, false, 'Decision projection glitch.')
    f.repo.recordNativeEffects(review.id, 'settled')
    f.repo.reconcileCompletedCollaboration(review.id)
    const recovered = f.repo.collaboration(f.sessionId)!
    expect(recovered.status).toBe('questions')
    expect(recovered.inputProcessing?.decision?.runId).toBe(review.id)
  })

  it('gates in-task review actions behind Open Mode and rejects live plan_revision_required', async () => {
    const f = await fixture()
    f.finish()
    const planned = f.repo.collaboration(f.sessionId)!
    expect(isCollaborationOpenMode(planned)).toBe(false)
    expect(() =>
      advanceCollaboration(planned, 'review_code', DEFAULT_COLLABORATION_LIMITS),
    ).toThrow(/There are no unreviewed code changes|unavailable|not available/i)
    f.receive(f.input('Phase 1 follow-up message.'))
    const replyRun = f.materialize().run
    expect(() =>
      f.repo.recordWorkflowInputResult(replyRun.id, { outcome: 'plan_revision_required' }),
    ).toThrow(/does not own this input result/)
    f.finish(replyRun.id, { plan: 'Updated phase 1 plan.' })
    f.finish(advance(f).id, { verdict: 'accepted' })
    const impl = advance(f, 'execute')
    recordCodeChange(f, impl.id, 'src/gate-impl.ts')
    f.finish(impl.id, { answer: 'Done.' })
    const reviewed = advance(f, 'review_code')
    expect(reviewed.collaboration?.stage).toBe('code_review')
  })
})

it.each(['codex', 'claude'] as const)(
  'routes a changed requirement through the fixed plan roles and a new authorization with %s as Primary',
  async (primary) => {
    const f = await fixture(':memory:', undefined, { primary })
    f.finish()
    f.finish(advance(f).id, { verdict: 'accepted' })
    const original = advance(f, 'execute')
    const originalAuth = f.repo.collaborationTurnAuthorization(original.id)!
    seedLegacyWrite(f, original.id)
    f.finish(original.id, { outcome: 'interrupted', answer: 'Partial implementation remains.' })
    const interrupted = f.repo.collaboration(f.sessionId)!
    const originalContinuation = f.repo.prepareCollaborationAction(
      {
        sessionId: f.sessionId,
        taskId: interrupted.id,
        revision: interrupted.revision,
        clientMessageId: randomUUID(),
        action: 'retry',
      },
      DEFAULT_COLLABORATION_LIMITS,
    )

    f.receive(f.input('Change the acceptance criterion to durable cancellation.'))
    const request = f.materialize().run
    seedHistoricalPlanRevision(f, request.id)
    f.finish(request.id, { answer: 'Durable cancellation requires a plan revision.' })
    const pending = f.repo.collaboration(f.sessionId)!
    expect(pending).toMatchObject({
      automation: 'paused',
      pendingWork: { runId: original.id },
      planRevision: { requestRunId: request.id, writeRunId: original.id },
    })
    expect(() =>
      f.repo.beginRun({
        sessionId: f.sessionId,
        clientMessageId: originalContinuation.receipt.clientNonce,
        content: 'Stale retry before changed requirements.',
        commentIds: [],
        expectedCommentsRevision: f.drafts().commentsRevision,
        agentId: original.agentId,
        settingsRevision: f.db.sessionRepository.find(f.sessionId)!.settingsRevision,
        model: null,
        effort: null,
        preserveDraftComments: true,
        expectedCollaborationRevision: interrupted.revision,
        collaboration: originalContinuation.next!,
        collaborationActionReceiptId: originalContinuation.receipt.id,
      }),
    ).toThrow(/changed|current|handoff/i)
    const planner = advance(f, 'resume')
    expect(planner).toMatchObject({ agentId: primary, collaboration: { stage: 'plan' } })
    expect(
      f.repo.readFrozenInputBatch(planner.id, originalAuth.inputBatchRef!.id).batch,
    ).toMatchObject(originalAuth.inputBatchRef!)
    if (primary === 'claude') {
      const { document } = pending.planReference!
      f.repo.recordWorkflowPlanRetained(planner.id, {
        nativeId: 'unchanged-current-plan',
        confirmation: 'native_root_settled_v1',
        sha256: document.sha256,
        bytes: document.bytes,
        chars: document.chars,
      })
      f.finish(planner.id, { answer: 'The current Plan covers the revised requirement.' })
    } else f.finish(planner.id, { plan: 'Scope and acceptance.' })
    const review = advance(f)
    expect(review).toMatchObject({
      agentId: primary === 'codex' ? 'claude' : 'codex',
      collaboration: { stage: 'plan_review' },
    })
    f.finish(review.id, { verdict: 'accepted' })
    const ready = f.repo.collaboration(f.sessionId)!
    expect(ready.status).toBe('ready')
    expect(ready.pendingWork).toEqual(pending.pendingWork)
    expect(ready.planVersion).toBe(pending.planVersion)
    const revised = advance(f, 'execute')
    const authorization = f.repo.collaborationTurnAuthorization(revised.id)!
    expect(authorization.userAuthority?.purpose).toBe('action')
    expect(authorization.userAuthority?.rootReceiptId).not.toBe(
      originalAuth.userAuthority?.rootReceiptId,
    )
    expect(f.repo.collaboration(f.sessionId)?.planRevision).toBeUndefined()
    expect(f.repo.collaborationTurnAuthorization(original.id)).toEqual(originalAuth)
    expect(
      f.repo.readFrozenInputBatch(revised.id, originalAuth.inputBatchRef!.id).batch,
    ).toMatchObject(originalAuth.inputBatchRef!)
  },
)

it.each(['codex', 'claude'] as const)(
  'resumes interrupted plan implementation after processed replies with %s as Primary',
  async (primary) => {
    const f = await fixture(':memory:', undefined, { primary })
    const implementer = primary
    f.finish()
    const review = advance(f)
    f.finish(review.id, { verdict: 'accepted' })
    const write = advance(f, 'execute')
    const original = f.repo.collaborationTurnAuthorization(write.id)!
    seedLegacyWrite(f, write.id)
    f.finish(write.id, { outcome: 'interrupted' })
    const interrupted = f.repo.collaboration(f.sessionId)!
    for (let index = 0; index < 2; index++) {
      f.receive(f.input('Continue the same accepted implementation; keep its scope unchanged.'))
      const reply = f.materialize()
      expect(reply.run.agentId).toBe(implementer)
      expect(reply.run.collaboration?.stage).toBe('reply')
      f.finish(reply.run.id, { inputOutcome: 'processed' })
      expect(f.repo.collaboration(f.sessionId)).toMatchObject({
        automation: 'paused',
        pendingWork: interrupted.pendingWork,
        planReference: interrupted.planReference,
      })
    }
    const current = f.repo.collaboration(f.sessionId)!
    const prepared = f.repo.prepareCollaborationAction(
      {
        sessionId: f.sessionId,
        taskId: current.id,
        revision: current.revision,
        clientMessageId: randomUUID(),
        action: 'retry',
      },
      DEFAULT_COLLABORATION_LIMITS,
    )
    expect(prepared.next).toMatchObject({ stage: 'implement', actor: implementer })
    if (!prepared.next || !prepared.task) throw Error('Missing continuation')
    const admission = {
      sessionId: f.sessionId,
      clientMessageId: prepared.receipt.clientNonce,
      content: 'Continue the original implementation.',
      commentIds: [],
      expectedCommentsRevision: f.drafts().commentsRevision,
      agentId: prepared.next.actor,
      settingsRevision: f.db.sessionRepository.find(f.sessionId)!.settingsRevision,
      model: null,
      effort: null,
      preserveDraftComments: true,
      expectedCollaborationRevision: prepared.task.revision,
      collaboration: prepared.next,
      collaborationActionReceiptId: prepared.receipt.id,
    }
    const continued = f.repo.beginRun(admission)
    expect(f.repo.collaborationTurnAuthorization(continued.run.id)).toMatchObject({
      stage: 'implement',
      actor: implementer,
      inputSequence: current.inputSequence,
      planReference: original.planReference,
      userAuthority: {
        purpose: 'write_continuation',
        rootReceiptId: original.userAuthority!.rootReceiptId,
      },
    })
    expect(f.repo.beginRun(admission)).toMatchObject({ created: false })
    expect(f.repo.collaboration(f.sessionId)?.repairAttempts).toBe(0)
    expect(f.repo.collaborationTurnAuthorization(write.id)).toEqual(original)
    recordCodeChange(f, continued.run.id, 'src/continued-impl.ts')
    f.finish(continued.run.id, { answer: 'Original implementation completed.' })
    expect(advance(f, 'review_code').collaboration).toMatchObject({ stage: 'code_review' })
  },
)

it.each(['codex', 'claude'] as const)(
  'continues the exact original %s write after processed input, restart and Primary changes',
  async (primary) => {
    const directory = await mkdtemp(join(tmpdir(), 'pact-role-continuation-'))
    directories.push(directory)
    const filePath = join(directory, 'pact.sqlite')
    const f = await fixture(filePath, undefined, { primary })
    const secondary = primary === 'codex' ? 'claude' : 'codex'
    const implementer = primary
    f.finish()
    const review = advance(f)
    f.finish(review.id, { verdict: 'accepted' })
    const write = advance(f, 'execute')
    const originalAuth = f.repo.collaborationTurnAuthorization(write.id)!
    const rootReceipt = f.db.drizzle
      .select()
      .from(collaborationActionReceipts)
      .where(eq(collaborationActionReceipts.id, originalAuth.userAuthority!.rootReceiptId))
      .get()!
    seedLegacyWrite(f, write.id)
    f.finish(write.id, {
      outcome: 'interrupted',
      answer: 'Unfinished authorized work; source retained.',
    })
    const interrupted = f.repo.collaboration(f.sessionId)!
    expect(interrupted.pendingWork).toMatchObject({ stage: 'implement', runId: write.id })
    f.receive(f.input('Report where the original implementation stopped; preserve its scope.'))
    const reply = f.materialize()
    expect(reply.run.agentId).toBe(implementer)
    f.finish(reply.run.id, { inputOutcome: 'processed' })
    const frozenTurn = f.db.drizzle
      .select()
      .from(workflowTurns)
      .where(eq(workflowTurns.runId, write.id))
      .get()!
    const currentSettings = f.db.sessionRepository.find(f.sessionId)!.settings
    // Replacing the Lead Agent during an unfinished collaboration task is blocked; editing Lead model/effort is allowed.
    expect(() =>
      f.db.sessionRepository.saveSettings(f.sessionId, {
        lead: { agentId: secondary, model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole(currentSettings.lead.agentId)],
      }),
    ).toThrow(/Finish or end the current collaboration task/i)
    f.db.sessionRepository.saveSettings(f.sessionId, {
      lead: { agentId: currentSettings.lead.agentId, model: 'updated-model', effort: 'high' },
      roles: currentSettings.roles,
    })
    f.db.close()
    databases.splice(databases.indexOf(f.db), 1)
    const db = await PactDatabase.open({
      filePath,
      migrationsFolder: resolve(import.meta.dirname, '../drizzle'),
    })
    databases.push(db)
    const repo = db.conversationRepository
    repo.recoverCollaborationTasks()
    const current = repo.collaboration(f.sessionId)!
    expect(current.pendingWork).toEqual(interrupted.pendingWork)
    const prepared = repo.prepareCollaborationAction(
      {
        sessionId: f.sessionId,
        taskId: current.id,
        revision: current.revision,
        clientMessageId: randomUUID(),
        action: 'retry',
      },
      DEFAULT_COLLABORATION_LIMITS,
    )
    if (!prepared.next || !prepared.task) throw new Error('Missing concrete continuation')
    expect(prepared.next.actor).toBe(implementer)
    const basis = collaborationActionBasisSchema.parse(JSON.parse(prepared.receipt.basisJson))
    expect(basis.actor).toBe(implementer)
    const admission = {
      sessionId: f.sessionId,
      clientMessageId: prepared.receipt.clientNonce,
      content: 'Continue only the original unfinished scope.',
      commentIds: [],
      expectedCommentsRevision: 0,
      agentId: prepared.next.actor,
      settingsRevision: db.sessionRepository.find(f.sessionId)!.settingsRevision,
      model: null,
      effort: null,
      preserveDraftComments: true,
      expectedCollaborationRevision: prepared.task.revision,
      collaboration: prepared.next,
      collaborationActionReceiptId: prepared.receipt.id,
    }
    const continued = repo.beginRun(admission)
    const auth = repo.collaborationTurnAuthorization(continued.run.id)!
    expect(continued.run.agentId).toBe(implementer)
    expect(auth.userAuthority).toMatchObject({
      rootReceiptId: originalAuth.userAuthority!.rootReceiptId,
      purpose: 'write_continuation',
    })
    expect(repo.collaboration(f.sessionId)?.repairAttempts).toBe(interrupted.repairAttempts)
    expect(
      db.drizzle.select().from(workflowTurns).where(eq(workflowTurns.runId, write.id)).get(),
    ).toEqual(frozenTurn)
    const savedRoot = db.drizzle
      .select()
      .from(collaborationActionReceipts)
      .where(eq(collaborationActionReceipts.id, rootReceipt.id))
      .get()!
    expect({
      actor: savedRoot.actor,
      rootReceiptId: savedRoot.rootReceiptId,
      basisJson: savedRoot.basisJson,
    }).toEqual({
      actor: rootReceipt.actor,
      rootReceiptId: rootReceipt.rootReceiptId,
      basisJson: rootReceipt.basisJson,
    })
    const batch = repo.readFrozenInputBatch(continued.run.id, originalAuth.inputBatchRef!.id)
    expect(batch.batch).toMatchObject(originalAuth.inputBatchRef!)
    expect(repo.sourceDocumentAuthorized(continued.run.id, batch.body!)).toBe(true)
    expect(repo.beginRun(admission)).toMatchObject({
      created: false,
      run: { id: continued.run.id },
    })
  },
)

it('settles the original plan after a completed root was applied as a projection failure', async () => {
  const f = await fixture(undefined, undefined, { primary: 'claude', inputSequence: 1 })
  const runId = f.first.run.id
  f.repo.recordNativeEffects(runId, 'pending')
  f.finish(runId, { answer: 'The plan is saved.' }, false)
  f.repo.finishCollaboration(runId, false, 'Native plan observations conflict.')
  expect(f.repo.collaboration(f.sessionId)).toMatchObject({
    handledInputSequence: 0,
    automation: 'paused',
  })
  expect(
    f.db.drizzle.select().from(workflowTurns).where(eq(workflowTurns.runId, runId)).get()?.applied,
  ).toBe(true)
  f.repo.recordWorkflowPlan(runId, { nativeId: 'saved-plan', text: 'Verified original plan.' })
  f.repo.reconcileCompletedCollaboration(runId)
  expect(f.repo.collaboration(f.sessionId)?.planVersion).toBe(0)
  f.repo.recordNativeEffects(runId, 'settled')
  f.repo.reconcileCompletedCollaboration(runId)
  const settled = f.repo.collaboration(f.sessionId)!
  expect(settled).toMatchObject({
    handledInputSequence: 1,
    planVersion: 1,
    automation: 'paused',
    nextStage: 'plan_review',
  })
  expect(f.repo.read(f.sessionId).runs).toHaveLength(1)
  f.repo.reconcileCompletedCollaboration(runId)
  expect(f.repo.collaboration(f.sessionId)).toEqual(settled)
})

describe('Round-4 High #9: open-mode recordWorkflowPlanUnavailable durability and settlement', () => {
  it('records workflow.plan_unavailable idempotently on open-mode collaborate turns and fails/pauses without losing prior plan or code changes even when newer input is queued', async () => {
    const f = await fixture()
    f.finish()
    f.finish(advance(f).id, { verdict: 'accepted' })
    const initialImpl = advance(f, 'execute')
    recordCodeChange(f, initialImpl.id, 'src/open-initial.ts')
    f.finish(initialImpl.id, { answer: 'Initial open implementation.' })
    const priorTask = f.repo.collaboration(f.sessionId)!
    expect(priorTask.openMode).toBe(true)
    const priorPlanReference = priorTask.planReference!
    expect(priorPlanReference).toBeDefined()

    f.receive(f.input('Update the implementation and publish a revised plan.'))
    const colab = f.materialize().run
    expect(colab.collaboration?.stage).toBe('collaborate')
    recordCodeChange(f, colab.id, 'src/open-colab-change.ts')

    // Queue a newer user input to ensure supersededInput does not mask plan capture failure.
    f.receive(f.input('Follow-up question while collaborate turn is running.'))

    // Idempotent calls before settlement record a single workflow.plan_unavailable fact.
    f.repo.recordWorkflowPlanUnavailable(colab.id)
    f.repo.recordWorkflowPlanUnavailable(colab.id)
    const unavailableEvents = f.db.drizzle
      .select()
      .from(agentEventJournal)
      .where(
        and(
          eq(agentEventJournal.runId, colab.id),
          eq(agentEventJournal.eventType, 'workflow.plan_unavailable'),
        ),
      )
      .all()
    expect(unavailableEvents).toHaveLength(1)
    expect(f.repo.workflowPlanCaptureFailed(colab.id)).toBe(true)

    f.finish(colab.id, { answer: 'Updated code, but revised plan could not be finalized.' })
    const settled = f.repo.collaboration(f.sessionId)!
    expect(settled).toMatchObject({
      openMode: true,
      status: 'failed',
      automation: 'paused',
      pauseReason: 'failure',
      notice:
        'The latest plan has not been synced to Pact. Restore its saved native source before continuing.',
      planReference: priorPlanReference,
      codeRunId: colab.id,
      lastCodeActor: colab.agentId,
      unreviewedCodeActor: colab.agentId,
    })
  })

  it('persists plan capture failure on open-mode work (implement) turns both before and after turn apply', async () => {
    // Subcase A: recordWorkflowPlanUnavailable called before settlement on open-mode implement turn.
    {
      const f = await fixture()
      f.finish()
      f.finish(advance(f).id, { verdict: 'accepted' })
      const priorPlanReference = f.repo.collaboration(f.sessionId)!.planReference!
      const impl = advance(f, 'execute')
      expect(impl.collaboration?.stage).toBe('implement')
      recordCodeChange(f, impl.id, 'src/open-impl-unavail.ts')
      f.repo.recordWorkflowPlanUnavailable(impl.id)
      expect(f.repo.workflowPlanCaptureFailed(impl.id)).toBe(true)
      f.finish(impl.id, { answer: 'Implemented changes, plan capture failed.' })
      expect(f.repo.collaboration(f.sessionId)).toMatchObject({
        openMode: true,
        status: 'failed',
        automation: 'paused',
        pauseReason: 'failure',
        notice:
          'The latest plan has not been synced to Pact. Restore its saved native source before continuing.',
        planReference: priorPlanReference,
        codeRunId: impl.id,
        lastCodeActor: impl.agentId,
      })
    }

    // Subcase B: late recordWorkflowPlanUnavailable after an open-mode work turn was already applied.
    {
      const f = await fixture()
      f.finish()
      f.finish(advance(f).id, { verdict: 'accepted' })
      const priorPlanReference = f.repo.collaboration(f.sessionId)!.planReference!
      const impl = advance(f, 'execute')
      recordCodeChange(f, impl.id, 'src/open-impl-late.ts')
      f.finish(impl.id, { answer: 'Implemented changes.' })
      expect(f.repo.collaboration(f.sessionId)?.status).toBe('waiting')

      f.repo.recordWorkflowPlanUnavailable(impl.id)
      const afterLate = f.repo.collaboration(f.sessionId)!
      expect(afterLate).toMatchObject({
        openMode: true,
        status: 'failed',
        automation: 'paused',
        pauseReason: 'failure',
        notice:
          'The latest plan has not been synced to Pact. Restore its saved native source before continuing.',
        planReference: priorPlanReference,
        codeRunId: impl.id,
      })
      // Repeating late call is idempotent.
      f.repo.recordWorkflowPlanUnavailable(impl.id)
      expect(f.repo.collaboration(f.sessionId)).toEqual(afterLate)
    }
  })
})

async function openDiskFixture(roles?: Parameters<typeof fixture>[2]) {
  const dir = await mkdtemp(join(tmpdir(), 'pact-open-plan-'))
  directories.push(dir)
  const filePath = join(dir, 'pact.sqlite')
  const f = await fixture(filePath, undefined, roles)
  return { ...f, filePath }
}

async function reopenDiskFixture(filePath: string) {
  const db = await PactDatabase.open({
    filePath,
    migrationsFolder: resolve(import.meta.dirname, '../drizzle'),
  })
  databases.push(db)
  return db
}

function recordUnansweredNativeForm(
  f: Awaited<ReturnType<typeof fixture>>,
  runId: string,
  permissionId = randomUUID(),
) {
  const createdAt = new Date().toISOString()
  appendAgentEvent(f.db.drizzle, {
    sessionId: f.sessionId,
    runId,
    eventType: 'native.permission_requested',
    payload: JSON.stringify({
      requests: [
        {
          id: permissionId,
          kind: 'questions',
          title: 'Confirm deployment option',
          detail: 'Select one option before applying.',
          createdAt,
        },
      ],
    }),
    createdAt,
  })
}

const openPlanFailureMatrix = [false, true].flatMap((hasDecision) =>
  [false, true].flatMap((hasCodeChanges) =>
    [false, true].flatMap((unknownEffectsReported) =>
      (['pre_apply', 'post_apply'] as const).map((timing) => ({
        hasDecision,
        hasCodeChanges,
        unknownEffectsReported,
        timing,
      })),
    ),
  ),
)

describe('Open-mode plan publish intent, recovery, failure matrix, legacy repair, and query plans (on-disk SQLite)', () => {
  it.each(openPlanFailureMatrix)(
    'persists matrix case decision=$hasDecision code=$hasCodeChanges unknownEffects=$unknownEffectsReported timing=$timing across SQLite reopen',
    async ({ hasDecision, hasCodeChanges, unknownEffectsReported, timing }) => {
      const f = await openDiskFixture({ primary: 'codex' })
      f.finish()
      f.finish(advance(f).id, { verdict: 'accepted' })
      const initialImpl = advance(f, 'execute')
      expect(initialImpl.agentId).toBe('codex')
      f.finish(initialImpl.id, { answer: 'Initial open implementation.' })
      const priorPlanReference = f.repo.collaboration(f.sessionId)!.planReference!

      f.receive(f.input('Iterate in open collaborate mode.'))
      const colab = f.materialize().run
      expect(colab.collaboration?.stage).toBe('collaborate')
      expect(colab.agentId).toBe('codex')

      if (hasCodeChanges) recordCodeChange(f, colab.id, 'src/matrix.ts')
      if (hasDecision) recordUnansweredNativeForm(f, colab.id)
      if (unknownEffectsReported) f.repo.recordNativeEffects(colab.id, 'unknown', 'queue_full')

      if (timing === 'pre_apply') {
        f.repo.recordWorkflowPlanUnavailable(colab.id)
        // Duplicate pre-apply delivery is idempotent.
        f.repo.recordWorkflowPlanUnavailable(colab.id)
      }

      f.finish(colab.id, { answer: 'Collaborate turn answer.' }, !unknownEffectsReported)
      expect(f.repo.workflowPlanCaptureFailed(colab.id)).toBe(timing === 'pre_apply')

      let revisionAfterFirstLate: number | undefined
      if (unknownEffectsReported) {
        if (timing === 'post_apply') {
          f.repo.recordWorkflowPlanUnavailable(colab.id)
          f.repo.recordWorkflowPlanUnavailable(colab.id)
        }
        // Once effects later settle, reconciliation applies the turn with all facts intact.
        f.repo.recordNativeEffects(colab.id, 'settled')
        f.repo.reconcileCompletedCollaboration(colab.id)
      } else if (timing === 'post_apply') {
        f.repo.recordWorkflowPlanUnavailable(colab.id)
        revisionAfterFirstLate = f.repo.collaboration(f.sessionId)!.revision
        // Duplicate post-apply delivery must NOT bump revision or duplicate journal facts.
        f.repo.recordWorkflowPlanUnavailable(colab.id)
      }
      expect(f.repo.workflowPlanCaptureFailed(colab.id)).toBe(true)

      const expectedStatus = hasDecision ? 'questions' : 'failed'
      const expectedSnapshot = {
        openMode: true,
        status: expectedStatus,
        automation: 'paused',
        pauseReason: 'failure',
        notice: COLLABORATION_PLAN_SYNC_FAILURE_NOTICE,
        planVersion: priorPlanReference.version,
        planReference: priorPlanReference,
        ...(hasCodeChanges
          ? {
              codeRunId: colab.id,
              lastCodeActor: 'codex',
              unreviewedCodeActor: 'codex',
            }
          : {}),
      }

      const activeBeforeReopen = f.repo.collaboration(f.sessionId)!
      expect(activeBeforeReopen).toMatchObject(expectedSnapshot)
      expect(activeBeforeReopen.revision).toBe(
        revisionAfterFirstLate ?? activeBeforeReopen.revision,
      )
      expect(activeBeforeReopen.inputProcessing?.decision?.runId).toBe(
        hasDecision ? colab.id : undefined,
      )

      // Journal contains exactly one workflow.plan_unavailable fact for this run.
      const journalRows = f.db.drizzle
        .select()
        .from(agentEventJournal)
        .where(
          and(
            eq(agentEventJournal.runId, colab.id),
            eq(agentEventJournal.eventType, 'workflow.plan_unavailable'),
          ),
        )
        .all()
      expect(journalRows).toHaveLength(1)

      // workflowTurns.stateJson matches the failed/questions projection in the same transaction.
      const turnRow = f.db.drizzle
        .select()
        .from(workflowTurns)
        .where(eq(workflowTurns.runId, colab.id))
        .get()!
      expect(turnRow.applied).toBe(true)
      expect(JSON.parse(turnRow.stateJson)).toMatchObject({
        status: expectedStatus,
        automation: 'paused',
        pauseReason: 'failure',
        notice: COLLABORATION_PLAN_SYNC_FAILURE_NOTICE,
      })

      // Recovery state decouples recoveryRequired from canRecoverNow when decision is unanswered.
      const recoveryState = f.repo.workflowPlanRecoveryState(colab.id)
      expect(recoveryState).toEqual({
        recoveryRequired: true,
        canRecoverNow: !hasDecision,
        actor: 'codex',
        kind: 'plan',
        retainedVersion: priorPlanReference.version,
      })
      expect(f.repo.needsWorkflowPlanRecovery(colab.id)).toBe(!hasDecision)

      // Close and reopen on-disk SQLite to prove durable persistence.
      f.db.close()
      const reopened = await reopenDiskFixture(f.filePath)
      const persisted = reopened.conversationRepository.collaboration(f.sessionId)!
      expect(persisted).toEqual(activeBeforeReopen)
      expect(reopened.conversationRepository.workflowPlanRecoveryState(colab.id)).toEqual(
        recoveryState,
      )
      expect(reopened.conversationRepository.needsWorkflowPlanRecovery(colab.id)).toBe(!hasDecision)
    },
  )

  it('persists open-mode publish_intent without advancing planVersion, survives reopen, and clears failure state upon recovery', async () => {
    const f = await openDiskFixture({ primary: 'codex' })
    f.finish()
    f.finish(advance(f).id, { verdict: 'accepted' })
    const initialImpl = advance(f, 'execute')
    expect(initialImpl.agentId).toBe('codex')
    f.finish(initialImpl.id, { answer: 'Initial open implementation.' })
    const priorPlan = f.repo.collaboration(f.sessionId)!.planReference!

    f.receive(f.input('Refactor module and publish updated plan.'))
    const colab = f.materialize().run
    expect(colab.agentId).toBe('codex')
    recordCodeChange(f, colab.id, 'src/open-intent.ts')

    const candidateMarkdown = '# Updated Open Plan\n\n- Step 1: Isolate storage\n- Step 2: Verify'
    const firstIntent = f.repo.recordOpenPlanFinalIntent(colab.id, {
      executionId: 'exec-open-42',
      callKey: 'publish-call-1',
      progressToken: 'prog-tok-1',
      candidateMarkdown,
    })
    expect(firstIntent).toBeDefined()
    expect(firstIntent!.actor).toBe('codex')
    expect(firstIntent!.document.bytes).toBe(Buffer.byteLength(candidateMarkdown))
    // Intent MUST NOT advance planVersion or planReference.
    expect(f.repo.collaboration(f.sessionId)?.planVersion).toBe(priorPlan.version)
    expect(f.repo.collaboration(f.sessionId)?.planReference).toEqual(priorPlan)

    // Idempotent per (runId, callKey).
    const duplicateIntent = f.repo.recordOpenPlanFinalIntent(colab.id, {
      executionId: 'exec-open-42',
      callKey: 'publish-call-1',
      progressToken: 'prog-tok-1',
      candidateMarkdown,
    })
    expect(duplicateIntent).toEqual(firstIntent)
    expect(f.repo.workflowOpenPlanPublishIntents(colab.id)).toHaveLength(1)

    // Conflicting body for same callKey is rejected.
    expect(() =>
      f.repo.recordOpenPlanFinalIntent(colab.id, {
        executionId: 'exec-open-42',
        callKey: 'publish-call-1',
        progressToken: 'prog-tok-1',
        candidateMarkdown: '# Different conflicting plan',
      }),
    ).toThrow(/Conflicting open-mode plan publish intent/)

    // Simulate crash/failure before ACP tool_call completion confirms the plan.
    f.repo.recordWorkflowPlanUnavailable(colab.id)
    f.finish(colab.id, { answer: 'Code updated; plan finalization interrupted.' })
    expect(f.repo.collaboration(f.sessionId)).toMatchObject({
      status: 'failed',
      automation: 'paused',
      pauseReason: 'failure',
      notice: COLLABORATION_PLAN_SYNC_FAILURE_NOTICE,
      planVersion: 1,
      planReference: priorPlan,
      codeRunId: colab.id,
      lastCodeActor: 'codex',
      unreviewedCodeActor: 'codex',
    })
    expect(f.repo.needsWorkflowPlanRecovery(colab.id)).toBe(true)

    // Cold restart: close and reopen SQLite from disk.
    f.db.close()
    const reopened = await reopenDiskFixture(f.filePath)
    const repo2 = reopened.conversationRepository
    const intents = repo2.workflowOpenPlanPublishIntents(colab.id)
    expect(intents).toEqual([firstIntent])
    const recoveredBody = repo2.readOpenPlanPublishIntentText(colab.id, intents[0]!.callKey)!
    expect(recoveredBody).toBe(candidateMarkdown)
    expect(repo2.needsWorkflowPlanRecovery(colab.id)).toBe(true)

    // Cold recovery promotes the verified candidate and reconciles the applied turn.
    repo2.recordWorkflowPlan(colab.id, {
      nativeId: `intent:${intents[0]!.callKey}`,
      text: recoveredBody,
    })
    const patch = repo2.reconcileCompletedCollaboration(colab.id)
    expect(patch).toBeDefined()

    const recoveredTask = repo2.collaboration(f.sessionId)!
    expect(recoveredTask).toMatchObject({
      openMode: true,
      status: 'waiting',
      automation: 'active',
      planVersion: 2,
      planAuthor: 'codex',
      unreviewedPlanActor: 'codex',
      unreviewedCodeActor: 'codex',
      codeRunId: colab.id,
      lastCodeActor: 'codex',
    })
    expect(recoveredTask.pauseReason).toBeUndefined()
    expect(recoveredTask.notice).toBeUndefined()
    expect(recoveredTask.nextStage).toBeUndefined()
    expect(repo2.workflowPlanSettled(colab.id)).toBe(true)
    expect(repo2.needsWorkflowPlanRecovery(colab.id)).toBe(false)
    expect(repo2.workflowPlanRecoveryState(colab.id)).toBeUndefined()
    expect(collaborationAvailableActions(recoveredTask)).toEqual(['review_plan', 'review_code'])

    // Historical turn snapshot was also updated in the same transaction.
    const historicalRecovered = repo2.collaboration(f.sessionId, colab.id)!
    expect(historicalRecovered).toMatchObject({
      status: 'waiting',
      automation: 'active',
      planVersion: 2,
      unreviewedPlanActor: 'codex',
    })
    expect(historicalRecovered.pauseReason).toBeUndefined()
    expect(historicalRecovered.notice).toBeUndefined()
  })

  it('rejects superseded Run mutations while updating historical Run snapshot and repairs legacy Journal-failed/Turn-waiting rows on bounded read and reconcile', async () => {
    const f = await openDiskFixture({ primary: 'codex' })
    f.finish()
    f.finish(advance(f).id, { verdict: 'accepted' })
    const impl1 = advance(f, 'execute')
    f.finish(impl1.id, { answer: 'First open implementation.' })

    // Start a second open turn so impl1 is superseded as the active Run.
    f.receive(f.input('Follow-up open request.'))
    const colab2 = f.materialize().run
    f.finish(colab2.id, { answer: 'Second open turn finished.' })
    const activeAfterColab2 = f.repo.collaboration(f.sessionId)!
    expect(activeAfterColab2.runId).toBe(colab2.id)
    expect(activeAfterColab2.status).toBe('waiting')

    // Late plan unavailable on superseded impl1 MUST NOT mutate colab2's active task,
    // but MUST update impl1's own historical workflowTurns.stateJson.
    f.repo.recordWorkflowPlanUnavailable(impl1.id)
    expect(f.repo.collaboration(f.sessionId)).toEqual(activeAfterColab2)
    expect(f.repo.collaboration(f.sessionId, impl1.id)).toMatchObject({
      status: 'failed',
      automation: 'paused',
      pauseReason: 'failure',
      notice: COLLABORATION_PLAN_SYNC_FAILURE_NOTICE,
    })

    // Attempting to recover superseded impl1 MUST NOT mutate colab2's active task.
    f.repo.recordWorkflowPlan(impl1.id, { nativeId: 'late-superseded-plan', text: '# Stale' })
    f.repo.reconcileCompletedCollaboration(impl1.id)
    expect(f.repo.collaboration(f.sessionId)).toEqual(activeAfterColab2)
    expect(f.repo.workflowPlanSettled(impl1.id)).toBe(false)

    // Legacy read-repair & reconcile: simulate an older DB where colab2 has Journal
    // workflow.plan_unavailable while workflowTurns.stateJson and active task stayed 'waiting'.
    appendAgentEvent(f.db.drizzle, {
      sessionId: f.sessionId,
      runId: colab2.id,
      eventType: 'workflow.plan_unavailable',
      payload: JSON.stringify({ reason: 'Legacy unavailable plan.' }),
      createdAt: new Date().toISOString(),
    })
    const activeBeforeReconcile = f.repo.collaboration(f.sessionId)!
    expect(activeBeforeReconcile.status).toBe('waiting')
    // Calling reconcileCompletedCollaboration repairs both active task and workflowTurns.stateJson.
    const repairedPatch = f.repo.reconcileCompletedCollaboration(colab2.id)
    expect(repairedPatch).toBeDefined()
    expect(f.repo.collaboration(f.sessionId)).toMatchObject({
      runId: colab2.id,
      status: 'failed',
      automation: 'paused',
      pauseReason: 'failure',
      notice: COLLABORATION_PLAN_SYNC_FAILURE_NOTICE,
    })

    // Also verify bounded read projection on a legacy historical Turn row whose stateJson is still 'waiting'.
    f.receive(f.input('Third open turn.'))
    const colab3 = f.materialize().run
    f.finish(colab3.id, { answer: 'Third turn done.' })
    const waitingState = JSON.stringify({
      ...JSON.parse(
        f.db.drizzle
          .select({ state: workflowTurns.stateJson })
          .from(workflowTurns)
          .where(eq(workflowTurns.runId, colab2.id))
          .get()!.state,
      ),
      status: 'waiting',
      automation: 'active',
      pauseReason: undefined,
      notice: undefined,
    })
    f.db.drizzle
      .update(workflowTurns)
      .set({ stateJson: waitingState })
      .where(eq(workflowTurns.runId, colab2.id))
      .run()
    expect(f.repo.collaboration(f.sessionId, colab2.id)).toMatchObject({
      status: 'failed',
      automation: 'paused',
      pauseReason: 'failure',
      notice: COLLABORATION_PLAN_SYNC_FAILURE_NOTICE,
    })
  })

  it('uses indexed EXPLAIN QUERY PLAN for workflow.plan_publish_intent and workflow.plan_unavailable lookups', async () => {
    const f = await openDiskFixture({ primary: 'codex' })
    const intentPlan = f.db.drizzle.all<{ detail: string }>(
      sql`EXPLAIN QUERY PLAN
          SELECT payload FROM agent_event_journal
          WHERE run_id = ${f.first.run.id} AND event_type = 'workflow.plan_publish_intent'
          ORDER BY sequence ASC
          LIMIT 32`,
    )
    expect(
      intentPlan.some((row) =>
        /USING (?:COVERING )?INDEX agent_event_journal_run_type_sequence/u.test(row.detail),
      ),
    ).toBe(true)
    expect(intentPlan.some((row) => row.detail.includes('SCAN agent_event_journal'))).toBe(false)

    const unavailablePlan = f.db.drizzle.all<{ detail: string }>(
      sql`EXPLAIN QUERY PLAN
          SELECT event_type FROM agent_event_journal
          WHERE run_id = ${f.first.run.id}
            AND event_type IN ('workflow.plan_observed', 'workflow.plan_unavailable', 'workflow.plan_retained')
          ORDER BY sequence DESC
          LIMIT 1`,
    )
    expect(
      unavailablePlan.some((row) =>
        /USING (?:COVERING )?INDEX agent_event_journal_run_type_sequence/u.test(row.detail),
      ),
    ).toBe(true)
    expect(unavailablePlan.some((row) => row.detail.includes('SCAN agent_event_journal'))).toBe(
      false,
    )
  })

  it('preserves explicit user pause across late Plan-unavailable and Open Mode Plan recovery, and persists nativePlanId separately from callKey', async () => {
    const f = await openDiskFixture({ primary: 'codex' })
    f.finish(f.first.run.id, { plan: '# Initial Plan\nStep 1' })
    f.finish(advance(f).id, { verdict: 'accepted' })
    const impl = advance(f, 'execute')
    f.finish(impl.id, { answer: 'Implemented.' })

    // Open Mode collaborate turn where intent records canonical nativePlanId separately from callKey.
    f.receive(f.input('Update plan and keep collaborating.'))
    const openRun = f.materialize().run
    const recorded = f.repo.recordOpenPlanFinalIntent(openRun.id, {
      executionId: 'exec-open-pause',
      callKey: 'call:tc-open-pause',
      progressToken: 'traj-pause:9',
      nativePlanId: 'native-sess-pause:tc-open-pause',
      candidateMarkdown: '# Updated Open Plan\nPreserves user pause.',
    })
    expect(recorded).toMatchObject({
      callKey: 'call:tc-open-pause',
      progressToken: 'traj-pause:9',
      nativePlanId: 'native-sess-pause:tc-open-pause',
    })
    expect(f.repo.workflowOpenPlanPublishIntents(openRun.id)).toEqual([
      expect.objectContaining({
        callKey: 'call:tc-open-pause',
        nativePlanId: 'native-sess-pause:tc-open-pause',
      }),
    ])

    f.finish(openRun.id, { answer: 'Done.' })

    // Explicitly pause the task as the user before late Plan-unavailable arrives.
    f.repo.pauseCollaboration(f.sessionId, 'user')
    expect(f.repo.collaboration(f.sessionId)).toMatchObject({
      automation: 'paused',
      pauseReason: 'user',
    })

    // Late recordWorkflowPlanUnavailable MUST preserve pauseReason: 'user' and MUST NOT set planSyncPaused.
    f.repo.recordWorkflowPlanUnavailable(openRun.id)
    const failedTask = f.repo.collaboration(f.sessionId)
    expect(failedTask).toMatchObject({
      status: 'failed',
      automation: 'paused',
      pauseReason: 'user',
      notice: COLLABORATION_PLAN_SYNC_FAILURE_NOTICE,
    })
    expect(failedTask?.planSyncPaused).toBeUndefined()

    // Recovering the Plan clears failure status & notice, while keeping the user's explicit pause intact!
    f.repo.recordWorkflowPlan(openRun.id, {
      nativeId: 'native-sess-pause:tc-open-pause',
      text: '# Updated Open Plan\nPreserves user pause.',
    })
    f.repo.reconcileCompletedCollaboration(openRun.id)
    const recoveredTask = f.repo.collaboration(f.sessionId)
    expect(recoveredTask).toMatchObject({
      status: 'waiting',
      automation: 'paused',
      pauseReason: 'user',
    })
    expect(recoveredTask?.planSyncPaused).toBeUndefined()
    expect(recoveredTask?.notice).toBeUndefined()
  })

  it('Wave 6: preserves explicit Stop pause persisted while an Open Mode run drains through Plan capture failure and Recover Plan', async () => {
    const f = await openDiskFixture({ primary: 'codex' })
    f.finish(f.first.run.id, { plan: '# Initial Plan\nStep 1' })
    f.finish(advance(f).id, { verdict: 'accepted' })
    const impl = advance(f, 'execute')
    f.finish(impl.id, { answer: 'Implemented.' })

    // Start an Open Mode collaborate run.
    f.receive(f.input('Revise plan while running.'))
    const openRun = f.materialize().run
    f.repo.recordOpenPlanFinalIntent(openRun.id, {
      executionId: 'exec-stop-drain',
      callKey: 'call:tc-stop-drain',
      progressToken: 'traj-stop:11',
      nativePlanId: 'native-sess-stop:tc-stop-drain',
      candidateMarkdown: '# Revised Plan\nStop pause must survive.',
    })

    // User clicks Stop while the Open Mode run is STILL draining -> pauseReason: 'stopped' persisted before run completes!
    f.repo.pauseCollaboration(f.sessionId, 'stopped')
    expect(f.repo.collaboration(f.sessionId)).toMatchObject({
      status: 'running',
      automation: 'paused',
      pauseReason: 'stopped',
    })

    // The draining run completes natively with Plan unavailable (`planCaptureFailed: true`).
    f.repo.recordWorkflowPlanUnavailable(openRun.id)
    f.finish(openRun.id, { answer: 'Finished while draining.' })

    const failedAfterDrain = f.repo.collaboration(f.sessionId)
    expect(failedAfterDrain).toMatchObject({
      status: 'failed',
      automation: 'paused',
      pauseReason: 'stopped',
      notice: COLLABORATION_PLAN_SYNC_FAILURE_NOTICE,
    })
    expect(failedAfterDrain?.planSyncPaused).toBeUndefined()

    // Recover Plan clears failure notice and returns to waiting, while strictly preserving `pauseReason: 'stopped'`!
    f.repo.recordWorkflowPlan(openRun.id, {
      nativeId: 'native-sess-stop:tc-stop-drain',
      text: '# Revised Plan\nStop pause must survive.',
    })
    f.repo.reconcileCompletedCollaboration(openRun.id)
    const recoveredAfterStop = f.repo.collaboration(f.sessionId)
    expect(recoveredAfterStop).toMatchObject({
      status: 'waiting',
      automation: 'paused',
      pauseReason: 'stopped',
    })
    expect(recoveredAfterStop?.planSyncPaused).toBeUndefined()
    expect(recoveredAfterStop?.notice).toBeUndefined()
  })

  it('preserves Full response text isn’t available notice and allows late output recovery when settleKnownNativeEnding runs on a completed run with empty response and no output failure', async () => {
    const f = await fixture()
    f.finish()
    f.finish(advance(f).id, { verdict: 'accepted' })
    const impl = advance(f, 'execute')
    recordCodeChange(f, impl.id, 'parse-port.mjs')
    f.finish(impl.id, { answer: 'Implemented.' })
    const reviewRun = advance(f, 'review_code')
    const nativeSessionId = `fixture-${reviewRun.agentId}`
    const nativeTurnId = `turn-${reviewRun.id}`

    f.repo.applyEvent(f.sessionId, reviewRun.id, {
      type: 'session.started',
      agentId: reviewRun.agentId,
      nativeSessionId,
    })
    f.repo.applyEvent(f.sessionId, reviewRun.id, {
      type: 'turn.started',
      agentId: reviewRun.agentId,
      turnId: nativeTurnId,
    })
    f.repo.writes.save({
      runId: reviewRun.id,
      checkoutId: 'fixture',
      formal: true,
      verified: true,
      completion: '{}',
    })
    f.repo.recordWorkflowReview(reviewRun.id, { verdict: 'accepted' })
    f.repo.recordNativeEvidence({
      kind: 'ended',
      source: 'stored_terminal',
      outcome: 'completed',
      identity: {
        sessionId: f.sessionId,
        agentId: reviewRun.agentId,
        requestId: reviewRun.id,
        runId: reviewRun.id,
        nativeSessionId,
        nativeTurnId,
        bindingGeneration: reviewRun.bindingGeneration ?? 1,
      },
    })
    f.repo.recordNativeEffects(reviewRun.id, 'settled')
    f.repo.applyEvent(f.sessionId, reviewRun.id, {
      type: 'turn.completed',
      agentId: reviewRun.agentId,
      turnId: nativeTurnId,
      outcome: 'completed',
    })
    f.repo.settleKnownNativeEnding(reviewRun.id)

    const failedTask = f.repo.collaboration(f.sessionId)
    expect(failedTask).toMatchObject({
      status: 'failed',
      automation: 'paused',
      pauseReason: 'failure',
      notice: 'Full response text isn’t available.',
    })
    expect(
      f.db.drizzle
        .select({ applied: workflowTurns.applied })
        .from(workflowTurns)
        .where(eq(workflowTurns.runId, reviewRun.id))
        .get()?.applied,
    ).toBe(false)

    await f.repo.recordNativeOutputComplete(
      reviewRun.id,
      {
        outputId: `recovered-${reviewRun.id}`,
        text: 'Reviewed parse-port implementation and verified edge cases.',
        completeness: 'complete',
      },
      new AbortController().signal,
    )
    f.repo.reconcileCompletedCollaboration(reviewRun.id)

    expect(f.repo.collaboration(f.sessionId)).toMatchObject({
      status: 'waiting',
      stage: 'code_review',
      review: {
        runId: reviewRun.id,
        actor: reviewRun.agentId,
        stage: 'code_review',
        verdict: 'accepted',
      },
    })
    expect(f.repo.collaboration(f.sessionId)?.notice).toBeUndefined()
    expect(
      f.db.drizzle
        .select({ applied: workflowTurns.applied })
        .from(workflowTurns)
        .where(eq(workflowTurns.runId, reviewRun.id))
        .get()?.applied,
    ).toBe(true)
  })

  it('never settles accepted on <=16KiB or >16KiB incomplete partial reports and lets observationUnavailable runs settle after cold recovery', async () => {
    for (const partialLength of [120, CONVERSATION_PATCH_TEXT_BYTES + 1]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run clean independent DB fixtures sequentially.
      const f = await fixture()
      f.finish()
      f.finish(advance(f).id, { verdict: 'accepted' })
      const impl = advance(f, 'execute')
      recordCodeChange(f, impl.id, 'parse-port.mjs')
      f.finish(impl.id, { answer: 'Implemented.' })
      const reviewRun = advance(f, 'review_code')
      const nativeSessionId = `fixture-${reviewRun.agentId}`
      const nativeTurnId = `turn-${reviewRun.id}`

      f.repo.applyEvent(f.sessionId, reviewRun.id, {
        type: 'session.started',
        agentId: reviewRun.agentId,
        nativeSessionId,
      })
      f.repo.applyEvent(f.sessionId, reviewRun.id, {
        type: 'turn.started',
        agentId: reviewRun.agentId,
        turnId: nativeTurnId,
      })
      // oxlint-disable-next-line eslint/no-await-in-loop -- Commit bounded partial body sequentially per subcase.
      await f.repo.recordNativeOutputComplete(
        reviewRun.id,
        {
          outputId: `partial-${reviewRun.id}`,
          text: 'p'.repeat(partialLength),
          completeness: 'partial',
        },
        new AbortController().signal,
      )
      f.repo.writes.save({
        runId: reviewRun.id,
        checkoutId: 'fixture',
        formal: true,
        verified: true,
        completion: '{}',
      })
      f.repo.recordWorkflowReview(reviewRun.id, { verdict: 'accepted' })
      f.repo.recordNativeEvidence({
        kind: 'ended',
        source: 'stored_terminal',
        outcome: 'completed',
        identity: {
          sessionId: f.sessionId,
          agentId: reviewRun.agentId,
          requestId: reviewRun.id,
          runId: reviewRun.id,
          nativeSessionId,
          nativeTurnId,
          bindingGeneration: reviewRun.bindingGeneration ?? 1,
        },
      })
      f.repo.recordNativeEffects(reviewRun.id, 'settled')
      f.repo.applyEvent(f.sessionId, reviewRun.id, {
        type: 'turn.completed',
        agentId: reviewRun.agentId,
        turnId: nativeTurnId,
        outcome: 'completed',
      })
      f.repo.settleKnownNativeEnding(reviewRun.id)

      expect(f.repo.collaboration(f.sessionId)).toMatchObject({
        status: 'failed',
        pauseReason: 'failure',
        notice: 'Full response text isn’t available.',
      })
      expect(
        f.db.drizzle
          .select({ applied: workflowTurns.applied })
          .from(workflowTurns)
          .where(eq(workflowTurns.runId, reviewRun.id))
          .get()?.applied,
      ).toBe(false)

      // Committing complete output later allows normal accepted settlement.
      // oxlint-disable-next-line eslint/no-await-in-loop -- Commit complete output sequentially after partial rejection check.
      await f.repo.recordNativeOutputComplete(
        reviewRun.id,
        {
          outputId: `complete-${reviewRun.id}`,
          text: 'Complete review body accepting implementation.',
          completeness: 'complete',
        },
        new AbortController().signal,
      )
      f.repo.reconcileCompletedCollaboration(reviewRun.id)
      expect(f.repo.collaboration(f.sessionId)).toMatchObject({
        status: 'waiting',
        stage: 'code_review',
        review: { runId: reviewRun.id, verdict: 'accepted' },
      })
    }

    // observationUnavailable (`transient_transport`) -> cold completed before body recovery -> stays unapplied, then recovers.
    const fObs = await fixture()
    fObs.finish()
    fObs.finish(advance(fObs).id, { verdict: 'accepted' })
    const implObs = advance(fObs, 'execute')
    recordCodeChange(fObs, implObs.id, 'parse-port.mjs')
    fObs.finish(implObs.id, { answer: 'Implemented.' })
    const reviewObs = advance(fObs, 'review_code')
    const sidObs = `fixture-${reviewObs.agentId}`
    const turnObs = `turn-${reviewObs.id}`

    fObs.repo.applyEvent(fObs.sessionId, reviewObs.id, {
      type: 'session.started',
      agentId: reviewObs.agentId,
      nativeSessionId: sidObs,
    })
    fObs.repo.applyEvent(fObs.sessionId, reviewObs.id, {
      type: 'turn.started',
      agentId: reviewObs.agentId,
      turnId: turnObs,
    })
    fObs.repo.observationUnavailable(reviewObs.id, 'Stream disconnected before terminal delivery.')
    fObs.repo.writes.save({
      runId: reviewObs.id,
      checkoutId: 'fixture',
      formal: true,
      verified: true,
      completion: '{}',
    })
    fObs.repo.recordWorkflowReview(reviewObs.id, { verdict: 'accepted' })
    fObs.repo.recordNativeEvidence({
      kind: 'ended',
      source: 'stored_terminal',
      outcome: 'completed',
      identity: {
        sessionId: fObs.sessionId,
        agentId: reviewObs.agentId,
        requestId: reviewObs.id,
        runId: reviewObs.id,
        nativeSessionId: sidObs,
        nativeTurnId: turnObs,
        bindingGeneration: reviewObs.bindingGeneration ?? 1,
      },
    })
    fObs.repo.recordNativeEffects(reviewObs.id, 'settled')
    fObs.repo.settleKnownNativeEnding(reviewObs.id)

    expect(fObs.repo.collaboration(fObs.sessionId)).toMatchObject({
      status: 'failed',
      notice: 'Full response text isn’t available.',
    })
    expect(
      fObs.db.drizzle
        .select({ applied: workflowTurns.applied })
        .from(workflowTurns)
        .where(eq(workflowTurns.runId, reviewObs.id))
        .get()?.applied,
    ).toBe(false)

    await fObs.repo.recordNativeOutputComplete(
      reviewObs.id,
      {
        outputId: `recovered-obs-${reviewObs.id}`,
        text: 'Recovered complete review after transport interruption.',
        completeness: 'complete',
      },
      new AbortController().signal,
    )
    fObs.repo.reconcileCompletedCollaboration(reviewObs.id)
    expect(fObs.repo.collaboration(fObs.sessionId)).toMatchObject({
      status: 'waiting',
      stage: 'code_review',
      review: { runId: reviewObs.id, verdict: 'accepted' },
    })

    // Explicit output failure (`pact.output_unavailable`) applies interrupted rather than source unavailability.
    const fOutFail = await fixture()
    fOutFail.finish()
    fOutFail.finish(advance(fOutFail).id, { verdict: 'accepted' })
    const implOutFail = advance(fOutFail, 'execute')
    recordCodeChange(fOutFail, implOutFail.id, 'parse-port.mjs')
    fOutFail.finish(implOutFail.id, { answer: 'Implemented.' })
    const reviewFail = advance(fOutFail, 'review_code')
    const sidFail = `fixture-${reviewFail.agentId}`
    const turnFail = `turn-${reviewFail.id}`

    fOutFail.repo.applyEvent(fOutFail.sessionId, reviewFail.id, {
      type: 'session.started',
      agentId: reviewFail.agentId,
      nativeSessionId: sidFail,
    })
    fOutFail.repo.applyEvent(fOutFail.sessionId, reviewFail.id, {
      type: 'turn.started',
      agentId: reviewFail.agentId,
      turnId: turnFail,
    })
    fOutFail.repo.recordNativeEvidence({
      kind: 'ended',
      source: 'stored_terminal',
      outcome: 'completed',
      identity: {
        sessionId: fOutFail.sessionId,
        agentId: reviewFail.agentId,
        requestId: reviewFail.id,
        runId: reviewFail.id,
        nativeSessionId: sidFail,
        nativeTurnId: turnFail,
        bindingGeneration: reviewFail.bindingGeneration ?? 1,
      },
    })
    fOutFail.repo.recordNativeEffects(reviewFail.id, 'settled')
    fOutFail.repo.applyEvent(fOutFail.sessionId, reviewFail.id, {
      type: 'turn.completed',
      agentId: reviewFail.agentId,
      turnId: turnFail,
      outcome: 'completed',
    })
    fOutFail.repo.settleKnownNativeEnding(reviewFail.id, {
      kind: 'response_too_large',
      message: 'Assistant response exceeded output limit.',
    })
    expect(fOutFail.repo.collaboration(fOutFail.sessionId)).toMatchObject({
      status: 'failed',
      notice: 'Assistant response exceeded output limit.',
    })
    expect(
      fOutFail.db.drizzle
        .select({ applied: workflowTurns.applied })
        .from(workflowTurns)
        .where(eq(workflowTurns.runId, reviewFail.id))
        .get()?.applied,
    ).toBe(true)
  })

  it('Astra #9: shows Failed when Stop races native failed and preserves Open Mode review Stop pause', async () => {
    // Part A: Stop committed first, then native outcome is explicitly `failed` -> pauseReason is 'failure', NOT 'stopped'.
    const fFail = await fixture()
    const runFail = fFail.first.run
    const sidFail = `fixture-${runFail.agentId}`
    const turnFail = `turn-${runFail.id}`
    fFail.repo.applyEvent(fFail.sessionId, runFail.id, {
      type: 'session.started',
      agentId: runFail.agentId,
      nativeSessionId: sidFail,
    })
    const execFail = randomUUID()
    fFail.repo.recordDispatch(runFail.id, 'accepted', sidFail, execFail)
    fFail.repo.failRun(runFail.id, 'user_stopped', 'Stopped by user.', true)
    fFail.repo.recordNativeEvidence({
      kind: 'ended',
      source: 'live_terminal',
      outcome: 'failed',
      identity: {
        sessionId: fFail.sessionId,
        agentId: runFail.agentId,
        requestId: runFail.id,
        runId: runFail.id,
        nativeSessionId: sidFail,
        nativeTurnId: turnFail,
        bindingGeneration: runFail.bindingGeneration ?? 1,
        executorId: execFail,
      },
    })
    fFail.repo.recordNativeEffects(runFail.id, 'settled')
    fFail.repo.settleKnownNativeEnding(runFail.id)
    expect(fFail.repo.collaboration(fFail.sessionId)).toMatchObject({
      status: 'failed',
      automation: 'paused',
      pauseReason: 'failure',
    })
    expect(fFail.repo.collaboration(fFail.sessionId)?.notice).toBeTruthy()

    // Part B: Open Mode code_review commits native completed, user clicks Stop before verdict applies ->
    // verdict `changes_requested` is preserved while automation stays `paused` with `pauseReason: 'stopped'`.
    const fReview = await openDiskFixture({ primary: 'codex' })
    fReview.finish(fReview.first.run.id, { plan: '# Plan\nStep 1' })
    fReview.finish(advance(fReview).id, { verdict: 'accepted' })
    const impl = advance(fReview, 'execute')
    recordCodeChange(fReview, impl.id, 'app.ts')
    fReview.finish(impl.id, { answer: 'Implemented.' })
    const reviewRun = advance(fReview, 'review_code')
    const sidRev = `fixture-${reviewRun.agentId}`
    const turnRev = `turn-${reviewRun.id}`
    fReview.repo.applyEvent(fReview.sessionId, reviewRun.id, {
      type: 'session.started',
      agentId: reviewRun.agentId,
      nativeSessionId: sidRev,
    })
    const execRev = randomUUID()
    fReview.repo.recordDispatch(reviewRun.id, 'accepted', sidRev, execRev)
    fReview.repo.writes.save({
      runId: reviewRun.id,
      checkoutId: 'fixture',
      formal: true,
      verified: true,
      completion: '{}',
    })
    fReview.repo.recordWorkflowReview(reviewRun.id, { verdict: 'changes_requested' })
    fReview.repo.applyEvent(fReview.sessionId, reviewRun.id, {
      type: 'text.completed',
      agentId: reviewRun.agentId,
      turnId: turnRev,
      outputId: 'answer',
      text: 'Please fix the edge case.',
    })
    fReview.repo.recordNativeEvidence({
      kind: 'ended',
      source: 'live_terminal',
      outcome: 'completed',
      identity: {
        sessionId: fReview.sessionId,
        agentId: reviewRun.agentId,
        requestId: reviewRun.id,
        runId: reviewRun.id,
        nativeSessionId: sidRev,
        nativeTurnId: turnRev,
        bindingGeneration: reviewRun.bindingGeneration ?? 1,
        executorId: execRev,
      },
    })
    fReview.repo.recordNativeEffects(reviewRun.id, 'settled')
    fReview.repo.applyEvent(fReview.sessionId, reviewRun.id, {
      type: 'turn.completed',
      agentId: reviewRun.agentId,
      turnId: turnRev,
      outcome: 'completed',
    })
    // User clicks Stop after native completed committed, before finishCollaboration settles the review stage.
    fReview.repo.pauseCollaboration(fReview.sessionId, 'stopped')
    fReview.repo.settleKnownNativeEnding(reviewRun.id)
    expect(fReview.repo.collaboration(fReview.sessionId)).toMatchObject({
      status: 'waiting',
      automation: 'paused',
      pauseReason: 'stopped',
      review: { runId: reviewRun.id, verdict: 'changes_requested' },
    })
  })

  it('preserves non-Git Fix issues code-fix lineage across Retry while excluding Update plan Retry and Git capacity-full fallback', async () => {
    const nonGitReason = NON_GIT_RECORDING_UNAVAILABLE_REASON

    // Case 1: code_review changes_requested -> Fix issues fails -> Retry succeeds in non-Git repo -> sets unreviewedCodeActor.
    const fCode = await fixture(':memory:', undefined, { primary: 'codex' })
    fCode.finish(fCode.first.run.id, { plan: '# Plan\nStep 1' })
    fCode.finish(advance(fCode).id, { verdict: 'accepted' })
    const impl = advance(fCode, 'execute')
    fCode.repo.recordWorkspaceRecordingUnavailable(impl.id, nonGitReason)
    fCode.finish(impl.id, { answer: 'Implemented in non-Git directory.' })
    const codeReview = advance(fCode, 'review_code')
    fCode.finish(codeReview.id, { verdict: 'changes_requested', answer: 'Please fix bug.' })

    const fixRun = advance(fCode, 'fix')
    fCode.repo.failRun(
      fixRun.id,
      'protocol_error',
      'Transient disconnect during Fix issues.',
      false,
    )
    fCode.repo.finishCollaboration(fixRun.id, false, 'Transient disconnect during Fix issues.')

    const retriedFix = advance(fCode, 'retry')
    fCode.repo.recordWorkspaceRecordingUnavailable(retriedFix.id, nonGitReason)
    fCode.finish(retriedFix.id, { answer: 'Fixed issues after retry.' })
    expect(fCode.repo.collaboration(fCode.sessionId)).toMatchObject({
      openMode: true,
      unreviewedCodeActor: retriedFix.agentId,
    })

    // Case 2: plan_review changes_requested -> Update plan fails -> Retry succeeds in non-Git repo -> MUST NOT set unreviewedCodeActor.
    const fPlan = await fixture(':memory:', undefined, { primary: 'codex' })
    fPlan.finish(fPlan.first.run.id, { plan: '# Plan v1\nStep 1' })
    fPlan.finish(advance(fPlan).id, { verdict: 'accepted' })
    const implPlan = advance(fPlan, 'execute')
    fPlan.repo.recordWorkspaceRecordingUnavailable(implPlan.id, nonGitReason)
    fPlan.finish(implPlan.id, { answer: 'Implemented.' })
    fPlan.finish(advance(fPlan, 'review_code').id, { verdict: 'accepted' })

    fPlan.receive(fPlan.input('Draft a new plan in Open Mode.'))
    const planDraftRun = fPlan.materialize().run
    fPlan.finish(planDraftRun.id, { plan: '# Plan v2\nRevise flow', answer: 'Drafted v2.' })
    const planRev = advance(fPlan, 'review_plan')
    fPlan.finish(planRev.id, { verdict: 'changes_requested', answer: 'Tighten step 2.' })

    const updatePlanRun = advance(fPlan, 'fix')
    fPlan.repo.failRun(
      updatePlanRun.id,
      'protocol_error',
      'Transient disconnect on Update plan.',
      false,
    )
    fPlan.repo.finishCollaboration(updatePlanRun.id, false, 'Transient disconnect on Update plan.')

    const retriedUpdatePlan = advance(fPlan, 'retry')
    fPlan.repo.recordWorkspaceRecordingUnavailable(retriedUpdatePlan.id, nonGitReason)
    fPlan.finish(retriedUpdatePlan.id, {
      plan: '# Plan v3\nTightened step 2',
      answer: 'Updated plan.',
    })
    expect(fPlan.repo.collaboration(fPlan.sessionId)?.unreviewedCodeActor).toBeUndefined()
    expect(fPlan.repo.collaboration(fPlan.sessionId)?.unreviewedPlanActor).toBe(
      retriedUpdatePlan.agentId,
    )

    // Case 3: Git recording-slot-full unavailable reason on a text-only implement turn MUST NOT fabricate unreviewedCodeActor.
    const fSlots = await fixture(':memory:', undefined, { primary: 'codex' })
    fSlots.finish(fSlots.first.run.id, { plan: '# Plan\nStep 1' })
    fSlots.finish(advance(fSlots).id, { verdict: 'accepted' })
    const implSlots = advance(fSlots, 'execute')
    fSlots.repo.recordWorkspaceRecordingUnavailable(
      implSlots.id,
      'File change recording is unavailable because its bounded recording slots are occupied. The native Agent can continue; these edits cannot be undone in Pact.',
    )
    fSlots.finish(implSlots.id, { answer: 'Text-only response without file edits.' })
    expect(fSlots.repo.collaboration(fSlots.sessionId)?.unreviewedCodeActor).toBeUndefined()
  })

  it('projects workflowHandoff only for automatic agent handoff prompts across read, readPage, and beginRun patch', async () => {
    const f = await fixture(':memory:', undefined, { primary: 'codex' })
    f.finish(f.first.run.id, { plan: '# Plan v1\nInitial plan.' })

    // 1. Root user `/plan` prompt is user-authored, never a workflow handoff.
    const rootMessage = f.repo
      .read(f.sessionId)
      .messages.find((message) => message.id === f.first.run.userMessageId)
    expect(rootMessage?.workflowHandoff).toBeUndefined()

    // 2. Automatic plan_review handoff from Lead (codex) -> Chief Advisor (claude).
    const beforeReview = f.repo.collaboration(f.sessionId)!
    const nextReview = advanceAutomaticCollaboration(beforeReview, DEFAULT_COLLABORATION_LIMITS)
    const reviewStarted = f.repo.beginRun({
      sessionId: f.sessionId,
      clientMessageId: randomUUID(),
      content: 'Review Plan v1.',
      commentIds: [],
      expectedCommentsRevision: f.drafts().commentsRevision,
      agentId: nextReview.actor,
      settingsRevision: f.db.sessionRepository.find(f.sessionId)!.settingsRevision,
      model: null,
      effort: null,
      preserveDraftComments: true,
      expectedCollaborationRevision: beforeReview.revision,
      collaboration: nextReview,
    })
    const reviewRun = reviewStarted.run
    const expectedReviewHandoff = { fromAgentId: 'codex', fromLabel: 'Lead' }
    expect(
      reviewStarted.patch.messages?.find((change) => change.message.id === reviewRun.userMessageId)
        ?.message.workflowHandoff,
    ).toEqual(expectedReviewHandoff)
    const reviewMsgFromRead = f.repo
      .read(f.sessionId)
      .messages.find((message) => message.id === reviewRun.userMessageId)
    expect(reviewMsgFromRead?.workflowHandoff).toEqual(expectedReviewHandoff)

    const reviewPage = f.repo.readPage({ scope: 'messages', sessionId: f.sessionId })
    if (reviewPage.scope !== 'messages') throw Error('Expected messages page')
    expect(
      reviewPage.messages.find((item) => item.message.id === reviewRun.userMessageId)?.message
        .workflowHandoff,
    ).toEqual(expectedReviewHandoff)

    // 3. After changes_requested, automatic plan revision handoff from Chief Advisor -> Lead.
    f.finish(reviewRun.id, { verdict: 'changes_requested', answer: 'Tighten error handling.' })
    const beforeRevision = f.repo.collaboration(f.sessionId)!
    const nextRevision = {
      ...advanceAutomaticCollaboration(beforeRevision, DEFAULT_COLLABORATION_LIMITS),
      reviewerRoleDisplayName: 'Chief Advisor',
    }
    const revisionStarted = f.repo.beginRun({
      sessionId: f.sessionId,
      clientMessageId: randomUUID(),
      content: 'Update Plan v1 based on the review.',
      commentIds: [],
      expectedCommentsRevision: f.drafts().commentsRevision,
      agentId: nextRevision.actor,
      settingsRevision: f.db.sessionRepository.find(f.sessionId)!.settingsRevision,
      model: null,
      effort: null,
      preserveDraftComments: true,
      expectedCollaborationRevision: beforeRevision.revision,
      collaboration: nextRevision,
    })
    const revisionRun = revisionStarted.run
    const expectedRevisionHandoff = { fromAgentId: 'claude', fromLabel: 'Chief Advisor' }
    expect(
      revisionStarted.patch.messages?.find(
        (change) => change.message.id === revisionRun.userMessageId,
      )?.message.workflowHandoff,
    ).toEqual(expectedRevisionHandoff)
    expect(
      f.repo.read(f.sessionId).messages.find((message) => message.id === revisionRun.userMessageId)
        ?.workflowHandoff,
    ).toEqual(expectedRevisionHandoff)

    // 4. After accepted, user-clicked `execute` action has a collaboration_action_receipt -> NOT a workflowHandoff.
    f.finish(revisionRun.id, { plan: '# Plan v2\nTightened error handling.' })
    const reviewRun2 = advance(f)
    f.finish(reviewRun2.id, { verdict: 'accepted', answer: 'Looks solid.' })
    const beforeExecute = f.repo.collaboration(f.sessionId)!
    const executeClientId = randomUUID()
    const preparedExecute = f.repo.prepareCollaborationAction(
      {
        sessionId: f.sessionId,
        taskId: beforeExecute.id,
        revision: beforeExecute.revision,
        clientMessageId: executeClientId,
        action: 'execute',
      },
      DEFAULT_COLLABORATION_LIMITS,
    )
    if (!preparedExecute.next) throw Error('Expected prepared execute next stage')
    const executeStarted = f.repo.beginRun({
      sessionId: f.sessionId,
      clientMessageId: executeClientId,
      content: 'Implement Plan v2.',
      commentIds: [],
      expectedCommentsRevision: f.drafts().commentsRevision,
      agentId: preparedExecute.next.actor,
      settingsRevision: f.db.sessionRepository.find(f.sessionId)!.settingsRevision,
      model: null,
      effort: null,
      preserveDraftComments: true,
      expectedCollaborationRevision: beforeExecute.revision,
      collaboration: preparedExecute.next,
      collaborationActionReceiptId: preparedExecute.receipt.id,
    })
    expect(
      executeStarted.patch.messages?.find(
        (change) => change.message.id === executeStarted.run.userMessageId,
      )?.message.workflowHandoff,
    ).toBeUndefined()
    expect(
      f.repo
        .read(f.sessionId)
        .messages.find((message) => message.id === executeStarted.run.userMessageId)
        ?.workflowHandoff,
    ).toBeUndefined()
  }, 20_000)

  it('R5-A3 & R5-A4: returned unstarted /plan ends cleanly, replacement /plan or /review keeps taskId null after withdrawing failed feedback, and disabling queue blocks queued workflow feedback until re-enabled', async () => {
    // Part A1 (R7-A1): failed initial /plan returned via returnUnsentRunInput immediately ends
    // the unstarted task (preserving audit rows) so a fresh /plan or /review starts without replaceTask.
    await Promise.all(
      ['/plan Fresh replacement plan', '/review Fresh review'].map(async (replacementCmd) => {
        const f = await fixture(':memory:', undefined, { primary: 'codex' })
        f.repo.failRun(f.first.run.id, 'authentication_required', 'Auth required', false)
        f.repo.finishCollaboration(f.first.run.id, false, 'Auth required')
        const returnedPatch = f.repo.returnUnsentRunInput(f.sessionId, f.first.run.id)
        expect(returnedPatch).toBeDefined()
        expect(f.repo.collaboration(f.sessionId)).toBeUndefined()

        const { send, patch } = f.receive(f.input(replacementCmd), 'codex')
        expect(patch.queue?.input?.id).toBe(send.clientMessageId)
        expect(f.repo.readReceivedInput(f.sessionId)?.taskId).toBeNull()
        const batchRow = f.db.drizzle.all<{ task_id: string | null }>(
          sql`SELECT task_id FROM conversation_input_batches WHERE client_message_id = ${send.clientMessageId}`,
        )
        expect(batchRow).toEqual([{ task_id: null }])
      }),
    )

    // Part A2 (R5-A3): established /plan with failed returned feedback followed by replacement
    // /plan or /review with replaceTask keeps taskId=null on both queue row and frozen batch.
    await Promise.all(
      ['/plan Fresh replacement plan', '/review Fresh review'].map(async (replacementCmd) => {
        const f = await fixture(':memory:', undefined, { primary: 'codex' })
        f.finish(f.first.run.id, { plan: '# Plan v1\nInitial plan' })
        const feedback = f.receive(f.input('Failed feedback A'), 'codex')
        const feedbackRun = f.materialize().run
        expect(feedbackRun.userMessageId).toBe(feedback.send.clientMessageId)
        f.repo.failRun(feedbackRun.id, 'authentication_required', 'Auth required', false)
        f.repo.finishCollaboration(feedbackRun.id, false, 'Auth required')
        const returnedPatch = f.repo.returnUnsentRunInput(f.sessionId, feedbackRun.id)
        expect(returnedPatch).toBeDefined()
        const activeTask = f.repo.collaboration(f.sessionId)!
        const seqBefore = activeTask.inputSequence

        const sendInput = {
          ...f.input(replacementCmd),
          replaceTask: {
            taskId: activeTask.id,
            revision: activeTask.revision,
          },
        }
        const { send, patch } = f.receive(sendInput, 'codex')
        expect(patch.queue?.input?.id).toBe(send.clientMessageId)
        expect(f.repo.readReceivedInput(f.sessionId)?.taskId).toBeNull()
        expect(f.repo.collaboration(f.sessionId)?.inputSequence).toBe(seqBefore)
        const batchRow = f.db.drizzle.all<{ task_id: string | null }>(
          sql`SELECT task_id FROM conversation_input_batches WHERE client_message_id = ${send.clientMessageId}`,
        )
        expect(batchRow).toEqual([{ task_id: null }])
      }),
    )

    // Part B (R5-A4 + R6-A1): queued workflow feedback + user disables queue -> sets disabledByQueueToggle
    // and beginRun rejects auto-dispatch; explicit armQueuedDispatchAfterStop clears disabledByQueueToggle
    // while keeping session queueEnabled=false and authorizes one-shot dispatch; disabling queue AFTER
    // arming revokes authorization and pauses.
    const fQueue = await fixture(':memory:', undefined, { primary: 'codex' })
    const firstExecId = randomUUID()
    fQueue.repo.recordDispatch(fQueue.first.run.id, 'accepted', 'fixture-codex', firstExecId)
    const { send: wfSend } = fQueue.receive(fQueue.input('Adjust step 2 error handling'), 'codex')
    const queuedBefore = fQueue.repo.readReceivedInput(fQueue.sessionId)!
    expect(queuedBefore.taskId).toBe(fQueue.repo.collaboration(fQueue.sessionId)!.id)

    const revBefore = fQueue.repo.queueState(fQueue.sessionId).revision
    fQueue.repo.setConversationQueueEnabled({
      operationId: randomUUID(),
      sessionId: fQueue.sessionId,
      enabled: false,
      expectedRevision: revBefore,
    })
    expect(fQueue.repo.readReceivedInput(fQueue.sessionId)?.metadata.disabledByQueueToggle).toBe(
      true,
    )
    fQueue.finish(fQueue.first.run.id, { plan: '# Plan v1\nStep 1' })
    expect(() => fQueue.materialize()).toThrow(/no longer eligible/i)

    // R6-A1: explicit composite Stop authorization clears prior disabledByQueueToggle while preserving queueEnabled=false.
    const revWhileDisabled = fQueue.repo.queueState(fQueue.sessionId).revision
    const settledFirst = fQueue.repo.findRun(fQueue.first.run.id)!
    const stopTarget = {
      runId: settledFirst.id,
      executorId: settledFirst.executorId!,
      nativeSessionId: settledFirst.nativeSessionId!,
      bindingGeneration: settledFirst.bindingGeneration ?? 1,
    }
    fQueue.repo.armQueuedDispatchAfterStop(
      {
        sessionId: fQueue.sessionId,
        inputId: wfSend.clientMessageId,
        expectedRevision: revWhileDisabled,
        operationId: randomUUID(),
      },
      stopTarget,
    )
    expect(fQueue.repo.queueState(fQueue.sessionId).enabled).toBe(false)
    expect(
      fQueue.repo.readReceivedInput(fQueue.sessionId)?.metadata.disabledByQueueToggle,
    ).toBeUndefined()
    expect(fQueue.repo.readReceivedInput(fQueue.sessionId)?.metadata.dispatchAfterStop?.runId).toBe(
      fQueue.first.run.id,
    )

    const dispatched = fQueue.materialize()
    expect(dispatched.run.id).toBeTruthy()
    expect(fQueue.repo.queueState(fQueue.sessionId).enabled).toBe(false)

    // Reverse order: arming composite Stop and THEN disabling queue revokes authorization and pauses.
    const fReverse = await fixture(':memory:', undefined, { primary: 'codex' })
    const { send: revSend } = fReverse.receive(fReverse.input('Reverse order check'), 'codex')
    const rev1 = fReverse.repo.queueState(fReverse.sessionId).revision
    fReverse.repo.armQueuedDispatchAfterStop(
      {
        sessionId: fReverse.sessionId,
        inputId: revSend.clientMessageId,
        expectedRevision: rev1,
        operationId: randomUUID(),
      },
      {
        runId: fReverse.first.run.id,
        executorId: fReverse.first.run.executorId ?? 'exec-1',
        nativeSessionId: fReverse.first.run.nativeSessionId ?? 'native-1',
        bindingGeneration: fReverse.first.run.bindingGeneration ?? 1,
      },
    )
    const revArmed = fReverse.repo.queueState(fReverse.sessionId).revision
    fReverse.repo.setConversationQueueEnabled({
      operationId: randomUUID(),
      sessionId: fReverse.sessionId,
      enabled: false,
      expectedRevision: revArmed,
    })
    expect(fReverse.repo.queueState(fReverse.sessionId).input?.state).toBe('paused')
    expect(
      fReverse.repo.readReceivedInput(fReverse.sessionId)?.metadata.dispatchAfterStop,
    ).toBeUndefined()
    // Re-enabling queue after revoking a compound Stop keeps the message paused (no auto-dispatch).
    fReverse.repo.setConversationQueueEnabled({
      operationId: randomUUID(),
      sessionId: fReverse.sessionId,
      enabled: true,
      expectedRevision: fReverse.repo.queueState(fReverse.sessionId).revision,
    })
    expect(fReverse.repo.queueState(fReverse.sessionId).input?.state).toBe('paused')
    fReverse.finish(fReverse.first.run.id, { plan: '# Plan rev\nStep 1' })
    expect(() => fReverse.materialize()).toThrow(/no longer eligible/i)
  }, 20_000)

  it('R7-A1 & R7-A2: withdrawn workflow feedback never re-enters collaborationPromptState/readCollaborationSource, explicit Resume grants one-shot permit with queueEnabled=false, and self-anchored cross-session Resume ignores unrelated dead unknown', async () => {
    // Part 1 (R7-A1): established /plan -> feedback A fails before dispatch -> returnUnsentRunInput
    // hides A, withdraws its batch, and rolls back latestUserMessageId.
    // Neither restore+edit, discard+new feedback, nor direct new feedback can re-read A.
    await Promise.all(
      (['restore', 'discard', 'direct'] as const).map(async (mode) => {
        const f = await fixture(':memory:', undefined, { primary: 'codex' })
        f.finish(f.first.run.id, { plan: '# Plan v1\nStep 1' })
        const fbA = f.receive(f.input('Secret withdrawn feedback A'), 'codex')
        const runA = f.materialize().run
        f.repo.failRun(runA.id, 'authentication_required', 'Auth required', false)
        f.repo.finishCollaboration(runA.id, false, 'Auth required')
        expect(f.repo.returnUnsentRunInput(f.sessionId, runA.id)).toBeDefined()

        const recovery = f.repo.rebuildInputRecovery(f.sessionId)!
        expect(recovery.messageId).toBe(fbA.send.clientMessageId)
        if (mode === 'restore') {
          f.repo.claimReturnedInput(
            f.sessionId,
            recovery.operationId,
            runA.bindingGeneration ?? 1,
            f.drafts().commentsRevision,
          )
        } else if (mode === 'discard') {
          f.repo.discardReturnedInput(f.sessionId, recovery.operationId)
        }

        // readCollaborationSource MUST reject hidden/withdrawn message A.
        await expect(
          f.repo.readCollaborationSource(
            f.sessionId,
            fbA.send.clientMessageId,
            new AbortController().signal,
          ),
        ).rejects.toThrow(/unavailable/i)

        // Next workflowReply MUST NOT resurrect A from runA's frozen workflowTurns snapshot.
        const taskBeforeB = f.repo.collaboration(f.sessionId)!
        expect(taskBeforeB.latestUserMessageId).not.toBe(fbA.send.clientMessageId)
        const promptStateBeforeB = f.repo.collaborationPromptState(taskBeforeB)
        expect(promptStateBeforeB.latestUserMessageId).not.toBe(fbA.send.clientMessageId)

        const fbB = f.receive(
          {
            ...f.input('Replacement feedback B'),
            ...(mode === 'restore' ? { returnedInputOperationId: recovery.operationId } : {}),
          },
          'codex',
        )
        const nextDraft = f.repo.workflowReply(f.repo.collaboration(f.sessionId)!, 'codex')
        nextDraft.latestUserMessageId = fbB.send.clientMessageId
        const preparedState = f.repo.collaborationPromptState(nextDraft)
        expect(preparedState.latestUserMessageId).toBe(fbB.send.clientMessageId)
        expect(preparedState.latestUserMessageId).not.toBe(fbA.send.clientMessageId)
        const runB = f.materialize().run
        const committedState = f.repo.collaborationPromptState(
          f.repo.collaboration(f.sessionId, runB.id, false)!,
        )
        expect(committedState.latestUserMessageId).toBe(fbB.send.clientMessageId)
        expect(committedState.latestUserMessageId).not.toBe(fbA.send.clientMessageId)
      }),
    )

    // Part 2 (R7-A2a): queueEnabled=false + background-wait message + failed compound Stop ->
    // background finishes naturally -> explicit resumeConversationQueue persists one-shot
    // manualResumePermit so materialize/beginRun succeeds once while queueEnabled stays false.
    const fResume = await fixture(':memory:', undefined, { primary: 'codex' })
    fResume.finish(fResume.first.run.id, { plan: '# Plan v1\nDone' })
    // End the plan task so we test an ordinary (non-workflow) message with queueEnabled=false.
    fResume.db.drizzle
      .update(collaborationTasks)
      .set({ active: false })
      .where(eq(collaborationTasks.sessionId, fResume.sessionId))
      .run()
    const rev0 = fResume.repo.queueState(fResume.sessionId).revision
    fResume.repo.setConversationQueueEnabled({
      operationId: randomUUID(),
      sessionId: fResume.sessionId,
      enabled: false,
      expectedRevision: rev0,
    })
    const bgRun = fResume.repo.beginRun({
      sessionId: fResume.sessionId,
      clientMessageId: randomUUID(),
      content: 'Background turn',
      commentIds: [],
      expectedCommentsRevision: fResume.drafts().commentsRevision,
      agentId: 'codex',
      settingsRevision: fResume.db.sessionRepository.find(fResume.sessionId)!.settingsRevision,
      model: null,
      effort: null,
    }).run
    const bgExecutorId = randomUUID()
    fResume.repo.recordDispatch(bgRun.id, 'accepted', 'native-bg-r7', bgExecutorId)
    fResume.repo.applyEvent(fResume.sessionId, bgRun.id, {
      type: 'turn.completed',
      agentId: 'codex',
      turnId: 'turn-bg-r7',
      outcome: 'completed',
    })
    fResume.repo.recordNativeEffects(bgRun.id, 'pending')

    const queuedSend = fResume.input('Follow-up queued during background')
    const queuedOwner = randomUUID()
    const queuedBody = fResume.repo.writeConversationInput(
      { type: 'begin', sessionId: fResume.sessionId, clientMessageId: queuedSend.clientMessageId },
      queuedOwner,
    )
    fResume.repo.writeConversationInput(
      {
        type: 'append',
        sessionId: fResume.sessionId,
        inputId: queuedBody.inputId,
        offset: 0,
        text: queuedSend.content,
      },
      queuedOwner,
    )
    fResume.repo.writeConversationInput(
      { type: 'seal', sessionId: fResume.sessionId, inputId: queuedBody.inputId },
      queuedOwner,
    )
    fResume.repo.receiveQueuedInput(
      queuedSend,
      queuedBody.inputId,
      'codex',
      queuedOwner,
      bgRun.id,
      true,
      { allowBackgroundWait: true },
    )
    const armed = fResume.repo.armQueuedDispatchAfterStop(
      {
        sessionId: fResume.sessionId,
        inputId: queuedSend.clientMessageId,
        expectedRevision: fResume.repo.queueState(fResume.sessionId).revision,
        operationId: randomUUID(),
      },
      {
        runId: bgRun.id,
        executorId: bgExecutorId,
        nativeSessionId: 'native-bg-r7',
        bindingGeneration: bgRun.bindingGeneration ?? 1,
      },
    )
    expect(armed.newlyArmedRevision).toBeDefined()
    // Revoke compound stop (strips allowBackgroundWait and pauses message).
    fResume.repo.revokeQueuedDispatchAfterStop(
      fResume.sessionId,
      bgRun.id,
      'Stop was not confirmed.',
      'conversation.queue.paused_background_unconfirmed',
    )
    // Background finishes naturally; user clicks explicit Resume.
    fResume.repo.recordNativeEffects(bgRun.id, 'settled')
    fResume.repo.resumeConversationQueue({
      sessionId: fResume.sessionId,
      inputId: queuedSend.clientMessageId,
      expectedRevision: fResume.repo.queueState(fResume.sessionId).revision,
      operationId: randomUUID(),
    })
    const resumedRow = fResume.repo.readReceivedInput(fResume.sessionId)!
    expect(resumedRow.metadata.manualResumePermit).toEqual({
      inputId: resumedRow.inputId,
      digest: resumedRow.digest,
    })
    expect(fResume.repo.queueState(fResume.sessionId).enabled).toBe(false)
    const startedAfterResume = fResume.repo.beginRun({
      sessionId: fResume.sessionId,
      clientMessageId: resumedRow.id,
      content: resumedRow.content,
      commentIds: [],
      expectedCommentsRevision: fResume.drafts().commentsRevision,
      receivedInputId: resumedRow.id,
      expectedReceivedQueueRevision: resumedRow.queueRevision,
      expectedReceivedBodyInputId: resumedRow.inputId,
      agentId: 'codex',
      settingsRevision: fResume.db.sessionRepository.find(fResume.sessionId)!.settingsRevision,
      model: null,
      effort: null,
    })
    expect(startedAfterResume.created).toBe(true)
    expect(fResume.repo.queueState(fResume.sessionId).input).toBeNull()
    expect(fResume.repo.queueState(fResume.sessionId).enabled).toBe(false)

    // Part 3 (R7-A2b): self-anchored idle cross-session Resume succeeds despite unrelated dead unknown.
    const fCross = await fixture(':memory:', undefined, { primary: 'codex' })
    fCross.finish(fCross.first.run.id, { plan: '# Plan v1\nDone' })
    fCross.db.drizzle
      .update(collaborationTasks)
      .set({ active: false })
      .where(eq(collaborationTasks.sessionId, fCross.sessionId))
      .run()
    fCross.repo.recordNativeEffects(fCross.first.run.id, 'unknown', 'historical_unknown')
    const crossInputId = randomUUID()
    const crossSend = { ...fCross.input('Cross-session note'), clientMessageId: crossInputId }
    const crossOwner = randomUUID()
    const crossBody = fCross.repo.writeConversationInput(
      { type: 'begin', sessionId: fCross.sessionId, clientMessageId: crossInputId },
      crossOwner,
    )
    fCross.repo.writeConversationInput(
      {
        type: 'append',
        sessionId: fCross.sessionId,
        inputId: crossBody.inputId,
        offset: 0,
        text: crossSend.content,
      },
      crossOwner,
    )
    fCross.repo.writeConversationInput(
      { type: 'seal', sessionId: fCross.sessionId, inputId: crossBody.inputId },
      crossOwner,
    )
    fCross.repo.receiveQueuedInput(
      crossSend,
      crossBody.inputId,
      'codex',
      crossOwner,
      undefined,
      true,
      {
        originCrossSession: {
          kind: 'sent',
          sourceSessionId: randomUUID(),
          sourceProjectId: fCross.projectId,
          sourceProjectName: 'Collaboration',
          sourceSessionTitle: 'Caller',
          sourceRunId: null,
          actionId: randomUUID(),
          crossProject: false,
          sourcePermissionMode: 'ask',
          hopDepth: 1,
        },
        initialQueueState: 'paused',
        initialQueueReason: 'Permission escalation requires confirmation.',
        initialQueueReasonCode: 'cross_session_permission',
      },
    )
    expect(() =>
      fCross.repo.resumeConversationQueue({
        sessionId: fCross.sessionId,
        inputId: crossInputId,
        expectedRevision: fCross.repo.queueState(fCross.sessionId).revision,
        operationId: randomUUID(),
      }),
    ).not.toThrow()
    expect(fCross.repo.queueState(fCross.sessionId).input?.state).toBe('queued')
  }, 20_000)

  it('Astra R8-A1-1/2/3: durable stopDependency blocks manual resume while target is unknown, withdrawn input batch is unreadable via readFrozenInputBatch/sourceDocumentAuthorized, and cross-session queued input never mutates active /plan cursor', async () => {
    // 1. R8-A1-1: durable stopDependency survives revokeQueuedDispatchAfterStop and blocks manual resume while target is unknown.
    const fStop = await fixture(':memory:', undefined, { primary: 'codex' })
    fStop.finish(fStop.first.run.id, { plan: '# Plan v1\nDone' })
    fStop.db.drizzle
      .update(collaborationTasks)
      .set({ active: false })
      .where(eq(collaborationTasks.sessionId, fStop.sessionId))
      .run()
    const runB = fStop.repo.beginRun({
      sessionId: fStop.sessionId,
      clientMessageId: randomUUID(),
      content: 'Background B',
      commentIds: [],
      expectedCommentsRevision: fStop.drafts().commentsRevision,
      agentId: 'codex',
      settingsRevision: fStop.db.sessionRepository.find(fStop.sessionId)!.settingsRevision,
      model: null,
      effort: null,
    }).run
    const execB = randomUUID()
    fStop.repo.recordDispatch(runB.id, 'accepted', 'native-b-r8', execB)
    fStop.repo.applyEvent(fStop.sessionId, runB.id, {
      type: 'turn.completed',
      agentId: 'codex',
      turnId: 'turn-b-r8',
      outcome: 'completed',
    })
    fStop.repo.recordNativeEffects(runB.id, 'pending')

    const qMsg = fStop.input('Wait for B stop')
    const qOwner = randomUUID()
    const qBody = fStop.repo.writeConversationInput(
      { type: 'begin', sessionId: fStop.sessionId, clientMessageId: qMsg.clientMessageId },
      qOwner,
    )
    fStop.repo.writeConversationInput(
      {
        type: 'append',
        sessionId: fStop.sessionId,
        inputId: qBody.inputId,
        offset: 0,
        text: qMsg.content,
      },
      qOwner,
    )
    fStop.repo.writeConversationInput(
      { type: 'seal', sessionId: fStop.sessionId, inputId: qBody.inputId },
      qOwner,
    )
    fStop.repo.receiveQueuedInput(qMsg, qBody.inputId, 'codex', qOwner, runB.id, true, {
      allowBackgroundWait: true,
    })
    fStop.repo.armQueuedDispatchAfterStop(
      {
        sessionId: fStop.sessionId,
        inputId: qMsg.clientMessageId,
        expectedRevision: fStop.repo.queueState(fStop.sessionId).revision,
        operationId: randomUUID(),
      },
      {
        runId: runB.id,
        executorId: execB,
        nativeSessionId: 'native-b-r8',
        bindingGeneration: runB.bindingGeneration ?? 1,
      },
    )
    // Revoke compound stop while B is still unknown -> stopDependency MUST persist and block manual Resume!
    fStop.repo.recordNativeEffects(runB.id, 'unknown', 'stop_unconfirmed')
    fStop.repo.revokeQueuedDispatchAfterStop(
      fStop.sessionId,
      runB.id,
      'Stop unconfirmed',
      'conversation.queue.paused_background_unconfirmed',
    )
    expect(fStop.repo.readReceivedInput(fStop.sessionId)?.metadata.stopDependency?.runId).toBe(
      runB.id,
    )
    expect(() =>
      fStop.repo.resumeConversationQueue({
        sessionId: fStop.sessionId,
        inputId: qMsg.clientMessageId,
        expectedRevision: fStop.repo.queueState(fStop.sessionId).revision,
        operationId: randomUUID(),
      }),
    ).toThrow(/still stopping|not settled|background/i)
    // Once B settles cleanly, manual Resume succeeds.
    fStop.repo.recordNativeEffects(runB.id, 'settled')
    expect(() =>
      fStop.repo.resumeConversationQueue({
        sessionId: fStop.sessionId,
        inputId: qMsg.clientMessageId,
        expectedRevision: fStop.repo.queueState(fStop.sessionId).revision,
        operationId: randomUUID(),
      }),
    ).not.toThrow()

    // 2. R8-A1-2: withdrawn feedback batch A is unreadable via readFrozenInputBatch & sourceDocumentAuthorized.
    const fWithdrawn = await fixture(':memory:', undefined, { primary: 'codex' })
    fWithdrawn.finish(fWithdrawn.first.run.id, { plan: '# Plan v1\nInitial scope.' })
    fWithdrawn.receive(fWithdrawn.input('Withdrawn secret draft A'), 'codex')
    const runA = fWithdrawn.materialize().run
    const batchAId = fWithdrawn.repo.inputBatchForRun(runA.id)!.id
    const batchABeforeWithdraw = fWithdrawn.repo.readFrozenInputBatch(runA.id, batchAId)
    fWithdrawn.repo.failRun(runA.id, 'context_resume_failed', 'Context missing before dispatch')
    fWithdrawn.repo.finishCollaboration(runA.id, false, 'Context missing before dispatch')
    fWithdrawn.repo.recordNativeEffects(runA.id, 'not_dispatched')
    expect(fWithdrawn.repo.returnUnsentRunInput(fWithdrawn.sessionId, runA.id)).toBeDefined()
    const recoveryA = fWithdrawn.repo.rebuildInputRecovery(fWithdrawn.sessionId)!
    fWithdrawn.repo.discardReturnedInput(fWithdrawn.sessionId, recoveryA.operationId)

    fWithdrawn.receive(fWithdrawn.input('Visible replacement B'), 'codex')
    const runB2 = fWithdrawn.materialize().run
    const batchBId = fWithdrawn.repo.inputBatchForRun(runB2.id)!.id
    const batchB = fWithdrawn.repo.readFrozenInputBatch(runB2.id, batchBId)
    expect(() => fWithdrawn.repo.readFrozenInputBatch(runB2.id, batchAId)).toThrow(
      /not found|unavailable|withdrawn|authoriz/i,
    )
    expect(fWithdrawn.repo.sourceDocumentAuthorized(runB2.id, batchABeforeWithdraw.body!)).toBe(
      false,
    )
    expect(fWithdrawn.repo.sourceDocumentAuthorized(runB2.id, batchB.body!)).toBe(true)

    // 3. R8-A1-3: cross-session queued input does NOT bump active /plan inputSequence.
    const fPlan = await fixture(':memory:', undefined, { primary: 'codex' })
    fPlan.finish(fPlan.first.run.id, { plan: '# Plan v1\nActive workflow.' })
    const seqBeforeCross = fPlan.repo.collaboration(fPlan.sessionId)!.inputSequence
    const crossId = randomUUID()
    const crossOwner = randomUUID()
    const crossBody = fPlan.repo.writeConversationInput(
      { type: 'begin', sessionId: fPlan.sessionId, clientMessageId: crossId },
      crossOwner,
    )
    fPlan.repo.writeConversationInput(
      {
        type: 'append',
        sessionId: fPlan.sessionId,
        inputId: crossBody.inputId,
        offset: 0,
        text: 'Cross-session ping during active plan',
      },
      crossOwner,
    )
    fPlan.repo.writeConversationInput(
      { type: 'seal', sessionId: fPlan.sessionId, inputId: crossBody.inputId },
      crossOwner,
    )
    fPlan.repo.receiveQueuedInput(
      { ...fPlan.input('Cross-session ping during active plan'), clientMessageId: crossId },
      crossBody.inputId,
      'codex',
      crossOwner,
      undefined,
      true,
      {
        originCrossSession: {
          kind: 'sent',
          sourceSessionId: randomUUID(),
          sourceProjectId: fPlan.projectId,
          sourceProjectName: 'Other',
          sourceSessionTitle: 'Caller',
          sourceRunId: null,
          actionId: randomUUID(),
          crossProject: false,
          sourcePermissionMode: 'ask',
          hopDepth: 1,
        },
        initialQueueState: 'paused',
        initialQueueReason: 'Requires confirmation.',
        initialQueueReasonCode: 'cross_session_permission',
      },
    )
    expect(fPlan.repo.collaboration(fPlan.sessionId)!.inputSequence).toBe(seqBeforeCross)
  })
})
