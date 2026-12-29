import { sql } from 'drizzle-orm'
import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { serializeAgentPromptEnvelope, type AgentSourceNavigation } from '@pact/agent-runtime'
import {
  BUILTIN_ADVISOR_ROLE_ID,
  COLLABORATION_PAGE_BYTES,
  FROZEN_SOURCE_DOCUMENT_SLICE_BYTES,
  LEAD_ROLE_ID,
  SESSION_SEARCH_MAX_BYTES,
  defaultBuiltInAdvisorRole,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'
import {
  conversationBodyInputs,
  conversationBodyParts,
  workflowTurns,
  workflowReviewFindings,
  collaborationTasks,
} from '@pact/persistence/schema'

import { planRunInput } from './collaboration-fixture.test-support.js'
import {
  CONTEXT_BROKER_L1_EXPANDED_BYTES,
  CONTEXT_BROKER_L1_MAX_BYTES,
  CONTEXT_BROKER_L1_MODERATE_BYTES,
  CONTEXT_BROKER_L1_TIGHT_BYTES,
  CrossAgentContextBroker,
  computeDynamicL1BudgetBytes,
} from './cross-agent-context-broker'
import { FrozenSourceReader } from './frozen-source-reader'
import { agyPromptInput, claudePromptContent, codexPromptInput } from './native-image-content'
import { SessionControlToolBroker } from './session-control-tools'
import {
  BoundedSourceReadQueue,
  SourceReadQueueAbortedError,
  SourceReadQueueFullError,
} from './source-read-queue'

const openDbs: PactDatabase[] = []

afterEach(() => {
  for (const db of openDbs.splice(0)) db.close()
})

async function createSessionFixture() {
  const db = await PactDatabase.open({
    filePath: ':memory:',
    migrationsFolder: resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle'),
  })
  openDbs.push(db)
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const createdAt = new Date().toISOString()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Context v2 Fixture',
    directoryPath: '/context-v2-fixture',
    kind: 'directory',
    createdAt,
  })
  const created = db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Context v2 Session', createdAt },
    {
      lead: { agentId: 'claude', model: null, effort: null },
      roles: [
        defaultBuiltInAdvisorRole('codex'),
        {
          id: '00000000-0000-4000-8000-0000000000c2',
          slug: 'codex-writer',
          isBuiltin: false,
          displayName: 'Codex Writer',
          specialty: 'Implementation',
          capability: 'write',
          writeScope: null,
          agentId: 'codex',
          model: null,
          effort: null,
          speed: 'native',
          instructions: '',
          position: 1,
        },
      ],
    },
  )
  return {
    db,
    projectId,
    sessionId: created.session.id,
    settingsRevision: created.session.settingsRevision,
  }
}

function currentCommentsRevision(db: PactDatabase, sessionId: string): number {
  const drafts = db.conversationRepository.readPage({ scope: 'drafts', sessionId })
  return drafts.scope === 'drafts' ? drafts.commentsRevision : 0
}

function appendCompletedLeadTurn(
  db: PactDatabase,
  sessionId: string,
  settingsRevision: number,
  userText: string,
  assistantText: string,
) {
  const clientMessageId = randomUUID()
  const started = db.conversationRepository.beginRun({
    sessionId,
    clientMessageId,
    content: userText,
    expectedCommentsRevision: currentCommentsRevision(db, sessionId),
    commentIds: [],
    agentId: 'claude',
    roleId: LEAD_ROLE_ID,
    roleSlug: LEAD_ROLE_ID,
    roleCapability: 'write',
    rolePersistence: 'persistent',
    turnWriteAccess: 'write',
    settingsRevision,
    model: null,
    effort: null,
    route: { type: 'primary', agentId: 'claude' },
  })
  const nativeSessionId = `claude-sess-${sessionId.slice(0, 8)}`
  const nativeTurnId = `turn-${started.run.id.slice(0, 8)}`
  db.conversationRepository.applyEvent(sessionId, started.run.id, {
    type: 'session.started',
    agentId: 'claude',
    nativeSessionId,
  })
  db.conversationRepository.applyEvent(sessionId, started.run.id, {
    type: 'turn.started',
    agentId: 'claude',
    turnId: nativeTurnId,
  })
  db.conversationRepository.applyEvent(sessionId, started.run.id, {
    type: 'text.completed',
    agentId: 'claude',
    turnId: nativeTurnId,
    outputId: `${started.run.id}:answer`,
    text: assistantText,
  })
  db.conversationRepository.applyEvent(sessionId, started.run.id, {
    type: 'turn.completed',
    agentId: 'claude',
    turnId: nativeTurnId,
    outcome: 'completed',
  })
  return { userMessageId: clientMessageId, runId: started.run.id }
}

describe('Phase 1 Context Engine v2', () => {
  it('acknowledges exactly four Undo events but holds the watermark on overflow or Plan eviction', async () => {
    const { db, sessionId, settingsRevision } = await createSessionFixture()
    const repo = db.conversationRepository
    const { runId } = appendCompletedLeadTurn(db, sessionId, settingsRevision, 'Check', 'OK')
    const run = repo.findRun(runId)!
    const broker = new CrossAgentContextBroker({ conversations: repo })
    const handoff = await broker.collectHandoff({
      sessionId,
      targetAgentId: 'claude',
      contextMode: 'clean_brief',
      signal: new AbortController().signal,
    })
    const undo = () => {
      const sequence = repo.latestJournalSequence(sessionId)! + 1
      const payload = JSON.stringify({
        changeSetId: randomUUID(),
        appliedFileCount: 1,
        files: [{ path: 'a'.repeat(835), action: 'undo' }],
      })
      db.drizzle.run(
        sql`INSERT INTO agent_event_journal(session_id,run_id,event_type,sequence,payload,created_at) VALUES(${sessionId},${runId},'workspace.round_undone',${sequence},${payload},${new Date().toISOString()})`,
      )
    }
    for (let i = 0; i < 4; i++) undo()
    const make = () =>
      broker.buildPromptEnvelope({
        sessionId,
        message: { id: run.userMessageId, content: 'Check' },
        comments: [],
        handoff: { ...handoff, l1BudgetBytes: CONTEXT_BROKER_L1_TIGHT_BYTES },
      })
    const deliver = (env: ReturnType<typeof make>) =>
      broker.prepareDelivery(
        run,
        env,
        new AbortController().signal,
        broker.historyAccess(run, env, true),
      )
    const complete = make()
    expect(repo.unseenWorkspaceStateEvents(sessionId, 'claude').hasMore).toBe(false)
    expect(deliver(complete)).toBe(repo.latestJournalSequence(sessionId))
    expect(complete.workspaceStateEvents).toHaveLength(4)
    expect(complete.workspaceCoverage).toBeUndefined()
    const tight = make()
    tight.collaboration = {
      ...planRunInput('claude').promptEnvelope.collaboration!,
      planVersion: 123,
    }
    const ledger = [
      {
        runId,
        agentId: 'codex' as const,
        sequence: 1,
        files: Array.from({ length: 8 }, () => ({
          kind: 'modified' as const,
          path: '',
          additions: 1,
          deletions: 1,
        })),
      },
    ]
    const length =
      CONTEXT_BROKER_L1_TIGHT_BYTES -
      Buffer.byteLength(JSON.stringify(complete.workspaceStateEvents)) -
      Buffer.byteLength(JSON.stringify(ledger)) -
      10
    for (const [i, file] of ledger[0]!.files.entries())
      file.path = String(i) + 'p'.repeat(Math.floor(length / 8) - 1)
    expect(Buffer.byteLength(JSON.stringify(ledger))).toBeLessThanOrEqual(8192)
    tight.peerWorkspaceChanges = ledger
    expect(deliver(tight)).toBe(-1)
    expect(tight.peerWorkspaceChanges).toBeUndefined()
    expect(tight.workspaceCoverage).toBe('partial')
    undo()
    expect(repo.unseenWorkspaceStateEvents(sessionId, 'claude').hasMore).toBe(true)
    const overflow = make()
    expect(deliver(overflow)).toBe(-1)
    expect(overflow.workspaceStateEvents).toHaveLength(4)
    expect(overflow.workspaceCoverage).toBe('partial')
  })

  it.each(['advisor', 'writer'])(
    'pins delegated workflow evidence independently of Lead execution for @%s',
    async (roleSlug) => {
      const { db, projectId } = await createSessionFixture()
      const repo = db.conversationRepository
      const sessionId = randomUUID(),
        createdAt = new Date().toISOString()
      db.sessionRepository.create(
        { id: sessionId, projectId, title: 'Workflow', createdAt },
        {
          lead: { agentId: 'claude', model: null, effort: null },
          roles: [
            defaultBuiltInAdvisorRole('codex'),
            {
              id: randomUUID(),
              slug: 'writer',
              isBuiltin: false,
              displayName: 'Writer',
              specialty: 'Edits',
              capability: 'write',
              agentId: 'codex',
              model: null,
              effort: null,
              speed: 'native',
              instructions: '',
              position: 1,
            },
          ],
        },
      )
      const outside = ['foreign', 'newer', 'ask_only'].map((label) => {
        const turn = appendCompletedLeadTurn(
          db,
          sessionId,
          1,
          label + 'x'.repeat(20000),
          'Excluded',
        )
        const batch = repo.inputBatchForRun(turn.runId)!
        return Object.assign(turn, {
          label,
          batch,
          doc: repo.readFrozenInputBatch(turn.runId, batch.id).body!,
        })
      })
      const taskId = randomUUID(),
        messageId = randomUUID()
      const parent = repo.beginRun({
        sessionId,
        clientMessageId: messageId,
        agentId: 'claude',
        roleId: LEAD_ROLE_ID,
        roleSlug: LEAD_ROLE_ID,
        roleCapability: 'write',
        rolePersistence: 'persistent',
        turnWriteAccess: 'write',
        settingsRevision: 1,
        expectedCommentsRevision: currentCommentsRevision(db, sessionId),
        model: null,
        effort: null,
        commentIds: [],
        content: 'Frozen task',
        collaboration: {
          protocol: 'native-workflow-v1',
          id: taskId,
          sessionId,
          taskMessageId: messageId,
          task: 'Frozen task',
          kind: 'plan',
          revision: 0,
          owner: 'claude',
          reviewer: 'codex',
          actor: 'claude',
          stage: 'collaborate',
          status: 'running',
          automation: 'active',
          openMode: true,
          planAuthor: 'claude',
          runId: messageId,
          inputSequence: 0,
          handledInputSequence: 0,
          planVersion: 0,
          discussionRounds: 0,
          reviewCycles: 0,
          repairAttempts: 0,
        },
      }).run
      const enqueued = repo.enqueueRoleDelegation({
        sessionId,
        parentRunId: parent.id,
        rootUserMessageId: messageId,
        nativeCallId: randomUUID(),
        roleSlug,
        goal: 'Check scope',
        doneCriteria: 'Report',
      })
      if (!enqueued.ok) throw Error(enqueued.message)
      const agentId = 'claude',
        turnId = parent.id
      repo.applyEvent(sessionId, parent.id, {
        type: 'session.started',
        agentId,
        nativeSessionId: 'claude-sess-' + sessionId.slice(0, 8),
      })
      repo.applyEvent(sessionId, parent.id, { type: 'turn.started', agentId, turnId })
      repo.applyEvent(sessionId, parent.id, {
        type: 'text.completed',
        agentId,
        turnId,
        outputId: parent.id + ':answer',
        text: 'Consulting',
      })
      repo.applyEvent(sessionId, parent.id, {
        type: 'turn.completed',
        agentId,
        turnId,
        outcome: 'completed',
      })
      repo.reconcileLeadTurnDelegations(parent.id, { planSubmitted: false })
      if (roleSlug === 'writer') {
        repo.prepareDelegationApproval(enqueued.delegationId, false)
        repo.recordDelegationDecision({
          sessionId,
          delegationId: enqueued.delegationId,
          decision: 'allow_once',
          isGitRepo: false,
          expectedPromptId: repo.getRoleDelegation(enqueued.delegationId)!.approvalPrompt!.promptId,
        })
      }
      const auth = repo.collaborationTurnAuthorization(parent.id)!
      const doc = (text: string) => {
        const id = randomUUID(),
          sha256 = createHash('sha256').update(text).digest('hex'),
          bytes = Buffer.byteLength(text)
        db.drizzle
          .insert(conversationBodyInputs)
          .values({
            id,
            sessionId,
            sourceRunId: parent.id,
            ownerKey: 'collaboration:' + parent.id,
            clientMessageId: sha256,
            purpose: 'collaboration',
            sealed: true,
            parts: 1,
            hash: sha256,
            bytes,
            chars: text.length,
            createdAt,
            updatedAt: createdAt,
          })
          .run()
        db.drizzle
          .insert(conversationBodyParts)
          .values({ inputId: id, offset: 0, text, endBytes: bytes })
          .run()
        return { id, sha256, bytes, chars: text.length }
      }
      // Seed distinct sealed sources only on the original Turn, never the mutable active task.
      const planReference = {
        version: 2,
        sourceRunId: parent.id,
        sourceMessageId: messageId,
        document: doc('plan'),
      }
      const review = {
        runId: parent.id,
        stage: 'code_review',
        actor: 'codex',
        verdict: 'changes_requested',
        inputSequence: auth.inputSequence,
        document: doc('review'),
      }
      db.drizzle
        .insert(workflowReviewFindings)
        .values({
          runId: parent.id,
          totalCount: 1,
          blockingCount: 1,
          createdAt,
          findingsJson: JSON.stringify([
            {
              id: 'f1',
              severity: 'high',
              blocking: true,
              title: 'Blocking gap',
              body: 'Fix this',
              locationStatus: 'none',
            },
          ]),
        })
        .run()
      const frozen = {
        ...auth,
        planReference,
        reviewScopeRef: doc('reviewScope'),
        planRevisionContextRef: doc('planRevisionContext'),
        sourceManifestRef: doc('sourceManifest'),
        selectedFindingIds: ['f1'],
        targetedRepairRef: doc('targetedRepair'),
      }
      db.drizzle.run(
        sql`UPDATE workflow_turns SET authorization_json=${JSON.stringify(frozen)}, state_json=json_set(state_json,'$.review',json(${JSON.stringify(review)})) WHERE run_id=${parent.id}`,
      )
      const launch = {
        delegationId: enqueued.delegationId,
        authorization:
          roleSlug === 'writer'
            ? { mode: 'user_approved' as const, isGitRepo: false }
            : { mode: 'auto' as const, isGitRepo: false },
      }
      expect(() =>
        repo.beginDelegatedSpecialistRun({
          ...launch,
          handoffSourceRefs: [
            {
              id: outside[0]!.userMessageId,
              revision: 0,
              digest: outside[0]!.doc.sha256,
            },
          ],
        }),
      ).toThrow(/exact frozen source scope/u)
      const started = repo.beginDelegatedSpecialistRun(launch)
      if (!started.ok) throw Error(started.reason)
      const { run, delegatedWorkflowSources } = started
      expect(repo.collaborationTurnAuthorization(run.id)).toBeUndefined()
      expect(run.collaboration).toBeUndefined()
      expect(delegatedWorkflowSources).toMatchObject({
        taskId,
        stage: 'collaborate',
        planVersion: 2,
        selectedFindingIds: ['f1'],
      })
      expect(run.contextMode).toBe(roleSlug === 'advisor' ? 'clean_brief' : 'brief_on_demand')
      const otherTask = randomUUID()
      db.drizzle
        .insert(collaborationTasks)
        .values({ id: otherTask, sessionId, active: false, stateJson: '{}', updatedAt: createdAt })
        .run()
      for (const row of outside) {
        const id = row.label === 'foreign' ? otherTask : taskId
        const seq = row.label === 'ask_only' ? 0 : auth.inputSequence + 1
        db.drizzle
          .insert(workflowTurns)
          .values({
            runId: row.runId,
            taskId: id,
            stage: 'reply',
            actor: 'claude',
            inputSequence: seq,
            authorizationJson: JSON.stringify(
              row.label === 'ask_only' ? { historicalInputKind: 'ask_only' } : {},
            ),
            stateJson: '{}',
            createdAt,
          })
          .run()
        db.drizzle.run(
          sql`UPDATE conversation_input_batches SET task_id=${id},sequence=${seq} WHERE id=${row.batch.id}`,
        )
      }
      const broker = new CrossAgentContextBroker({ conversations: repo })
      const envelope = broker.buildPromptEnvelope({
        sessionId,
        message: { id: messageId, content: 'Check scope' },
        comments: [],
        suppressInputBatch: true,
      })
      envelope.delegatedWorkflowSources = delegatedWorkflowSources
      const access = broker.historyAccess(run, envelope, true, 100)
      envelope.hasSessionHistory = !!access.history
      const cutoffId = randomUUID()
      const reader = new FrozenSourceReader(
        { runId: run.id, grant: randomUUID() },
        sessionId,
        repo,
        () => true,
        () => undefined,
        { ...access, authorizedCutoffIds: [cutoffId] },
      )
      const raw = { ...reader.identity, offset: 0 }
      envelope.sourceGrant = reader.identity
      try {
        const navigator =
          (form: 'explicitGrant' | 'sourceReference' | 'nativeRoot'): AgentSourceNavigation =>
          (target) =>
            reader.navigation(target, form)
        const [claude, agy] = await Promise.all([
          claudePromptContent(envelope, undefined, navigator('explicitGrant')),
          agyPromptInput(envelope, undefined, navigator('sourceReference')),
        ])
        const codex = codexPromptInput(envelope, navigator('nativeRoot'))
        if (typeof claude !== 'string' || agy[0]?.type !== 'text' || codex[0]?.type !== 'text')
          throw Error('Missing workflow prompt')
        for (const [form, wire] of [
          ['explicitGrant', claude],
          ['sourceReference', agy[0].text],
          ['nativeRoot', codex[0].text],
        ] as const) {
          const read = (args: unknown) =>
            form === 'nativeRoot'
              ? reader.readNativeRoot(args, { threadId: 'thread', turnId: 'turn' }).page
              : reader.read(args).page
          expect(Buffer.byteLength(wire)).toBeLessThanOrEqual(8 * 1024)
          expect(wire).not.toContain('userAuthority')
          expect(wire).not.toContain('collaborationAuthorization')
          const context: { delegatedWorkflowSources: Record<string, unknown> } = JSON.parse(
            wire.split('\n').at(-1)!,
          )
          const sources = context.delegatedWorkflowSources
          for (const key of [
            'task',
            'plan',
            'review',
            'reviewScope',
            'sourceManifest',
            'planRevisionContext',
            'targetedRepair',
          ]) {
            const page = read(sources[key + 'Read'])
            expect(page.binding.submitted).toBe(form)
            expect(page.text).toBe(key === 'task' ? 'Frozen task' : key)
          }
          expect(JSON.parse(read(sources.findingsRead).text)).toMatchObject({
            findings: [{ id: 'f1', body: 'Fix this' }],
          })
          const index = read(sources.inputsRead)
          expect(index.items).toHaveLength(1)
          const batch = read(index.items![0]!.batchRead)
          expect(read(batch.bodyRead).text).toBe('Frozen task')
        }
        expect(() => reader.read({ ...raw, source: 'handoff_sources' })).toThrow(/workflow/u)
        const history = { ...raw, source: 'session_history' }
        expect(reader.read({ ...history, part: 'catalog' }).page.text).toContain('Frozen task')
        for (const row of outside) {
          expect(() =>
            reader.read({ ...history, part: 'message', messageId: row.userMessageId }),
          ).toThrow(/unauthorized/u)
          expect(() => reader.read({ ...raw, source: 'batch', batchId: row.batch.id })).toThrow(
            /authorization/u,
          )
          expect(() => reader.read({ ...raw, source: 'document', document: row.doc })).toThrow(
            /authorization/u,
          )
        }
        expect(() =>
          reader.read({ ...raw, source: 'document', document: doc('unlisted') }),
        ).toThrow(/authorization/u)
        expect(() => reader.read({ ...raw, source: 'cutoff', cutoffId, part: 'catalog' })).toThrow(
          /workflow/u,
        )
        expect(() => reader.read({ ...raw, source: 'search', query: 'Frozen' })).toThrow(
          /authorized/u,
        )
      } finally {
        reader.retire()
      }
    },
  )

  it('projects folded and inline answers while retaining literal user text and source identities', async () => {
    const { db, sessionId, settingsRevision } = await createSessionFixture()
    const repo = db.conversationRepository
    const tag = '<pact_outcome status="blocked"/>'
    for (let i = 0; i < 4; i++) {
      appendCompletedLeadTurn(
        db,
        sessionId,
        settingsRevision,
        'Example ' + tag,
        'Reply ' + i + '\n' + tag,
      )
    }
    const broker = new CrossAgentContextBroker({ conversations: repo })
    const handoff = await broker.collectHandoff({
      sessionId,
      targetAgentId: 'codex',
      targetRoleId: BUILTIN_ADVISOR_ROLE_ID,
      targetRolePersistence: 'ephemeral_cold',
      signal: new AbortController().signal,
    })
    const envelope = broker.buildPromptEnvelope({
      sessionId,
      message: { id: randomUUID(), content: 'Review' },
      comments: [],
      handoff,
    })
    expect(envelope.handoffSpine?.map((item) => item.preview)).toEqual([
      'Example ' + tag,
      'Reply 0',
    ])
    expect(envelope.handoffContext?.at(-1)?.content).toBe('Reply 3')
    expect(envelope.handoffContext?.at(-2)?.content).toBe('Example ' + tag)
    expect(handoff.sourceRefs).toHaveLength(8)
    expect(handoff.inlineBundles.at(-1)?.content).toBe('Reply 3\n' + tag)
  })

  it('fixes ephemeral_cold >8 MiB full-scan crash via bounded reverse-tail scan + initial request anchor', async () => {
    const f = await createSessionFixture()
    const repo = f.db.conversationRepository

    // Turn 0: initial user request anchor
    appendCompletedLeadTurn(
      f.db,
      f.sessionId,
      f.settingsRevision,
      'INITIAL GOAL: Redesign refresh token rotation without polling.',
      'Initial analysis noted.',
    )

    // Populate > 9 MiB total history across 18 large turns (exceeds 8 MiB HANDOFF_SAFETY_BYTES).
    const halfMeg = 'A'.repeat(520 * 1024)
    for (let i = 1; i <= 18; i += 1) {
      appendCompletedLeadTurn(
        f.db,
        f.sessionId,
        f.settingsRevision,
        `Turn ${i} prompt detail`,
        `Turn ${i} huge output: ${halfMeg}`,
      )
    }

    // Add a recent failed tool activity so recentActivitySummary picks it up.
    const latestMsgId = randomUUID()
    const latestStarted = repo.beginRun({
      sessionId: f.sessionId,
      clientMessageId: latestMsgId,
      content: 'Latest follow-up on refresh lock',
      expectedCommentsRevision: currentCommentsRevision(f.db, f.sessionId),
      commentIds: [],
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      roleSlug: LEAD_ROLE_ID,
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: f.settingsRevision,
      model: null,
      effort: null,
      route: { type: 'primary', agentId: 'claude' },
    })
    const latestTurnId = `turn-${latestStarted.run.id.slice(0, 8)}`
    repo.applyEvent(f.sessionId, latestStarted.run.id, {
      type: 'session.started',
      agentId: 'claude',
      nativeSessionId: `claude-sess-${f.sessionId.slice(0, 8)}`,
    })
    repo.applyEvent(f.sessionId, latestStarted.run.id, {
      type: 'turn.started',
      agentId: 'claude',
      turnId: latestTurnId,
    })
    repo.applyEvent(f.sessionId, latestStarted.run.id, {
      type: 'tool.started',
      agentId: 'claude',
      turnId: latestTurnId,
      toolCallId: 'tool-fail-1',
      toolName: 'Bash',
      title: 'pnpm test token-refresh',
    })
    repo.applyEvent(f.sessionId, latestStarted.run.id, {
      type: 'tool.completed',
      agentId: 'claude',
      turnId: latestTurnId,
      toolCallId: 'tool-fail-1',
      toolName: 'Bash',
      title: 'pnpm test token-refresh',
      outcome: 'failed',
      detail: 'AssertionError: expected 200 got 401 at token-refresh.test.ts:42',
    })
    repo.applyEvent(f.sessionId, latestStarted.run.id, {
      type: 'text.completed',
      agentId: 'claude',
      turnId: latestTurnId,
      outputId: `${latestStarted.run.id}:answer`,
      text: 'Latest concise Lead reply.',
    })
    repo.applyEvent(f.sessionId, latestStarted.run.id, {
      type: 'turn.completed',
      agentId: 'claude',
      turnId: latestTurnId,
      outcome: 'completed',
    })

    const broker = new CrossAgentContextBroker({ conversations: repo })
    const handoff = await broker.collectHandoff({
      sessionId: f.sessionId,
      targetAgentId: 'codex',
      signal: new AbortController().signal,
      targetRoleId: BUILTIN_ADVISOR_ROLE_ID,
      targetRolePersistence: 'ephemeral_cold',
    })

    expect(handoff.earlierOmittedCount).toBeGreaterThan(0)
    expect(handoff.inlineBundles.length).toBeGreaterThan(0)
    expect(handoff.inlineBundles.at(-1)?.content).toContain('Latest concise Lead reply.')
    expect(handoff.initialUserRequest?.content).toContain(
      'INITIAL GOAL: Redesign refresh token rotation without polling.',
    )
    expect(handoff.recentActivitySummary).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          toolName: 'Bash',
          title: 'pnpm test token-refresh',
          status: 'failed',
        }),
      ]),
    )

    const envelope = broker.buildPromptEnvelope({
      sessionId: f.sessionId,
      message: { id: randomUUID(), content: '@advisor review this' },
      comments: [],
      handoff,
    })
    const serialized = serializeAgentPromptEnvelope(envelope)
    expect(serialized).toContain('<pact_initial_request')
    expect(serialized).toContain('INITIAL GOAL: Redesign refresh token rotation without polling.')
    expect(serialized).toContain('<pact_recent_activity>')
    expect(serialized).toContain('pnpm test token-refresh')
    expect(serialized).toContain('<pact_handoff_spine>')
    expect(serialized).toContain('<pact_handoff_messages>')
  })

  it('clean_brief omits all prior history, persists contextMode, and defaults read-only delegate_role to clean_brief', async () => {
    const f = await createSessionFixture()
    const repo = f.db.conversationRepository

    const leadTurn = appendCompletedLeadTurn(
      f.db,
      f.sessionId,
      f.settingsRevision,
      'Earlier rabbit-hole polling patch discussion',
      'Earlier biased Lead conclusion about timers',
    )

    const broker = new CrossAgentContextBroker({ conversations: repo })
    const cleanHandoff = await broker.collectHandoff({
      sessionId: f.sessionId,
      targetAgentId: 'codex',
      signal: new AbortController().signal,
      targetRoleId: BUILTIN_ADVISOR_ROLE_ID,
      targetRolePersistence: 'ephemeral_cold',
      contextMode: 'clean_brief',
    })
    expect(cleanHandoff.contextMode).toBe('clean_brief')
    expect(cleanHandoff.inlineBundles).toEqual([])
    expect(cleanHandoff.spine).toEqual([])
    expect(cleanHandoff.sourceRefs).toEqual([])
    expect(cleanHandoff.initialUserRequest).toBeUndefined()
    expect(cleanHandoff.recentActivitySummary).toBeUndefined()

    // Direct clean_brief message persists contextMode on both user message, run, and assistant reply.
    const cleanMsgId = randomUUID()
    const cleanRun = repo.beginRun({
      sessionId: f.sessionId,
      clientMessageId: cleanMsgId,
      content: '@advisor check token-refresh.ts fresh',
      expectedCommentsRevision: currentCommentsRevision(f.db, f.sessionId),
      commentIds: [],
      agentId: 'codex',
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      roleSlug: 'advisor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      independentReview: true,
      settingsRevision: f.settingsRevision,
      model: null,
      effort: null,
      route: { type: 'agent', agentId: 'codex' },
    })
    expect(cleanRun.run.contextMode).toBe('clean_brief')
    const replay = {
      sessionId: f.sessionId,
      clientMessageId: cleanMsgId,
      content: '@advisor check token-refresh.ts fresh',
      expectedCommentsRevision: 0,
      commentIds: [],
      route: { type: 'agent' as const, agentId: 'codex' as const },
    }
    expect(repo.submittedRunReceipt({ ...replay, independentReview: true })).toBeDefined()
    expect(() => repo.submittedRunReceipt(replay)).toThrow(/different content/u)
    repo.applyEvent(f.sessionId, cleanRun.run.id, {
      type: 'session.started',
      agentId: 'codex',
      nativeSessionId: 'codex-cold-1',
    })
    repo.applyEvent(f.sessionId, cleanRun.run.id, {
      type: 'turn.started',
      agentId: 'codex',
      turnId: 't-1',
    })
    repo.applyEvent(f.sessionId, cleanRun.run.id, {
      type: 'text.completed',
      agentId: 'codex',
      turnId: 't-1',
      outputId: `${cleanRun.run.id}:answer`,
      text: 'Fresh single-flight recommendation.',
    })
    repo.applyEvent(f.sessionId, cleanRun.run.id, {
      type: 'turn.completed',
      agentId: 'codex',
      turnId: 't-1',
      outcome: 'completed',
    })

    const page = repo.readPage({ scope: 'messages', sessionId: f.sessionId })
    if (page.scope !== 'messages') throw new Error('Expected messages page')
    const userMsg = page.messages.find((m) => m.message.id === cleanMsgId)?.message
    const assistantMsg = page.messages.find(
      (m) => m.message.role === 'assistant' && m.message.runId === cleanRun.run.id,
    )?.message
    expect(userMsg?.contextMode).toBe('clean_brief')
    expect(assistantMsg?.contextMode).toBe('clean_brief')

    // Read-only delegate_role defaults to clean_brief when omitted.
    const leadTurn2 = repo.beginRun({
      sessionId: f.sessionId,
      clientMessageId: randomUUID(),
      content: 'Delegate a review to advisor',
      expectedCommentsRevision: currentCommentsRevision(f.db, f.sessionId),
      commentIds: [],
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      roleSlug: LEAD_ROLE_ID,
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: f.settingsRevision,
      model: null,
      effort: null,
      route: { type: 'primary', agentId: 'claude' },
    })
    const enq = repo.enqueueRoleDelegation({
      sessionId: f.sessionId,
      parentRunId: leadTurn2.run.id,
      rootUserMessageId: leadTurn2.run.userMessageId,
      nativeCallId: 'call-ro-default',
      roleSlug: 'advisor',
      goal: 'Audit token refresh',
      doneCriteria: 'Return concise findings',
    })
    expect(enq.ok).toBe(true)
    if (!enq.ok) throw new Error('Expected delegation ok')
    const stored = repo.getRoleDelegation(enq.delegationId)
    expect(stored?.contextMode).toBe('clean_brief')
    expect(leadTurn.runId).toBeTruthy()
  })

  it('scales dynamic L1 handoff budget cleanly by reported context window utilization', () => {
    expect(computeDynamicL1BudgetBytes(undefined, 'persistent')).toBe(CONTEXT_BROKER_L1_MAX_BYTES)
    expect(
      computeDynamicL1BudgetBytes(
        { contextUsedTokens: 10_000, contextWindowTokens: 200_000 },
        'ephemeral_cold',
      ),
    ).toBe(CONTEXT_BROKER_L1_MAX_BYTES)
    expect(
      computeDynamicL1BudgetBytes(
        { contextUsedTokens: 40_000, contextWindowTokens: 200_000 },
        'persistent',
      ),
    ).toBe(CONTEXT_BROKER_L1_EXPANDED_BYTES)
    expect(
      computeDynamicL1BudgetBytes(
        { contextUsedTokens: 100_000, contextWindowTokens: 200_000 },
        'persistent',
      ),
    ).toBe(CONTEXT_BROKER_L1_MAX_BYTES)
    expect(
      computeDynamicL1BudgetBytes(
        { contextUsedTokens: 140_000, contextWindowTokens: 200_000 },
        'persistent',
      ),
    ).toBe(CONTEXT_BROKER_L1_MODERATE_BYTES)
    expect(
      computeDynamicL1BudgetBytes(
        { contextUsedTokens: 170_000, contextWindowTokens: 200_000 },
        'persistent',
      ),
    ).toBe(CONTEXT_BROKER_L1_TIGHT_BYTES)
  })

  it('BoundedSourceReadQueue serializes 1 active + 3 waiting FIFO (4 total), rejects 5th, and handles abort/dispose', async () => {
    const queue = new BoundedSourceReadQueue()
    const order: number[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((done) => {
      releaseFirst = done
    })

    const p1 = queue.run(async () => {
      order.push(1)
      await firstGate
      return 'r1'
    })
    const p2 = queue.run(() => {
      order.push(2)
      return 'r2'
    })
    const abortCtrl = new AbortController()
    const p3 = queue.run(() => {
      order.push(3)
      return 'r3'
    }, abortCtrl.signal)
    const p4 = queue.run(() => {
      order.push(4)
      return 'r4'
    })

    expect(queue.activeCount).toBe(1)
    expect(queue.waitingCount).toBe(3)

    // 5th concurrent call immediately fails with SourceReadQueueFullError.
    await expect(queue.run(() => 'r5')).rejects.toBeInstanceOf(SourceReadQueueFullError)

    // Aborting waiter #3 frees a slot and rejects #3 cleanly.
    abortCtrl.abort()
    await expect(p3).rejects.toBeInstanceOf(SourceReadQueueAbortedError)
    expect(queue.waitingCount).toBe(2)

    // Now a new waiter #6 is admitted cleanly.
    const p6 = queue.run(() => {
      order.push(6)
      return 'r6'
    })
    expect(queue.waitingCount).toBe(3)

    releaseFirst()
    await expect(Promise.all([p1, p2, p4, p6])).resolves.toEqual(['r1', 'r2', 'r4', 'r6'])
    expect(order).toEqual([1, 2, 4, 6])
    expect(queue.activeCount).toBe(0)
    expect(queue.waitingCount).toBe(0)

    // Dispose rejects pending waiters cleanly while letting an already-admitted active call finish.
    let releaseBlock!: () => void
    const block = new Promise<void>((done) => {
      releaseBlock = done
    })
    const active = queue.run(async () => {
      await block
    })
    const pending = queue.run(() => 'never')
    queue.dispose('server_closed')
    await expect(pending).rejects.toBeInstanceOf(SourceReadQueueAbortedError)
    releaseBlock()
    await active
  })

  it('FrozenSourceReader supports 28 KiB document slices and session-isolated FTS5 keyword search', async () => {
    const f = await createSessionFixture()
    const repo = f.db.conversationRepository

    // Create a sibling session with a secret keyword that MUST NEVER leak into search!
    const siblingSession = f.db.sessionRepository.create(
      {
        id: randomUUID(),
        projectId: f.projectId,
        title: 'Sibling Session',
        createdAt: new Date().toISOString(),
      },
      {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('codex')],
      },
    )
    appendCompletedLeadTurn(
      f.db,
      siblingSession.session.id,
      siblingSession.session.settingsRevision,
      'Sibling secret zebra-token-leak-test',
      'Sibling answer zebra-token-leak-test',
    )

    // Target session turns: one searchable keyword turn + one post-snapshot turn.
    const t1 = appendCompletedLeadTurn(
      f.db,
      f.sessionId,
      f.settingsRevision,
      'Investigate zebra-token rotation bug in auth module',
      'Found single-flight lock bug in zebra-token handler.',
    )
    const maxSeqAfterT1 = repo.handoffRange(
      f.sessionId,
      'codex',
      BUILTIN_ADVISOR_ROLE_ID,
      'ephemeral_cold',
    ).throughSequence

    appendCompletedLeadTurn(
      f.db,
      f.sessionId,
      f.settingsRevision,
      'Post-snapshot message mentioning future-zebra-secret',
      'Future answer mentioning future-zebra-secret',
    )

    const grant = randomUUID()
    const reader = new FrozenSourceReader(
      { runId: t1.runId, grant },
      f.sessionId,
      repo,
      () => true,
      () => undefined,
      { allowSessionSearch: true, maxSearchSequence: maxSeqAfterT1 },
    )

    // 1. Search finds target session messages (never sibling session or post-snapshot messages).
    const hitPage = reader.read({
      runId: t1.runId,
      grant,
      source: 'search',
      query: 'zebra-token',
      limit: 5,
      offset: 0,
    })
    expect(hitPage.page.source).toBe('search')
    expect(Buffer.byteLength(JSON.stringify(hitPage.page), 'utf8')).toBeLessThanOrEqual(
      COLLABORATION_PAGE_BYTES,
    )
    const parsed: unknown = JSON.parse(hitPage.page.text)
    const rawHits: unknown =
      typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, 'hits') : undefined
    const parsedHits = Array.isArray(rawHits)
      ? rawHits.filter(
          (item): item is { messageId: string; snippet: string } =>
            typeof item === 'object' &&
            item !== null &&
            typeof Reflect.get(item, 'messageId') === 'string' &&
            typeof Reflect.get(item, 'snippet') === 'string',
        )
      : []
    expect(parsedHits.length).toBeGreaterThanOrEqual(2)
    expect(parsedHits.some((h) => h.snippet.includes('zebra-token'))).toBe(true)
    expect(parsedHits.some((h) => h.snippet.includes('zebra-token-leak-test'))).toBe(false)
    expect(Buffer.byteLength(hitPage.page.text, 'utf8')).toBeLessThanOrEqual(
      SESSION_SEARCH_MAX_BYTES,
    )

    // 2. Post-snapshot messages are strictly excluded by maxSearchSequence.
    const futurePage = reader.read({
      runId: t1.runId,
      grant,
      source: 'search',
      query: 'future-zebra-secret',
      offset: 0,
    })
    const parsedFuture: unknown = JSON.parse(futurePage.page.text)
    const futureHits: unknown =
      typeof parsedFuture === 'object' && parsedFuture !== null
        ? Reflect.get(parsedFuture, 'hits')
        : undefined
    expect(futureHits).toEqual([])

    // 3. clean_brief reader (allowSessionSearch: false) strictly blocks search!
    const cleanReader = new FrozenSourceReader(
      { runId: t1.runId, grant },
      f.sessionId,
      repo,
      () => true,
      () => undefined,
      { allowSessionSearch: false },
    )
    expect(() =>
      cleanReader.read({
        runId: t1.runId,
        grant,
        source: 'search',
        query: 'zebra-token',
        offset: 0,
      }),
    ).toThrow(/not authorized/i)

    // 4. Document slicing returns up to ~28 KiB UTF-8 per slice (single page for 24 KiB doc).
    const doc24k = 'x'.repeat(24 * 1024)
    const docRun = repo.beginRun({
      sessionId: f.sessionId,
      clientMessageId: randomUUID(),
      content: doc24k,
      expectedCommentsRevision: currentCommentsRevision(f.db, f.sessionId),
      commentIds: [],
      agentId: 'codex',
      settingsRevision: f.settingsRevision,
      model: null,
      effort: null,
    })
    const docBatch = repo.inputBatchForRun(docRun.run.id)!
    const docRef = repo.readFrozenInputBatch(docRun.run.id, docBatch.id).body!
    const docReader = new FrozenSourceReader(
      { runId: docRun.run.id, grant },
      f.sessionId,
      repo,
      () => true,
      () => docBatch.id,
    )
    const singleSlice = docReader.read({
      runId: docRun.run.id,
      grant,
      source: 'document',
      document: docRef,
      offset: 0,
    })
    expect(singleSlice.page.text.length).toBe(24 * 1024)
    expect(singleSlice.page.nextOffset).toBeNull()
    expect(Buffer.byteLength(singleSlice.page.text, 'utf8')).toBeLessThanOrEqual(
      FROZEN_SOURCE_DOCUMENT_SLICE_BYTES,
    )
  })

  it('rejects clean_brief on new write delegations, keeps delegated writers persistent with brief_on_demand, and suppresses root inputBatch grants when requested', async () => {
    const f = await createSessionFixture()
    const repo = f.db.conversationRepository

    const writeRoleId = randomUUID()
    const writeSession = f.db.sessionRepository.create(
      {
        id: randomUUID(),
        projectId: f.projectId,
        title: 'Write Role Clean Brief Session',
        createdAt: new Date().toISOString(),
      },
      {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [
          defaultBuiltInAdvisorRole('codex'),
          {
            id: writeRoleId,
            slug: 'implementer',
            isBuiltin: false,
            displayName: 'Implementer',
            specialty: 'Code edits',
            capability: 'write',
            agentId: 'codex',
            model: null,
            effort: null,
            speed: 'native',
            instructions: '',
            position: 1,
          },
        ],
      },
    )
    const sessionId = writeSession.session.id
    const rev = writeSession.session.settingsRevision
    const implRole = writeSession.session.settings.roles.find((r) => r.slug === 'implementer')!
    const persistedWriteRoleId = implRole.id

    // Turn 1: persistent write role completes an incremental_handoff turn (watermark = seq 0).
    const firstMsgId = randomUUID()
    const firstWriteRun = repo.beginRun({
      sessionId,
      clientMessageId: firstMsgId,
      content: '@implementer initial task',
      expectedCommentsRevision: currentCommentsRevision(f.db, sessionId),
      commentIds: [],
      agentId: 'codex',
      roleId: persistedWriteRoleId,
      roleSlug: 'implementer',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: rev,
      model: null,
      effort: null,
      route: { type: 'agent', agentId: 'codex' },
    })
    repo.applyEvent(sessionId, firstWriteRun.run.id, {
      type: 'session.started',
      agentId: 'codex',
      nativeSessionId: 'codex-impl-persist-1',
    })
    repo.applyEvent(sessionId, firstWriteRun.run.id, {
      type: 'turn.started',
      agentId: 'codex',
      turnId: 'impl-turn-1',
    })
    repo.applyEvent(sessionId, firstWriteRun.run.id, {
      type: 'text.completed',
      agentId: 'codex',
      turnId: 'impl-turn-1',
      outputId: `${firstWriteRun.run.id}:answer`,
      text: 'Implemented initial feature.',
    })
    repo.applyEvent(sessionId, firstWriteRun.run.id, {
      type: 'turn.completed',
      agentId: 'codex',
      turnId: 'impl-turn-1',
      outcome: 'completed',
    })
    const rangeAfterTurn1 = repo.handoffRange(
      sessionId,
      'codex',
      persistedWriteRoleId,
      'persistent',
    )
    expect(rangeAfterTurn1.afterSequence).toBe(0)
    const turn1Watermark = rangeAfterTurn1.afterSequence

    // Intermediate Lead turns occur that @implementer has NOT seen yet.
    appendCompletedLeadTurn(
      f.db,
      sessionId,
      rev,
      'Change requirement A in between',
      'Lead noted change A.',
    )

    // Lead receives a large root user message (creates an input batch) and attempts to delegate to
    // @implementer with explicit contextMode: 'clean_brief' -> MUST be rejected with invalid_arguments!
    const bigRootUserMsg = `Lead prompt with bias: ${'B'.repeat(20 * 1024)}`
    const leadTurn = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: bigRootUserMsg,
      expectedCommentsRevision: currentCommentsRevision(f.db, sessionId),
      commentIds: [],
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      roleSlug: LEAD_ROLE_ID,
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: rev,
      model: null,
      effort: null,
      route: { type: 'primary', agentId: 'claude' },
    })
    expect(repo.inputBatchForMessage(sessionId, leadTurn.run.userMessageId)).toBeTruthy()
    const obsoleteArgs = { contextMode: 'clean_brief' }
    const rejectedCleanWrite = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: leadTurn.run.id,
      rootUserMessageId: leadTurn.run.userMessageId,
      nativeCallId: 'call-write-clean-brief-rejected',
      roleSlug: 'implementer',
      goal: 'Independent clean edit',
      doneCriteria: 'Finish cleanly',
      ...obsoleteArgs,
    })
    expect(rejectedCleanWrite).toMatchObject({ ok: false, code: 'invalid_arguments' })

    // Normal write delegation omits contextMode -> always persistent + brief_on_demand.
    const enq = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: leadTurn.run.id,
      rootUserMessageId: leadTurn.run.userMessageId,
      nativeCallId: 'call-write-normal',
      roleSlug: 'implementer',
      goal: 'Persistent follow-up edit',
      doneCriteria: 'Finish cleanly',
    })
    expect(enq.ok).toBe(true)
    if (!enq.ok) throw new Error('Expected delegation ok')
    expect(repo.getRoleDelegation(enq.delegationId)?.rolePersistence).toBe('persistent')
    expect(repo.getRoleDelegation(enq.delegationId)?.contextMode).toBe('brief_on_demand')

    // Finish Lead turn so delegation can start.
    repo.applyEvent(sessionId, leadTurn.run.id, {
      type: 'session.started',
      agentId: 'claude',
      nativeSessionId: `claude-sess-${sessionId.slice(0, 8)}`,
    })
    repo.applyEvent(sessionId, leadTurn.run.id, {
      type: 'turn.started',
      agentId: 'claude',
      turnId: 'lead-t1',
    })
    repo.applyEvent(sessionId, leadTurn.run.id, {
      type: 'text.completed',
      agentId: 'claude',
      turnId: 'lead-t1',
      outputId: `${leadTurn.run.id}:answer`,
      text: 'Delegating to implementer.',
    })
    repo.applyEvent(sessionId, leadTurn.run.id, {
      type: 'turn.completed',
      agentId: 'claude',
      turnId: 'lead-t1',
      outcome: 'completed',
    })

    const waiting = repo.prepareDelegationApproval(enq.delegationId, true)
    expect(waiting).toBeTruthy()
    repo.recordDelegationDecision({
      sessionId,
      delegationId: enq.delegationId,
      decision: 'allow_once',
      isGitRepo: true,
      expectedPromptId: repo.getRoleDelegation(enq.delegationId)!.approvalPrompt!.promptId,
    })
    const started = repo.beginDelegatedSpecialistRun({
      delegationId: enq.delegationId,
      handoffSourceRefs: [],
      authorization: { mode: 'user_approved', isGitRepo: true },
    })
    expect(started.ok).toBe(true)
    if (!started.ok) throw new Error('Expected specialist start ok')
    // A persistent brief does not grant the root batch.
    expect(started.run.rolePersistence).toBe('persistent')
    expect(started.run.contextMode).toBe('brief_on_demand')
    expect(repo.readRunSources(started.run.id).items).toEqual([])

    // Complete persistent write run continuing the same native thread.
    repo.applyEvent(sessionId, started.run.id, {
      type: 'session.started',
      agentId: 'codex',
      nativeSessionId: 'codex-impl-persist-1',
    })
    repo.applyEvent(sessionId, started.run.id, {
      type: 'turn.started',
      agentId: 'codex',
      turnId: 'impl-turn-2',
    })
    repo.applyEvent(sessionId, started.run.id, {
      type: 'text.completed',
      agentId: 'codex',
      turnId: 'impl-turn-2',
      outputId: `${started.run.id}:answer`,
      text: 'Done persistently.',
    })
    repo.applyEvent(sessionId, started.run.id, {
      type: 'turn.completed',
      agentId: 'codex',
      turnId: 'impl-turn-2',
      outcome: 'completed',
    })

    // The brief must not consume Change A.
    const rangeAfterPersistentTurn = repo.handoffRange(
      sessionId,
      'codex',
      persistedWriteRoleId,
      'persistent',
    )
    expect(rangeAfterPersistentTurn.afterSequence).toBe(turn1Watermark)
    repo.recordNativeEffects(firstWriteRun.run.id, 'settled')
    repo.recordNativeEffects(started.run.id, 'settled')
    const ctx = repo.nativeContext(sessionId, 'codex', persistedWriteRoleId)!
    const rebound = repo.rebindOccupiedThreadToFork({
      sessionId,
      agentId: 'codex',
      roleId: persistedWriteRoleId,
      expectedGeneration: ctx.bindingGeneration!,
      expectedNativeSessionId: 'codex-impl-persist-1',
      newNativeSessionId: 'codex-impl-fork',
      continuationState: 'ready',
    })
    expect(rebound.committed).toBe(true)
    expect(
      repo.handoffRange(sessionId, 'codex', persistedWriteRoleId, 'persistent').afterSequence,
    ).toBe(turn1Watermark)

    const inherited = JSON.stringify(
      repo.readHandoffPage(
        sessionId,
        'codex',
        turn1Watermark,
        rangeAfterPersistentTurn.throughSequence,
        persistedWriteRoleId,
      ),
    )
    expect(inherited).toContain('Change requirement A in between')
    expect(inherited).toContain('Lead noted change A.')
    expect(inherited).not.toContain('Done persistently.')

    // CrossAgentContextBroker still suppresses inputBatchRef and images when suppressInputBatch is set (used by read-only clean_brief).
    const broker = new CrossAgentContextBroker({ conversations: repo })
    const cleanEnvelope = broker.buildPromptEnvelope({
      sessionId,
      message: { id: leadTurn.run.userMessageId, content: 'Goal only' },
      comments: [],
      pendingImages: [],
      suppressInputBatch: true,
    })
    expect(cleanEnvelope.inputBatchRef).toBeUndefined()
    expect(cleanEnvelope.message.images).toBeUndefined()
  })

  it('blocks SessionControlToolBroker read_session bypass on clean_brief direct @role turns and bounds search fallback to unbackfilled prefixes', async () => {
    const f = await createSessionFixture()
    const repo = f.db.conversationRepository

    const broker = new SessionControlToolBroker({
      sessions: f.db.sessionRepository,
      conversations: repo,
      projects: f.db.projectCatalogRepository,
    })
    const directCleanPort = broker.createPortForRun({
      sessionId: f.sessionId,
      runId: 'run-clean-direct',
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      subagentDepth: 0,
      isSideChat: false,
      hasReviewTool: false,
      contextMode: 'clean_brief',
      isTurnActive: () => true,
    })
    expect(directCleanPort).toBeUndefined()

    const directNormalPort = broker.createPortForRun({
      sessionId: f.sessionId,
      runId: 'run-normal-direct',
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      subagentDepth: 0,
      isSideChat: false,
      hasReviewTool: false,
      contextMode: 'incremental_handoff',
      isTurnActive: () => true,
    })
    expect(directNormalPort).toBeDefined()

    // Unbackfilled huge message: search fallback only inspects the bounded 64 KiB SQL prefix.
    const hugeBody = `${'P'.repeat(70 * 1024)} BEYOND_PREFIX_MARKER_XYZ`
    appendCompletedLeadTurn(f.db, f.sessionId, f.settingsRevision, 'short prompt', hugeBody)
    const beyondPrefix = repo.searchSessionMessages(f.sessionId, 'BEYOND_PREFIX_MARKER_XYZ')
    expect(beyondPrefix.hits).toEqual([])
    const withinPrefix = repo.searchSessionMessages(f.sessionId, 'short prompt')
    expect(withinPrefix.hits.length).toBeGreaterThanOrEqual(1)
  })
})
