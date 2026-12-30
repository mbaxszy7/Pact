import { eq, sql } from 'drizzle-orm'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import type {
  AgentNativeForkWitness,
  DefaultSessionSettings,
  RuntimeAgentId,
} from '@pact/contracts'

import {
  advanceAutomaticCollaboration,
  collaborationTaskSchema,
  collaborationTurnAuthorizationSchema,
  DEFAULT_COLLABORATION_LIMITS,
  defaultBuiltInAdvisorRole,
} from '@pact/contracts'

import { PactDatabase } from './pact-database.js'
import {
  agentEventJournal,
  agentRuns,
  collaborationInputs,
  workflowTurns,
  anchoredComments,
  conversationMessages,
  nativeAgentContexts,
  nativeForkCandidateReceipts,
  sessionForkOperations,
  sessions,
  workspaceChangeSets,
} from './schema/index.js'

const ownedDatabases: PactDatabase[] = []
const ownedDirectories: string[] = []
afterEach(async () => {
  for (const db of ownedDatabases.splice(0)) db.close()
  await Promise.all(
    ownedDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  )
})
const hash = (value: string): string => createHash('sha256').update(value).digest('hex')
const timestamp = '2026-10-04T00:00:00.000Z'
const migrationsFolder = resolve(import.meta.dirname, '../drizzle')
const agents = ['claude', 'codex'] as const
const settings: DefaultSessionSettings = {
  lead: { agentId: 'claude', model: 'fixture-claude', effort: 'high' },
  roles: [defaultBuiltInAdvisorRole('codex', { model: 'fixture-codex', effort: 'high' })],
}

async function fixture(filePath = ':memory:', withCollaboration = false) {
  const db = await PactDatabase.open({ filePath, migrationsFolder })
  ownedDatabases.push(db)
  const projectId = randomUUID(),
    sourceId = randomUUID()
  const messageIds: string[] = Array.from({ length: 4 }, () => randomUUID())
  const runIds: string[] = agents.map(() => randomUUID())
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Fork',
    directoryPath: '/owned/fork',
    kind: 'directory',
    createdAt: timestamp,
  })
  db.sessionRepository.create(
    { id: sourceId, projectId, title: 'Source', createdAt: timestamp },
    settings,
  )
  db.sessionRepository.savePermission({
    sessionId: sourceId,
    agentId: 'claude',
    mode: 'full',
    expectedRevision: 1,
    confirmedFullAccess: true,
  })
  if (!withCollaboration) {
    for (const [index, agentId] of agents.entries()) {
      db.drizzle
        .insert(agentRuns)
        .values({
          contextMode: 'incremental_handoff' as const,
          id: runIds[index]!,
          sessionId: sourceId,
          userMessageId: messageIds[index * 2]!,
          agentId,
          status: 'completed',
          attemptCount: 1,
          settingsRevision: 1,
          model: agentId === 'claude' ? settings.lead.model : settings.roles[0]!.model,
          effort: 'high',
          nativeSessionId: `source-${agentId}`,
          nativeTurnId: runIds[index]!,
          nativeOutcome: 'completed',
          nativeEffectsState: 'settled',
          dispatchPhase: 'ended',
          createdAt: timestamp,
          updatedAt: timestamp,
        })
        .run()
    }
    for (const [index, id] of messageIds.entries())
      db.drizzle
        .insert(conversationMessages)
        .values({
          id,
          sessionId: sourceId,
          runId: runIds[Math.floor(index / 2)]!,
          role: index % 2 ? 'assistant' : 'user',
          agentId: index % 2 ? agents[Math.floor(index / 2)]! : null,
          replyToMessageId: index % 2 ? messageIds[index - 1]! : null,
          content: `message-${index}`,
          state: 'complete',
          sequence: index,
          createdAt: timestamp,
          updatedAt: timestamp,
        })
        .run()
    const anchor = {
      type: 'message' as const,
      messageId: messageIds[1]!,
      contentHash: hash('message-1'),
      textBasis: 'markdown-visible-v2' as const,
      startOffset: 0,
      endOffset: 9,
      quote: 'message-1',
    }
    db.drizzle
      .insert(anchoredComments)
      .values([
        {
          id: randomUUID(),
          sessionId: sourceId,
          body: 'Sent',
          anchorJson: JSON.stringify(anchor),
          position: 0,
          sentWithMessageId: messageIds[2]!,
          createdAt: timestamp,
          updatedAt: timestamp,
        },
        {
          id: randomUUID(),
          sessionId: sourceId,
          body: 'Draft',
          anchorJson: JSON.stringify(anchor),
          position: 1,
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      ])
      .run()
  } else {
    const repo = db.conversationRepository
    const revision = () => {
      const page = repo.readPage({ scope: 'drafts', sessionId: sourceId })
      if (page.scope !== 'drafts') throw Error('Missing draft fixture')
      return page.commentsRevision
    }
    const taskMessageId = messageIds[0]!
    const initial = collaborationTaskSchema.parse({
      id: randomUUID(),
      sessionId: sourceId,
      kind: 'plan',
      revision: 0,
      protocol: 'native-workflow-v1',
      owner: 'claude',
      automation: 'active',
      inputSequence: 0,
      handledInputSequence: 0,
      reviewer: 'codex',
      task: 'Implement cancellation.',
      taskMessageId: taskMessageId,
      stage: 'plan',
      actor: 'claude',
      status: 'running',
      runId: taskMessageId,
      planVersion: 0,
      discussionRounds: 0,
      reviewCycles: 0,
      repairAttempts: 0,
    })
    const finish = (runId: string, plan: string) => {
      const run = repo.findRun(runId)!
      const answer = runId === runIds[0] ? 'message-1' : 'message-3'
      repo.applyEvent(sourceId, runId, {
        type: 'session.started',
        agentId: run.agentId,
        nativeSessionId: `source-${run.agentId}`,
      })
      repo.applyEvent(sourceId, runId, {
        type: 'turn.started',
        agentId: run.agentId,
        turnId: runId,
      })
      if (run.agentId === 'claude') repo.recordWorkflowPlan(runId, { nativeId: runId, text: plan })
      else {
        repo.writes.save({
          runId,
          checkoutId: 'fixture',
          formal: true,
          verified: true,
          completion: '{}',
        })
        repo.recordWorkflowReview(runId, { verdict: 'accepted' })
      }
      repo.recordNativeEffects(runId, 'settled')
      repo.applyEvent(sourceId, runId, {
        type: 'text.completed',
        agentId: run.agentId,
        turnId: runId,
        outputId: runId,
        text: answer,
      })
      repo.recordNativeEvidence({
        kind: 'ended',
        source: 'stored_terminal',
        outcome: 'completed',
        identity: {
          sessionId: sourceId,
          agentId: run.agentId,
          requestId: runId,
          runId,
          nativeSessionId: `source-${run.agentId}`,
          nativeTurnId: runId,
          bindingGeneration: 1,
        },
      })
      repo.applyEvent(sourceId, runId, {
        type: 'turn.completed',
        agentId: run.agentId,
        turnId: runId,
        outcome: 'completed',
      })
      db.drizzle
        .update(agentRuns)
        .set({ nativeEffectsState: 'settled' })
        .where(eq(agentRuns.id, runId))
        .run()
      return repo.findRun(runId)!.responseMessageId!
    }
    const first = repo.beginRun({
      sessionId: sourceId,
      clientMessageId: taskMessageId,
      content: 'message-0',
      expectedCommentsRevision: revision(),
      commentIds: [],
      agentId: 'claude',
      settingsRevision: 2,
      model: settings.lead.model,
      effort: 'high',
      collaboration: initial,
    })
    runIds[0] = first.run.id
    messageIds[1] = finish(first.run.id, 'Draft plan')
    const draft = repo.collaboration(sourceId)!
    repo.saveCommentDraft({
      mode: 'create',
      sessionId: sourceId,
      commentId: randomUUID(),
      expectedCommentsRevision: revision(),
      body: 'Sent',
      anchor: {
        type: 'message',
        messageId: messageIds[1],
        contentHash: hash('message-1'),
        textBasis: 'markdown-visible-v2',
        startOffset: 0,
        endOffset: 9,
        quote: 'message-1',
      },
    })
    repo.saveCommentDraft({
      mode: 'create',
      sessionId: sourceId,
      commentId: randomUUID(),
      expectedCommentsRevision: revision(),
      body: 'Plan reference',
      anchor: {
        type: 'message',
        messageId: taskMessageId,
        plan: { runId: runIds[0], version: 1 },
        contentHash: hash('Draft plan'),
        textBasis: 'markdown-visible-v2',
        startOffset: 0,
        endOffset: 5,
        quote: 'Draft',
      },
    })
    const next = advanceAutomaticCollaboration(draft, DEFAULT_COLLABORATION_LIMITS)
    const second = repo.beginRun({
      sessionId: sourceId,
      clientMessageId: messageIds[2]!,
      content: 'message-2',
      expectedCommentsRevision: revision(),
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 2,
      model: settings.roles[0]!.model,
      effort: 'high',
      expectedCollaborationRevision: draft.revision,
      collaboration: next,
    })
    runIds[1] = second.run.id
    messageIds[3] = finish(second.run.id, 'Confirmed plan')
    repo.saveCommentDraft({
      mode: 'create',
      sessionId: sourceId,
      commentId: randomUUID(),
      expectedCommentsRevision: revision(),
      body: 'Draft',
      anchor: {
        type: 'message',
        messageId: messageIds[1],
        contentHash: hash('message-1'),
        textBasis: 'markdown-visible-v2',
        startOffset: 0,
        endOffset: 9,
        quote: 'message-1',
      },
    })
  }
  const source = db.sessionRepository.find(sourceId)!
  const select = (messageId = messageIds[3]!) =>
    db.conversationRepository.selectForkSource(
      sourceId,
      messageId,
      source.settings,
      source.settingsRevision,
    )
  const boundary = (agentId: RuntimeAgentId, index: number) => ({
    nativeSessionId: `source-${agentId}`,
    nativeCutId: runIds[index]!,
    nativeTurnId: runIds[index]!,
    bindingGeneration: 1,
    throughSequence: index * 2 + 1,
    deliveryCursor: index * 2,
    prefixHash: hash(agentId),
    prefixRecords: 2,
    prefixBytes: 100,
  })
  const boundaries = { claude: boundary('claude', 0), codex: boundary('codex', 1) }
  const commit = (operationId = randomUUID()) =>
    db.conversationRepository.commitFork(operationId, select(), boundaries, ['claude'])
  return {
    db,
    repo: db.conversationRepository,
    sourceId,
    messageIds,
    runIds,
    select,
    commit,
    boundaries,
  }
}
function witness(
  f: Awaited<ReturnType<typeof fixture>>,
  agentId: 'claude' | 'codex',
  nativeSessionId = `child-${agentId}`,
): AgentNativeForkWitness {
  return {
    version: 'pact-native-fork-v1',
    sourceNativeSessionId: f.boundaries[agentId].nativeSessionId,
    nativeSessionId,
    sourceCutId: f.boundaries[agentId].nativeCutId,
    sourcePrefixHash: f.boundaries[agentId].prefixHash,
    candidatePrefixHash: f.boundaries[agentId].prefixHash,
    idMap: [[f.boundaries[agentId].nativeTurnId, f.boundaries[agentId].nativeTurnId]],
    model: agentId === 'claude' ? settings.lead.model : settings.roles[0]!.model,
    effort: 'high',
    permissionMode: agentId === 'claude' ? 'full' : 'ask',
    initializedAt: timestamp,
    initializedPrefixHash: hash(`initialized-${agentId}`),
    initializedPrefixBytes: 100,
    initializedPrefixRecords: 2,
  }
}

describe('Frozen Fork through ConversationRepository', () => {
  it('excludes the silent accounting row from Fork, search, native control and Rebuild', async () => {
    const f = await fixture()
    const id = randomUUID()
    const parent = f.db.drizzle
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.id, f.runIds[0]!))
      .get()!
    const before = f.select()
    f.db.drizzle
      .insert(agentRuns)
      .values({
        id,
        sessionId: f.sourceId,
        userMessageId: parent.userMessageId,
        agentId: 'claude',
        roleId: 'lead',
        rolePersistence: 'ephemeral_cold',
        turnWriteAccess: 'read_only',
        status: 'completed',
        contextMode: 'clean_brief',
        runPurpose: 'incremental_triage',
        attemptCount: 1,
        settingsRevision: 1,
        createdAt: timestamp,
        updatedAt: timestamp,
        nativeOutcome: 'completed',
        dispatchPhase: 'ended',
        nativeEffectsState: 'settled',
        inputTokens: 12,
        outputTokens: 4,
      })
      .run()
    expect(f.repo.ownsNativeControl(id)).toBe(false)
    expect(f.repo.searchSessionMessages(f.sourceId, 'incremental_triage').hits).toHaveLength(0)
    const chunks = []
    for await (const chunk of f.repo.nativeContextRebuildSource(
      f.sourceId,
      new AbortController().signal,
    ))
      chunks.push(chunk)
    expect(JSON.stringify(chunks)).not.toContain(id)
    expect(f.select()).toEqual(before)
    const child = f.commit()
    expect(
      f.db.drizzle.select().from(agentRuns).where(eq(agentRuns.forkSourceRunId, id)).all(),
    ).toHaveLength(0)
    expect(f.repo.read(child.sessionId).runs).toHaveLength(f.runIds.length)
  })
  it('strips a parent Plan revision fence and its reply eligibility from inherited history', async () => {
    const f = await fixture(':memory:', true)
    const source = f.repo.collaboration(f.sourceId)!
    const turn = f.db.drizzle
      .select()
      .from(workflowTurns)
      .where(eq(workflowTurns.runId, source.runId))
      .get()!
    const authorization = collaborationTurnAuthorizationSchema.parse(
      JSON.parse(turn.authorizationJson),
    )
    f.db.drizzle
      .update(workflowTurns)
      .set({
        stateJson: JSON.stringify({
          ...source,
          planRevision: {
            requestRunId: source.runId,
            inputSequence: source.inputSequence,
            writeRunId: f.runIds[0],
            planReference: source.planReference,
          },
        }),
        authorizationJson: JSON.stringify({
          ...authorization,
          planRevisionWriteRunId: f.runIds[0],
        }),
      })
      .where(eq(workflowTurns.runId, source.runId))
      .run()
    const child = f.commit()
    const inherited = f.repo
      .read(child.sessionId)
      .runs.find((run) => run.forkSourceRunId === source.runId)!
    const page = f.repo.readPage({
      scope: 'collaboration',
      sessionId: child.sessionId,
      runId: inherited.id,
      projection: 'current',
    })
    if (page.scope !== 'collaboration') throw Error('Missing inherited collaboration')
    expect(page.view.actionable).toBe(false)
    expect(page.view.task?.planRevision).toBeUndefined()
    expect(
      f.repo.collaborationTurnAuthorization(inherited.id)?.planRevisionWriteRunId,
    ).toBeUndefined()
  })

  it('copies exact plan sources and Batch members as readonly history without dispatch authority', async () => {
    const f = await fixture(':memory:', true)
    const sourceTask = f.repo.collaboration(f.sourceId)!
    expect(sourceTask).toMatchObject({ planVersion: 1 })
    const child = f.commit(),
      page = f.repo.read(child.sessionId)
    const inheritedTask = page.runs.find((run) => run.forkSourceRunId === f.runIds[1])!
    const inherited = f.repo.readPage({
      scope: 'collaboration',
      sessionId: child.sessionId,
      runId: inheritedTask.id,
      projection: 'current',
    })
    if (inherited.scope !== 'collaboration') throw Error('Missing collaboration history')
    expect(inherited.view).toMatchObject({
      actionable: false,
      task: { sessionId: child.sessionId, runId: inheritedTask.id, planVersion: 1 },
    })
    expect(inherited.view.task?.authorization).toBeUndefined()
    expect(f.repo.collaboration(child.sessionId)).toBeUndefined()
    expect(
      f.db.drizzle
        .select()
        .from(collaborationInputs)
        .where(eq(collaborationInputs.sessionId, child.sessionId))
        .all(),
    ).toHaveLength(0)
    expect(page.runs).toHaveLength(2)
    const sentWith = page.messages.find((message) => message.sequence === 2)!
    const comment = f.repo
      .commentsForMessage(sentWith.id)
      .find((value) => value.body === 'Plan reference')!
    if (comment.anchor.type !== 'message' || !comment.anchor.plan)
      throw Error('Missing inherited plan Comment')
    expect(comment.anchor.messageId).not.toBe(f.messageIds[0])
    expect(comment.anchor.plan.runId).not.toBe(f.runIds[0])
    expect(comment.anchor.contentHash).toBe(hash('Draft plan'))
    expect(f.repo.findRun(comment.anchor.plan.runId)).toMatchObject({
      sessionId: child.sessionId,
      userMessageId: comment.anchor.messageId,
    })
    expect(f.repo.collaboration(child.sessionId, comment.anchor.plan.runId, true)).toMatchObject({
      planVersion: 1,
    })
    expect(
      f.repo.collaboration(child.sessionId, comment.anchor.plan.runId)?.authorization,
    ).toBeUndefined()
    const sourceBatch = f.repo.inputBatchForRun(f.runIds[1]!)!
    const inheritedBatch = f.repo.inputBatchForRun(inheritedTask.id)!
    expect(inheritedBatch.id).not.toBe(sourceBatch.id)
    expect(inheritedBatch.memberCount).toBe(2)
    const frozen = f.repo.readFrozenInputBatch(inheritedTask.id, inheritedBatch.id)
    expect(frozen.members).toHaveLength(2)
    expect(frozen.members.map((item) => item.commentId)).toContain(comment.id)
  })
  it('does not transfer parent-only Plan acceptance or review control coverage to the historical Fork', async () => {
    const f = await fixture(':memory:', true)
    const parent = f.repo.collaboration(f.sourceId)!
    const frozen = f.db.drizzle
      .select()
      .from(workflowTurns)
      .where(eq(workflowTurns.runId, parent.runId))
      .get()!
    const state = collaborationTaskSchema.parse(JSON.parse(frozen.stateJson))
    const coverage = {
      origin: 'native' as const,
      reviewRunId: parent.review!.runId,
      planReference: parent.planReference!,
      fromInputSequence: 1,
      throughInputSequence: 2,
      producerRunId: parent.runId,
      inputId: randomUUID(),
      handoffId: hash('parent handoff'),
      inputDigest: hash('parent-only sources'),
    }
    const control = {
      kind: 'repair_role_request' as const,
      reviewRunId: parent.review!.runId,
      reviewInputSequence: 1,
      report: parent.review!.document,
      scope: parent.planReference!.document,
      producerRunId: parent.runId,
      priorInputSequence: 1,
      inputSequence: 2,
      inputId: randomUUID(),
      inputDigest: hash('parent-only control'),
    }
    const authorization = collaborationTurnAuthorizationSchema.parse({
      ...collaborationTurnAuthorizationSchema.parse(JSON.parse(frozen.authorizationJson)),
      replyIntentBasis: {
        kind: control.kind,
        inputId: control.inputId,
        inputDigest: control.inputDigest,
        priorInputSequence: 1,
        taskRevision: parent.revision,
        review: parent.review,
      },
    })
    f.db.drizzle
      .update(workflowTurns)
      .set({
        stateJson: JSON.stringify(
          collaborationTaskSchema.parse({
            ...state,
            planAcceptanceCoverage: coverage,
            reviewControlCoverage: control,
          }),
        ),
        authorizationJson: JSON.stringify(authorization),
      })
      .where(eq(workflowTurns.runId, parent.runId))
      .run()
    const child = f.commit()
    const inherited = f.repo
      .read(child.sessionId)
      .runs.find((run) => run.forkSourceRunId === parent.runId)!
    expect(
      f.repo.collaboration(child.sessionId, inherited.id)?.planAcceptanceCoverage,
    ).toBeUndefined()
    expect(
      f.repo.collaboration(child.sessionId, inherited.id)?.reviewControlCoverage,
    ).toBeUndefined()
    expect(f.repo.collaborationTurnAuthorization(inherited.id)?.replyIntentBasis).toBeUndefined()
    expect(f.repo.collaboration(child.sessionId)).toBeUndefined()
    expect(
      f.db.drizzle.select().from(workflowTurns).where(eq(workflowTurns.runId, parent.runId)).get()
        ?.stateJson,
    ).toContain(coverage.inputId)
  })

  it('refuses a plan Comment whose source Run lies outside the frozen prefix', async () => {
    const f = await fixture()
    f.db.drizzle
      .insert(anchoredComments)
      .values({
        id: randomUUID(),
        sessionId: f.sourceId,
        body: 'Future plan source',
        anchorJson: JSON.stringify({
          type: 'message',
          messageId: f.messageIds[0],
          plan: { runId: randomUUID(), version: 1 },
          contentHash: hash('Plan'),
          textBasis: 'markdown-visible-v2',
          startOffset: 0,
          endOffset: 4,
          quote: 'Plan',
        }),
        position: 2,
        sentWithMessageId: f.messageIds[0]!,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run()
    const source = f.select()
    expect(() => f.repo.commitFork(randomUUID(), source, f.boundaries, ['claude'])).toThrow(
      /required Fork run source is outside the frozen history/,
    )
  })
  it('keeps the frozen local Fork title while ordinary local titles still accept Native generation', async () => {
    const f = await fixture()
    const child = f.commit()
    for (const agentId of ['claude'] as const) {
      const evidence = witness(f, agentId)
      f.repo.updateForkIntent(child.sessionId, child.id, agentId, {
        nativeSessionId: evidence.nativeSessionId,
        witnessJson: JSON.stringify(evidence),
        nativeWorkState: 'settled',
      })
      f.repo.completeForkSide(
        child.sessionId,
        child.id,
        agentId,
        evidence.nativeSessionId,
        evidence,
      )
    }
    const inheritedTitle = f.db.sessionRepository.find(child.sessionId)!.title
    for (const sessionId of [child.sessionId, f.sourceId]) {
      const draft = f.repo.readPage({ scope: 'drafts', sessionId })
      if (draft.scope !== 'drafts') throw new Error('Missing draft page')
      const session = f.db.sessionRepository.find(sessionId)!
      const started = f.repo.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'New question',
        expectedCommentsRevision: draft.commentsRevision,
        commentIds: draft.comments.map((comment) => comment.id),
        agentId: 'claude',
        settingsRevision: session.settingsRevision,
        model: session.settings.lead.model,
        effort: 'high',
        ...(sessionId === f.sourceId ? { suggestedTitle: 'Local question fallback' } : {}),
      })
      f.repo.applyEvent(sessionId, started.run.id, {
        agentId: 'claude',
        type: 'session.started',
        nativeSessionId: sessionId === child.sessionId ? 'child-claude' : 'ordinary-claude',
      })
      f.repo.applyEvent(sessionId, started.run.id, {
        agentId: 'claude',
        type: 'session.title.updated',
        title: 'Native generated title',
      })
      expect(f.db.sessionRepository.find(sessionId)!.title).toBe(
        sessionId === child.sessionId ? inheritedTitle : 'Native generated title',
      )
    }
    expect(inheritedTitle).toContain('(fork)')
  })

  it('rejects User targets and a Lead missing confirmed native history before creating a Session', async () => {
    const f = await fixture()
    expect(() => f.select(f.messageIds[2])).toThrow(/Agent/u)
    // Single-side Lead Fork succeeds once Lead ('claude') has confirmed history at messageIds[1]
    expect(f.select(f.messageIds[1]).leadAgentId).toBe('claude')
    f.db.drizzle
      .update(agentRuns)
      .set({ nativeSessionId: null })
      .where(eq(agentRuns.id, f.runIds[0]!))
      .run()
    expect(() => f.select()).toThrow(/claude/iu)
    expect(f.db.drizzle.select().from(sessions).all()).toHaveLength(1)
    expect(f.db.drizzle.select().from(sessionForkOperations).all()).toHaveLength(0)
  })

  it('retains independent messages, sent anchors, historical settings and inert controls without copying drafts', async () => {
    const f = await fixture()
    f.db.drizzle
      .insert(workspaceChangeSets)
      .values({
        id: f.runIds[0]!,
        runId: f.runIds[0]!,
        sessionId: f.sourceId,
        projectId: f.db.sessionRepository.find(f.sourceId)!.projectId,
        agentId: 'claude',
        root: '/owned/fork',
        state: 'recovery_required',
        fileCount: 0,
        projectionPending: false,
        createdAt: timestamp,
      })
      .run()
    const operation = f.commit(),
      child = f.repo.read(operation.sessionId),
      original = f.repo.read(f.sourceId)
    expect(child.messages.map((message) => message.content)).toEqual(
      original.messages.map((message) => message.content),
    )
    expect(child.messages.every((message) => !f.messageIds.includes(message.id))).toBe(true)
    expect(child.comments).toHaveLength(1)
    expect(original.comments).toHaveLength(2)
    expect(child.comments[0]!.sentWithMessageId).toBe(child.messages[2]!.id)
    expect(child.comments[0]!.anchor).toMatchObject({
      messageId: child.messages[1]!.id,
      contentHash: hash('message-1'),
    })
    expect(f.db.sessionRepository.find(operation.sessionId)!.settings).toEqual(
      f.db.sessionRepository.find(f.sourceId)!.settings,
    )
    expect(child.runs.map((run) => run.settingsRevision)).toEqual([1, 1])
    const inherited = child.runs.find((run) => run.agentId === 'claude')!
    expect(inherited.forkSourceRunId).toBe(f.runIds[0])
    expect(f.repo.ownsNativeControl(inherited.id)).toBe(false)
    expect(f.repo.latestAgentRun(operation.sessionId, 'claude')).toBeUndefined()
    f.db.drizzle
      .update(workspaceChangeSets)
      .set({ state: 'ready', finalizedAt: timestamp })
      .where(eq(workspaceChangeSets.id, f.runIds[0]!))
      .run()
    expect(f.db.workspaceChangesRepository.hasRecoveryForRoot('/owned/fork')).toBe(false)
    f.db.sessionRepository.archive(f.sourceId)
    expect(f.repo.read(operation.sessionId).messages).toHaveLength(4)
    expect(f.repo.read(operation.sessionId).comments).toHaveLength(1)
  })

  it('checks current settings and explicit target Full consent atomically and replays the same commit', async () => {
    const f = await fixture(),
      selection = f.select()
    expect(() => f.repo.commitFork(randomUUID(), selection, f.boundaries, [])).toThrow(
      /Full access/u,
    )
    expect(f.db.drizzle.select().from(sessions).all()).toHaveLength(1)
    f.db.sessionRepository.saveSettings(f.sourceId, {
      lead: { agentId: 'claude', model: 'fixture-claude-v2', effort: 'high' },
      roles: settings.roles,
    })
    expect(() => f.repo.commitFork(randomUUID(), selection, f.boundaries, ['claude'])).toThrow(
      /settings changed/iu,
    )
    const source = f.db.sessionRepository.find(f.sourceId)!,
      current = f.repo.selectForkSource(
        f.sourceId,
        f.messageIds[3]!,
        source.settings,
        source.settingsRevision,
      ),
      id = randomUUID()
    const first = f.repo.commitFork(id, current, f.boundaries, ['claude'])
    expect(f.repo.commitFork(id, current, f.boundaries, ['claude']).sessionId).toBe(first.sessionId)
    expect(f.db.drizzle.select().from(sessions).all()).toHaveLength(2)
  })

  it('keeps committed history discoverable and gated across a real cold database reopen', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pact-fork-restart-'))
    ownedDirectories.push(directory)
    const f = await fixture(join(directory, 'pact.sqlite')),
      operation = f.commit()
    f.db.close()
    ownedDatabases.splice(ownedDatabases.indexOf(f.db), 1)
    const db = await PactDatabase.open({
      filePath: join(directory, 'pact.sqlite'),
      migrationsFolder,
    })
    ownedDatabases.push(db)
    db.conversationRepository.recoverForkIntents()
    expect(db.sessionRepository.find(operation.sessionId)!.activity.state).toBe('error')
    expect(db.conversationRepository.read(operation.sessionId).messages).toHaveLength(4)
    expect(db.conversationRepository.nativeRecoveryBlocksInput(operation.sessionId, 'strict')).toBe(
      true,
    )
    expect(
      db.conversationRepository
        .forkOperation(operation.sessionId)!
        .sides.every((side) => side.state === 'error' && side.canContinue),
    ).toBe(true)
    for (const agentId of ['claude'] as const) {
      const evidence = witness(f, agentId)
      db.conversationRepository.updateForkIntent(operation.sessionId, operation.id, agentId, {
        nativeSessionId: evidence.nativeSessionId,
        witnessJson: JSON.stringify(evidence),
        nativeWorkState: 'settled',
      })
      db.conversationRepository.completeForkSide(
        operation.sessionId,
        operation.id,
        agentId,
        evidence.nativeSessionId,
        evidence,
      )
    }
    expect(db.conversationRepository.forkOperation(operation.sessionId)!.ready).toBe(true)
    expect(db.conversationRepository.nativeRecoveryBlocksInput(operation.sessionId, 'strict')).toBe(
      false,
    )
    db.drizzle.delete(nativeAgentContexts).where(eq(nativeAgentContexts.agentId, 'claude')).run()
    expect(db.conversationRepository.forkOperation(operation.sessionId)!.ready).toBe(false)
    expect(db.conversationRepository.nativeRecoveryBlocksInput(operation.sessionId, 'strict')).toBe(
      true,
    )
    expect(db.sessionRepository.find(operation.sessionId)!.activity.state).toBe('error')
  })

  it('archives old candidate evidence before a replacement dispatch and cannot retry a lost new acknowledgement', async () => {
    const f = await fixture(),
      operation = f.commit(),
      evidence = witness(f, 'claude', 'old-candidate')
    f.repo.updateForkIntent(operation.sessionId, operation.id, 'claude', {
      nativeSessionId: evidence.nativeSessionId,
      witnessJson: JSON.stringify(evidence),
      candidateMissing: true,
      nativeWorkState: 'settled',
    })
    expect(() =>
      f.repo.updateForkIntent(operation.sessionId, operation.id, 'claude', {
        nativeSessionId: 'wrong-candidate',
        witnessJson: JSON.stringify(evidence),
      }),
    ).toThrow(/witness|identity|candidate/iu)
    expect(f.db.drizzle.select().from(nativeForkCandidateReceipts).all()).toHaveLength(0)
    f.repo.updateForkIntent(operation.sessionId, operation.id, 'claude', {
      phase: 'fork',
      dispatched: true,
      executorId: randomUUID(),
      state: 'forking',
      nativeWorkState: 'pending',
    })
    const current = f.repo.forkIntent(operation.sessionId, operation.id, 'claude')
    expect(current.nativeSessionId).toBeNull()
    expect(current.witness).toBeUndefined()
    expect(current.candidateMissing).toBe(false)
    expect(f.db.drizzle.select().from(nativeForkCandidateReceipts).get()!.witnessJson).toBe(
      JSON.stringify(evidence),
    )
    f.repo.recoverForkIntents()
    expect(
      f.repo.forkOperation(operation.sessionId)!.sides.find((side) => side.agentId === 'claude')!
        .canContinue,
    ).toBe(false)
  })

  it('rejects exhausted receipt capacity before changing the candidate or dispatch evidence', async () => {
    const f = await fixture(),
      operation = f.commit(),
      evidence = witness(f, 'claude', 'current-candidate')
    f.repo.updateForkIntent(operation.sessionId, operation.id, 'claude', {
      nativeSessionId: evidence.nativeSessionId,
      witnessJson: JSON.stringify(evidence),
      candidateMissing: true,
      nativeWorkState: 'settled',
    })
    for (let index = 0; index < 8; index++)
      f.db.drizzle
        .insert(nativeForkCandidateReceipts)
        .values({
          operationId: operation.id,
          agentId: 'claude',
          nativeSessionId: `previous-${index}`,
          witnessJson: JSON.stringify({ ...evidence, nativeSessionId: `previous-${index}` }),
          createdAt: timestamp,
        })
        .run()
    expect(() =>
      f.repo.updateForkIntent(operation.sessionId, operation.id, 'claude', {
        phase: 'fork',
        dispatched: true,
        executorId: randomUUID(),
        state: 'forking',
        nativeWorkState: 'pending',
      }),
    ).toThrow(/evidence limit/u)
    expect(f.repo.forkIntent(operation.sessionId, operation.id, 'claude')).toMatchObject({
      nativeSessionId: 'current-candidate',
      candidateMissing: true,
      nativeWorkState: 'settled',
    })
  })

  it('refuses oversized complete history without a shortened or partially committed branch', async () => {
    const f = await fixture()
    f.db.drizzle
      .update(conversationMessages)
      .set({ content: 'x'.repeat(8 * 1024 * 1024) })
      .where(eq(conversationMessages.id, f.messageIds[0]!))
      .run()
    expect(() => f.commit()).toThrow(/bound|8 MiB|history exceeds/iu)
    expect(f.db.drizzle.select().from(sessions).all()).toHaveLength(1)
    expect(f.db.drizzle.select().from(sessionForkOperations).all()).toHaveLength(0)
    expect(
      f.db.drizzle
        .all<{ detail: string }>(
          sql`EXPLAIN QUERY PLAN SELECT 1 FROM session_fork_operations o WHERE o.session_id=${f.sourceId} AND (o.ready=0 OR (SELECT count(*) FROM native_agent_contexts c WHERE c.session_id=o.session_id)<>2) LIMIT 1`,
        )
        .map((row) => row.detail)
        .join('\n'),
    ).toMatch(/USING (?:COVERING )?INDEX/u)
  })
})

it('admits a 9000-message frozen prefix when its actual complete material is below 8 MiB', async () => {
  const f = await fixture(),
    extra = 8996
  f.db.drizzle
    .update(conversationMessages)
    .set({ sequence: sql`${conversationMessages.sequence}+${extra}` })
    .run()
  for (let start = 0; start < extra; start += 200)
    f.db.drizzle
      .insert(conversationMessages)
      .values(
        Array.from({ length: Math.min(200, extra - start) }, (_, index) => ({
          id: randomUUID(),
          sessionId: f.sourceId,
          role: 'user' as const,
          // Retain the original serialized workload after adding stream length metadata.
          content: 'x'.repeat(114),
          contentBytes: 114,
          contentChars: 114,
          state: 'complete' as const,
          sequence: start + index,
          createdAt: timestamp,
          updatedAt: timestamp,
        })),
      )
      .run()
  const messages = f.db.drizzle.select().from(conversationMessages).all()
  expect(Buffer.byteLength(JSON.stringify(messages))).toBeGreaterThan(7.5 * 1024 * 1024)
  expect(Buffer.byteLength(JSON.stringify(messages))).toBeLessThan(8 * 1024 * 1024)
  const boundaries = {
    claude: { ...f.boundaries.claude, throughSequence: extra + 1, deliveryCursor: extra },
    codex: { ...f.boundaries.codex, throughSequence: extra + 3, deliveryCursor: extra + 2 },
  }
  const start = performance.now()
  const operation = f.repo.commitFork(randomUUID(), f.select(), boundaries, ['claude'])
  expect(
    f.db.drizzle
      .select({ count: sql<number>`count(*)` })
      .from(conversationMessages)
      .where(eq(conversationMessages.sessionId, operation.sessionId))
      .get()!.count,
  ).toBe(9000)
  expect(performance.now() - start).toBeLessThan(10_000)
})

it('evaluates checkpoint restore fork eligibility, target anchor, and excludeJournalSequence commit fencing', async () => {
  const f = await fixture()
  const raw = 'message-3\n<pact_outcome status="done"/>'
  f.db.drizzle
    .update(conversationMessages)
    .set({ content: raw })
    .where(eq(conversationMessages.id, f.messageIds[3]!))
    .run()
  expect(f.select().prepared.preview).toBe('message-3')
  expect(f.repo.internalMessage(f.messageIds[3]!, f.sourceId)?.content).toBe(raw)
  const session = f.db.sessionRepository.find(f.sourceId)!
  const eligibleContext = f.repo.evaluateCheckpointRestoreContext({
    sessionId: f.sourceId,
    checkpoint: { kind: 'turn_settled', runId: f.runIds[1]! },
    settings: session.settings,
    settingsRevision: session.settingsRevision,
  })
  expect(eligibleContext.forkEligibility).toMatchObject({
    eligible: true,
    reason: null,
    targetMessageId: f.messageIds[3],
    messageRevision: 0,
    settingsRevision: session.settingsRevision,
    fullAccessAgents: ['claude'],
  })
  expect(eligibleContext.forkEligibility.sourceRevision).toBeTruthy()
  expect(eligibleContext.targetAnchor).toMatchObject({
    agentId: 'codex',
    messageId: f.messageIds[3],
    preview: 'message-3',
  })

  const baselineContext = f.repo.evaluateCheckpointRestoreContext({
    sessionId: f.sourceId,
    checkpoint: { kind: 'task_baseline', runId: null },
    settings: session.settings,
    settingsRevision: session.settingsRevision,
  })
  expect(baselineContext.forkEligibility.eligible).toBe(false)
  expect(baselineContext.targetAnchor).toBeNull()

  const protectiveContext = f.repo.evaluateCheckpointRestoreContext({
    sessionId: f.sourceId,
    checkpoint: { kind: 'protective_restore', runId: null },
    settings: session.settings,
    settingsRevision: session.settingsRevision,
  })
  expect(protectiveContext.forkEligibility.eligible).toBe(false)
  expect(protectiveContext.targetAnchor).toBeNull()

  // Simulate Phase 2 appending a single workspace.checkpoint_restored row after selectForkSource.
  const selection = f.select()
  const beforeSeq = f.repo.latestJournalSequence(f.sourceId)
  const checkpointId = randomUUID()
  const restoreSeq = (beforeSeq ?? -1) + 1
  f.db.drizzle
    .insert(agentEventJournal)
    .values({
      sessionId: f.sourceId,
      sequence: restoreSeq,
      runId: `checkpoint_restore:${checkpointId}`,
      eventType: 'workspace.checkpoint_restored',
      payload: JSON.stringify({
        checkpointId,
        appliedFileCount: 1,
        files: [{ path: 'src/a.ts', action: 'modify' }],
      }),
      createdAt: timestamp,
    })
    .run()

  // Without excludeJournalSequence, commitFork strictly detects the journal advance.
  expect(() => f.repo.commitFork(randomUUID(), selection, f.boundaries, ['claude'])).toThrow(
    /Source history changed/u,
  )

  const foundRestoreSeq = f.repo.findCheckpointRestoreJournalSequence(
    f.sourceId,
    checkpointId,
    beforeSeq,
  )
  expect(foundRestoreSeq).toBe(restoreSeq)

  // If ANY OTHER concurrent journal event ALSO landed, excludeJournalSequence still rejects cleanly.
  const rogueSelection = f.select()
  const beforeRogue = f.repo.latestJournalSequence(f.sourceId)
  const cp2 = randomUUID()
  const restoreSeq2 = (beforeRogue ?? -1) + 1
  f.db.drizzle
    .insert(agentEventJournal)
    .values([
      {
        sessionId: f.sourceId,
        sequence: restoreSeq2,
        runId: `checkpoint_restore:${cp2}`,
        eventType: 'workspace.checkpoint_restored',
        payload: JSON.stringify({ checkpointId: cp2, appliedFileCount: 1, files: [] }),
        createdAt: timestamp,
      },
      {
        sessionId: f.sourceId,
        sequence: restoreSeq2 + 1,
        runId: randomUUID(),
        eventType: 'run.started',
        payload: '{}',
        createdAt: timestamp,
      },
    ])
    .run()
  expect(() =>
    f.repo.commitFork(randomUUID(), rogueSelection, f.boundaries, ['claude'], {
      mode: 'restore',
      excludeJournalSequence: restoreSeq2,
    }),
  ).toThrow(/Source history changed/u)

  // On a clean post-restore selection (only ONE restore row added), excludeJournalSequence allows commitFork.
  const cleanSelection = f.select()
  const beforeClean = f.repo.latestJournalSequence(f.sourceId)
  const cp3 = randomUUID()
  const restoreSeq3 = (beforeClean ?? -1) + 1
  f.db.drizzle
    .insert(agentEventJournal)
    .values({
      sessionId: f.sourceId,
      sequence: restoreSeq3,
      runId: `checkpoint_restore:${cp3}`,
      eventType: 'workspace.checkpoint_restored',
      payload: JSON.stringify({
        checkpointId: cp3,
        appliedFileCount: 1,
        files: [{ path: 'src/a.ts', action: 'modify' }],
      }),
      createdAt: timestamp,
    })
    .run()
  const fork = f.repo.commitFork(randomUUID(), cleanSelection, f.boundaries, ['claude'], {
    mode: 'restore',
    excludeJournalSequence: restoreSeq3,
  })
  expect(fork.sourceMessageId).toBe(f.messageIds[3])
  expect(f.repo.unseenWorkspaceStateEvents(fork.sessionId, 'claude').events).toEqual([])
  expect(f.repo.unseenWorkspaceStateEvents(fork.sessionId, 'codex').events).toEqual([])
})

it('M6A: completeForkSide remaps Claude queued_command source_uuid to physical target UUID and fails closed if a completed Run lacks mapping', async () => {
  const f = await fixture()
  const selection = f.select()
  const fork = f.repo.commitFork(randomUUID(), selection, f.boundaries, ['claude'])
  const sourceClaudeRuns = f.db.drizzle
    .select()
    .from(agentRuns)
    .where(eq(agentRuns.sessionId, fork.sessionId))
    .all()
    .filter((row) => row.agentId === 'claude')
  expect(sourceClaudeRuns.length).toBeGreaterThanOrEqual(1)
  const targetRun = sourceClaudeRuns[0]!
  const logicalTurnId = randomUUID()
  const physicalSourceAttachmentId = randomUUID()
  const forkedPhysicalTargetId = randomUUID()
  const newNativeSessionId = randomUUID()

  f.db.drizzle
    .update(agentRuns)
    .set({
      nativeTurnId: logicalTurnId,
      nativeInputIdsJson: JSON.stringify([logicalTurnId]),
    })
    .where(eq(agentRuns.id, targetRun.id))
    .run()

  // Missing mapping for a completed Run must fail closed instead of silently skipping.
  const otherIdMap: Array<[string, string]> = sourceClaudeRuns
    .filter((r) => r.id !== targetRun.id && r.nativeTurnId)
    .map((r) => [r.nativeTurnId!, randomUUID()])
  const missingWitness = {
    version: 'pact-native-fork-v1' as const,
    nativeSessionId: newNativeSessionId,
    sourceNativeSessionId: f.boundaries.claude.nativeSessionId,
    sourceCutId: f.boundaries.claude.nativeCutId,
    sourcePrefixHash: f.boundaries.claude.prefixHash,
    candidatePrefixHash: f.boundaries.claude.prefixHash,
    idMap: [...otherIdMap, [physicalSourceAttachmentId, forkedPhysicalTargetId]] as Array<
      [string, string]
    >,
    initializedAt: timestamp,
    model: null,
    effort: null,
    permissionMode: 'ask' as const,
  }
  f.repo.updateForkIntent(fork.sessionId, fork.id, 'claude', {
    nativeSessionId: newNativeSessionId,
    executorId: randomUUID(),
    nativeWorkState: 'settled',
    candidateVerified: true,
    witnessJson: JSON.stringify(missingWitness),
  })
  expect(() =>
    f.repo.completeForkSide(fork.sessionId, fork.id, 'claude', newNativeSessionId, missingWitness),
  ).toThrow(/omitted a completed Run/u)

  // Providing queuedCommandSourceMap remaps logicalTurnId -> forkedPhysicalTargetId in both nativeTurnId and nativeInputIdsJson.
  const validWitness = {
    ...missingWitness,
    queuedCommandSourceMap: [[logicalTurnId, forkedPhysicalTargetId]] as Array<[string, string]>,
  }
  f.repo.updateForkIntent(fork.sessionId, fork.id, 'claude', {
    witnessJson: JSON.stringify(validWitness),
  })
  f.repo.completeForkSide(fork.sessionId, fork.id, 'claude', newNativeSessionId, validWitness)
  const updated = f.db.drizzle
    .select({
      nativeSessionId: agentRuns.nativeSessionId,
      nativeTurnId: agentRuns.nativeTurnId,
      nativeInputIdsJson: agentRuns.nativeInputIdsJson,
    })
    .from(agentRuns)
    .where(eq(agentRuns.id, targetRun.id))
    .get()!
  expect(updated.nativeSessionId).toBe(newNativeSessionId)
  expect(updated.nativeTurnId).toBe(forkedPhysicalTargetId)
  expect(JSON.parse(updated.nativeInputIdsJson)).toEqual([forkedPhysicalTargetId])
})
