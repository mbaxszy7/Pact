import { sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AgentAdapter, AgentPromptEnvelope, AgentRunInput } from '@pact/agent-runtime'
import type { NormalizedAgentEvent } from '@pact/contracts'

import { serializeAgentPromptEnvelope } from '@pact/agent-runtime'
import {
  BUILTIN_ADVISOR_ROLE_ID,
  LEAD_ROLE_ID,
  MAX_READ_ONLY_DELEGATIONS_PER_TURN,
  PACT_MCP_SERVER_NAMES,
  defaultBuiltInAdvisorRole,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'
import {
  workspaceChangeSets,
  workspaceFileChanges,
  agentEventJournal,
  roleDelegations,
} from '@pact/persistence/schema'

import * as deliveryLog from '../../diagnostics/utility-log'
import { ProjectFileReader } from '../project-file/project-file-reader'
import { RuntimePreparation } from '../runtime-preparation/runtime-preparation'
import { runDirectoryWorker } from '../workspace-changes/directory-worker.test-support'
import { WorkspaceChanges } from '../workspace-changes/workspace-changes'
import { AgentExecutionError, NativeThreadOccupiedError } from './agent-execution-error'
import {
  buildCompactArgsFingerprint,
  estimateStagedOutcomePayloadBytes,
} from './agy/frame-validator'
import { McpCallCorrelator } from './agy/mcp-correlator'
import { resolveClaudeTurnPolicy } from './claude/permissions-and-settings'
import { ClaudePlanCaptureCoordinator } from './claude/plan-capture-coordinator'
import { buildCodexStartupRequest } from './codex/types'
import { Conversation } from './conversation'
import { ConversationRuntimeCore } from './conversation-runtime-core'
import {
  canRebindIsolatedAdapterSlot,
  enqueueDelegationAndSettle,
  hasPendingIsolatedAdapterForNativeSession,
  resolveResendFreshDirectInputOrThrow,
  runAdapterKey,
  runAdapterSlotSuffix,
} from './conversation-types'
import { buildSpecialistTaskPrompt } from './coordinators/role-delegation-prompt'
import { RunExecutor } from './coordinators/run-executor'
import { CrossAgentContextBroker } from './cross-agent-context-broker'
import { NativePermissionWait } from './native-permission-wait'
import { NativeWorkingMemory } from './native-working-memory'
import { PactPeerToolServer } from './pact-peer-tool-server'

const openDbs: PactDatabase[] = []
const openFlows: Conversation[] = []
const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(openFlows.splice(0).map((flow) => flow.dispose().catch(() => undefined)))
  for (const db of openDbs.splice(0)) db.close()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
  vi.restoreAllMocks()
})

async function createFixture() {
  const db = await PactDatabase.open({
    filePath: ':memory:',
    migrationsFolder: resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle'),
  })
  openDbs.push(db)
  const dir = mkdtempSync(join(tmpdir(), 'pact-delegation-resume-'))
  tempDirs.push(dir)
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const createdAt = new Date().toISOString()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Delegation Resume Fixture',
    directoryPath: dir,
    kind: 'directory',
    createdAt,
  })
  const created = db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Delegation Resume Session', createdAt },
    {
      lead: { agentId: 'claude', model: null, effort: null },
      roles: [
        defaultBuiltInAdvisorRole('codex'),
        {
          id: randomUUID(),
          slug: 'coder',
          isBuiltin: false,
          displayName: 'Code Implementer',
          specialty: 'TypeScript implementation',
          capability: 'write',
          agentId: 'codex',
          model: null,
          effort: null,
          instructions: 'Implement fixes cleanly.',
          position: 1,
        },
      ],
    },
  )
  return {
    db,
    dir,
    projectId,
    sessionId: created.session.id,
    settingsRevision: created.session.settingsRevision,
    roles: created.session.settings.roles,
    createdAt,
  }
}

function beginLeadTurn(
  db: PactDatabase,
  sessionId: string,
  settingsRevision: number,
  content: string,
) {
  const drafts = db.conversationRepository.readPage({ scope: 'drafts', sessionId })
  const expectedCommentsRevision = drafts.scope === 'drafts' ? drafts.commentsRevision : 0
  const started = db.conversationRepository.beginRun({
    sessionId,
    clientMessageId: randomUUID(),
    content,
    expectedCommentsRevision,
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
  const nativeSessionId = `lead-sess-${sessionId.slice(0, 8)}`
  const nativeTurnId = `lead-turn-${started.run.id.slice(0, 8)}`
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
  return { run: started.run, nativeTurnId }
}

function completeLeadTurn(
  db: PactDatabase,
  sessionId: string,
  runId: string,
  nativeTurnId: string,
) {
  db.conversationRepository.applyEvent(sessionId, runId, {
    type: 'text.completed',
    agentId: 'claude',
    turnId: nativeTurnId,
    outputId: `${runId}:lead-out`,
    text: 'Delegated.',
  })
  db.conversationRepository.applyEvent(sessionId, runId, {
    type: 'turn.completed',
    agentId: 'claude',
    turnId: nativeTurnId,
    outcome: 'completed',
  })
}

function completeSpecialistDelegationRun(
  db: PactDatabase,
  sessionId: string,
  delegationId: string,
  nativeSessionId: string,
  summaryText: string,
) {
  const started = db.conversationRepository.beginDelegatedSpecialistRun({
    delegationId,
    authorization: { mode: 'auto', isGitRepo: true },
  })
  expect(started).toMatchObject({ ok: true })
  if (!started.ok) throw new Error('expected delegation start')
  const turnId = `spec-turn-${started.run.id.slice(0, 8)}`
  db.conversationRepository.applyEvent(sessionId, started.run.id, {
    type: 'session.started',
    agentId: 'codex',
    nativeSessionId,
  })
  db.conversationRepository.applyEvent(sessionId, started.run.id, {
    type: 'turn.started',
    agentId: 'codex',
    turnId,
  })
  db.conversationRepository.applyEvent(sessionId, started.run.id, {
    type: 'text.completed',
    agentId: 'codex',
    turnId,
    outputId: `${started.run.id}:out`,
    text: summaryText,
  })
  db.conversationRepository.applyEvent(sessionId, started.run.id, {
    type: 'turn.completed',
    agentId: 'codex',
    turnId,
    outcome: 'completed',
  })
  db.conversationRepository.recordNativeEffects(started.run.id, 'settled')
  db.conversationRepository.settleDelegatedSpecialistRun({
    delegationId,
    status: 'completed',
    outcomeKind: 'done',
    expectedSpecialistRunId: started.run.id,
    resultSummary: summaryText,
  })
  return started
}

function readPlanDetails(rows: readonly unknown[]): string[] {
  return rows.map((row) =>
    typeof row === 'object' && row !== null && typeof Reflect.get(row, 'detail') === 'string'
      ? String(Reflect.get(row, 'detail'))
      : '',
  )
}

function seedPeerChanges(
  { db, sessionId, projectId, dir, createdAt }: Awaited<ReturnType<typeof createFixture>>,
  runId: string,
) {
  db.drizzle
    .insert(workspaceChangeSets)
    .values({
      id: runId,
      runId: runId,
      sessionId,
      projectId,
      agentId: 'claude',
      root: dir,
      state: 'ready',
      fileCount: 1,
      createdAt,
      finalizedAt: createdAt,
    })
    .run()
  db.drizzle
    .insert(workspaceFileChanges)
    .values({
      changeSetId: runId,
      path: 'src/peer.ts',
      kind: 'modified',
      beforeBytes: 2,
      afterBytes: 4,
      beforeMode: 420,
      afterMode: 420,
      additions: 1,
      deletions: 1,
    })
    .run()
  db.drizzle
    .insert(agentEventJournal)
    .values({
      sessionId,
      runId: runId,
      sequence: db.conversationRepository.latestJournalSequence(sessionId)! + 1,
      eventType: 'workspace.round_undone',
      payload: JSON.stringify({
        changeSetId: runId,
        appliedFileCount: 1,
        files: [{ path: 'src/undo.ts', action: 'undo' }],
      }),
      createdAt,
    })
    .run()
}

describe('Read-only delegation resume via resumeDelegationId', () => {
  it.each(['unavailable', 'audit'])(
    'acknowledges a %s notice once without replaying later peer edits and Undo',
    async (gap) => {
      const f = await createFixture()
      const { db, sessionId, settingsRevision, dir } = f
      const repo = db.conversationRepository
      const lead = beginLeadTurn(db, sessionId, settingsRevision, 'Consult')
      const delegated = repo.enqueueRoleDelegation({
        sessionId,
        parentRunId: lead.run.id,
        rootUserMessageId: lead.run.userMessageId,
        nativeCallId: randomUUID(),
        roleSlug: 'advisor',
        goal: 'Inspect',
        doneCriteria: 'Reviewed',
      })
      if (!delegated.ok) throw Error(delegated.message)
      completeLeadTurn(db, sessionId, lead.run.id, lead.nativeTurnId)
      repo.reconcileLeadTurnDelegations(lead.run.id, { planSubmitted: false })
      const peer = completeSpecialistDelegationRun(
        db,
        sessionId,
        delegated.delegationId,
        randomUUID(),
        'Inspected',
      )
      const runId = peer.run.id
      if (gap === 'audit')
        repo.recordReadOnlyGitAuditResult({
          sessionId,
          runId,
          outcome: { status: 'modified', paths: ['src/a.ts'], pathHashes: [], totalCount: 1 },
        })
      else repo.recordWorkspaceRecordingUnavailable(runId, 'No recorder')
      const broker = new CrossAgentContextBroker({
        conversations: repo,
        workspaceChanges: new WorkspaceChanges(
          db.workspaceChangesRepository,
          db.sessionRepository,
          db.projectCatalogRepository,
          dir,
        ),
      })
      const deliver = () => {
        const env = broker.buildPromptEnvelope({
          sessionId,
          message: { id: lead.run.userMessageId, content: 'Verify' },
          comments: [],
        })
        const watermark = broker.prepareDelivery(
          lead.run,
          env,
          new AbortController().signal,
          broker.historyAccess(lead.run, env, true),
        )
        return { env, watermark }
      }
      const first = deliver()
      expect(first.env.workspaceCoverage).toBe('partial')
      expect(serializeAgentPromptEnvelope(first.env)).toContain('Inspect current files')
      expect(first.watermark).toBe(repo.latestJournalSequence(sessionId))
      expect(repo.advanceWorkspaceSyncWatermark(sessionId, 'claude', 1, first.watermark)).toBe(true)
      seedPeerChanges(f, runId)
      db.drizzle
        .insert(agentEventJournal)
        .values({
          sessionId,
          runId,
          eventType: 'workspace.changes_updated',
          sequence: repo.latestJournalSequence(sessionId)! + 1,
          payload: '{}',
          createdAt: f.createdAt,
        })
        .run()
      const next = deliver()
      expect(next.env.workspaceCoverage).toBeUndefined()
      expect(next.env.peerWorkspaceChanges).toHaveLength(1)
      expect(next.env.workspaceStateEvents).toHaveLength(1)
      expect(repo.advanceWorkspaceSyncWatermark(sessionId, 'claude', 1, next.watermark)).toBe(true)
      const last = deliver().env
      expect(last.peerWorkspaceChanges).toBeUndefined()
      expect(last.workspaceStateEvents).toBeUndefined()
    },
  )

  it.each([false, true])(
    'delivers fresh direct reader workspace updates unless independentReview=%s',
    async (independent) => {
      const f = await createFixture()
      const { db, sessionId, settingsRevision, dir } = f
      const repo = db.conversationRepository
      const peer = beginLeadTurn(db, sessionId, settingsRevision, 'Peer edits')
      completeLeadTurn(db, sessionId, peer.run.id, peer.nativeTurnId)
      seedPeerChanges(f, peer.run.id)
      const { run } = repo.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        agentId: 'codex',
        roleId: BUILTIN_ADVISOR_ROLE_ID,
        roleSlug: 'advisor',
        roleCapability: 'read_only',
        turnWriteAccess: 'read_only',
        content: '@advisor Review',
        independentReview: independent ? true : undefined,
        settingsRevision,
        model: null,
        effort: null,
        commentIds: [],
        expectedCommentsRevision: repo.read(sessionId).commentsRevision,
      })
      const broker = new CrossAgentContextBroker({
        conversations: repo,
        workspaceChanges: new WorkspaceChanges(
          db.workspaceChangesRepository,
          db.sessionRepository,
          db.projectCatalogRepository,
          dir,
        ),
      })
      const env = broker.buildPromptEnvelope({
        sessionId,
        message: { id: run.userMessageId, content: 'Review' },
        comments: [],
      })
      const access = broker.historyAccess(run, env, true)
      expect(broker.prepareDelivery(run, env, new AbortController().signal, access)).toBe(-1)
      expect(env.peerWorkspaceChanges?.[0]?.files[0]?.path).toBe(
        independent ? undefined : 'src/peer.ts',
      )
      const firstWsEvt = env.workspaceStateEvents?.[0]
      expect(
        firstWsEvt && firstWsEvt.kind !== 'checkpoint_worktree_forked'
          ? firstWsEvt.files[0]?.path
          : undefined,
      ).toBe(independent ? undefined : 'src/undo.ts')
    },
  )

  it.each(['direct', 'delegated'])(
    'syncs peer files and Undo independently of chat on %s native resume',
    async (kind) => {
      const f = await createFixture()
      const { db, sessionId, settingsRevision, dir } = f
      const repo = db.conversationRepository
      const lead = beginLeadTurn(db, sessionId, settingsRevision, 'Private original question')
      const enqueue = (
        parentRunId: string,
        rootUserMessageId: string,
        resumeDelegationId?: string,
      ) => {
        const result = repo.enqueueRoleDelegation({
          sessionId,
          parentRunId,
          rootUserMessageId,
          nativeCallId: randomUUID(),
          roleSlug: 'advisor',
          goal: 'Review',
          doneCriteria: 'Report',
          resumeDelegationId,
        })
        if (!result.ok) throw Error(result.message)
        return result.delegationId
      }
      const id = enqueue(lead.run.id, lead.run.userMessageId)
      completeLeadTurn(db, sessionId, lead.run.id, lead.nativeTurnId)
      const first = completeSpecialistDelegationRun(
        db,
        sessionId,
        id,
        'thread-1',
        'Initial findings',
      )
      const peer = beginLeadTurn(db, sessionId, settingsRevision, 'Check fixes')
      const nextId =
        kind === 'delegated' ? enqueue(peer.run.id, peer.run.userMessageId, id) : undefined
      completeLeadTurn(db, sessionId, peer.run.id, peer.nativeTurnId)
      seedPeerChanges(f, peer.run.id)
      const next = nextId
        ? repo.beginDelegatedSpecialistRun({
            delegationId: nextId,
            authorization: { mode: 'auto', isGitRepo: false },
          })
        : {
            ok: true as const,
            run: repo.beginRun({
              sessionId,
              clientMessageId: randomUUID(),
              agentId: 'codex',
              roleId: BUILTIN_ADVISOR_ROLE_ID,
              roleSlug: 'advisor',
              roleCapability: 'read_only',
              turnWriteAccess: 'read_only',
              content: '@advisor Check fixes',
              resumeFromRunId: first.run.id,
              settingsRevision,
              model: null,
              effort: null,
              commentIds: [],
              expectedCommentsRevision: repo.read(sessionId).commentsRevision,
            }).run,
          }
      if (!next.ok) throw Error(next.reason)
      const broker = new CrossAgentContextBroker({
        conversations: repo,
        workspaceChanges: new WorkspaceChanges(
          db.workspaceChangesRepository,
          db.sessionRepository,
          db.projectCatalogRepository,
          dir,
        ),
      })
      const log = vi.spyOn(deliveryLog, 'recordDiagnostic')
      const deliver = () => {
        const env = broker.buildPromptEnvelope({
          sessionId,
          message: { id: next.run.userMessageId, content: 'Check fixes' },
          comments: [],
          suppressInputBatch: true,
        })
        const access = broker.historyAccess(next.run, env, true)
        expect(access.history).toBeUndefined()
        expect(broker.prepareDelivery(next.run, env, new AbortController().signal, access)).toBe(-1)
        return env
      }
      const env = deliver()
      expect(env.peerWorkspaceChanges?.[0]?.files[0]?.path).toBe('src/peer.ts')
      const firstWsEvt = env.workspaceStateEvents?.[0]
      expect(
        firstWsEvt && firstWsEvt.kind !== 'checkpoint_worktree_forked'
          ? firstWsEvt.files[0]?.path
          : undefined,
      ).toBe('src/undo.ts')
      expect(env.handoffContext).toBeUndefined()
      expect(serializeAgentPromptEnvelope(env)).not.toContain('Private original question')
      const diagnostic = log.mock.calls.at(-1)![0]
      expect(diagnostic.contextDelivery).toMatchObject({
        invocation: kind,
        workspaceBasis: 'resume_run',
        workspaceCoverage: 'complete',
        peerFileCount: 1,
        workspaceEventCount: 1,
      })
      expect(JSON.stringify(diagnostic)).not.toContain('src/')
      // oxlint-disable-next-line typescript/unbound-method -- The page spy forwards its live WorkspaceChanges receiver.
      const original = WorkspaceChanges.prototype.readPage
      const pages = vi
        .spyOn(WorkspaceChanges.prototype, 'readPage')
        .mockImplementationOnce(function (this: WorkspaceChanges, input) {
          return { ...original.call(this, input), nextPath: 'src/peer.ts' }
        })
        .mockImplementationOnce(() => {
          throw Error('later page unavailable')
        })
      try {
        const partial = deliver()
        expect(partial.workspaceCoverage).toBe('partial')
        expect(serializeAgentPromptEnvelope(partial)).toContain('Inspect current files')
      } finally {
        pages.mockRestore()
      }
      repo.recordWorkspaceRecordingUnavailable(peer.run.id, 'Recorder at capacity')
      expect(deliver().workspaceCoverage).toBe('partial')
      db.drizzle.run(
        sql`DELETE FROM agent_event_journal WHERE run_id=${first.run.id} AND event_type='turn.started'`,
      )
      expect(serializeAgentPromptEnvelope(deliver())).toContain('Recheck the current files')
      expect(log.mock.calls.at(-1)![0].contextDelivery?.failure).toBe('workspace_basis_missing')
    },
  )

  it('freezes queued independent review intent and rejects a changed replay', async () => {
    const { db, sessionId, settingsRevision } = await createFixture()
    const repo = db.conversationRepository
    const lead = beginLeadTurn(db, sessionId, settingsRevision, 'Do not repeat')
    const clientMessageId = randomUUID(),
      owner = 'independent',
      content = '@advisor Inspect'
    const { inputId } = repo.writeConversationInput(
      { type: 'begin', sessionId, clientMessageId },
      owner,
    )
    repo.writeConversationInput(
      { type: 'append', sessionId, inputId, offset: 0, text: content },
      owner,
    )
    repo.writeConversationInput({ type: 'seal', sessionId, inputId }, owner)
    const input = {
      sessionId,
      clientMessageId,
      content: '',
      inputId,
      expectedCommentsRevision: repo.read(sessionId).commentsRevision,
      commentIds: [],
      route: { type: 'agent' as const, agentId: 'codex' as const },
      independentReview: true as const,
    }
    repo.receiveCollaborationInput(
      input,
      inputId,
      'codex',
      'next_round',
      owner,
      true,
      lead.run.id,
      { targetRoleId: BUILTIN_ADVISOR_ROLE_ID, targetRoleSlug: 'advisor' },
    )
    expect(
      repo.receivedInputReceipt(sessionId, clientMessageId, input, true, 'codex'),
    ).toBeDefined()
    expect(() =>
      repo.receivedInputReceipt(
        sessionId,
        clientMessageId,
        { ...input, independentReview: undefined },
        true,
        'codex',
      ),
    ).toThrow(/different input/u)
    completeLeadTurn(db, sessionId, lead.run.id, lead.nativeTurnId)
    repo.recordNativeEffects(lead.run.id, 'settled')
    const next = repo.beginRun({
      sessionId,
      clientMessageId,
      content,
      receivedInputId: clientMessageId,
      expectedCommentsRevision: repo.read(sessionId).commentsRevision,
      commentIds: [],
      agentId: 'codex',
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      roleSlug: 'advisor',
      roleCapability: 'read_only',
      turnWriteAccess: 'read_only',
      settingsRevision,
      model: null,
      effort: null,
    })
    expect(next.run.contextMode).toBe('clean_brief')
    expect(repo.message(clientMessageId, sessionId)?.contextMode).toBe('clean_brief')
  })

  it('chains Round 1 -> Round 2 -> Round 3 natively without touching native_agent_contexts and allows parallel fresh reviews', async () => {
    const { db, sessionId, settingsRevision } = await createFixture()
    const repo = db.conversationRepository

    // Round 1: Cold start @advisor
    const lead1 = beginLeadTurn(db, sessionId, settingsRevision, 'Review this PR')
    const d1 = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead1.run.id,
      rootUserMessageId: lead1.run.userMessageId,
      nativeCallId: 'call-r1',
      roleSlug: 'advisor',
      goal: 'Round 1 review',
      doneCriteria: 'List findings',
    })
    expect(d1.ok).toBe(true)
    if (!d1.ok) throw new Error('expected d1')
    completeLeadTurn(db, sessionId, lead1.run.id, lead1.nativeTurnId)

    const started1 = completeSpecialistDelegationRun(
      db,
      sessionId,
      d1.delegationId,
      'codex-review-thread-1',
      'Found 2 issues.',
    )
    expect(started1.resumeNativeSessionId).toBeUndefined()
    expect(repo.nativeContext(sessionId, 'codex', BUILTIN_ADVISOR_ROLE_ID)).toBeUndefined()

    // Round 2: Resume D1 + launch a separate fresh @advisor in parallel in the same Lead turn
    const lead2 = beginLeadTurn(db, sessionId, settingsRevision, 'Re-review after fixes')
    const d2 = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead2.run.id,
      rootUserMessageId: lead2.run.userMessageId,
      nativeCallId: 'call-r2-resume',
      roleSlug: 'advisor',
      goal: 'Round 2 re-review',
      doneCriteria: 'Verify findings fixed',
      resumeDelegationId: d1.delegationId,
    })
    expect(d2.ok).toBe(true)
    if (!d2.ok) throw new Error('expected d2')

    // Idempotent replay with identical resumeDelegationId succeeds; changed resumeDelegationId rejects.
    const d2Replay = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead2.run.id,
      rootUserMessageId: lead2.run.userMessageId,
      nativeCallId: 'call-r2-resume',
      roleSlug: 'advisor',
      goal: 'Round 2 re-review',
      doneCriteria: 'Verify findings fixed',
      resumeDelegationId: d1.delegationId,
    })
    expect(d2Replay).toMatchObject({
      ok: true,
      delegationId: d2.delegationId,
      idempotentReplay: true,
    })

    const d2Mismatch = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead2.run.id,
      rootUserMessageId: lead2.run.userMessageId,
      nativeCallId: 'call-r2-resume',
      roleSlug: 'advisor',
      goal: 'Round 2 re-review',
      doneCriteria: 'Verify findings fixed',
    })
    expect(d2Mismatch).toMatchObject({ ok: false, code: 'delegation_already_queued' })

    // Duplicate resume targeting the same review thread in the same turn is rejected with delegation_resume_busy.
    const d2Collision = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead2.run.id,
      rootUserMessageId: lead2.run.userMessageId,
      nativeCallId: 'call-r2-dup',
      roleSlug: 'advisor',
      goal: 'Another question on same thread',
      doneCriteria: 'Answer',
      resumeDelegationId: d1.delegationId,
    })
    expect(d2Collision).toMatchObject({
      ok: false,
      code: 'delegation_resume_busy',
      resumeFailure: 'thread_busy',
    })

    // A separate fresh @advisor (no resumeDelegationId) in the same turn is allowed in parallel!
    const d2ParallelFresh = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead2.run.id,
      rootUserMessageId: lead2.run.userMessageId,
      nativeCallId: 'call-r2-fresh',
      roleSlug: 'advisor',
      goal: 'Separate security audit',
      doneCriteria: 'Audit security',
    })
    expect(d2ParallelFresh.ok).toBe(true)

    completeLeadTurn(db, sessionId, lead2.run.id, lead2.nativeTurnId)

    expect(repo.getRoleDelegation(d2.delegationId)?.resumeFromDelegationId).toBe(d1.delegationId)

    const started2 = completeSpecialistDelegationRun(
      db,
      sessionId,
      d2.delegationId,
      'codex-review-thread-1',
      '1 minor issue left.',
    )
    expect(repo.resolveDelegationResumeForRun(started2.run)).toEqual({
      kind: 'resume',
      nativeSessionId: 'codex-review-thread-1',
    })
    expect(started2.resumeNativeSessionId).toBe('codex-review-thread-1')
    expect(started2.run.rolePersistence).toBe('ephemeral_cold')
    expect(repo.nativeContext(sessionId, 'codex', BUILTIN_ADVISOR_ROLE_ID)).toBeUndefined()

    // Round 3: Chain from D2 -> resolves the exact same nativeSessionId and detects collision if D1 is also targeted
    const lead3 = beginLeadTurn(db, sessionId, settingsRevision, 'Final verification')
    const d3 = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead3.run.id,
      rootUserMessageId: lead3.run.userMessageId,
      nativeCallId: 'call-r3-chain',
      roleSlug: 'advisor',
      goal: 'Round 3 final check',
      doneCriteria: 'Accept or report remaining bug',
      resumeDelegationId: d2.delegationId,
    })
    expect(d3.ok).toBe(true)
    expect(d3).toMatchObject({ ok: true })
    if (!d3.ok) throw new Error(`expected d3: ${JSON.stringify(d3)}`)

    // Trying to also resume D1 while D3 (resuming D2 on the SAME nativeSessionId chain) is queued rejects!
    const d3ChainCollision = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead3.run.id,
      rootUserMessageId: lead3.run.userMessageId,
      nativeCallId: 'call-r3-d1-collision',
      roleSlug: 'advisor',
      goal: 'Also resume D1',
      doneCriteria: 'Done',
      resumeDelegationId: d1.delegationId,
    })
    expect(d3ChainCollision).toMatchObject({ ok: false, code: 'delegation_resume_busy' })
    completeLeadTurn(db, sessionId, lead3.run.id, lead3.nativeTurnId)
    const started3 = repo.beginDelegatedSpecialistRun({
      delegationId: d3.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    expect(started3.ok).toBe(true)
    if (!started3.ok) throw new Error('expected started3')
    expect(repo.resolveDelegationResumeForRun(started3.run)).toEqual({
      kind: 'resume',
      nativeSessionId: 'codex-review-thread-1',
    })
  })

  it('rejects invalid resumeDelegationId targets (write role, unknown ID, incomplete, CLI changed)', async () => {
    const { db, sessionId, settingsRevision, roles } = await createFixture()
    const repo = db.conversationRepository

    const lead1 = beginLeadTurn(db, sessionId, settingsRevision, 'Initial review')
    const d1 = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead1.run.id,
      rootUserMessageId: lead1.run.userMessageId,
      nativeCallId: 'call-1',
      roleSlug: 'advisor',
      goal: 'Review',
      doneCriteria: 'Done',
    })
    expect(d1.ok).toBe(true)
    if (!d1.ok) throw new Error('expected d1')

    const resumeIncomplete = repo.validateRoleDelegation({
      sessionId,
      parentRunId: lead1.run.id,
      rootUserMessageId: lead1.run.userMessageId,
      roleSlug: 'advisor',
      goal: 'Re-review',
      doneCriteria: 'Done',
      resumeDelegationId: d1.delegationId,
    })
    expect(resumeIncomplete).toMatchObject({ ok: false, code: 'invalid_arguments' })

    const resumeUnknown = repo.validateRoleDelegation({
      sessionId,
      parentRunId: lead1.run.id,
      rootUserMessageId: lead1.run.userMessageId,
      roleSlug: 'advisor',
      goal: 'Re-review',
      doneCriteria: 'Done',
      resumeDelegationId: randomUUID(),
    })
    expect(resumeUnknown).toMatchObject({ ok: false, code: 'invalid_arguments' })

    completeLeadTurn(db, sessionId, lead1.run.id, lead1.nativeTurnId)
    completeSpecialistDelegationRun(db, sessionId, d1.delegationId, 'codex-rev-1', 'Done')

    const lead2 = beginLeadTurn(db, sessionId, settingsRevision, 'Next turn')
    const writeResume = repo.validateRoleDelegation({
      sessionId,
      parentRunId: lead2.run.id,
      rootUserMessageId: lead2.run.userMessageId,
      roleSlug: 'coder',
      goal: 'Fix',
      doneCriteria: 'Fixed',
      resumeDelegationId: d1.delegationId,
    })
    expect(writeResume).toMatchObject({ ok: false, code: 'invalid_arguments' })
    completeLeadTurn(db, sessionId, lead2.run.id, lead2.nativeTurnId)

    const switchedRoles = roles.map((r) =>
      r.id === BUILTIN_ADVISOR_ROLE_ID ? Object.assign({}, r, { agentId: 'claude' as const }) : r,
    )
    const updated = db.sessionRepository.saveSettings(
      sessionId,
      {
        lead: { agentId: 'claude', model: null, effort: null, permissionMode: 'auto' },
        roles: switchedRoles,
      },
      settingsRevision,
    )
    const lead3 = beginLeadTurn(db, sessionId, updated.session.settingsRevision, 'After CLI switch')
    const cliChanged = repo.validateRoleDelegation({
      sessionId,
      parentRunId: lead3.run.id,
      rootUserMessageId: lead3.run.userMessageId,
      roleSlug: 'advisor',
      goal: 'Re-review',
      doneCriteria: 'Done',
      resumeDelegationId: d1.delegationId,
    })
    expect(cliChanged).toMatchObject({
      ok: false,
      code: 'invalid_arguments',
      resumeFailure: 'source_cli_changed',
    })
  })

  it('passes resolved nativeSessionId through RunExecutor and handles context_resume_failed cleanly without polluting native_agent_contexts', async () => {
    const { db, dir, sessionId, settingsRevision, createdAt } = await createFixture()
    const repo = db.conversationRepository

    const lead1 = beginLeadTurn(db, sessionId, settingsRevision, 'Round 1')
    const d1 = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead1.run.id,
      rootUserMessageId: lead1.run.userMessageId,
      nativeCallId: 'c1',
      roleSlug: 'advisor',
      goal: 'Audit module',
      doneCriteria: 'Report bugs',
    })
    if (!d1.ok) throw new Error('expected d1')
    completeLeadTurn(db, sessionId, lead1.run.id, lead1.nativeTurnId)
    completeSpecialistDelegationRun(db, sessionId, d1.delegationId, 'codex-rev-42', 'Found bug #1')

    const observedPreflightSessionIds: Array<string | undefined> = []
    const observedSendSessionIds: Array<string | undefined> = []
    let failNextWithResumeError = false

    const fakeCodexAdapter: AgentAdapter = {
      id: 'codex',
      async probe() {
        return { id: 'codex', available: true }
      },
      preflightPrompt(input) {
        observedPreflightSessionIds.push(input.nativeSessionId)
      },
      async *run(input: AgentRunInput): AsyncIterable<NormalizedAgentEvent> {
        observedSendSessionIds.push(input.nativeSessionId)
        if (failNextWithResumeError) {
          throw new AgentExecutionError(
            'context_resume_failed',
            'Previous native thread was not found on disk.',
            false,
          )
        }
        const sid = input.nativeSessionId ?? 'fresh-thread'
        const tid = `turn-${input.runId.slice(0, 8)}`
        input.host?.lifecycle?.recordDispatch?.('accepted', sid)
        yield { type: 'session.started', agentId: 'codex', nativeSessionId: sid }
        yield { type: 'turn.started', agentId: 'codex', turnId: tid }
        yield {
          type: 'text.completed',
          agentId: 'codex',
          turnId: tid,
          outputId: `${input.runId}:text`,
          text: 'Verified bug #1 is fixed.',
        }
        yield { type: 'turn.completed', agentId: 'codex', turnId: tid, outcome: 'completed' }
        input.host?.effects?.reportNativeEffects?.({
          runId: input.runId,
          generation: input.nativeGeneration ?? '',
          state: 'settled',
          reason: 'native_work_drained',
        })
      },
      async dispose() {},
    }

    const preparation = new RuntimePreparation(db.runtimePreparationRepository)
    vi.spyOn(preparation, 'inspectReadiness').mockResolvedValue({
      ok: true,
      value: {
        firstUse: false,
        agents: [
          { agentId: 'codex', state: 'ready', executablePath: '/bin/codex', checkedAt: createdAt },
          {
            agentId: 'claude',
            state: 'ready',
            executablePath: '/bin/claude',
            checkedAt: createdAt,
          },
        ],
      },
    })
    let executed: RunExecutor | undefined
    const flow = new Conversation(
      db.conversationRepository,
      db.sessionRepository,
      db.projectCatalogRepository,
      preparation,
      new ProjectFileReader(db.sessionRepository, db.projectCatalogRepository, runDirectoryWorker),
    )
    openFlows.push(flow)

    vi.spyOn(ConversationRuntimeCore.prototype, 'adapterFor').mockResolvedValue(fakeCodexAdapter)
    const executeSpy = vi.spyOn(RunExecutor.prototype, 'execute')
    const capturedCore = Reflect.get(flow, 'core')
    const capturedExecutor = Reflect.get(flow, 'executor')
    if (
      capturedExecutor instanceof RunExecutor &&
      capturedCore instanceof ConversationRuntimeCore
    ) {
      executed = capturedExecutor
    }
    expect(executed).toBeDefined()
    expect(executeSpy).toBeDefined()

    const lead2 = beginLeadTurn(db, sessionId, settingsRevision, 'Round 2')
    const d2 = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead2.run.id,
      rootUserMessageId: lead2.run.userMessageId,
      nativeCallId: 'c2',
      roleSlug: 'advisor',
      goal: 'Re-verify fix',
      doneCriteria: 'Confirm bug #1 fixed',
      resumeDelegationId: d1.delegationId,
    })
    if (!d2.ok) throw new Error('expected d2')
    completeLeadTurn(db, sessionId, lead2.run.id, lead2.nativeTurnId)

    const started2 = repo.beginDelegatedSpecialistRun({
      delegationId: d2.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    expect(started2.ok).toBe(true)
    if (!started2.ok) throw new Error('expected started2')

    const settings = db.sessionRepository.findSettingsRevision(sessionId, settingsRevision)!
    const prompt = buildSpecialistTaskPrompt({
      targetRoleSlug: 'advisor',
      targetRoleDisplayName: 'Chief Advisor',
      goal: 'Re-verify fix',
      doneCriteria: 'Confirm bug #1 fixed',
      contextRefs: [],
      suggestedPaths: [],
      turnWriteAccess: 'read_only',
      resumedFromDelegation: true,
    })
    expect(prompt).toContain('Resuming your previous delegated review thread')

    const makeEnvelope = (messageId: string): AgentPromptEnvelope => ({
      version: 'pact-agent-prompt-v1',
      sessionId,
      targetAgentId: 'codex',
      message: { id: messageId, content: prompt },
      comments: [],
      handoffContext: [],
      contextMode: 'clean_brief',
    })

    await executed!.execute(
      started2.run,
      makeEnvelope(started2.run.userMessageId),
      dir,
      { ...settings, roles: [started2.executionRole] },
      { claude: '/bin/claude', codex: '/bin/codex', agy: '/bin/agy' },
    )

    await vi.waitFor(() => {
      const finished2 = repo.findRun(started2.run.id)
      expect(finished2?.status).toBe('completed')
      expect(finished2?.nativeEffectsState).toBe('settled')
    })
    expect(observedPreflightSessionIds).toEqual(['codex-rev-42'])
    expect(observedSendSessionIds).toEqual(['codex-rev-42'])
    expect(repo.findRun(started2.run.id)?.nativeSessionId).toBe('codex-rev-42')
    expect(repo.nativeContext(sessionId, 'codex', BUILTIN_ADVISOR_ROLE_ID)).toBeUndefined()

    // Round 3: Simulate context_resume_failed when native thread disappeared from disk
    repo.settleDelegatedSpecialistRun({
      delegationId: d2.delegationId,
      status: 'completed',
      outcomeKind: 'done',
      expectedSpecialistRunId: started2.run.id,
      resultSummary: 'Verified.',
    })
    failNextWithResumeError = true
    const lead3 = beginLeadTurn(db, sessionId, settingsRevision, 'Round 3')
    const d3 = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead3.run.id,
      rootUserMessageId: lead3.run.userMessageId,
      nativeCallId: 'c3',
      roleSlug: 'advisor',
      goal: 'Round 3 check',
      doneCriteria: 'Confirm',
      resumeDelegationId: d2.delegationId,
    })
    expect(d3).toMatchObject({ ok: true })
    if (!d3.ok) throw new Error(`expected d3: ${JSON.stringify(d3)}`)
    completeLeadTurn(db, sessionId, lead3.run.id, lead3.nativeTurnId)

    const started3 = repo.beginDelegatedSpecialistRun({
      delegationId: d3.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!started3.ok) throw new Error('expected started3')

    await executed!.execute(
      started3.run,
      makeEnvelope(started3.run.userMessageId),
      dir,
      { ...settings, roles: [started3.executionRole] },
      { claude: '/bin/claude', codex: '/bin/codex', agy: '/bin/agy' },
    )
    await vi.waitFor(() => {
      expect(repo.findRun(started3.run.id)?.status).toBe('failed')
    })
    const failedRun = repo.findRun(started3.run.id)!
    expect(failedRun.failureKind).toBe('context_resume_failed')
    expect(failedRun.failureMessage).toBe('Previous native thread was not found on disk.')
    expect(repo.nativeContext(sessionId, 'codex', BUILTIN_ADVISOR_ROLE_ID)).toBeUndefined()
  })

  it('persists only Codex delegated read-only specialist runs while keeping clarification Lead and clean_brief write runs ephemeral', () => {
    const toolConfig = { config: {}, nativePolicy: {} }
    const sessionId = randomUUID()
    const baseInput: AgentRunInput = {
      runId: randomUUID(),
      sessionId,
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      roleCapability: 'read_only',
      turnWriteAccess: 'read_only',
      rolePersistence: 'ephemeral_cold',
      permissionMode: 'auto',
      peerAssistanceAllowed: false,
      model: null,
      effort: null,
      cwd: '/tmp/repo',
      promptEnvelope: {
        version: 'pact-agent-prompt-v1',
        sessionId,
        targetAgentId: 'codex',
        message: { id: randomUUID(), content: 'Review' },
        comments: [],
        handoffContext: [],
      },
    }

    // Delegated read-only specialist -> persisted so future rounds can thread/resume.
    const delegatedReadOnly = buildCodexStartupRequest(
      { ...baseInput, delegationId: randomUUID(), persistNativeThread: true },
      toolConfig,
      true,
    )
    expect(delegatedReadOnly.method).toBe('thread/start')
    expect(delegatedReadOnly.params.ephemeral).toBe(false)

    // Silent Lead clarification micro-turn shares delegationId + ephemeral_cold -> MUST stay ephemeral.
    const silentLeadClarification = buildCodexStartupRequest(
      {
        ...baseInput,
        delegationId: randomUUID(),
        roleId: LEAD_ROLE_ID,
      },
      toolConfig,
      true,
    )
    expect(silentLeadClarification.method).toBe('thread/start')
    expect(silentLeadClarification.params.ephemeral).toBe(true)

    // Writable write-access delegation ALWAYS stays persistent (ephemeral: false), even with legacy ephemeral_cold flag.
    const writeDelegation = buildCodexStartupRequest(
      {
        ...baseInput,
        delegationId: randomUUID(),
        roleId: randomUUID(),
        roleCapability: 'write',
        rolePersistence: 'persistent',
        persistNativeThread: true,
        turnWriteAccess: 'write',
      },
      toolConfig,
      false,
    )
    expect(writeDelegation.method).toBe('thread/start')
    expect(writeDelegation.params.ephemeral).toBe(false)

    // Standalone read-only /review on a writable role -> MUST stay ephemeral.
    const standaloneReviewOnWriteRole = buildCodexStartupRequest(
      {
        ...baseInput,
        roleId: randomUUID(),
        roleCapability: 'write',
        turnWriteAccess: 'read_only',
      },
      toolConfig,
      true,
    )
    expect(standaloneReviewOnWriteRole.method).toBe('thread/start')
    expect(standaloneReviewOnWriteRole.params.ephemeral).toBe(true)

    // Non-delegated direct @advisor in main session -> MUST persist for future follow-up/Lead reuse.
    const nonDelegatedMain = buildCodexStartupRequest(
      { ...baseInput, persistNativeThread: true },
      toolConfig,
      true,
    )
    expect(nonDelegatedMain.method).toBe('thread/start')
    expect(nonDelegatedMain.params.ephemeral).toBe(false)

    // Direct @advisor in side chat or strictFrozenReadOnly -> MUST stay ephemeral.
    const nonDelegatedSideChat = buildCodexStartupRequest(
      { ...baseInput, isSideChat: true },
      toolConfig,
      true,
    )
    expect(nonDelegatedSideChat.method).toBe('thread/start')
    expect(nonDelegatedSideChat.params.ephemeral).toBe(true)

    const nonDelegatedFrozen = buildCodexStartupRequest(
      { ...baseInput, strictFrozenReadOnly: true },
      toolConfig,
      true,
    )
    expect(nonDelegatedFrozen.method).toBe('thread/start')
    expect(nonDelegatedFrozen.params.ephemeral).toBe(true)

    // Resumed specialist -> thread/resume.
    const delegatedResumed = buildCodexStartupRequest(
      { ...baseInput, delegationId: randomUUID(), nativeSessionId: 'codex-rev-99' },
      toolConfig,
      true,
    )
    expect(delegatedResumed.method).toBe('thread/resume')
    expect(delegatedResumed.params.threadId).toBe('codex-rev-99')
  })

  it('never passes specialist nativeSessionId to a silent Lead clarification run (same CLI or cross-CLI) while resuming specialist after answer', async () => {
    const { db, sessionId, settingsRevision } = await createFixture()
    const repo = db.conversationRepository

    const lead1 = beginLeadTurn(db, sessionId, settingsRevision, 'Round 1')
    const d1 = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead1.run.id,
      rootUserMessageId: lead1.run.userMessageId,
      nativeCallId: 'clarify-c1',
      roleSlug: 'advisor',
      goal: 'Audit auth',
      doneCriteria: 'List findings',
    })
    if (!d1.ok) throw new Error('expected d1')
    completeLeadTurn(db, sessionId, lead1.run.id, lead1.nativeTurnId)
    completeSpecialistDelegationRun(db, sessionId, d1.delegationId, 'codex-thread-clarify', 'Done')

    // Round 2 resumed delegation + parallel sibling so fanoutBatchId is set (enabling silent Lead clarification).
    const lead2 = beginLeadTurn(db, sessionId, settingsRevision, 'Round 2')
    const d2 = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead2.run.id,
      rootUserMessageId: lead2.run.userMessageId,
      nativeCallId: 'clarify-c2',
      roleSlug: 'advisor',
      goal: 'Re-review auth',
      doneCriteria: 'Verify fixed',
      resumeDelegationId: d1.delegationId,
    })
    const d2Sibling = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead2.run.id,
      rootUserMessageId: lead2.run.userMessageId,
      nativeCallId: 'clarify-c2-sib',
      roleSlug: 'advisor',
      goal: 'Separate check',
      doneCriteria: 'Done',
    })
    if (!d2.ok || !d2Sibling.ok) throw new Error('expected d2 and sibling')
    completeLeadTurn(db, sessionId, lead2.run.id, lead2.nativeTurnId)

    const started2 = repo.beginDelegatedSpecialistRun({
      delegationId: d2.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!started2.ok) throw new Error('expected started2')
    expect(repo.resolveDelegationResumeForRun(started2.run)).toEqual({
      kind: 'resume',
      nativeSessionId: 'codex-thread-clarify',
    })

    // Specialist finishes and asks Lead a question -> silent Lead clarification run is created.
    const specTurnId = `spec-turn-${started2.run.id.slice(0, 8)}`
    repo.applyEvent(sessionId, started2.run.id, {
      type: 'session.started',
      agentId: 'codex',
      nativeSessionId: 'codex-thread-clarify',
    })
    repo.applyEvent(sessionId, started2.run.id, {
      type: 'turn.started',
      agentId: 'codex',
      turnId: specTurnId,
    })
    repo.applyEvent(sessionId, started2.run.id, {
      type: 'turn.completed',
      agentId: 'codex',
      turnId: specTurnId,
      outcome: 'completed',
    })
    repo.recordDelegationClarification({
      delegationId: d2.delegationId,
      expectedSpecialistRunId: started2.run.id,
      status: 'pending_lead',
      question: 'Should we keep backwards compatibility?',
    })
    const clarification = repo.beginFanoutClarificationLeadRun({
      delegationId: d2.delegationId,
      expectedLeadAgentId: 'claude',
      expectedSettingsRevision: settingsRevision,
    })
    expect(clarification).toBeDefined()
    expect(clarification!.run.roleId).toBe(LEAD_ROLE_ID)
    expect(clarification!.run.delegationId).toBe(d2.delegationId)
    expect(clarification!.run.rolePersistence).toBe('ephemeral_cold')
    // Cross-CLI silent Lead clarification MUST NOT resolve the specialist's Codex nativeSessionId.
    expect(repo.resolveDelegationResumeForRun(clarification!.run)).toEqual({ kind: 'fresh' })
    // Even if Lead uses the SAME CLI (codex), a Lead clarification run MUST NOT resolve it.
    expect(
      repo.resolveDelegationResumeForRun({
        ...clarification!.run,
        agentId: 'codex',
      }),
    ).toEqual({ kind: 'fresh' })
  })

  it('isolates and evicts per-run Codex adapters for single and parallel delegated read-only runs', () => {
    const sessionId = randomUUID()
    const runId = randomUUID()
    const delegationId = randomUUID()

    const singleCodexSpecialist = {
      id: runId,
      sessionId,
      agentId: 'codex' as const,
      fanoutBatchId: undefined,
      delegationId,
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      roleCapability: 'read_only' as const,
      turnWriteAccess: 'read_only' as const,
      rolePersistence: 'ephemeral_cold' as const,
    }
    expect(runAdapterSlotSuffix(singleCodexSpecialist)).toBe(`run:${runId}`)
    expect(
      runAdapterKey(sessionId, 'codex', null, runId, {
        delegationId,
        roleId: BUILTIN_ADVISOR_ROLE_ID,
        roleCapability: 'read_only',
        turnWriteAccess: 'read_only',
        rolePersistence: 'ephemeral_cold',
      }),
    ).toBe(`${sessionId}:codex:run:${runId}`)

    for (const agentId of ['claude', 'codex', 'agy'] as const) {
      const specialist = { ...singleCodexSpecialist, agentId }
      expect(runAdapterSlotSuffix({ ...specialist, fanoutBatchId: 'batch-1' })).toBe(`run:${runId}`)
      expect(runAdapterSlotSuffix({ ...specialist, roleId: LEAD_ROLE_ID })).toBe(`run:${runId}`)
      const writer = {
        ...specialist,
        rolePersistence: 'persistent' as const,
        roleCapability: 'write' as const,
        turnWriteAccess: 'write' as const,
      }
      expect(runAdapterSlotSuffix(writer)).toBe(`role:${writer.roleId}`)
      expect(runAdapterSlotSuffix({ ...writer, id: randomUUID() })).toBe(
        runAdapterSlotSuffix(writer),
      )
      expect(runAdapterSlotSuffix({ ...writer, roleId: LEAD_ROLE_ID })).toBeUndefined()
      expect(runAdapterSlotSuffix({ ...writer, roleId: randomUUID() })).not.toBe(
        runAdapterSlotSuffix(writer),
      )
    }
  })

  it('blocks resuming unconfirmed/interrupted/abandoned prior attempts on the same thread while allowing settled/unsent and independent threads', async () => {
    const { db, sessionId, settingsRevision } = await createFixture()
    const repo = db.conversationRepository

    // Create two independent completed reviews: A (thread-A) and C (thread-C).
    const lead1 = beginLeadTurn(db, sessionId, settingsRevision, 'Initial reviews')
    const dA = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead1.run.id,
      rootUserMessageId: lead1.run.userMessageId,
      nativeCallId: 'unconf-a',
      roleSlug: 'advisor',
      goal: 'Audit A',
      doneCriteria: 'Done',
    })
    const dC = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead1.run.id,
      rootUserMessageId: lead1.run.userMessageId,
      nativeCallId: 'unconf-c',
      roleSlug: 'advisor',
      goal: 'Audit C',
      doneCriteria: 'Done',
    })
    if (!dA.ok || !dC.ok) throw new Error('expected dA and dC')
    completeLeadTurn(db, sessionId, lead1.run.id, lead1.nativeTurnId)
    const startedA = completeSpecialistDelegationRun(
      db,
      sessionId,
      dA.delegationId,
      'thread-A',
      'Done A',
    )
    completeSpecialistDelegationRun(db, sessionId, dC.delegationId, 'thread-C', 'Done C')

    // Case 1: Confirmed unsent failure on B (not_sent / not_dispatched) MUST allow resuming A again.
    const lead2 = beginLeadTurn(db, sessionId, settingsRevision, 'Attempt B unsent')
    const dB = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead2.run.id,
      rootUserMessageId: lead2.run.userMessageId,
      nativeCallId: 'unconf-b',
      roleSlug: 'advisor',
      goal: 'Re-review A',
      doneCriteria: 'Done',
      resumeDelegationId: dA.delegationId,
    })
    if (!dB.ok) throw new Error('expected dB')
    completeLeadTurn(db, sessionId, lead2.run.id, lead2.nativeTurnId)
    const startedB = repo.beginDelegatedSpecialistRun({
      delegationId: dB.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!startedB.ok) throw new Error('expected startedB')
    db.drizzle.run(
      sql`UPDATE agent_runs
          SET status = 'failed', native_session_id = 'thread-A', dispatch_phase = 'not_sent',
              native_effects_state = 'not_dispatched', native_outcome = NULL
          WHERE id = ${startedB.run.id}`,
    )
    repo.settleDelegatedSpecialistRun({
      delegationId: dB.delegationId,
      status: 'failed',
      expectedSpecialistRunId: startedB.run.id,
      resultSummary: 'Pre-dispatch failure',
    })

    const lead3 = beginLeadTurn(db, sessionId, settingsRevision, 'Check after unsent failure')
    expect(
      repo.validateRoleDelegation({
        sessionId,
        parentRunId: lead3.run.id,
        rootUserMessageId: lead3.run.userMessageId,
        roleSlug: 'advisor',
        goal: 'Retry A after unsent failure',
        doneCriteria: 'Done',
        resumeDelegationId: dA.delegationId,
      }),
    ).toMatchObject({ ok: true, resumeNativeSessionId: 'thread-A' })

    // Case 2: B reached accepted + interrupted with native_effects_state='unknown' -> MUST block A!
    db.drizzle.run(
      sql`UPDATE agent_runs
          SET status = 'interrupted', dispatch_phase = 'accepted',
              native_effects_state = 'unknown', native_outcome = NULL
          WHERE id = ${startedB.run.id}`,
    )
    expect(
      repo.validateRoleDelegation({
        sessionId,
        parentRunId: lead3.run.id,
        rootUserMessageId: lead3.run.userMessageId,
        roleSlug: 'advisor',
        goal: 'Retry A after crash unknown',
        doneCriteria: 'Done',
        resumeDelegationId: dA.delegationId,
      }),
    ).toMatchObject({ ok: false, code: 'delegation_resume_busy' })

    // Independent thread C and fresh cold review MUST remain unblocked!
    expect(
      repo.validateRoleDelegation({
        sessionId,
        parentRunId: lead3.run.id,
        rootUserMessageId: lead3.run.userMessageId,
        roleSlug: 'advisor',
        goal: 'Resume independent C',
        doneCriteria: 'Done',
        resumeDelegationId: dC.delegationId,
      }),
    ).toMatchObject({ ok: true, resumeNativeSessionId: 'thread-C' })
    expect(
      repo.validateRoleDelegation({
        sessionId,
        parentRunId: lead3.run.id,
        rootUserMessageId: lead3.run.userMessageId,
        roleSlug: 'advisor',
        goal: 'Fresh cold review',
        doneCriteria: 'Done',
      }),
    ).toMatchObject({ ok: true })

    // Case 3: Explicitly abandoned run with accepted + native_outcome=NULL (even if settled text) MUST still block A!
    db.drizzle.run(
      sql`UPDATE agent_runs
          SET status = 'interrupted', control_disposition = 'abandoned', dispatch_phase = 'accepted',
              native_effects_state = 'settled', native_outcome = NULL
          WHERE id = ${startedB.run.id}`,
    )
    expect(
      repo.validateRoleDelegation({
        sessionId,
        parentRunId: lead3.run.id,
        rootUserMessageId: lead3.run.userMessageId,
        roleSlug: 'advisor',
        goal: 'Retry A after abandoned',
        doneCriteria: 'Done',
        resumeDelegationId: dA.delegationId,
      }),
    ).toMatchObject({ ok: false, code: 'delegation_resume_busy' })

    // Case 4: Source A itself completed with unknown background effects -> MUST block A!
    db.drizzle.run(
      sql`UPDATE agent_runs
          SET status = 'failed', control_disposition = 'retained', dispatch_phase = 'ended',
              native_effects_state = 'settled', native_outcome = 'failed'
          WHERE id = ${startedB.run.id}`,
    )
    db.drizzle.run(
      sql`UPDATE agent_runs SET native_effects_state = 'unknown' WHERE id = ${startedA.run.id}`,
    )
    expect(
      repo.validateRoleDelegation({
        sessionId,
        parentRunId: lead3.run.id,
        rootUserMessageId: lead3.run.userMessageId,
        roleSlug: 'advisor',
        goal: 'Retry A while source unknown',
        doneCriteria: 'Done',
        resumeDelegationId: dA.delegationId,
      }),
    ).toMatchObject({ ok: false, code: 'delegation_resume_busy' })

    // Case 5: Crash AFTER thread/resume or session/load (native_effects_state='pending' -> 'unknown')
    // BEFORE session.started persisted (native_session_id IS NULL) MUST STILL block resuming A!
    completeLeadTurn(db, sessionId, lead3.run.id, lead3.nativeTurnId)
    db.drizzle.run(
      sql`UPDATE agent_runs SET native_effects_state = 'settled' WHERE id = ${startedA.run.id}`,
    )
    const leadCrash = beginLeadTurn(db, sessionId, settingsRevision, 'Crash before session.started')
    const dCrash = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: leadCrash.run.id,
      rootUserMessageId: leadCrash.run.userMessageId,
      nativeCallId: 'crash-pre-session-started',
      roleSlug: 'advisor',
      goal: 'Re-review A before crash',
      doneCriteria: 'Done',
      resumeDelegationId: dA.delegationId,
    })
    if (!dCrash.ok) throw new Error('expected dCrash')
    completeLeadTurn(db, sessionId, leadCrash.run.id, leadCrash.nativeTurnId)
    const startedCrash = repo.beginDelegatedSpecialistRun({
      delegationId: dCrash.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!startedCrash.ok) throw new Error('expected startedCrash')
    expect(startedCrash.run.nativeSessionId).toBeUndefined()
    // Mark pending -> interrupted + unknown WITHOUT ever setting native_session_id, and settle delegation failed.
    repo.recordNativeEffects(startedCrash.run.id, 'pending')
    db.drizzle.run(
      sql`UPDATE agent_runs
          SET status = 'interrupted', native_effects_state = 'unknown', native_outcome = NULL
          WHERE id = ${startedCrash.run.id}`,
    )
    repo.settleDelegatedSpecialistRun({
      delegationId: dCrash.delegationId,
      status: 'failed',
      expectedSpecialistRunId: startedCrash.run.id,
      resultSummary: 'Interrupted before session.started',
    })
    const leadAfterCrash = beginLeadTurn(db, sessionId, settingsRevision, 'After crash')
    expect(
      repo.validateRoleDelegation({
        sessionId,
        parentRunId: leadAfterCrash.run.id,
        rootUserMessageId: leadAfterCrash.run.userMessageId,
        roleSlug: 'advisor',
        goal: 'Retry A after pre-session.started crash',
        doneCriteria: 'Done',
        resumeDelegationId: dA.delegationId,
      }),
    ).toMatchObject({ ok: false, code: 'delegation_resume_busy' })
    // Explicitly abandoned + unknown with native_session_id = NULL MUST ALSO still block A.
    db.drizzle.run(
      sql`UPDATE agent_runs SET control_disposition = 'abandoned' WHERE id = ${startedCrash.run.id}`,
    )
    expect(
      repo.validateRoleDelegation({
        sessionId,
        parentRunId: leadAfterCrash.run.id,
        rootUserMessageId: leadAfterCrash.run.userMessageId,
        roleSlug: 'advisor',
        goal: 'Retry A after abandoned pre-session.started crash',
        doneCriteria: 'Done',
        resumeDelegationId: dA.delegationId,
      }),
    ).toMatchObject({ ok: false, code: 'delegation_resume_busy' })
    // Independent thread C MUST remain unblocked.
    expect(
      repo.validateRoleDelegation({
        sessionId,
        parentRunId: leadAfterCrash.run.id,
        rootUserMessageId: leadAfterCrash.run.userMessageId,
        roleSlug: 'advisor',
        goal: 'Resume independent C after crash on A',
        doneCriteria: 'Done',
        resumeDelegationId: dC.delegationId,
      }),
    ).toMatchObject({ ok: true, resumeNativeSessionId: 'thread-C' })
    // Confirmed-unsent with native_session_id = NULL MUST allow retrying A.
    db.drizzle.run(
      sql`UPDATE agent_runs
          SET status = 'failed', control_disposition = 'retained', dispatch_phase = 'not_sent',
              native_effects_state = 'not_dispatched', native_outcome = NULL
          WHERE id = ${startedCrash.run.id}`,
    )
    expect(
      repo.validateRoleDelegation({
        sessionId,
        parentRunId: leadAfterCrash.run.id,
        rootUserMessageId: leadAfterCrash.run.userMessageId,
        roleSlug: 'advisor',
        goal: 'Retry A after confirmed unsent',
        doneCriteria: 'Done',
        resumeDelegationId: dA.delegationId,
      }),
    ).toMatchObject({ ok: true, resumeNativeSessionId: 'thread-A' })

    // Verify EXPLAIN QUERY PLAN on the FULL production collision SQL (including EXISTS + JOINs).
    const runPlanDetails = readPlanDetails(
      db.drizzle.all<{ detail: string }>(
        sql`EXPLAIN QUERY PLAN
            SELECT id FROM agent_runs
            WHERE session_id = ${sessionId} AND agent_id = 'codex'
              AND (native_session_id = 'thread-A'
                OR (native_session_id IS NULL AND delegation_id IS NOT NULL
                    AND role_id <> 'lead' AND role_id = ${BUILTIN_ADVISOR_ROLE_ID}
                    AND EXISTS (
                      SELECT 1 FROM role_delegations d
                      JOIN role_delegations src ON src.id = d.resume_from_delegation_id
                      JOIN agent_runs sr ON sr.id = src.specialist_run_id
                      WHERE d.id = agent_runs.delegation_id
                        AND d.specialist_run_id = agent_runs.id
                        AND d.session_id = ${sessionId}
                        AND src.session_id = ${sessionId}
                        AND sr.session_id = ${sessionId}
                        AND sr.agent_id = 'codex'
                        AND sr.native_session_id = 'thread-A'
                    )))
              AND (status IN ('starting','running','recovering')
                OR native_effects_state IN ('pending','unknown')
                OR (dispatch_phase IN ('possibly_sent','accepted') AND native_outcome IS NULL))
              AND id <> ${startedCrash.run.id}
            LIMIT 1`,
      ),
    )
    expect(runPlanDetails.some((detail) => detail.includes('USING INDEX'))).toBe(true)
    expect(runPlanDetails.every((detail) => !detail.startsWith('SCAN agent_runs'))).toBe(true)

    const delPlanDetails = readPlanDetails(
      db.drizzle.all<{ detail: string }>(
        sql`EXPLAIN QUERY PLAN
            SELECT id FROM role_delegations
            WHERE session_id = ${sessionId}
              AND status IN ('queued_on_turn','awaiting_approval','approved','running')
              AND id <> ${dCrash.delegationId}
              AND (
                EXISTS (
                  SELECT 1 FROM agent_runs r
                  WHERE r.id = role_delegations.specialist_run_id
                    AND r.session_id = ${sessionId}
                    AND r.agent_id = 'codex'
                    AND r.native_session_id = 'thread-A'
                )
                OR EXISTS (
                  SELECT 1 FROM role_delegations src
                  JOIN agent_runs sr ON sr.id = src.specialist_run_id
                  WHERE src.id = role_delegations.resume_from_delegation_id
                    AND src.session_id = ${sessionId}
                    AND sr.session_id = ${sessionId}
                    AND sr.agent_id = 'codex'
                    AND sr.native_session_id = 'thread-A'
                )
              )
            LIMIT 1`,
      ),
    )
    expect(delPlanDetails.some((detail) => detail.includes('USING INDEX'))).toBe(true)
    expect(delPlanDetails.every((detail) => !detail.startsWith('SCAN role_delegations'))).toBe(true)
  })

  it('keeps an unconfirmed closing isolated Codex adapter pinned in the background slot budget until physical release completes', async () => {
    const { db, dir, sessionId, createdAt } = await createFixture()
    const preparation = new RuntimePreparation(db.runtimePreparationRepository)
    vi.spyOn(preparation, 'inspectReadiness').mockResolvedValue({
      ok: true,
      value: {
        firstUse: false,
        agents: [
          { agentId: 'codex', state: 'ready', executablePath: '/bin/codex', checkedAt: createdAt },
        ],
      },
    })
    const flow = new Conversation(
      db.conversationRepository,
      db.sessionRepository,
      db.projectCatalogRepository,
      preparation,
      new ProjectFileReader(db.sessionRepository, db.projectCatalogRepository, runDirectoryWorker),
    )
    openFlows.push(flow)
    const core = Reflect.get(flow, 'core')
    if (!(core instanceof ConversationRuntimeCore)) throw new Error('expected core')

    const releaseGate = Promise.withResolvers<void>()
    let physicallyReleased = false
    let disposeCalls = 0
    const stuckAdapter: AgentAdapter = {
      id: 'codex',
      async probe() {
        return { id: 'codex', available: true }
      },
      async *run() {
        yield* []
      },
      async dispose() {
        disposeCalls += 1
        if (!physicallyReleased) {
          throw Object.assign(new Error('Process exit unconfirmed.'), {
            code: 'unconfirmed_process',
          })
        }
      },
      whenPhysicallyReleased: () => (physicallyReleased ? undefined : releaseGate.promise),
    }

    const runId = randomUUID()
    const delegationId = randomUUID()
    const runRef = {
      id: runId,
      sessionId,
      agentId: 'codex' as const,
      fanoutBatchId: undefined,
      delegationId,
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      roleCapability: 'read_only' as const,
      turnWriteAccess: 'read_only' as const,
      rolePersistence: 'ephemeral_cold' as const,
    }
    const adapterKey = core.adapterSlotKeyForRun(runRef)
    expect(adapterKey).toBe(`${sessionId}:codex:run:${runId}`)
    core.adapters.set(adapterKey, {
      sessionId,
      agentId: 'codex',
      executablePath: '/bin/codex',
      cwd: dir,
      adapter: stuckAdapter,
    })

    // First eviction attempt marks `evicting` synchronously BEFORE adapterSlotTail resolves,
    // then fails with unconfirmed_process -> MUST stay pinned as background without looping!
    const evictionTask = core.evictIdleFanoutAdapterForRun(runRef)
    expect(core.adapters.get(adapterKey)?.disposalState?.status).toBe('evicting')
    expect(core.pinnedAdapterSlotCount()).toBe(1)
    await evictionTask
    expect(disposeCalls).toBe(1)
    expect(core.adapters.has(adapterKey)).toBe(true)
    expect(core.adapters.get(adapterKey)?.disposalState?.status).toBe('unconfirmed')
    expect(core.pinnedAdapterSlotCount()).toBe(1)

    // Same-thread nativeSessionId check blocks resuming the unconfirmed thread while allowing independent threads.
    core.adapters.get(adapterKey)!.disposalState = {
      ...core.adapters.get(adapterKey)!.disposalState!,
      nativeSessionId: 'codex-unconfirmed-thread',
    }
    expect(
      hasPendingIsolatedAdapterForNativeSession(
        core.adapters,
        sessionId,
        'codex',
        'codex-unconfirmed-thread',
      ),
    ).toBe(true)
    expect(
      hasPendingIsolatedAdapterForNativeSession(
        core.adapters,
        sessionId,
        'codex',
        'codex-other-thread',
      ),
    ).toBe(false)

    // With 1 unconfirmed background adapter pinned, at most 7 more background slots fit,
    // while 4 foreground slots remain reserved.
    const bgReservations = Array.from({ length: 7 }, (_, idx) =>
      core.tryReserveAdapterSlot(`other-bg-${idx}:codex`, {
        admissionClass: 'background',
      }),
    )
    expect(bgReservations.every(Boolean)).toBe(true)
    expect(
      core.tryReserveAdapterSlot('other-bg-overflow:codex', {
        admissionClass: 'background',
      }),
    ).toBeUndefined()
    const foreground = Array.from({ length: 4 }, (_, i) =>
      core.tryReserveAdapterSlot(`fg-${i}:claude`),
    )
    expect(foreground.every(Boolean)).toBe(true)
    expect(core.tryReserveAdapterSlot('fg-overflow:claude')).toBeUndefined()

    // Once the OS confirms physical process exit, the adapter converges out of cache in exactly ONE retry!
    physicallyReleased = true
    releaseGate.resolve()
    await vi.waitFor(() => {
      expect(core.adapters.has(adapterKey)).toBe(false)
    })
    expect(disposeCalls).toBe(2)
    expect(
      hasPendingIsolatedAdapterForNativeSession(
        core.adapters,
        sessionId,
        'codex',
        'codex-unconfirmed-thread',
      ),
    ).toBe(false)
    const recoveredBgSlot = core.tryReserveAdapterSlot('other-bg-recovered:codex', {
      admissionClass: 'background',
    })
    expect(recoveredBgSlot).toBeDefined()

    for (const r of [...bgReservations, ...foreground, recoveredBgSlot]) r?.release()
    expect(core.pinnedAdapterSlotCount()).toBe(0)

    // Non-physical dispose failure (whenPhysicallyReleased returns undefined) MUST NOT spin in a retry loop!
    let nonPhysicalCalls = 0
    const nonPhysicalRunId = randomUUID()
    const nonPhysicalRef = { ...runRef, id: nonPhysicalRunId }
    const nonPhysicalKey = core.adapterSlotKeyForRun(nonPhysicalRef)
    core.adapters.set(nonPhysicalKey, {
      sessionId,
      agentId: 'codex',
      executablePath: '/bin/codex',
      cwd: dir,
      adapter: {
        id: 'codex',
        async probe() {
          return { id: 'codex', available: true }
        },
        async *run() {
          yield* []
        },
        async dispose() {
          nonPhysicalCalls += 1
          throw new Error('Non-physical cleanup error')
        },
        whenPhysicallyReleased: () => undefined,
      },
    })
    await core.evictIdleFanoutAdapterForRun(nonPhysicalRef)
    expect(nonPhysicalCalls).toBe(1)
    expect(core.adapters.has(nonPhysicalKey)).toBe(false)
  })

  it('enforces consistent duplicate_resume vs capacity and metadata-budget priority across SQLite, Claude, Codex, and Agy', async () => {
    const { db, sessionId, settingsRevision } = await createFixture()
    const repo = db.conversationRepository

    // Seed completed delegation A for SQLite 16-item capacity vs duplicate-resume check.
    const leadSeed = beginLeadTurn(db, sessionId, settingsRevision, 'Seed A')
    const dA = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: leadSeed.run.id,
      rootUserMessageId: leadSeed.run.userMessageId,
      nativeCallId: 'prio-a',
      roleSlug: 'advisor',
      goal: 'Seed review',
      doneCriteria: 'Done',
    })
    if (!dA.ok) throw new Error('expected dA')
    completeLeadTurn(db, sessionId, leadSeed.run.id, leadSeed.nativeTurnId)
    completeSpecialistDelegationRun(db, sessionId, dA.delegationId, 'thread-prio-A', 'Done')

    // Fill all 16 read-only delegation slots on a Lead turn (1st resumes dA, next 15 are fresh).
    const leadFull = beginLeadTurn(db, sessionId, settingsRevision, 'Fill 16 slots')
    const firstResume = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: leadFull.run.id,
      rootUserMessageId: leadFull.run.userMessageId,
      nativeCallId: 'prio-slot-0',
      roleSlug: 'advisor',
      goal: 'Resume A',
      doneCriteria: 'Done',
      resumeDelegationId: dA.delegationId,
    })
    expect(firstResume.ok).toBe(true)
    for (let i = 1; i < MAX_READ_ONLY_DELEGATIONS_PER_TURN; i += 1) {
      const fresh = repo.enqueueRoleDelegation({
        sessionId,
        parentRunId: leadFull.run.id,
        rootUserMessageId: leadFull.run.userMessageId,
        nativeCallId: `prio-slot-${i}`,
        roleSlug: 'advisor',
        goal: `Fresh review ${i}`,
        doneCriteria: 'Done',
      })
      expect(fresh.ok).toBe(true)
    }
    // 17th call targeting SAME resume thread MUST return delegation_resume_busy (not capacity!).
    expect(
      repo.enqueueRoleDelegation({
        sessionId,
        parentRunId: leadFull.run.id,
        rootUserMessageId: leadFull.run.userMessageId,
        nativeCallId: 'prio-slot-dup-resume',
        roleSlug: 'advisor',
        goal: 'Duplicate resume when full',
        doneCriteria: 'Done',
        resumeDelegationId: dA.delegationId,
      }),
    ).toMatchObject({ ok: false, code: 'delegation_resume_busy' })
    // 17th call for a fresh review MUST return delegation_already_queued.
    expect(
      repo.enqueueRoleDelegation({
        sessionId,
        parentRunId: leadFull.run.id,
        rootUserMessageId: leadFull.run.userMessageId,
        nativeCallId: 'prio-slot-fresh-overflow',
        roleSlug: 'advisor',
        goal: 'Fresh overflow',
        doneCriteria: 'Done',
      }),
    ).toMatchObject({ ok: false, code: 'delegation_already_queued' })

    // Codex PactPeerToolServer: duplicate resume takes priority over 256 KiB budget & 16-item cap,
    // while distinct resume over metadata budget returns invalid_arguments (never delegation_resume_busy).
    const peerServer = new PactPeerToolServer()
    try {
      const leadUrl = await peerServer.start(PACT_MCP_SERVER_NAMES.lead, { sideChat: false })
      const turnReceipt = peerServer.beginTurn(
        'codex',
        false,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          serverTier: PACT_MCP_SERVER_NAMES.lead,
          sideChat: false,
          roleId: LEAD_ROLE_ID,
          subagentDepth: 0,
          requireNativeTurnRoot: true,
          validateDelegation: (req) => ({
            ok: true,
            targetRoleSlug: req.roleSlug,
            capability: 'read_only',
            ...(req.resumeDelegationId
              ? { resumeNativeSessionId: `native:${req.resumeDelegationId}` }
              : {}),
          }),
          enqueueDelegation: (req) => ({
            ok: true,
            delegationId: randomUUID(),
            targetRoleSlug: req.roleSlug,
            status: 'queued_on_turn',
            idempotentReplay: false,
          }),
        },
      )
      peerServer.bindNativeTurnRoot(
        turnReceipt,
        { executorId: 'exec-resume', threadId: 'th-resume', turnId: 'turn-resume' },
        () => true,
      )
      const callDelegate = async (args: Record<string, unknown>): Promise<unknown> => {
        const response = await fetch(leadUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: randomUUID(),
            method: 'tools/call',
            params: {
              name: 'delegate_role',
              arguments: args,
              _meta: {
                threadId: 'th-resume',
                'x-codex-turn-metadata': { thread_id: 'th-resume', turn_id: 'turn-resume' },
              },
            },
          }),
        })
        const res: unknown = await response.json()
        const resultObj =
          typeof res === 'object' && res !== null ? Reflect.get(res, 'result') : null
        const content =
          typeof resultObj === 'object' && resultObj !== null
            ? Reflect.get(resultObj, 'content')
            : null
        const first = Array.isArray(content) ? content[0] : null
        const text =
          typeof first === 'object' &&
          first !== null &&
          typeof Reflect.get(first, 'text') === 'string'
            ? String(Reflect.get(first, 'text'))
            : '{}'
        return JSON.parse(text)
      }
      const hugeBrief = 'x'.repeat(16_000)
      const dupResumeId = randomUUID()
      expect(
        await callDelegate({
          roleSlug: 'advisor',
          goal: 'Resume #0',
          doneCriteria: 'Done',
          brief: hugeBrief,
          resumeDelegationId: dupResumeId,
        }),
      ).toMatchObject({ ok: true })
      const largeResults = await Promise.all(
        Array.from({ length: 7 }, (_, idx) =>
          callDelegate({
            roleSlug: 'advisor',
            goal: `Large fresh ${idx + 1}`,
            doneCriteria: 'Done',
            brief: hugeBrief,
          }),
        ),
      )
      for (const out of largeResults) {
        expect(out).toMatchObject({ ok: true })
      }
      // Next distinct resume hits 256 KiB metadata budget -> invalid_arguments, NOT delegation_resume_busy.
      expect(
        await callDelegate({
          roleSlug: 'advisor',
          goal: 'Distinct resume over budget',
          doneCriteria: 'Done',
          brief: hugeBrief,
          resumeDelegationId: randomUUID(),
        }),
      ).toMatchObject({ ok: false, code: 'invalid_arguments' })
      // Duplicate resume when budget is already full -> delegation_resume_busy!
      expect(
        await callDelegate({
          roleSlug: 'advisor',
          goal: 'Duplicate resume over budget',
          doneCriteria: 'Done',
          brief: hugeBrief,
          resumeDelegationId: dupResumeId,
        }),
      ).toMatchObject({ ok: false, code: 'delegation_resume_busy' })
      peerServer.endTurn(turnReceipt)
    } finally {
      await peerServer.dispose()
    }

    // Agy McpCallCorrelator & frame-validator: priority + resumeNativeSessionId byte accounting.
    const kindWithResume = {
      type: 'delegate_role' as const,
      args: { roleSlug: 'advisor', goal: 'Re-review', doneCriteria: 'Done' },
      capability: 'read_only' as const,
      resumeNativeSessionId: 'agy-resume-thread-1234567890',
    }
    const kindWithoutResume = {
      type: 'delegate_role' as const,
      args: { roleSlug: 'advisor', goal: 'Re-review', doneCriteria: 'Done' },
      capability: 'read_only' as const,
    }
    expect(estimateStagedOutcomePayloadBytes(kindWithResume)).toBeGreaterThan(
      estimateStagedOutcomePayloadBytes(kindWithoutResume),
    )

    const correlator = new McpCallCorrelator()
    try {
      const stageAgy = async (idx: number, resumeNativeSessionId?: string) => {
        const pt = `pt-${idx}`
        const callId = `call-${idx}`
        const args = { roleSlug: 'advisor', goal: `Goal ${idx}`, doneCriteria: 'Done' }
        const fp = buildCompactArgsFingerprint(args, false)
        if (!fp) throw new Error('expected fingerprint')
        correlator.observeAcpToolCall({
          toolCallId: callId,
          toolName: 'delegate_role',
          status: 'in_progress',
          args,
          argsFingerprint: fp,
          progressToken: pt,
          trajectoryId: 'traj-1',
        })
        expect(correlator.beginInFlightToken(pt, fp)).toEqual({ ok: true })
        const claimed = await correlator.claimOrWaitForHttp(
          'delegate_role',
          fp,
          pt,
          () => true,
          () => 'ok',
          50,
        )
        expect(claimed.ok).toBe(true)
        return {
          callId,
          pt,
          fp,
          staged: correlator.stageOutcome(
            { progressToken: pt, httpFingerprint: fp },
            'delegate_role',
            {
              type: 'delegate_role',
              args,
              capability: 'read_only',
              ...(resumeNativeSessionId ? { resumeNativeSessionId } : {}),
            },
            () => true,
          ),
        }
      }
      const firstAgy = await stageAgy(0, 'agy-thread-busy')
      expect(firstAgy.staged.ok).toBe(true)
      correlator.observeAcpToolCall({
        toolCallId: firstAgy.callId,
        toolName: 'delegate_role',
        status: 'completed',
        argsFingerprint: firstAgy.fp,
        progressToken: firstAgy.pt,
        trajectoryId: 'traj-1',
      })
      const promoted = correlator.promoteCompletedAcpToolCall({
        toolCallId: firstAgy.callId,
        toolName: 'delegate_role',
        progressToken: firstAgy.pt,
        argsFingerprint: firstAgy.fp,
      })
      expect(promoted?.type).toBe('delegate_role')
      expect(correlator.computeCorrelationHeldBytes().metadataBytes).toBeGreaterThan(0)
      const restAgy = await Promise.all(
        Array.from({ length: MAX_READ_ONLY_DELEGATIONS_PER_TURN - 1 }, (_, i) => stageAgy(i + 1)),
      )
      for (const entry of restAgy) {
        expect(entry.staged.ok).toBe(true)
      }
      // At 16/16 full capacity, duplicate resume MUST return delegation_resume_busy with structured reason!
      expect((await stageAgy(99, 'agy-thread-busy')).staged).toEqual({
        ok: false,
        error: 'delegation_resume_busy',
        delegationStageReason: 'duplicate_resume',
      })
    } finally {
      correlator.close()
      expect(correlator.computeCorrelationHeldBytes().totalBytes).toBe(0)
    }
  })

  it('distinguishes duplicate_resume, capacity, and metadata_budget in ClaudePlanCaptureCoordinator', () => {
    const abort = new AbortController()
    const planCapture = new ClaudePlanCaptureCoordinator({
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal runtime double for staged resume unit test.
      runtime: {
        nativeEvidence: new Map(),
        recordEvidence: () => undefined,
        nativeForkFiles: {},
      } as unknown as ConstructorParameters<typeof ClaudePlanCaptureCoordinator>[0]['runtime'],
      input: {
        runId: randomUUID(),
        sessionId: randomUUID(),
        permissionMode: 'auto',
        peerAssistanceAllowed: false,
        model: null,
        effort: null,
        cwd: '/tmp/repo',
        promptEnvelope: {
          version: 'pact-agent-prompt-v1',
          sessionId: randomUUID(),
          targetAgentId: 'claude',
          message: { id: randomUUID(), content: 'Lead' },
          comments: [],
          handoffContext: [],
        },
      },
      resolvedSessionId: 'claude-sess-resume-test',
      workflow: undefined,
      authorization: undefined,
      nativePlanning: false,
      nativeRetention: false,
      nativeOpenPlanPublish: false,
      nativeReview: false,
      nativeInputResult: false,
      readOnlyStage: false,
      effectiveReadOnly: false,
      allowLeadInteractiveQuestions: false,
      allowReadOnlySubagents: false,
      delegateRoleAllowed: true,
      sessionControlReadAllowed: false,
      sessionControlCreateOrMessageAllowed: false,
      sessionControlOrganizeAllowed: false,
      sessionControlProposeLeadHandoffAllowed: false,
      peerServerName: PACT_MCP_SERVER_NAMES.lead,
      titleToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__set_session_title`,
      reviewToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__submit_review`,
      inputResultToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__submit_input_result`,
      retentionToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__retain_frozen_plan`,
      publishPlanToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__submit_plan_chunk`,
      delegateRoleToolName: `mcp__${PACT_MCP_SERVER_NAMES.lead}__delegate_role`,
      signal: abort.signal,
      observationSignal: abort.signal,
      permissionWait: new NativePermissionWait(),
      queryMemory: new NativeWorkingMemory(),
      isTerminalOrReleased: () => false,
      isPostTerminalWakeDelegationAllowed: () => false,
      getProjectionFailure: () => undefined,
      setProjectionFailure: () => undefined,
      failProjection: () => undefined,
    })
    try {
      const largeBrief = 'b'.repeat(16_000)
      const args1 = {
        roleSlug: 'advisor',
        goal: 'Re-review #1',
        doneCriteria: 'Done',
        brief: largeBrief,
        resumeDelegationId: randomUUID(),
      }
      expect(
        planCapture.stageValidatedDelegation(args1, 'tool-0', 'read_only', 'shared-thread-1').ok,
      ).toBe(true)
      expect(
        planCapture.stageValidatedDelegation(args1, 'tool-dup', 'read_only', 'shared-thread-1'),
      ).toEqual({ ok: false, reason: 'duplicate_resume' })
      // Fill 256 KiB metadata budget with 7 more 16 KiB briefs (total 8 * ~32 KiB).
      for (let i = 1; i < 8; i += 1) {
        expect(
          planCapture.stageValidatedDelegation(
            {
              roleSlug: 'advisor',
              goal: `Fresh #${i}`,
              doneCriteria: 'Done',
              brief: largeBrief,
            },
            `tool-${i}`,
            'read_only',
          ).ok,
        ).toBe(true)
      }
      // Distinct free resume thread over 256 KiB budget MUST return metadata_budget (NOT duplicate_resume!).
      expect(
        planCapture.stageValidatedDelegation(
          {
            roleSlug: 'advisor',
            goal: 'Distinct resume over budget',
            doneCriteria: 'Done',
            brief: largeBrief,
            resumeDelegationId: randomUUID(),
          },
          'tool-over-budget',
          'read_only',
          'free-thread-99',
        ),
      ).toEqual({ ok: false, reason: 'metadata_budget' })
      // Duplicate resume when budget is already full MUST still return duplicate_resume!
      expect(
        planCapture.stageValidatedDelegation(
          args1,
          'tool-dup-over-budget',
          'read_only',
          'shared-thread-1',
        ),
      ).toEqual({ ok: false, reason: 'duplicate_resume' })
    } finally {
      planCapture.dispose()
    }
  })

  it('blocks resumed thread permanently after abandoned + late ended/settled evidence, preserves historical clarification Run A resume projection, enforces Claude clarification persistSession=false, and settles enqueueDelegationAndSettle fail-closed', async () => {
    const { db, sessionId, settingsRevision } = await createFixture()
    const repo = db.conversationRepository

    // 1. Complete Round 1 (@advisor) and resume Round 2 (Run A) -> ask clarification -> user answers -> Run B replaces specialistRunId.
    const lead1 = beginLeadTurn(db, sessionId, settingsRevision, 'Start review')
    const d1 = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead1.run.id,
      rootUserMessageId: lead1.run.userMessageId,
      nativeCallId: 'call-r1-proj',
      roleSlug: 'advisor',
      goal: 'Round 1 review',
      doneCriteria: 'Done',
    })
    if (!d1.ok) throw new Error('expected d1 ok')
    completeLeadTurn(db, sessionId, lead1.run.id, lead1.nativeTurnId)
    const s1 = completeSpecialistDelegationRun(
      db,
      sessionId,
      d1.delegationId,
      'thread-r1-proj',
      'Round 1 findings',
    )

    const lead2 = beginLeadTurn(db, sessionId, settingsRevision, 'Resume review')
    const d2 = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead2.run.id,
      rootUserMessageId: lead2.run.userMessageId,
      nativeCallId: 'call-r2-proj',
      roleSlug: 'advisor',
      goal: 'Round 2 resumed review',
      doneCriteria: 'Done',
      resumeDelegationId: d1.delegationId,
    })
    const d2Sib = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: lead2.run.id,
      rootUserMessageId: lead2.run.userMessageId,
      nativeCallId: 'call-r2-proj-sib',
      roleSlug: 'advisor',
      goal: 'Parallel sibling',
      doneCriteria: 'Done',
    })
    if (!d2.ok || !d2Sib.ok) throw new Error('expected d2 and sibling ok')
    completeLeadTurn(db, sessionId, lead2.run.id, lead2.nativeTurnId)
    const runA = repo.beginDelegatedSpecialistRun({
      delegationId: d2.delegationId,
      handoffSourceRefs: [],
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!runA.ok) throw new Error('expected runA ok')
    const runATurnId = `spec-turn-${runA.run.id.slice(0, 8)}`
    repo.applyEvent(sessionId, runA.run.id, {
      type: 'session.started',
      agentId: 'codex',
      nativeSessionId: 'thread-r1-proj',
    })
    repo.applyEvent(sessionId, runA.run.id, {
      type: 'turn.started',
      agentId: 'codex',
      turnId: runATurnId,
    })
    repo.applyEvent(sessionId, runA.run.id, {
      type: 'text.completed',
      agentId: 'codex',
      turnId: runATurnId,
      outputId: `${runA.run.id}:out`,
      text: 'Need clarification',
    })
    repo.applyEvent(sessionId, runA.run.id, {
      type: 'turn.completed',
      agentId: 'codex',
      turnId: runATurnId,
      outcome: 'completed',
    })

    // Silent Lead clarification must NOT project resumeFromDelegationId / resumeFromRunId.
    repo.recordDelegationClarification({
      delegationId: d2.delegationId,
      expectedSpecialistRunId: runA.run.id,
      status: 'pending_lead',
      question: 'Which path?',
    })
    const silentLead = repo.beginFanoutClarificationLeadRun({
      delegationId: d2.delegationId,
      expectedLeadAgentId: 'claude',
      expectedSettingsRevision: settingsRevision,
    })
    expect(silentLead).toBeDefined()
    expect(silentLead!.run.resumeFromDelegationId).toBeUndefined()
    expect(silentLead!.run.resumeFromRunId).toBeUndefined()
    db.drizzle.run(sql`UPDATE agent_runs SET status = 'completed' WHERE id = ${silentLead!.run.id}`)

    // Lead answers clarification -> specialistRunId clears to NULL; historical Run A MUST retain immutable resume projection!
    repo.resolveDelegationClarification({
      sessionId,
      delegationId: d2.delegationId,
      answer: 'Use src/core',
      resolvedBy: 'lead',
    })
    const reloadedRunA = repo.findRun(runA.run.id)
    expect(reloadedRunA?.resumeFromDelegationId).toBe(d1.delegationId)
    expect(reloadedRunA?.resumeFromRunId).toBe(s1.run.id)

    // 2. Abandoned run + late ended/settled/non-null outcome MUST permanently block resume!
    db.drizzle.run(
      sql`UPDATE agent_runs
          SET status = 'completed', control_disposition = 'abandoned', dispatch_phase = 'ended',
              native_effects_state = 'settled', native_outcome = 'completed'
          WHERE id = ${runA.run.id}`,
    )
    db.drizzle.run(
      sql`UPDATE role_delegations SET status = 'completed' WHERE id IN (${d2.delegationId}, ${d2Sib.delegationId})`,
    )
    const lead3 = beginLeadTurn(db, sessionId, settingsRevision, 'Try resume after abandon')
    expect(
      repo.validateRoleDelegation({
        sessionId,
        parentRunId: lead3.run.id,
        rootUserMessageId: lead3.run.userMessageId,
        roleSlug: 'advisor',
        goal: 'Should reject abandoned thread',
        doneCriteria: 'Done',
        resumeDelegationId: d1.delegationId,
      }),
    ).toMatchObject({ ok: false, code: 'delegation_resume_busy' })

    // 3. Claude silent Lead clarification policy sets persistSession=false and rejects nativeSessionId.
    const baseClaudeInput: AgentRunInput = {
      runId: randomUUID(),
      sessionId,
      roleId: LEAD_ROLE_ID,
      roleCapability: 'read_only',
      turnWriteAccess: 'read_only',
      rolePersistence: 'ephemeral_cold',
      delegationId: d2.delegationId,
      permissionMode: 'ask',
      peerAssistanceAllowed: false,
      model: null,
      effort: null,
      cwd: '/tmp',
      promptEnvelope: {
        version: 'pact-agent-prompt-v1',
        sessionId,
        targetAgentId: 'claude',
        message: { id: randomUUID(), content: 'Clarify question' },
        comments: [],
        handoffContext: [],
      },
    }
    expect(resolveClaudeTurnPolicy(baseClaudeInput, false).persistSession).toBe(false)
    expect(() =>
      resolveClaudeTurnPolicy({ ...baseClaudeInput, nativeSessionId: 'stale-thread' }, false),
    ).toThrow(/Silent Lead clarification/)
    expect(
      resolveClaudeTurnPolicy(
        { ...baseClaudeInput, roleId: BUILTIN_ADVISOR_ROLE_ID, persistNativeThread: true },
        false,
      ).persistSession,
    ).toBe(true)

    // 4. enqueueDelegationAndSettle: explicit rejection -> rollback; throw + hasEnqueued=false -> rollback;
    //    throw + hasEnqueued=true -> committed; throw + absent/throwing hasEnqueued -> fail-closed (no settle).
    const outcomes: string[] = []
    const sampleArgs = { roleSlug: 'advisor', goal: 'Audit', doneCriteria: 'Done' }
    await enqueueDelegationAndSettle({
      agentId: 'claude',
      sessionId,
      runId: lead3.run.id,
      nativeCallId: 'call-reject',
      args: sampleArgs,
      enqueue: () => ({ ok: false, code: 'invalid_arguments', message: 'bad', nextStep: 'fix' }),
      settle: (o) => outcomes.push(`reject:${o}`),
    })
    await enqueueDelegationAndSettle({
      agentId: 'codex',
      sessionId,
      runId: lead3.run.id,
      nativeCallId: 'call-throw-false',
      args: sampleArgs,
      enqueue: () => Promise.reject(new Error('SQLITE_BUSY')),
      hasEnqueued: () => false,
      settle: (o) => outcomes.push(`throw-false:${o}`),
    })
    await enqueueDelegationAndSettle({
      agentId: 'agy',
      sessionId,
      runId: lead3.run.id,
      nativeCallId: 'call-throw-true',
      args: sampleArgs,
      enqueue: () => Promise.reject(new Error('post-commit-error')),
      hasEnqueued: () => true,
      settle: (o) => outcomes.push(`throw-true:${o}`),
    })
    await enqueueDelegationAndSettle({
      agentId: 'claude',
      sessionId,
      runId: lead3.run.id,
      nativeCallId: 'call-throw-unknown',
      args: sampleArgs,
      enqueue: () => Promise.reject(new Error('io-error')),
      hasEnqueued: () => {
        throw new Error('db-closed')
      },
      settle: (o) => outcomes.push(`throw-unknown:${o}`),
    })
    expect(outcomes).toEqual(['reject:rollback', 'throw-false:rollback', 'throw-true:committed'])
  })

  it('persists direct read-only turns, supports bidirectional User <-> Lead resume, enforces single-writer locks, and isolates Codex direct slots', async () => {
    const { db, sessionId, settingsRevision } = await createFixture()
    const repo = db.conversationRepository

    // Add a custom non-advisor read-only role (`@security`) to verify zero hardcoded role slugs.
    const securityRoleId = randomUUID()
    const session = db.sessionRepository.find(sessionId)!
    const savedChange = db.sessionRepository.saveSettings(
      sessionId,
      {
        ...session.settings,
        roles: [
          ...session.settings.roles,
          {
            ...defaultBuiltInAdvisorRole('codex'),
            id: securityRoleId,
            slug: 'security',
            displayName: 'Security Auditor',
            isBuiltin: false,
            capability: 'read_only',
            position: 2,
            definitionRevision: 1,
          },
        ],
      },
      settingsRevision,
    )
    const rev = savedChange.session.settingsRevision

    const currentCommentsRevision = () => {
      const drafts = repo.readPage({ scope: 'drafts', sessionId })
      return drafts.scope === 'drafts' ? drafts.commentsRevision : 0
    }

    // 1. Direct @security turn 1 completes with a persisted native session -> projected as resumable: true.
    const direct1 = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: '@security Audit IPC validation boundaries',
      expectedCommentsRevision: currentCommentsRevision(),
      commentIds: [],
      agentId: 'codex',
      roleId: securityRoleId,
      roleSlug: 'security',
      roleDisplayName: 'Security Auditor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      settingsRevision: rev,
      model: null,
      effort: null,
    })
    repo.applyEvent(sessionId, direct1.run.id, {
      type: 'session.started',
      agentId: 'codex',
      nativeSessionId: 'codex-direct-sec-1',
    })
    repo.applyEvent(sessionId, direct1.run.id, {
      type: 'turn.started',
      agentId: 'codex',
      turnId: 'sec-t1',
    })
    repo.applyEvent(sessionId, direct1.run.id, {
      type: 'text.completed',
      agentId: 'codex',
      turnId: 'sec-t1',
      outputId: `${direct1.run.id}:out`,
      text: 'Direct @security finding: all UUID fields validated.',
    })
    repo.applyEvent(sessionId, direct1.run.id, {
      type: 'turn.completed',
      agentId: 'codex',
      turnId: 'sec-t1',
      outcome: 'completed',
    })
    repo.recordNativeEffects(direct1.run.id, 'settled')

    const readAfterDirect1 = repo.read(sessionId)
    const projectedDirect1 = readAfterDirect1.runs.find((r) => r.id === direct1.run.id)
    expect(projectedDirect1?.resumable).toBe(true)

    // Codex direct read-only run MUST receive isolated `readonly:<runId>` slot suffix + rebind allowance.
    expect(runAdapterSlotSuffix(direct1.run)).toBe(`run:${direct1.run.id}`)
    expect(
      canRebindIsolatedAdapterSlot(
        { key: `${sessionId}:codex:readonly-init:msg-1`, allowFanoutRebind: true },
        sessionId,
        'codex',
        `${sessionId}:codex:run:${direct1.run.id}`,
      ),
    ).toBe(true)

    // 2. Direct user follow-up resuming direct1 via `resumeFromRunId`.
    const direct2ClientId = randomUUID()
    const direct2Rev = currentCommentsRevision()
    const direct2 = repo.beginRun({
      sessionId,
      clientMessageId: direct2ClientId,
      content: '@security Check cross-session boundaries too',
      expectedCommentsRevision: direct2Rev,
      commentIds: [],
      agentId: 'codex',
      roleId: securityRoleId,
      roleSlug: 'security',
      roleDisplayName: 'Security Auditor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      resumeFromRunId: direct1.run.id,
      settingsRevision: rev,
      model: null,
      effort: null,
    })
    expect(direct2.run.resumeFromRunId).toBe(direct1.run.id)
    expect(direct2.run.contextMode).toBe('clean_brief')
    expect(repo.resolveDelegationResumeForRun(direct2.run)).toEqual({
      kind: 'resume',
      nativeSessionId: 'codex-direct-sec-1',
    })

    // Idempotent replay with matching resumeFromRunId succeeds; mismatched resumeFromRunId throws.
    expect(
      repo.submittedRunReceipt({
        sessionId,
        clientMessageId: direct2ClientId,
        content: '@security Check cross-session boundaries too',
        expectedCommentsRevision: direct2Rev,
        commentIds: [],
        resumeFromRunId: direct1.run.id,
      })?.run.id,
    ).toBe(direct2.run.id)
    expect(() =>
      repo.submittedRunReceipt({
        sessionId,
        clientMessageId: direct2ClientId,
        content: '@security Check cross-session boundaries too',
        expectedCommentsRevision: direct2Rev,
        commentIds: [],
      }),
    ).toThrow(/different review thread target/)

    // Single-writer lock: while direct2 is active, Lead CANNOT also enqueue resume on the same native thread.
    const conflictCheck = repo.resolveReadOnlyResumeTarget({
      sessionId,
      resumeFromRunId: direct1.run.id,
      targetRole: {
        id: securityRoleId,
        slug: 'security',
        agentId: 'codex',
        capability: 'read_only',
      },
      checkActiveCollision: true,
    })
    expect(conflictCheck).toMatchObject({ ok: false, code: 'delegation_resume_busy' })

    // Complete direct2 on the same native thread.
    repo.applyEvent(sessionId, direct2.run.id, {
      type: 'session.started',
      agentId: 'codex',
      nativeSessionId: 'codex-direct-sec-1',
    })
    repo.applyEvent(sessionId, direct2.run.id, {
      type: 'turn.started',
      agentId: 'codex',
      turnId: 'sec-t2',
    })
    repo.applyEvent(sessionId, direct2.run.id, {
      type: 'text.completed',
      agentId: 'codex',
      turnId: 'sec-t2',
      outputId: `${direct2.run.id}:out`,
      text: 'Direct @security follow-up: cross-session boundary also verified.',
    })
    repo.applyEvent(sessionId, direct2.run.id, {
      type: 'turn.completed',
      agentId: 'codex',
      turnId: 'sec-t2',
      outcome: 'completed',
    })
    repo.recordNativeEffects(direct2.run.id, 'settled')

    // 3. Lead handoff exposes `role="@security" resume_id="<runId>"` ONLY to Lead (never to specialists).
    const broker = new CrossAgentContextBroker({ conversations: repo })
    const leadHandoff = await broker.collectHandoff({
      sessionId,
      targetAgentId: 'claude',
      signal: new AbortController().signal,
      targetRoleId: LEAD_ROLE_ID,
      targetRolePersistence: 'persistent',
    })
    const leadEnvelope = broker.buildPromptEnvelope({
      sessionId,
      message: { id: randomUUID(), content: 'Have @security confirm on the same thread.' },
      comments: [],
      handoff: leadHandoff,
    })
    const leadPromptText = serializeAgentPromptEnvelope(leadEnvelope)
    expect(leadPromptText).toContain(`role="@security" resume_id="${direct2.run.id}"`)

    const advisorHandoff = await broker.collectHandoff({
      sessionId,
      targetAgentId: 'codex',
      signal: new AbortController().signal,
      targetRoleId: BUILTIN_ADVISOR_ROLE_ID,
      targetRolePersistence: 'ephemeral_cold',
    })
    const advisorEnvelope = broker.buildPromptEnvelope({
      sessionId,
      message: { id: randomUUID(), content: '@advisor independent check' },
      comments: [],
      handoff: advisorHandoff,
    })
    expect(serializeAgentPromptEnvelope(advisorEnvelope)).not.toContain('resume_id=')

    // 4. Lead delegates to @security with `resumeDelegationId: direct2.run.id` -> resolves native thread!
    const leadTurn = beginLeadTurn(db, sessionId, rev, 'Ask @security to verify the final diff.')
    const delFromDirect = repo.enqueueRoleDelegation({
      sessionId,
      parentRunId: leadTurn.run.id,
      rootUserMessageId: leadTurn.run.userMessageId,
      nativeCallId: 'call-resume-direct-sec',
      roleSlug: 'security',
      goal: 'Re-verify the final diff on the user-opened security thread',
      doneCriteria: 'Return final verdict',
      resumeDelegationId: direct2.run.id,
    })
    expect(delFromDirect.ok).toBe(true)
    if (!delFromDirect.ok) throw new Error(delFromDirect.message)
    const storedDel = repo.getRoleDelegation(delFromDirect.delegationId)!
    expect(storedDel.resumeFromDelegationId).toBeNull()
    expect(storedDel.resumeFromRunId).toBe(direct2.run.id)

    completeLeadTurn(db, sessionId, leadTurn.run.id, leadTurn.nativeTurnId)
    repo.recordNativeEffects(leadTurn.run.id, 'settled')

    const specStart = repo.beginDelegatedSpecialistRun({
      delegationId: delFromDirect.delegationId,
      authorization: { mode: 'auto', isGitRepo: false },
    })
    expect(specStart.ok).toBe(true)
    if (!specStart.ok) throw new Error('expected specialist run to start')
    expect(specStart.run.resumeFromRunId).toBe(direct2.run.id)
    expect(repo.resolveDelegationResumeForRun(specStart.run)).toEqual({
      kind: 'resume',
      nativeSessionId: 'codex-direct-sec-1',
    })

    // Complete delegated run so user can subsequently follow up directly on a Lead-delegated run too!
    repo.applyEvent(sessionId, specStart.run.id, {
      type: 'session.started',
      agentId: 'codex',
      nativeSessionId: 'codex-direct-sec-1',
    })
    repo.applyEvent(sessionId, specStart.run.id, {
      type: 'turn.started',
      agentId: 'codex',
      turnId: 'spec-t1',
    })
    repo.applyEvent(sessionId, specStart.run.id, {
      type: 'text.completed',
      agentId: 'codex',
      turnId: 'spec-t1',
      outputId: `${specStart.run.id}:out`,
      text: 'Confirmed final diff is clean.',
    })
    repo.applyEvent(sessionId, specStart.run.id, {
      type: 'turn.completed',
      agentId: 'codex',
      turnId: 'spec-t1',
      outcome: 'completed',
    })
    repo.recordNativeEffects(specStart.run.id, 'settled')
    repo.settleDelegatedSpecialistRun({
      delegationId: delFromDirect.delegationId,
      status: 'completed',
      outcomeKind: 'done',
      expectedSpecialistRunId: specStart.run.id,
      resultSummary: 'Confirmed final diff is clean.',
    })

    const taskId = randomUUID()
    const now = new Date().toISOString()
    db.drizzle.run(
      sql`INSERT INTO collaboration_tasks(id,session_id,state_json,active,updated_at) VALUES(${taskId},${sessionId},'{}',0,${now})`,
    )
    db.drizzle
      .run(sql`INSERT INTO workflow_turns(run_id,task_id,stage,actor,input_sequence,authorization_json,state_json,created_at)
      VALUES(${leadTurn.run.id},${taskId},'implement','claude',1,'{}','{}',${now})`)
    expect(repo.findRun(specStart.run.id)?.resumable).toBeUndefined()
    expect(repo.findRun(direct1.run.id)?.resumable).toBeUndefined()
    expect(
      repo.readPage({
        scope: 'resumable-readonly-threads',
        sessionId,
        roleId: securityRoleId,
        agentId: 'codex',
      }),
    ).toMatchObject({ threads: [] })
    expect(
      repo.resolveReadOnlyResumeTarget({
        sessionId,
        resumeFromRunId: direct2.run.id,
        targetRole: {
          id: securityRoleId,
          agentId: 'codex',
          slug: 'security',
          capability: 'read_only',
        },
        checkActiveCollision: true,
      }),
    ).toMatchObject({ ok: false })
    db.drizzle.run(sql`DELETE FROM workflow_turns WHERE run_id=${leadTurn.run.id}`)

    // 5. Direct user follow-up resuming the completed Lead-delegated specialist run!
    const directAfterDel = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: '@security One last check on error handling',
      expectedCommentsRevision: currentCommentsRevision(),
      commentIds: [],
      agentId: 'codex',
      roleId: securityRoleId,
      roleSlug: 'security',
      roleDisplayName: 'Security Auditor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      resumeFromRunId: specStart.run.id,
      settingsRevision: rev,
      model: null,
      effort: null,
    })
    expect(repo.resolveDelegationResumeForRun(directAfterDel.run)).toEqual({
      kind: 'resume',
      nativeSessionId: 'codex-direct-sec-1',
    })
  })

  it('closes Astra R1 persistence/runtime invariants: Fork isolation, pre-upgrade non-persisted runs, queued single-writer lock, resumable-readonly-threads page, clarification live resumable patch, and full-fidelity resendFreshFromRunId', async () => {
    const { db, sessionId, settingsRevision } = await createFixture()
    const repo = db.conversationRepository

    const securityRoleId = randomUUID()
    const session = db.sessionRepository.find(sessionId)!
    const saved = db.sessionRepository.saveSettings(
      sessionId,
      {
        ...session.settings,
        roles: [
          ...session.settings.roles,
          {
            ...defaultBuiltInAdvisorRole('codex'),
            id: securityRoleId,
            slug: 'security',
            displayName: 'Security Auditor',
            isBuiltin: false,
            capability: 'read_only',
            position: 2,
            definitionRevision: 1,
          },
        ],
      },
      settingsRevision,
    )
    const rev = saved.session.settingsRevision
    const commentsRev = () => {
      const drafts = repo.readPage({ scope: 'drafts', sessionId })
      return drafts.scope === 'drafts' ? drafts.commentsRevision : 0
    }

    // 1. Pre-upgrade legacy non-persisted direct run (`native_thread_persisted = 0` with nativeSessionId)
    // must stay non-resumable and excluded from resumable-readonly-threads.
    const legacyDirect = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: '@security Pre-upgrade check',
      expectedCommentsRevision: commentsRev(),
      commentIds: [],
      agentId: 'codex',
      roleId: securityRoleId,
      roleSlug: 'security',
      roleDisplayName: 'Security Auditor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      settingsRevision: rev,
      model: null,
      effort: null,
    })
    repo.applyEvent(sessionId, legacyDirect.run.id, {
      type: 'session.started',
      agentId: 'codex',
      nativeSessionId: 'codex-legacy-ephemeral',
    })
    repo.applyEvent(sessionId, legacyDirect.run.id, {
      type: 'turn.started',
      agentId: 'codex',
      turnId: 'leg-t1',
    })
    repo.applyEvent(sessionId, legacyDirect.run.id, {
      type: 'text.completed',
      agentId: 'codex',
      turnId: 'leg-t1',
      outputId: `${legacyDirect.run.id}:out`,
      text: 'Legacy ephemeral review.',
    })
    repo.applyEvent(sessionId, legacyDirect.run.id, {
      type: 'turn.completed',
      agentId: 'codex',
      turnId: 'leg-t1',
      outcome: 'completed',
    })
    repo.recordNativeEffects(legacyDirect.run.id, 'settled')
    db.drizzle.run(
      sql`UPDATE agent_runs SET native_thread_persisted = 0 WHERE id = ${legacyDirect.run.id}`,
    )
    expect(repo.findRun(legacyDirect.run.id)?.resumable).toBeUndefined()
    expect(
      repo.resolveReadOnlyResumeTarget({
        sessionId,
        resumeFromRunId: legacyDirect.run.id,
        targetRole: {
          id: securityRoleId,
          slug: 'security',
          agentId: 'codex',
          capability: 'read_only',
        },
        checkActiveCollision: true,
      }),
    ).toMatchObject({ ok: false, code: 'invalid_arguments' })

    // 2. Fresh persisted direct run + authoritative `resumable-readonly-threads` page (excludes legacy, groups by nativeSessionId).
    const directPersisted = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: '@security Persisted audit round 1',
      expectedCommentsRevision: commentsRev(),
      commentIds: [],
      agentId: 'codex',
      roleId: securityRoleId,
      roleSlug: 'security',
      roleDisplayName: 'Security Auditor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      settingsRevision: rev,
      model: null,
      effort: null,
    })
    repo.applyEvent(sessionId, directPersisted.run.id, {
      type: 'session.started',
      agentId: 'codex',
      nativeSessionId: 'codex-persisted-sec-1',
    })
    repo.applyEvent(sessionId, directPersisted.run.id, {
      type: 'turn.started',
      agentId: 'codex',
      turnId: 'per-t1',
    })
    repo.applyEvent(sessionId, directPersisted.run.id, {
      type: 'text.completed',
      agentId: 'codex',
      turnId: 'per-t1',
      outputId: `${directPersisted.run.id}:out`,
      text: 'Persisted audit complete.',
    })
    repo.applyEvent(sessionId, directPersisted.run.id, {
      type: 'turn.completed',
      agentId: 'codex',
      turnId: 'per-t1',
      outcome: 'completed',
    })
    repo.recordNativeEffects(directPersisted.run.id, 'settled')

    const threadsPage = repo.readPage({
      scope: 'resumable-readonly-threads',
      sessionId,
      roleId: securityRoleId,
      agentId: 'codex',
      runId: directPersisted.run.id,
    })
    expect(threadsPage.scope).toBe('resumable-readonly-threads')
    if (threadsPage.scope !== 'resumable-readonly-threads') throw new Error('wrong page scope')
    expect(threadsPage.threads.map((t) => t.runId)).toEqual([directPersisted.run.id])
    expect(threadsPage.selectedRun?.runId).toBe(directPersisted.run.id)

    // 3. Fork isolation (A1): inherited run with forkSourceRunId IS NOT NULL must NEVER be resumable.
    db.drizzle.run(
      sql`UPDATE agent_runs SET fork_source_run_id = ${randomUUID()} WHERE id = ${legacyDirect.run.id}`,
    )
    db.drizzle.run(
      sql`UPDATE agent_runs SET native_thread_persisted = 1 WHERE id = ${legacyDirect.run.id}`,
    )
    expect(repo.findRun(legacyDirect.run.id)?.resumable).toBeUndefined()
    expect(
      repo.resolveReadOnlyResumeTarget({
        sessionId,
        resumeFromRunId: legacyDirect.run.id,
        targetRole: {
          id: securityRoleId,
          slug: 'security',
          agentId: 'codex',
          capability: 'read_only',
        },
        checkActiveCollision: true,
      }),
    ).toMatchObject({ ok: false, code: 'invalid_arguments' })

    // 4. Queued direct resume single-writer lock (A4): while Lead is running and user queues
    // a direct resume targeting directPersisted, Lead MUST be blocked from ALSO delegating resume on it!
    const leadActive = beginLeadTurn(db, sessionId, rev, 'Working on task')
    const queuedId = randomUUID()
    const ownerKey = 'test-owner-direct-resume'
    const queuedContent = '@security Queued follow-up on persisted thread'
    const begunBody = repo.writeConversationInput(
      { type: 'begin', sessionId, clientMessageId: queuedId },
      ownerKey,
    )
    repo.writeConversationInput(
      { type: 'append', sessionId, inputId: begunBody.inputId, offset: 0, text: queuedContent },
      ownerKey,
    )
    repo.writeConversationInput({ type: 'seal', sessionId, inputId: begunBody.inputId }, ownerKey)
    repo.receiveCollaborationInput(
      {
        sessionId,
        clientMessageId: queuedId,
        content: '',
        inputId: begunBody.inputId,
        expectedCommentsRevision: commentsRev(),
        commentIds: [],
        route: { type: 'agent', agentId: 'codex' },
        resumeFromRunId: directPersisted.run.id,
      },
      begunBody.inputId,
      'codex',
      'next_round',
      ownerKey,
      true,
      leadActive.run.id,
      {
        targetRoleId: securityRoleId,
        targetRoleSlug: 'security',
      },
    )
    expect(
      repo.enqueueRoleDelegation({
        sessionId,
        parentRunId: leadActive.run.id,
        rootUserMessageId: leadActive.run.userMessageId,
        nativeCallId: 'call-collides-queued',
        roleSlug: 'security',
        goal: 'Try resuming same thread while queued direct follow-up exists',
        doneCriteria: 'Done',
        resumeDelegationId: directPersisted.run.id,
      }),
    ).toMatchObject({ ok: false, code: 'delegation_resume_busy' })

    completeLeadTurn(db, sessionId, leadActive.run.id, leadActive.nativeTurnId)
    repo.recordNativeEffects(leadActive.run.id, 'settled')

    // Materializing the queued direct resume succeeds without self-colliding!
    const materialized = repo.beginRun({
      sessionId,
      clientMessageId: queuedId,
      receivedInputId: queuedId,
      content: '@security Queued follow-up on persisted thread',
      expectedCommentsRevision: commentsRev(),
      commentIds: [],
      agentId: 'codex',
      roleId: securityRoleId,
      roleSlug: 'security',
      roleDisplayName: 'Security Auditor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      resumeFromRunId: directPersisted.run.id,
      settingsRevision: rev,
      model: null,
      effort: null,
    })
    expect(materialized.run.resumeFromRunId).toBe(directPersisted.run.id)
    // Fail materialized with `context_resume_failed` to verify full-fidelity `resendFreshFromRunId` (B1)!
    repo.failRun(materialized.run.id, 'context_resume_failed', 'Native thread missing.', false)
    repo.recordNativeEffects(materialized.run.id, 'not_dispatched')

    // 5. Full-fidelity resendFreshFromRunId (B1 + A2-4/A2-5): `@security\n` + >128 KiB body + native `/review` skill + frozen terminal + >1 page (27) frozen comments!
    const oversizedSuffix = 'x'.repeat(135_000)
    const complexContent = `@security\n/review inspect this carefully ${oversizedSuffix}`
    const skillStart = complexContent.indexOf('/review')
    const reviewSkillId = 'a'.repeat(64)
    const commentAnchor = {
      type: 'message' as const,
      messageId: directPersisted.run.userMessageId,
      contentHash: '0'.repeat(64),
      textBasis: 'plain-visible-v1' as const,
      startOffset: 0,
      endOffset: 5,
      quote: 'audit',
    }
    for (let i = 0; i < 27; i += 1) {
      repo.saveCommentDraft({
        mode: 'create',
        commentId: randomUUID(),
        sessionId,
        expectedCommentsRevision: commentsRev(),
        anchor: commentAnchor,
        body: `Check original finding #${i + 1}`,
      })
    }
    const revBeforeFailedSend = commentsRev()
    const sentMsg = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: complexContent,
      skills: [
        {
          id: reviewSkillId,
          agentId: 'codex',
          name: 'review',
          start: skillStart,
          end: skillStart + '/review'.length,
        },
      ],
      skillInvocation: {
        version: 'pact-skills-v1',
        arguments: `inspect this carefully ${oversizedSuffix}`,
        selections: [
          {
            id: reviewSkillId,
            agentId: 'codex',
            name: 'review',
            start: skillStart,
            end: skillStart + '/review'.length,
          },
        ],
        bindings: [],
      },
      terminalAttachmentSnapshots: [
        {
          terminalId: randomUUID(),
          title: 'Build output',
          cwd: '/repo',
          state: 'exited',
          exitCode: 1,
          excerpt: 'FAIL src/foo.test.ts',
          truncated: false,
          capturedAt: new Date().toISOString(),
        },
      ],
      expectedCommentsRevision: revBeforeFailedSend,
      commentIds: [],
      freezeDrafts: true,
      agentId: 'codex',
      roleId: securityRoleId,
      roleSlug: 'security',
      roleDisplayName: 'Security Auditor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      resumeFromRunId: directPersisted.run.id,
      settingsRevision: rev,
      model: null,
      effort: null,
    })
    // Add an unrelated active unsent draft comment after the failed run froze its 27 comments.
    const unsentDraftCommentId = randomUUID()
    repo.saveCommentDraft({
      mode: 'create',
      commentId: unsentDraftCommentId,
      sessionId,
      expectedCommentsRevision: commentsRev(),
      anchor: {
        type: 'message',
        messageId: directPersisted.run.userMessageId,
        contentHash: '0'.repeat(64),
        textBasis: 'plain-visible-v1',
        startOffset: 0,
        endOffset: 5,
        quote: 'draft',
      },
      body: 'Unrelated active draft comment',
    })
    repo.failRun(sentMsg.run.id, 'context_resume_failed', 'Thread expired.', false)
    repo.recordNativeEffects(sentMsg.run.id, 'not_dispatched')

    const resendClientId = randomUUID()
    const resolvedResend = resolveResendFreshDirectInputOrThrow(repo, {
      sessionId,
      clientMessageId: resendClientId,
      content: '',
      expectedCommentsRevision: commentsRev(),
      commentIds: [],
      freezeDrafts: false,
      resendFreshFromRunId: sentMsg.run.id,
    })
    expect(resolvedResend.input.content).toBe(complexContent)
    expect(resolvedResend.input.skills).toEqual([
      {
        id: reviewSkillId,
        agentId: 'codex',
        name: 'review',
        start: skillStart,
        end: skillStart + '/review'.length,
      },
    ])
    expect(resolvedResend.terminalAttachments).toHaveLength(1)
    expect(resolvedResend.input.resumeFromRunId).toBeUndefined()

    const revBeforeResend = commentsRev()
    const freshResent = repo.beginRun({
      sessionId,
      clientMessageId: resendClientId,
      content: resolvedResend.input.content,
      skills: resolvedResend.input.skills,
      terminalAttachmentSnapshots: resolvedResend.terminalAttachments,
      resendFreshFromRunId: sentMsg.run.id,
      resendSourceMessageId: resolvedResend.resendSourceMessageId,
      freezeDrafts: false,
      expectedCommentsRevision: revBeforeResend,
      commentIds: [],
      agentId: 'codex',
      roleId: securityRoleId,
      roleSlug: 'security',
      roleDisplayName: 'Security Auditor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      settingsRevision: rev,
      model: null,
      effort: null,
    })
    expect(freshResent.run.resumeFromRunId).toBeUndefined()
    // All 27 comments (>1 page) cloned onto new message; originals & active unsent draft untouched!
    expect(repo.commentsForMessage(freshResent.run.userMessageId)).toHaveLength(27)
    expect(repo.commentsForMessage(freshResent.run.userMessageId)[0]?.body).toBe(
      'Check original finding #1',
    )
    expect(repo.commentsForMessage(freshResent.run.userMessageId)[26]?.body).toBe(
      'Check original finding #27',
    )
    expect(repo.commentsForMessage(sentMsg.run.userMessageId)).toHaveLength(27)
    expect(repo.comment(unsentDraftCommentId)?.sentWithMessageId).toBeUndefined()
    expect(commentsRev()).toBe(revBeforeResend)
    repo.failRun(freshResent.run.id, 'transient_transport', 'Done testing clone.', false)
    repo.recordNativeEffects(freshResent.run.id, 'settled')

    // Corrupt terminal/skill JSON fails closed instead of silently dropping attachments.
    const corruptRun = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: '@security corrupt check',
      expectedCommentsRevision: commentsRev(),
      commentIds: [],
      freezeDrafts: false,
      agentId: 'codex',
      roleId: securityRoleId,
      roleSlug: 'security',
      roleDisplayName: 'Security Auditor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      resumeFromRunId: directPersisted.run.id,
      settingsRevision: rev,
      model: null,
      effort: null,
    })
    repo.failRun(corruptRun.run.id, 'context_resume_failed', 'Missing.', false)
    repo.recordNativeEffects(corruptRun.run.id, 'not_dispatched')
    db.drizzle.run(
      sql`UPDATE conversation_messages SET terminal_attachments_json = '{not-valid-json' WHERE id = ${corruptRun.run.userMessageId}`,
    )
    expect(repo.readFailedDirectResumeSource(sessionId, corruptRun.run.id)).toBeUndefined()
  })

  it('auto-dispatches queued direct read-only resume through Conversation without self-collision and handles lost-ACK resend idempotently (with terminal snapshots & userInformation)', async () => {
    const { db, sessionId, roles, createdAt, settingsRevision } = await createFixture()
    const repo = db.conversationRepository
    const securityRoleId = randomUUID()
    const updated = db.sessionRepository.saveSettings(sessionId, {
      lead: { agentId: 'claude', model: null, effort: null },
      roles: [
        ...roles,
        {
          id: securityRoleId,
          slug: 'security',
          isBuiltin: false,
          displayName: 'Security Auditor',
          specialty: 'Security audits',
          capability: 'read_only',
          writeScope: null,
          agentId: 'codex',
          model: null,
          effort: null,
          speed: 'native',
          instructions: 'Audit security boundaries.',
          position: 2,
          definitionRevision: 1,
          retiredAt: null,
        },
      ],
    })
    const rev = updated.session.settingsRevision

    // Seed a completed persisted direct @security thread.
    const seedRun = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: '@security Initial auth audit',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      roleId: securityRoleId,
      roleSlug: 'security',
      roleDisplayName: 'Security Auditor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      settingsRevision: rev,
      model: null,
      effort: null,
      route: { type: 'agent', agentId: 'codex' },
    })
    repo.applyEvent(sessionId, seedRun.run.id, {
      type: 'session.started',
      agentId: 'codex',
      nativeSessionId: 'th-sec-queue-1',
    })
    repo.applyEvent(sessionId, seedRun.run.id, {
      type: 'turn.started',
      agentId: 'codex',
      turnId: 'turn-sec-1',
    })
    repo.applyEvent(sessionId, seedRun.run.id, {
      type: 'text.completed',
      agentId: 'codex',
      turnId: 'turn-sec-1',
      outputId: `${seedRun.run.id}:text`,
      text: 'Initial audit complete.',
    })
    repo.applyEvent(sessionId, seedRun.run.id, {
      type: 'turn.completed',
      agentId: 'codex',
      turnId: 'turn-sec-1',
      outcome: 'completed',
    })
    repo.recordNativeEffects(seedRun.run.id, 'settled')

    let releaseLeadTurn: (() => void) | undefined
    const codexSeenNativeSessionIds: Array<string | undefined> = []
    const codexSeenEnvelopes: AgentPromptEnvelope[] = []

    const claudeExecutorId = randomUUID()
    const codexExecutorId = randomUUID()
    const fakeClaudeAdapter: AgentAdapter = {
      id: 'claude',
      async probe() {
        return { id: 'claude', available: true }
      },
      async *run(input: AgentRunInput): AsyncIterable<NormalizedAgentEvent> {
        const sid = input.nativeSessionId ?? 'lead-live-sess'
        const tid = input.runId
        input.host?.lifecycle?.recordExecutor?.(claudeExecutorId)
        input.host?.lifecycle?.recordDispatch?.('possibly_sent', sid, claudeExecutorId)
        yield { type: 'session.started', agentId: 'claude', nativeSessionId: sid }
        input.host?.lifecycle?.recordDispatch?.('accepted', sid, claudeExecutorId)
        yield { type: 'turn.started', agentId: 'claude', turnId: tid }
        await new Promise<void>((resolveRelease) => {
          releaseLeadTurn = resolveRelease
        })
        yield {
          type: 'text.completed',
          agentId: 'claude',
          turnId: tid,
          outputId: `${input.runId}:text`,
          text: 'Lead finished.',
        }
        yield { type: 'turn.completed', agentId: 'claude', turnId: tid, outcome: 'completed' }
        input.host?.effects?.reportNativeEffects?.({
          runId: input.runId,
          generation: input.nativeGeneration ?? '',
          state: 'settled',
          reason: 'native_work_drained',
        })
      },
      async dispose() {},
    }
    const fakeCodexAdapter: AgentAdapter = {
      id: 'codex',
      async probe() {
        return { id: 'codex', available: true }
      },
      async *run(input: AgentRunInput): AsyncIterable<NormalizedAgentEvent> {
        codexSeenNativeSessionIds.push(input.nativeSessionId)
        codexSeenEnvelopes.push(input.promptEnvelope)
        const sid = input.nativeSessionId ?? `codex-fresh-${input.runId.slice(0, 6)}`
        const tid = input.runId
        input.host?.lifecycle?.recordExecutor?.(codexExecutorId)
        input.host?.lifecycle?.recordDispatch?.('possibly_sent', sid, codexExecutorId)
        yield { type: 'session.started', agentId: 'codex', nativeSessionId: sid }
        input.host?.lifecycle?.recordDispatch?.('accepted', sid, codexExecutorId)
        yield { type: 'turn.started', agentId: 'codex', turnId: tid }
        yield {
          type: 'text.completed',
          agentId: 'codex',
          turnId: tid,
          outputId: `${input.runId}:text`,
          text: 'Security follow-up complete.',
        }
        yield { type: 'turn.completed', agentId: 'codex', turnId: tid, outcome: 'completed' }
        input.host?.effects?.reportNativeEffects?.({
          runId: input.runId,
          generation: input.nativeGeneration ?? '',
          state: 'settled',
          reason: 'native_work_drained',
        })
      },
      async dispose() {},
    }

    const preparation = new RuntimePreparation(db.runtimePreparationRepository)
    vi.spyOn(preparation, 'inspectReadiness').mockResolvedValue({
      ok: true,
      value: {
        firstUse: false,
        agents: [
          {
            agentId: 'claude',
            state: 'ready',
            executablePath: '/bin/claude',
            checkedAt: createdAt,
          },
          { agentId: 'codex', state: 'ready', executablePath: '/bin/codex', checkedAt: createdAt },
        ],
      },
    })
    const flow = new Conversation(
      repo,
      db.sessionRepository,
      db.projectCatalogRepository,
      preparation,
      new ProjectFileReader(db.sessionRepository, db.projectCatalogRepository, runDirectoryWorker),
    )
    openFlows.push(flow)
    vi.spyOn(ConversationRuntimeCore.prototype, 'adapterFor').mockImplementation(
      async (_sid, agentId) => (agentId === 'claude' ? fakeClaudeAdapter : fakeCodexAdapter),
    )

    const commentsRev = (): number => {
      const drafts = repo.readPage({ scope: 'drafts', sessionId })
      return drafts.scope === 'drafts' ? drafts.commentsRevision : 0
    }

    try {
      // 1. Start an active Lead turn.
      const leadSend = await flow.send({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'Lead work in progress',
        expectedCommentsRevision: commentsRev(),
        commentIds: [],
      })
      expect(leadSend.ok).toBe(true)
      const leadRunId = leadSend.ok ? leadSend.value.runs[0]?.id : undefined
      await vi.waitFor(
        () => {
          if (!releaseLeadTurn) {
            throw new Error(
              `releaseLeadTurn not set; leadRun=${JSON.stringify(leadRunId ? repo.findRun(leadRunId) : null)}`,
            )
          }
        },
        { timeout: 1_500 },
      )

      // 2. Queue a direct @security resume while Lead is running -> must queue, NOT collide with itself on dequeue!
      const queuedResumeMsgId = randomUUID()
      const queuedSend = await flow.send({
        sessionId,
        clientMessageId: queuedResumeMsgId,
        content: '@security Follow up on token refresh while lead runs',
        expectedCommentsRevision: commentsRev(),
        commentIds: [],
        route: { type: 'agent', agentId: 'codex' },
        resumeFromRunId: seedRun.run.id,
      })
      expect(queuedSend.ok).toBe(true)
      expect(repo.readReceivedInput(sessionId)?.id).toBe(queuedResumeMsgId)

      // Finish Lead -> queued direct resume auto-dispatches through real sendWithOptions / resolveDirectSendContextAndResumeOrThrow!
      releaseLeadTurn!()
      releaseLeadTurn = undefined
      await vi.waitFor(
        () => {
          const latestRuns = repo.read(sessionId).runs
          const queuedRun = latestRuns.find((r) => r.userMessageId === queuedResumeMsgId)
          expect(queuedRun?.status).toBe('completed')
        },
        { timeout: 1_500 },
      )
    } finally {
      releaseLeadTurn?.()
    }
    expect(repo.readReceivedInput(sessionId)).toBeUndefined()
    expect(codexSeenNativeSessionIds[0]).toBe('th-sec-queue-1')

    // 3. A2-4 / B2-1 / A2-5: Lost-ACK idempotent resendFreshFromRunId with frozen terminal snapshots + role rename + userInformation!
    const termSnapshot = {
      terminalId: randomUUID(),
      title: 'Test runner',
      cwd: '/repo',
      state: 'exited' as const,
      exitCode: 1,
      excerpt: 'AssertionError: expected 1 to be 2',
      truncated: false,
      capturedAt: new Date().toISOString(),
    }
    const failedWithTerm = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: '@security Inspect failing terminal output',
      terminalAttachmentSnapshots: [termSnapshot],
      expectedCommentsRevision: commentsRev(),
      commentIds: [],
      freezeDrafts: false,
      agentId: 'codex',
      roleId: securityRoleId,
      roleSlug: 'security',
      roleDisplayName: 'Security Auditor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      resumeFromRunId: seedRun.run.id,
      settingsRevision: rev,
      model: null,
      effort: null,
      route: { type: 'agent', agentId: 'codex' },
    })
    repo.failRun(failedWithTerm.run.id, 'context_resume_failed', 'Native thread missing.', false)
    repo.recordNativeEffects(failedWithTerm.run.id, 'not_dispatched')

    const resendNonce = randomUUID()
    const firstResend = await flow.send({
      sessionId,
      clientMessageId: resendNonce,
      content: '',
      expectedCommentsRevision: commentsRev(),
      commentIds: [],
      freezeDrafts: false,
      batchId: resendNonce,
      route: { type: 'agent', agentId: 'codex' },
      resendFreshFromRunId: failedWithTerm.run.id,
    })
    expect(firstResend).toMatchObject({ ok: true })
    const committedRunId = firstResend.ok ? firstResend.value.runs[0]?.id : undefined
    expect(committedRunId).toBeTruthy()
    await vi.waitFor(() => expect(repo.findRun(committedRunId!)?.status).toBe('completed'), {
      timeout: 1_500,
    })

    // Rename @security -> @sec-audit BEFORE replaying the lost ACK with the exact same nonce!
    const renamed = db.sessionRepository.saveSettings(sessionId, {
      lead: { agentId: 'claude', model: null, effort: null },
      roles: updated.session.settings.roles.map((r) =>
        r.id === securityRoleId ? Object.assign({}, r, { slug: 'sec-audit' }) : r,
      ),
    })
    const lostAckReplay = await flow.send({
      sessionId,
      clientMessageId: resendNonce,
      content: '',
      expectedCommentsRevision: commentsRev(),
      commentIds: [],
      freezeDrafts: false,
      batchId: resendNonce,
      route: { type: 'agent', agentId: 'codex' },
      resendFreshFromRunId: failedWithTerm.run.id,
    })
    if (!lostAckReplay.ok) {
      throw new Error(`Expected idempotent lost-ACK replay, got ${lostAckReplay.error.message}`)
    }
    expect(lostAckReplay.value.runs[0]?.id).toBe(committedRunId)

    // Reusing the same nonce for a DIFFERENT failed run MUST fail with CONFLICT!
    const failedWithUserInfo = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: '@sec-audit Check declared constraints',
      userInformation: {
        version: 'user-information-v1',
        id: randomUUID(),
        kind: 'user_supplied_value',
        question: 'Which deployment region applies?',
        input: 'text',
        options: [],
        state: { status: 'answered', value: 'Deploy targets EU-west only.' },
      },
      expectedCommentsRevision: commentsRev(),
      commentIds: [],
      freezeDrafts: false,
      agentId: 'codex',
      roleId: securityRoleId,
      roleSlug: 'sec-audit',
      roleDisplayName: 'Security Auditor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      resumeFromRunId: seedRun.run.id,
      settingsRevision: renamed.session.settingsRevision,
      model: null,
      effort: null,
      route: { type: 'agent', agentId: 'codex' },
    })
    repo.failRun(failedWithUserInfo.run.id, 'context_resume_failed', 'Missing.', false)
    repo.recordNativeEffects(failedWithUserInfo.run.id, 'not_dispatched')

    const wrongSourceReplay = await flow.send({
      sessionId,
      clientMessageId: resendNonce,
      content: '',
      expectedCommentsRevision: commentsRev(),
      commentIds: [],
      freezeDrafts: false,
      batchId: resendNonce,
      route: { type: 'agent', agentId: 'codex' },
      resendFreshFromRunId: failedWithUserInfo.run.id,
    })
    expect(wrongSourceReplay).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })

    // Resending the failed run that carried `userInformation` preserves the exact declaration on its new Input Batch!
    const userInfoResendNonce = randomUUID()
    const userInfoResend = await flow.send({
      sessionId,
      clientMessageId: userInfoResendNonce,
      content: '',
      expectedCommentsRevision: commentsRev(),
      commentIds: [],
      freezeDrafts: false,
      batchId: userInfoResendNonce,
      route: { type: 'agent', agentId: 'codex' },
      resendFreshFromRunId: failedWithUserInfo.run.id,
    })
    expect(userInfoResend).toMatchObject({ ok: true })
    const resentUserInfoRunId = userInfoResend.ok ? userInfoResend.value.runs[0]?.id : undefined
    expect(resentUserInfoRunId).toBeTruthy()
    await vi.waitFor(() => expect(repo.findRun(resentUserInfoRunId!)?.status).toBe('completed'), {
      timeout: 1_500,
    })
    const resentBatch = repo.inputBatchForRun(resentUserInfoRunId!)
    expect(resentBatch).toBeDefined()
    const storedUserInfo = db.drizzle.all<{ user_information_document_json: string | null }>(
      sql`SELECT user_information_document_json FROM conversation_input_batches WHERE id = ${resentBatch!.id}`,
    )[0]
    expect(storedUserInfo?.user_information_document_json).toBeTruthy()
    expect(serializeAgentPromptEnvelope(codexSeenEnvelopes.at(-1)!)).toContain(
      'Check declared constraints',
    )
    expect(settingsRevision).toBeGreaterThanOrEqual(1)
  })

  it('deduplicates a 210-round single thread without crowding out 4 older threads and uses the partial native_session_id index', async () => {
    const { db, sessionId, settingsRevision } = await createFixture()
    const repo = db.conversationRepository
    const olderTipIds: string[] = []
    for (let t = 0; t < 4; t += 1) {
      const ts = new Date(Date.UTC(2026, 11, 17, 1, t, 0)).toISOString()
      const started = repo.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        content: `@advisor Older independent thread ${t + 1}`,
        expectedCommentsRevision: t,
        commentIds: [],
        agentId: 'codex',
        roleId: BUILTIN_ADVISOR_ROLE_ID,
        roleSlug: 'advisor',
        roleDisplayName: 'Chief Advisor',
        roleCapability: 'read_only',
        rolePersistence: 'ephemeral_cold',
        turnWriteAccess: 'read_only',
        settingsRevision,
        model: null,
        effort: null,
        route: { type: 'agent', agentId: 'codex' },
      })
      repo.applyEvent(sessionId, started.run.id, {
        type: 'session.started',
        agentId: 'codex',
        nativeSessionId: `th-old-${t + 1}`,
      })
      repo.applyEvent(sessionId, started.run.id, {
        type: 'turn.started',
        agentId: 'codex',
        turnId: `turn-old-${t + 1}`,
      })
      repo.applyEvent(sessionId, started.run.id, {
        type: 'text.completed',
        agentId: 'codex',
        turnId: `turn-old-${t + 1}`,
        outputId: `${started.run.id}:text`,
        text: `Done ${t + 1}`,
      })
      repo.applyEvent(sessionId, started.run.id, {
        type: 'turn.completed',
        agentId: 'codex',
        turnId: `turn-old-${t + 1}`,
        outcome: 'completed',
      })
      repo.recordNativeEffects(started.run.id, 'settled')
      db.drizzle.run(
        sql`UPDATE agent_runs SET created_at = ${ts}, updated_at = ${ts} WHERE id = ${started.run.id}`,
      )
      olderTipIds.push(started.run.id)
    }

    // Insert 210 completed rounds on ONE busy thread so a naive LIMIT 200 pre-dedupe would hide all 4 older threads!
    let latestBusyRunId = ''
    db.drizzle.transaction((tx) => {
      for (let i = 0; i < 210; i += 1) {
        const msgId = randomUUID()
        const runId = randomUUID()
        const ts = new Date(Date.UTC(2026, 11, 17, 2, 0, i)).toISOString()
        tx.run(
          sql`INSERT INTO conversation_messages (id, session_id, role, content, content_revision, state, sequence, created_at, updated_at)
              VALUES (${msgId}, ${sessionId}, 'user', ${`@advisor Busy round ${i + 1}`}, 0, 'complete', ${100 + i}, ${ts}, ${ts})`,
        )
        tx.run(
          sql`INSERT INTO agent_runs (context_mode,
                id, session_id, user_message_id, agent_id, role_id, role_slug, role_capability, role_persistence,
                turn_write_access, native_thread_persisted, status, attempt_count, settings_revision,
                native_session_id, native_effects_state, dispatch_phase, native_outcome, created_at, updated_at
              ) VALUES ('incremental_handoff',
                ${runId}, ${sessionId}, ${msgId}, 'codex', ${BUILTIN_ADVISOR_ROLE_ID}, 'advisor', 'read_only', 'ephemeral_cold',
                'read_only', 1, 'completed', 1, ${settingsRevision},
                'th-busy-210', 'settled', 'ended', 'completed', ${ts}, ${ts}
              )`,
        )
        latestBusyRunId = runId
      }
    })

    const page = repo.readPage({
      scope: 'resumable-readonly-threads',
      sessionId,
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      agentId: 'codex',
    })
    if (page.scope !== 'resumable-readonly-threads') {
      throw new Error(`Expected resumable-readonly-threads page, got ${page.scope}`)
    }
    expect(page.threads.map((item) => item.runId)).toEqual([
      latestBusyRunId,
      ...olderTipIds.toReversed(),
    ])

    const plan = db.drizzle.all<{ detail: string }>(
      sql`EXPLAIN QUERY PLAN
          WITH ranked AS (
            SELECT
              ar.id AS id,
              ar.user_message_id AS userMessageId,
              ar.delegation_id AS delegationId,
              ar.native_session_id AS nativeSessionId,
              ar.updated_at AS updatedAt,
              ar.created_at AS createdAt,
              ROW_NUMBER() OVER (
                PARTITION BY trim(ar.native_session_id)
                ORDER BY ar.updated_at DESC, ar.created_at DESC, ar.id DESC
              ) AS rn
            FROM agent_runs AS ar
            WHERE ar.session_id = ${sessionId}
              AND ar.role_id = ${BUILTIN_ADVISOR_ROLE_ID}
              AND ar.agent_id = 'codex'
              AND ar.native_thread_persisted = 1
              AND ar.fork_source_run_id IS NULL
              AND ar.collaboration_stage IS NULL
              AND ar.role_capability = 'read_only'
              AND ar.turn_write_access = 'read_only'
              AND ar.role_persistence = 'ephemeral_cold'
              AND ar.status = 'completed'
              AND ar.control_disposition != 'abandoned'
              AND ar.native_effects_state = 'settled'
              AND ar.native_session_id IS NOT NULL
              AND length(trim(ar.native_session_id)) > 0
              AND NOT (ar.dispatch_phase IN ('possibly_sent', 'accepted') AND ar.native_outcome IS NULL)
              AND (ar.delegation_id IS NULL OR EXISTS (
                SELECT 1 FROM role_delegations d
                WHERE d.id = ar.delegation_id
                  AND d.session_id = ar.session_id
                  AND d.status = 'completed'
                  AND d.specialist_run_id = ar.id
                  AND d.target_role_id = ar.role_id
                  AND d.target_agent_id = ar.agent_id
                  AND d.capability = 'read_only'
                  AND d.turn_write_access = 'read_only'
                  AND d.role_persistence = 'ephemeral_cold'
              ))
              AND NOT EXISTS (
                SELECT 1 FROM agent_runs ab
                WHERE ab.session_id = ar.session_id
                  AND ab.agent_id = ar.agent_id
                  AND ab.fork_source_run_id IS NULL
                  AND ab.native_session_id = ar.native_session_id
                  AND ab.control_disposition = 'abandoned'
              )
          )
          SELECT r.id FROM ranked AS r
          LEFT JOIN role_delegations AS rd ON rd.id = r.delegationId AND rd.session_id = ${sessionId}
          LEFT JOIN conversation_messages AS cm ON cm.id = r.userMessageId
          WHERE r.rn = 1
          ORDER BY r.updatedAt DESC, r.createdAt DESC, r.id DESC
          LIMIT 5`,
    )
    expect(
      plan.some((row) => row.detail.includes('agent_runs_session_agent_native_session_idx')),
    ).toBe(true)
    expect(plan.every((row) => !row.detail.startsWith('SCAN agent_runs'))).toBe(true)
  })

  it('rejects fresh resend reusing a queued message nonce and keeps preparingSends dedup immune to refreshed terminal capturedAt', async () => {
    const { db, sessionId, roles, createdAt } = await createFixture()
    const repo = db.conversationRepository
    const securityRoleId = randomUUID()
    const updated = db.sessionRepository.saveSettings(sessionId, {
      lead: { agentId: 'claude', model: null, effort: null },
      roles: [
        ...roles,
        {
          id: securityRoleId,
          slug: 'security',
          isBuiltin: false,
          displayName: 'Security Auditor',
          specialty: 'Security audits',
          capability: 'read_only',
          writeScope: null,
          agentId: 'codex',
          model: null,
          effort: null,
          speed: 'native',
          instructions: 'Audit security boundaries.',
          position: 2,
          definitionRevision: 1,
          retiredAt: null,
        },
      ],
    })
    const rev = updated.session.settingsRevision

    // Seed a completed persisted direct @security thread + one failed direct resumed run.
    const seedRun = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: '@security Initial check',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      roleId: securityRoleId,
      roleSlug: 'security',
      roleDisplayName: 'Security Auditor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      settingsRevision: rev,
      model: null,
      effort: null,
      route: { type: 'agent', agentId: 'codex' },
    })
    repo.applyEvent(sessionId, seedRun.run.id, {
      type: 'session.started',
      agentId: 'codex',
      nativeSessionId: 'th-r3-1',
    })
    repo.applyEvent(sessionId, seedRun.run.id, {
      type: 'turn.started',
      agentId: 'codex',
      turnId: seedRun.run.id,
    })
    repo.applyEvent(sessionId, seedRun.run.id, {
      type: 'text.completed',
      agentId: 'codex',
      turnId: seedRun.run.id,
      outputId: `${seedRun.run.id}:out`,
      text: 'Done.',
    })
    repo.applyEvent(sessionId, seedRun.run.id, {
      type: 'turn.completed',
      agentId: 'codex',
      turnId: seedRun.run.id,
      outcome: 'completed',
    })
    repo.recordNativeEffects(seedRun.run.id, 'settled')

    const failedRun = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: '@security Re-check auth',
      expectedCommentsRevision: 1,
      commentIds: [],
      freezeDrafts: false,
      agentId: 'codex',
      roleId: securityRoleId,
      roleSlug: 'security',
      roleDisplayName: 'Security Auditor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      resumeFromRunId: seedRun.run.id,
      settingsRevision: rev,
      model: null,
      effort: null,
      route: { type: 'agent', agentId: 'codex' },
    })
    repo.failRun(failedRun.run.id, 'context_resume_failed', 'Missing thread.', false)
    repo.recordNativeEffects(failedRun.run.id, 'not_dispatched')

    // Start an active Lead turn and queue an ordinary message with the exact same content/route under nonce `sharedNonce`.
    const leadActive = beginLeadTurn(db, sessionId, rev, 'Active lead turn')
    const sharedNonce = randomUUID()
    const begunBody = repo.writeConversationInput(
      { type: 'begin', sessionId, clientMessageId: sharedNonce },
      'owner-r3',
    )
    repo.writeConversationInput(
      {
        type: 'append',
        sessionId,
        inputId: begunBody.inputId,
        offset: 0,
        text: '@security Re-check auth',
      },
      'owner-r3',
    )
    repo.writeConversationInput({ type: 'seal', sessionId, inputId: begunBody.inputId }, 'owner-r3')
    repo.receiveCollaborationInput(
      {
        sessionId,
        clientMessageId: sharedNonce,
        content: '',
        inputId: begunBody.inputId,
        expectedCommentsRevision: 2,
        commentIds: [],
        route: { type: 'agent', agentId: 'codex' },
      },
      begunBody.inputId,
      'codex',
      'next_round',
      'owner-r3',
      true,
      leadActive.run.id,
      {
        targetRoleId: securityRoleId,
        targetRoleSlug: 'security',
      },
    )

    const preparation = new RuntimePreparation(db.runtimePreparationRepository)
    vi.spyOn(preparation, 'inspectReadiness').mockResolvedValue({
      ok: true,
      value: {
        firstUse: false,
        agents: [
          {
            agentId: 'claude',
            state: 'ready',
            executablePath: '/bin/claude',
            checkedAt: createdAt,
          },
          { agentId: 'codex', state: 'ready', executablePath: '/bin/codex', checkedAt: createdAt },
        ],
      },
    })
    const flow = new Conversation(
      repo,
      db.sessionRepository,
      db.projectCatalogRepository,
      preparation,
      new ProjectFileReader(db.sessionRepository, db.projectCatalogRepository, runDirectoryWorker),
    )
    openFlows.push(flow)

    // Fresh resend reusing the queued ordinary input's nonce MUST fail with CONFLICT and leave the queue untouched!
    const collision = await flow.send({
      sessionId,
      clientMessageId: sharedNonce,
      content: '',
      expectedCommentsRevision: 2,
      commentIds: [],
      freezeDrafts: false,
      batchId: sharedNonce,
      route: { type: 'agent', agentId: 'codex' },
      resendFreshFromRunId: failedRun.run.id,
    })
    expect(collision).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    expect(repo.receivedCollaborationInput(sessionId)?.id).toBe(sharedNonce)
  })

  it('M3A: auto-retries direct ephemeral read-only native_session_occupied once in a fresh thread with subtle marker, marks unavailable threads, and aligns readFailedDirectResumeSource', async () => {
    const { db, sessionId, roles, createdAt } = await createFixture()
    const repo = db.conversationRepository
    const securityRoleId = randomUUID()
    const updated = db.sessionRepository.saveSettings(sessionId, {
      lead: { agentId: 'claude', model: null, effort: null },
      roles: [
        ...roles,
        {
          id: securityRoleId,
          slug: 'security',
          isBuiltin: false,
          displayName: 'Security Auditor',
          specialty: 'Security audits',
          capability: 'read_only',
          writeScope: null,
          agentId: 'codex',
          model: null,
          effort: null,
          speed: 'native',
          instructions: 'Audit code safely.',
          position: 2,
          definitionRevision: 1,
          retiredAt: null,
        },
      ],
    })
    const rev = updated.session.settingsRevision

    const commentsRev = (): number => {
      const drafts = repo.readPage({ scope: 'drafts', sessionId })
      return drafts.scope === 'drafts' ? drafts.commentsRevision : 0
    }

    // Seed a prior main-chat turn so fresh fallback carries main-chat handoff context.
    const leadSeed = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Main chat context: auth token refresh uses 30s timeout.',
      expectedCommentsRevision: commentsRev(),
      commentIds: [],
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      settingsRevision: rev,
      model: null,
      effort: null,
    })
    repo.applyEvent(sessionId, leadSeed.run.id, {
      type: 'session.started',
      agentId: 'claude',
      nativeSessionId: 'lead-native-1',
    })
    repo.applyEvent(sessionId, leadSeed.run.id, {
      type: 'turn.started',
      agentId: 'claude',
      turnId: 'lead-t1',
    })
    repo.applyEvent(sessionId, leadSeed.run.id, {
      type: 'text.completed',
      agentId: 'claude',
      turnId: 'lead-t1',
      outputId: 'lead-out-1',
      text: 'Noted: auth refresh timeout is 30s.',
    })
    repo.applyEvent(sessionId, leadSeed.run.id, {
      type: 'turn.completed',
      agentId: 'claude',
      turnId: 'lead-t1',
      outcome: 'completed',
    })
    repo.recordNativeEffects(leadSeed.run.id, 'settled')

    // Seed a completed persisted read-only thread tip to resume.
    const priorReview = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: '@security Check auth diff',
      expectedCommentsRevision: commentsRev(),
      commentIds: [],
      agentId: 'codex',
      roleId: securityRoleId,
      roleSlug: 'security',
      roleDisplayName: 'Security Auditor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      settingsRevision: rev,
      model: null,
      effort: null,
      route: { type: 'agent', agentId: 'codex' },
    })
    repo.applyEvent(sessionId, priorReview.run.id, {
      type: 'session.started',
      agentId: 'codex',
      nativeSessionId: 'ro-thread-busy-1',
    })
    repo.applyEvent(sessionId, priorReview.run.id, {
      type: 'turn.started',
      agentId: 'codex',
      turnId: 'ro-t1',
    })
    repo.applyEvent(sessionId, priorReview.run.id, {
      type: 'text.completed',
      agentId: 'codex',
      turnId: 'ro-t1',
      outputId: 'ro-out-1',
      text: 'Initial audit complete.',
    })
    repo.applyEvent(sessionId, priorReview.run.id, {
      type: 'turn.completed',
      agentId: 'codex',
      turnId: 'ro-t1',
      outcome: 'completed',
    })
    repo.recordNativeEffects(priorReview.run.id, 'settled')

    let failPreflightFresh = false
    const seenInputs: AgentRunInput[] = []
    const codexExecutorId = randomUUID()
    const codexAdapter: AgentAdapter = {
      id: 'codex',
      preflightPrompt(input) {
        if (failPreflightFresh && !input.nativeSessionId) {
          throw new Error('preflight prompt rejected')
        }
      },
      async probe() {
        return { id: 'codex', available: true }
      },
      async *run(input: AgentRunInput): AsyncIterable<NormalizedAgentEvent> {
        seenInputs.push(input)
        if (input.nativeSessionId === 'ro-thread-busy-1') {
          input.host?.lifecycle?.recordExecutor?.(codexExecutorId)
          throw new NativeThreadOccupiedError({ remoteActive: true })
        }
        const freshTid = input.runId
        input.host?.lifecycle?.recordExecutor?.(codexExecutorId)
        input.host?.lifecycle?.recordDispatch?.(
          'possibly_sent',
          'ro-thread-fresh-2',
          codexExecutorId,
        )
        yield { type: 'session.started', agentId: 'codex', nativeSessionId: 'ro-thread-fresh-2' }
        input.host?.lifecycle?.recordDispatch?.('accepted', 'ro-thread-fresh-2', codexExecutorId)
        yield { type: 'turn.started', agentId: 'codex', turnId: freshTid }
        yield {
          type: 'text.completed',
          agentId: 'codex',
          turnId: freshTid,
          outputId: `${input.runId}:text`,
          text: 'Re-checked auth diff in fresh thread.',
        }
        yield { type: 'turn.completed', agentId: 'codex', turnId: freshTid, outcome: 'completed' }
        input.host?.effects?.reportNativeEffects?.({
          runId: input.runId,
          generation: input.nativeGeneration ?? '',
          state: 'settled',
          reason: 'native_work_drained',
        })
      },
      async dispose() {},
    }
    const preparation = new RuntimePreparation(db.runtimePreparationRepository)
    vi.spyOn(preparation, 'inspectReadiness').mockResolvedValue({
      ok: true,
      value: {
        firstUse: false,
        agents: [
          {
            agentId: 'claude',
            state: 'ready',
            executablePath: '/bin/claude',
            checkedAt: createdAt,
          },
          { agentId: 'codex', state: 'ready', executablePath: '/bin/codex', checkedAt: createdAt },
        ],
      },
    })
    const claudeStub: AgentAdapter = {
      id: 'claude',
      async probe() {
        return { id: 'claude', available: true }
      },
      async *run() {
        yield* []
      },
      async dispose() {},
    }
    const flow = new Conversation(
      repo,
      db.sessionRepository,
      db.projectCatalogRepository,
      preparation,
      new ProjectFileReader(db.sessionRepository, db.projectCatalogRepository, runDirectoryWorker),
    )
    openFlows.push(flow)
    vi.spyOn(ConversationRuntimeCore.prototype, 'adapterFor').mockImplementation(
      async (_sid, agentId) => (agentId === 'codex' ? codexAdapter : claudeStub),
    )

    const sendRes = await flow.send({
      sessionId,
      clientMessageId: randomUUID(),
      content: '@security Please double-check that auth diff again',
      expectedCommentsRevision: commentsRev(),
      commentIds: [],
      freezeDrafts: false,
      route: { type: 'agent', agentId: 'codex' },
      resumeFromRunId: priorReview.run.id,
    })
    expect(sendRes.ok).toBe(true)
    if (!sendRes.ok) throw new Error(sendRes.error.message)
    const autoRunId = sendRes.value.runs[0]!.id
    await vi.waitFor(() => expect(repo.findRun(autoRunId)?.status).toBe('completed'), {
      timeout: 3_000,
    })

    // First attempt tried occupied thread; second attempt automatically ran fresh with main-chat handoff.
    expect(seenInputs).toHaveLength(2)
    expect(seenInputs[0]?.nativeSessionId).toBe('ro-thread-busy-1')
    expect(seenInputs[1]?.nativeSessionId).toBeUndefined()
    expect(serializeAgentPromptEnvelope(seenInputs[1]!.promptEnvelope)).toContain('30s timeout')

    // B1(a): Retried run must freeze its new handoff sources into conversation_run_source_refs
    // and update agent_runs.handoff_message_count for L2 source authorization.
    const frozenSourceRows = db.drizzle.all<{ source_message_id: string }>(
      sql`SELECT source_message_id FROM conversation_run_source_refs WHERE run_id = ${autoRunId}`,
    )
    expect(
      frozenSourceRows.some((src) => src.source_message_id === leadSeed.run.userMessageId),
    ).toBe(true)
    const retriedRunRow = db.drizzle.all<{ handoff_message_count: number }>(
      sql`SELECT handoff_message_count FROM agent_runs WHERE id = ${autoRunId}`,
    )[0]
    expect(retriedRunRow?.handoff_message_count).toBeGreaterThan(0)

    const page = repo.readPage({ scope: 'messages', sessionId })
    expect(page.scope).toBe('messages')
    if (page.scope !== 'messages') throw new Error('expected messages page')
    const markerMsg = page.messages.find((m) => m.message.systemKind === 'continued_in_new_thread')
    expect(markerMsg).toBeDefined()
    expect(page.header.sessionIssues?.agents ?? []).toHaveLength(0)

    // B1(b): If preflight fails during auto-retry preparation, ZERO continued_in_new_thread marker
    // is written and resumeFromRunId stays intact for explicit recovery.
    const markerCountBeforePreflightFail = page.messages.filter(
      (m) => m.message.systemKind === 'continued_in_new_thread',
    ).length
    failPreflightFresh = true
    const preflightFailSend = await flow.send({
      sessionId,
      clientMessageId: randomUUID(),
      content: '@security Check again when preflight fails',
      expectedCommentsRevision: commentsRev(),
      commentIds: [],
      freezeDrafts: false,
      route: { type: 'agent', agentId: 'codex' },
      resumeFromRunId: priorReview.run.id,
    })
    expect(preflightFailSend.ok).toBe(true)
    if (!preflightFailSend.ok) throw new Error(preflightFailSend.error.message)
    const preflightFailRunId = preflightFailSend.value.runs[0]!.id
    await vi.waitFor(() => expect(repo.findRun(preflightFailRunId)?.status).toBe('failed'), {
      timeout: 3_000,
    })
    failPreflightFresh = false
    const failedPreflightRun = repo.findRun(preflightFailRunId)
    expect(failedPreflightRun?.failureKind).toBe('native_session_occupied')
    expect(failedPreflightRun?.resumeFromRunId).toBe(priorReview.run.id)
    const pageAfterPreflightFail = repo.readPage({ scope: 'messages', sessionId })
    expect(pageAfterPreflightFail.scope).toBe('messages')
    if (pageAfterPreflightFail.scope !== 'messages') throw new Error('expected messages page')
    expect(
      pageAfterPreflightFail.messages.filter(
        (m) => m.message.systemKind === 'continued_in_new_thread',
      ),
    ).toHaveLength(markerCountBeforePreflightFail)
    expect(repo.readFailedDirectResumeSource(sessionId, preflightFailRunId)?.failedRunId).toBe(
      preflightFailRunId,
    )

    // B2: recordContinuedInNewThreadFallback must refuse runs with unknown or settled(non-unstarted) nativeEffectsState.
    const unknownRun = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: '@security unknown effects check',
      expectedCommentsRevision: commentsRev(),
      commentIds: [],
      agentId: 'codex',
      roleId: securityRoleId,
      roleSlug: 'security',
      roleDisplayName: 'Security Auditor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      resumeFromRunId: priorReview.run.id,
      settingsRevision: rev,
      model: null,
      effort: null,
      route: { type: 'agent', agentId: 'codex' },
    })
    repo.recordNativeEffects(unknownRun.run.id, 'unknown')
    expect(repo.recordContinuedInNewThreadFallback(unknownRun.run.id)).toBeUndefined()
    expect(repo.findRun(unknownRun.run.id)?.nativeEffectsState).toBe('unknown')
    expect(repo.findRun(unknownRun.run.id)?.resumeFromRunId).toBe(priorReview.run.id)
    repo.recordNativeEffects(unknownRun.run.id, 'settled', 'native_work_drained')
    expect(repo.recordContinuedInNewThreadFallback(unknownRun.run.id)).toBeUndefined()
    repo.failRun(unknownRun.run.id, 'native_session_occupied', 'Thread occupied.', false)

    // Verify readFailedDirectResumeSource supports unstarted native_session_occupied and rejects started runs,
    // and readResumableReadOnlyThreadsPage marks occupied threads unavailable: true.
    const occFailed = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: '@security occupied check',
      expectedCommentsRevision: commentsRev(),
      commentIds: [],
      agentId: 'codex',
      roleId: securityRoleId,
      roleSlug: 'security',
      roleDisplayName: 'Security Auditor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      resumeFromRunId: priorReview.run.id,
      settingsRevision: rev,
      model: null,
      effort: null,
      route: { type: 'agent', agentId: 'codex' },
    })
    repo.failRun(occFailed.run.id, 'native_session_occupied', 'Thread occupied.', false)
    repo.recordNativeEffects(occFailed.run.id, 'not_dispatched')
    expect(repo.readFailedDirectResumeSource(sessionId, occFailed.run.id)?.failedRunId).toBe(
      occFailed.run.id,
    )
    const threadsPage = repo.readPage({
      scope: 'resumable-readonly-threads',
      sessionId,
      roleId: securityRoleId,
      agentId: 'codex',
    })
    expect(threadsPage.scope).toBe('resumable-readonly-threads')
    if (threadsPage.scope !== 'resumable-readonly-threads') throw new Error('expected threads')
    expect(threadsPage.threads.find((t) => t.runId === priorReview.run.id)?.unavailable).toBe(true)

    // B6(b): Multi-round thread chain (R1 -> R2 direct follow-up on same nativeSessionId) must mark
    // tip R2 unavailable when an ancestor run R1 is targeted by a queued delegation or queued direct resume.
    const chainR1 = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: '@security Chain round 1',
      expectedCommentsRevision: commentsRev(),
      commentIds: [],
      agentId: 'codex',
      roleId: securityRoleId,
      roleSlug: 'security',
      roleDisplayName: 'Security Auditor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      settingsRevision: rev,
      model: null,
      effort: null,
      route: { type: 'agent', agentId: 'codex' },
    })
    repo.applyEvent(sessionId, chainR1.run.id, {
      type: 'session.started',
      agentId: 'codex',
      nativeSessionId: 'ro-chain-thr-9',
    })
    repo.applyEvent(sessionId, chainR1.run.id, {
      type: 'turn.started',
      agentId: 'codex',
      turnId: 'chain-t1',
    })
    repo.applyEvent(sessionId, chainR1.run.id, {
      type: 'text.completed',
      agentId: 'codex',
      turnId: 'chain-t1',
      outputId: 'chain-out-1',
      text: 'Chain round 1 done.',
    })
    repo.applyEvent(sessionId, chainR1.run.id, {
      type: 'turn.completed',
      agentId: 'codex',
      turnId: 'chain-t1',
      outcome: 'completed',
    })
    repo.recordNativeEffects(chainR1.run.id, 'settled')

    const chainR2 = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: '@security Chain round 2',
      expectedCommentsRevision: commentsRev(),
      commentIds: [],
      agentId: 'codex',
      roleId: securityRoleId,
      roleSlug: 'security',
      roleDisplayName: 'Security Auditor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      resumeFromRunId: chainR1.run.id,
      settingsRevision: rev,
      model: null,
      effort: null,
      route: { type: 'agent', agentId: 'codex' },
    })
    repo.applyEvent(sessionId, chainR2.run.id, {
      type: 'session.started',
      agentId: 'codex',
      nativeSessionId: 'ro-chain-thr-9',
    })
    repo.applyEvent(sessionId, chainR2.run.id, {
      type: 'turn.started',
      agentId: 'codex',
      turnId: 'chain-t2',
    })
    repo.applyEvent(sessionId, chainR2.run.id, {
      type: 'text.completed',
      agentId: 'codex',
      turnId: 'chain-t2',
      outputId: 'chain-out-2',
      text: 'Chain round 2 done.',
    })
    repo.applyEvent(sessionId, chainR2.run.id, {
      type: 'turn.completed',
      agentId: 'codex',
      turnId: 'chain-t2',
      outcome: 'completed',
    })
    repo.recordNativeEffects(chainR2.run.id, 'settled')

    // Enqueue a delegation resuming ancestor chainR1; tip chainR2 must project unavailable: true.
    const chainDelId = randomUUID()
    db.drizzle
      .insert(roleDelegations)
      .values({
        id: chainDelId,
        sessionId,
        rootUserMessageId: leadSeed.run.userMessageId,
        parentRunId: leadSeed.run.id,
        nativeCallId: `call-${chainDelId}`,
        turnSequenceOrdinal: 0,
        targetRoleId: securityRoleId,
        targetRoleSlug: 'security',
        targetRoleDisplayName: 'Security Auditor',
        targetRoleRevision: 1,
        targetAgentId: 'codex',
        capability: 'read_only',
        turnWriteAccess: 'read_only',
        rolePersistence: 'ephemeral_cold',
        contextMode: 'clean_brief',
        resumeFromRunId: chainR1.run.id,
        goal: 'Check ancestor lock',
        doneCriteria: 'Done',
        brief: 'Brief',
        status: 'queued_on_turn',
        createdAt,
        updatedAt: createdAt,
      })
      .run()
    const chainThreadsPage = repo.readPage({
      scope: 'resumable-readonly-threads',
      sessionId,
      roleId: securityRoleId,
      agentId: 'codex',
    })
    expect(chainThreadsPage.scope).toBe('resumable-readonly-threads')
    if (chainThreadsPage.scope !== 'resumable-readonly-threads') throw new Error('expected threads')
    expect(chainThreadsPage.threads.find((t) => t.runId === chainR2.run.id)?.unavailable).toBe(true)

    // Once nativeTurnId is present, readFailedDirectResumeSource must reject (confirmed started).
    db.drizzle.run(
      sql`UPDATE agent_runs SET native_turn_id = 'started-turn-1' WHERE id = ${occFailed.run.id}`,
    )
    expect(repo.readFailedDirectResumeSource(sessionId, occFailed.run.id)).toBeUndefined()
  })
})
