import { and, eq, sql } from 'drizzle-orm'
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core'
import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  AGENTS,
  BUILTIN_ADVISOR_ROLE_ID,
  LEAD_ROLE_ID,
  collaborationTaskSchema,
  defaultBuiltInAdvisorRole,
  type AgentNativeForkBoundary,
  type AgentNativeForkWitness,
  type ConversationSendInput,
  type DefaultSessionSettings,
  type RuntimeAgentId,
} from '@pact/contracts'

import { RunOperationConflictError } from './conversation-repository.js'
import { nativeSessionIssueMetadata } from './native-presence-metadata.js'
import { PactDatabase } from './pact-database.js'
import {
  agentRuns,
  collaborationInputs,
  collaborationTasks,
  conversationBodyInputs,
  conversationInputBatches,
  conversationMessages,
  conversationRunSourceRefs,
  nativeAgentContexts,
  nativeRebuildOperations,
  sessions as sessionsTable,
} from './schema/index.js'
import { projectSessionIssues } from './session-issues.js'
import { SessionRepository, SessionSettingsConflictError } from './session-repository.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')
const databases: PactDatabase[] = []

afterEach(() => {
  for (const db of databases.splice(0)) db.close()
})

const DEFAULT_MODELS: Record<RuntimeAgentId, { model: string; effort: 'high' | 'medium' }> = {
  claude: { model: 'claude-sonnet-4-5', effort: 'high' },
  codex: { model: 'gpt-5.4', effort: 'medium' },
  agy: { model: 'gemini-3.1-pro', effort: 'high' },
}

function makeSettings(
  leadAgentId: RuntimeAgentId,
  advisorAgentId: RuntimeAgentId,
): DefaultSessionSettings {
  return {
    lead: {
      agentId: leadAgentId,
      model: DEFAULT_MODELS[leadAgentId].model,
      effort: DEFAULT_MODELS[leadAgentId].effort,
    },
    roles: [
      {
        ...defaultBuiltInAdvisorRole(advisorAgentId),
        model: DEFAULT_MODELS[advisorAgentId].model,
        effort: DEFAULT_MODELS[advisorAgentId].effort,
      },
    ],
  }
}

async function createFixture(
  leadAgentId: RuntimeAgentId = 'claude',
  advisorAgentId: RuntimeAgentId = 'codex',
) {
  const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
  databases.push(db)
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const createdAt = '2026-11-19T00:00:00.000Z'
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Lead And Roles Fixture',
    directoryPath: '/fixture/lead-and-roles',
    kind: 'git',
    createdAt,
  })
  const initialSettings = makeSettings(leadAgentId, advisorAgentId)
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Main Session', createdAt },
    initialSettings,
  )
  return {
    db,
    repo: db.conversationRepository,
    sessions: db.sessionRepository,
    projectId,
    sessionId,
  }
}

function draftRevision(db: PactDatabase, sessionId: string): number {
  const page = db.conversationRepository.readPage({ scope: 'drafts', sessionId })
  if (page.scope !== 'drafts') throw new Error('Expected drafts page')
  return page.commentsRevision
}

function enqueueInput(
  db: PactDatabase,
  sessionId: string,
  anchorRunId: string,
  actor: RuntimeAgentId,
  content: string,
  options: Pick<ConversationSendInput, 'route' | 'skills'> = {},
): string {
  const ownerKey = randomUUID()
  const clientMessageId = randomUUID()
  const body = db.conversationRepository.writeConversationInput(
    { type: 'begin', sessionId, clientMessageId },
    ownerKey,
  )
  if (content.length > 0) {
    db.conversationRepository.writeConversationInput(
      { type: 'append', sessionId, inputId: body.inputId, offset: 0, text: content },
      ownerKey,
    )
  }
  db.conversationRepository.writeConversationInput(
    { type: 'seal', sessionId, inputId: body.inputId },
    ownerKey,
  )
  db.conversationRepository.receiveQueuedInput(
    {
      sessionId,
      clientMessageId,
      content: '',
      inputId: body.inputId,
      expectedCommentsRevision: draftRevision(db, sessionId),
      commentIds: [],
      ...options,
    },
    body.inputId,
    actor,
    ownerKey,
    anchorRunId,
    true,
  )
  return clientMessageId
}

function runAndComplete(
  db: PactDatabase,
  sessionId: string,
  agentId: RuntimeAgentId,
  content: string,
  answer: string,
  options: {
    nativeSessionId?: string
    roleId?: string
    roleSlug?: string
    roleCapability?: 'read_only' | 'write'
    rolePersistence?: 'persistent' | 'ephemeral_cold'
  } = {},
) {
  const session = db.sessionRepository.find(sessionId)!
  const isLead =
    (options.roleId ??
      (agentId === session.settings.lead.agentId ? LEAD_ROLE_ID : BUILTIN_ADVISOR_ROLE_ID)) ===
    LEAD_ROLE_ID
  const started = db.conversationRepository.beginRun({
    sessionId,
    clientMessageId: randomUUID(),
    content,
    expectedCommentsRevision: draftRevision(db, sessionId),
    commentIds: [],
    agentId,
    roleId: options.roleId ?? (isLead ? LEAD_ROLE_ID : BUILTIN_ADVISOR_ROLE_ID),
    roleSlug: options.roleSlug ?? (isLead ? LEAD_ROLE_ID : 'advisor'),
    roleCapability: options.roleCapability ?? (isLead ? 'write' : 'read_only'),
    rolePersistence: options.rolePersistence ?? (isLead ? 'persistent' : 'ephemeral_cold'),
    settingsRevision: session.settingsRevision,
    model: null,
    effort: null,
  })
  const nativeSessionId = options.nativeSessionId ?? `${agentId}-native-${sessionId.slice(0, 8)}`
  const turnId = `${started.run.id}:turn`
  db.conversationRepository.applyEvent(sessionId, started.run.id, {
    agentId,
    type: 'session.started',
    nativeSessionId,
  })
  db.conversationRepository.applyEvent(sessionId, started.run.id, {
    agentId,
    type: 'turn.started',
    turnId,
  })
  db.conversationRepository.applyEvent(sessionId, started.run.id, {
    agentId,
    type: 'text.completed',
    turnId,
    outputId: `${started.run.id}:out`,
    text: answer,
  })
  db.conversationRepository.applyEvent(sessionId, started.run.id, {
    agentId,
    type: 'turn.completed',
    turnId,
    outcome: 'completed',
  })
  db.conversationRepository.recordNativeEffects(started.run.id, 'settled')
  return db.conversationRepository.findRun(started.run.id)!
}

function withLead(
  session: NonNullable<ReturnType<SessionRepository['find']>>,
  leadAgentId: RuntimeAgentId,
  advisorAgentId?: RuntimeAgentId,
) {
  return {
    lead: {
      agentId: leadAgentId,
      model: DEFAULT_MODELS[leadAgentId].model,
      effort: DEFAULT_MODELS[leadAgentId].effort,
    },
    roles: session.settings.roles.map((role) =>
      role.id === BUILTIN_ADVISOR_ROLE_ID && advisorAgentId
        ? {
            ...role,
            agentId: advisorAgentId,
            model: DEFAULT_MODELS[advisorAgentId].model,
            effort: DEFAULT_MODELS[advisorAgentId].effort,
          }
        : role,
    ),
  }
}

describe('Module 1 persistence: Antigravity (agy), Lead CLI switching, and Custom Roles', () => {
  it('persists all 9 (lead, @advisor) combinations including same-CLI across defaults and sessions', async () => {
    const { db, projectId } = await createFixture()
    const createdAt = '2026-11-19T01:00:00.000Z'

    for (const lead of AGENTS) {
      for (const advisor of AGENTS) {
        const savedDefaults = db.defaultSessionSettingsRepository.save(makeSettings(lead, advisor))
        expect(savedDefaults.settings.lead.agentId).toBe(lead)
        expect(savedDefaults.settings.lead.speed).toBe('native')
        expect(savedDefaults.settings.roles[0]?.agentId).toBe(advisor)
        expect(savedDefaults.settings.roles[0]?.id).toBe(BUILTIN_ADVISOR_ROLE_ID)

        const id = randomUUID()
        const created = db.sessionRepository.create(
          { id, projectId, title: `${lead}-${advisor}`, createdAt },
          makeSettings(lead, advisor),
        )
        expect(created.session.settings.lead.agentId).toBe(lead)
        expect(created.session.settings.lead.permissionMode).toBe(
          lead === 'codex' ? 'native' : 'ask',
        )
        expect(created.session.settings.roles[0]?.agentId).toBe(advisor)
      }
    }
  })

  it('rejects settings/permission/speed mutations on Side Chats and non-Lead permission/speed mutations', async () => {
    const { db, repo, sessions, sessionId } = await createFixture('claude', 'agy')
    const completed = runAndComplete(
      db,
      sessionId,
      'claude',
      'Parent prompt',
      'Parent answer with anchor text.',
    )
    const sideReceipt = repo.createSideChat({
      origin: 'selection',
      operationId: randomUUID(),
      parentSessionId: sessionId,
      messageId: completed.responseMessageId!,
      quote: 'Parent answer',
      startOffset: 0,
      endOffset: 'Parent answer'.length,
    })
    const sideChatId = sideReceipt.sideChat.id

    // Side Chat settings are immutable
    expect(() => sessions.saveSettings(sideChatId, makeSettings('agy', 'claude'))).toThrow(
      SessionSettingsConflictError,
    )
    expect(() =>
      sessions.savePermission({
        sessionId: sideChatId,
        agentId: 'claude',
        mode: 'auto',
        expectedRevision: 1,
        confirmedFullAccess: false,
      }),
    ).toThrow(SessionSettingsConflictError)
    expect(() =>
      sessions.saveSpeed({
        sessionId: sideChatId,
        agentId: 'claude',
        speed: 'fast',
        expectedRevision: 1,
      }),
    ).toThrow(SessionSettingsConflictError)

    // Non-Lead agents ('codex' and advisor 'agy') cannot mutate Lead permission or speed
    const current = sessions.find(sessionId)!
    for (const nonLead of ['codex', 'agy'] as const) {
      expect(() =>
        sessions.savePermission({
          sessionId,
          agentId: nonLead,
          mode: 'auto',
          expectedRevision: current.settingsRevision,
          confirmedFullAccess: false,
        }),
      ).toThrow(SessionSettingsConflictError)
      expect(() =>
        sessions.saveSpeed({
          sessionId,
          agentId: nonLead,
          speed: 'fast',
          expectedRevision: current.settingsRevision,
        }),
      ).toThrow(SessionSettingsConflictError)
    }

    // Switching Lead to 'agy' allows updating Lead permission mode cleanly
    const switched = sessions.saveSettings(sessionId, withLead(current, 'agy', 'claude'))
    const updated = sessions.savePermission({
      sessionId,
      agentId: 'agy',
      mode: 'full',
      expectedRevision: switched.session.settingsRevision,
      confirmedFullAccess: true,
    })
    expect(updated.session.settings.lead.permissionMode).toBe('full')
  })

  it('enforces all atomic transaction gates when switching Lead CLI and resets retiring full access while preserving child Side Chat locked Lead CLI and inheriting reset permission live', async () => {
    const { db, repo, sessions, sessionId } = await createFixture('codex', 'claude')

    // Grant 'full' permission to Lead codex and create a child Side Chat before switching
    let main = sessions.find(sessionId)!
    sessions.savePermission({
      sessionId,
      agentId: 'codex',
      mode: 'full',
      expectedRevision: main.settingsRevision,
      confirmedFullAccess: true,
    })
    const firstTurn = runAndComplete(
      db,
      sessionId,
      'codex',
      'Initial codex work',
      'Codex completed initial answer.',
    )
    const sideReceipt = repo.createSideChat({
      origin: 'selection',
      operationId: randomUUID(),
      parentSessionId: sessionId,
      messageId: firstTurn.responseMessageId!,
      quote: 'Codex completed',
      startOffset: 0,
      endOffset: 'Codex completed'.length,
    })

    // Gate 1: Active running Run blocks Lead CLI switch
    main = sessions.find(sessionId)!
    const activeRun = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'In-flight codex turn',
      expectedCommentsRevision: draftRevision(db, sessionId),
      commentIds: [],
      agentId: 'codex',
      settingsRevision: main.settingsRevision,
      model: null,
      effort: null,
    }).run
    expect(() => sessions.saveSettings(sessionId, withLead(main, 'agy', 'claude'))).toThrow(
      /Wait until the current Agent turn finishes/,
    )

    // Gate 2: Live pending nativeEffectsState blocks Lead CLI switch; terminal unknown allows escape
    const codexNativeId = firstTurn.nativeSessionId!
    repo.applyEvent(sessionId, activeRun.id, {
      agentId: 'codex',
      type: 'session.started',
      nativeSessionId: codexNativeId,
    })
    const queuedId = enqueueInput(db, sessionId, activeRun.id, 'codex', 'Queued follow-up')
    db.drizzle.delete(collaborationInputs).where(eq(collaborationInputs.id, queuedId)).run()
    repo.recordNativeEffects(activeRun.id, 'pending')
    repo.failRun(activeRun.id, 'quota_or_rate_limit', 'Codex rate limit reached.', false)
    repo.setContinuation(sessionId, 'codex', 'ready', undefined, undefined, undefined, LEAD_ROLE_ID)
    expect(() => sessions.saveSettings(sessionId, withLead(main, 'agy', 'claude'))).toThrow(
      /background effects and turn status to settle/,
    )

    // Gate 3: checking continuation blocks Lead CLI switch
    repo.recordNativeEffects(activeRun.id, 'settled')
    repo.setContinuation(
      sessionId,
      'codex',
      'checking',
      undefined,
      undefined,
      undefined,
      LEAD_ROLE_ID,
    )
    expect(() => sessions.saveSettings(sessionId, withLead(main, 'agy', 'claude'))).toThrow(
      /pending approval, question, or recovery check/,
    )
    repo.setContinuation(sessionId, 'codex', 'ready', undefined, undefined, undefined, LEAD_ROLE_ID)

    // Gate 4: Queued collaboration_inputs row alone blocks Lead CLI switch
    const inFlightCodex = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Codex turn for queue anchor',
      expectedCommentsRevision: draftRevision(db, sessionId),
      commentIds: [],
      agentId: 'codex',
      settingsRevision: main.settingsRevision,
      model: null,
      effort: null,
    }).run
    repo.applyEvent(sessionId, inFlightCodex.id, {
      agentId: 'codex',
      type: 'session.started',
      nativeSessionId: codexNativeId,
    })
    const queuedId2 = enqueueInput(db, sessionId, inFlightCodex.id, 'codex', 'Queued message 2')
    const tCodex = `${inFlightCodex.id}:turn`
    repo.applyEvent(sessionId, inFlightCodex.id, {
      agentId: 'codex',
      type: 'turn.started',
      turnId: tCodex,
    })
    repo.applyEvent(sessionId, inFlightCodex.id, {
      agentId: 'codex',
      type: 'text.completed',
      turnId: tCodex,
      outputId: 'out-codex',
      text: 'Codex finished.',
    })
    repo.applyEvent(sessionId, inFlightCodex.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: tCodex,
      outcome: 'completed',
    })
    repo.recordNativeEffects(inFlightCodex.id, 'settled')
    expect(() => sessions.saveSettings(sessionId, withLead(main, 'agy', 'claude'))).toThrow(
      /queued message/,
    )
    db.drizzle.delete(collaborationInputs).where(eq(collaborationInputs.id, queuedId2)).run()

    // Gate 5: Pending legacy routePendingAgentId blocks Lead CLI switch
    db.drizzle
      .update(conversationMessages)
      .set({ routePendingAgentId: 'claude' })
      .where(eq(conversationMessages.id, inFlightCodex.userMessageId))
      .run()
    expect(() => sessions.saveSettings(sessionId, withLead(main, 'agy', 'claude'))).toThrow(
      /pending message sequence/,
    )
    db.drizzle
      .update(conversationMessages)
      .set({ routePendingAgentId: null })
      .where(eq(conversationMessages.id, inFlightCodex.userMessageId))
      .run()

    // Gate 6: Active unfinished collaboration task blocks Lead CLI switch
    const taskId = randomUUID()
    const activeTask = collaborationTaskSchema.parse({
      protocol: 'native-workflow-v1',
      id: taskId,
      sessionId,
      kind: 'plan',
      revision: 0,
      owner: 'codex',
      reviewer: 'claude',
      task: 'Unfinished plan task',
      taskMessageId: inFlightCodex.userMessageId,
      stage: 'plan',
      actor: 'codex',
      status: 'waiting',
      automation: 'paused',
      pauseReason: 'user',
      runId: inFlightCodex.id,
      inputSequence: 0,
      handledInputSequence: 0,
      planVersion: 0,
      discussionRounds: 0,
      reviewCycles: 0,
      repairAttempts: 0,
    })
    db.drizzle
      .insert(collaborationTasks)
      .values({
        id: taskId,
        sessionId,
        stateJson: JSON.stringify(activeTask),
        updatedAt: '2026-11-19T02:00:00.000Z',
      })
      .run()
    expect(() => sessions.saveSettings(sessionId, withLead(main, 'agy', 'claude'))).toThrow(
      /current collaboration task/,
    )
    db.drizzle.delete(collaborationTasks).where(eq(collaborationTasks.id, taskId)).run()

    // Settled quota_or_rate_limit failure on Lead allows switching Lead CLI cleanly to 'agy'
    const quotaRun = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'One more codex prompt',
      expectedCommentsRevision: draftRevision(db, sessionId),
      commentIds: [],
      agentId: 'codex',
      settingsRevision: sessions.find(sessionId)!.settingsRevision,
      model: null,
      effort: null,
    }).run
    repo.applyEvent(sessionId, quotaRun.id, {
      agentId: 'codex',
      type: 'session.started',
      nativeSessionId: codexNativeId,
    })
    repo.recordNativeEffects(quotaRun.id, 'settled')
    repo.failRun(quotaRun.id, 'quota_or_rate_limit', 'Codex quota exhausted.', false)
    repo.setContinuation(sessionId, 'codex', 'ready', undefined, undefined, undefined, LEAD_ROLE_ID)

    expect(repo.nativeIssueMetadata(sessionId).agents.map((a) => a.agentId)).toContain('codex')

    const swapped = sessions.saveSettings(
      sessionId,
      withLead(sessions.find(sessionId)!, 'agy', 'claude'),
    )
    expect(swapped.session.settings.lead.agentId).toBe('agy')
    // Retiring Lead's 'full' permission was reset to 'ask'
    expect(swapped.session.settings.lead.permissionMode).toBe('ask')

    // Child Side Chat keeps its locked Lead CLI while dynamically inheriting parent's reset permission mode
    const childSideChat = sessions.find(sideReceipt.sideChat.id)!
    expect(childSideChat.settings.lead.agentId).toBe('codex')
    expect(childSideChat.settings.lead.permissionMode).toBe('ask')

    // After switching Lead to agy, Lead's native context was reset to generation 2 / ready
    const leadCtx = repo.nativeContext(sessionId, 'agy', LEAD_ROLE_ID)
    expect(leadCtx?.bindingGeneration).toBe(2)
    expect(leadCtx?.nativeSessionId).toBeUndefined()
    expect(repo.nativeRecoveryBlocksInput(sessionId, 'strict')).toBe(false)

    // When App or Project effective defaults are explicitly 'full', switching Lead CLI retains 'full' instead of resetting to 'ask'.
    const projectId = sessions.find(sessionId)!.projectId
    db.defaultSessionSettingsRepository.save(
      { ...makeSettings('agy', 'claude'), permissionMode: 'full' },
      { confirmedFullAccess: true },
    )
    sessions.savePermission({
      sessionId,
      agentId: 'agy',
      mode: 'full',
      expectedRevision: sessions.find(sessionId)!.settingsRevision,
      confirmedFullAccess: true,
    })
    const retainedAppDefault = sessions.saveSettings(
      sessionId,
      withLead(sessions.find(sessionId)!, 'claude', 'codex'),
    )
    expect(retainedAppDefault.session.settings.lead.agentId).toBe('claude')
    expect(retainedAppDefault.session.settings.lead.permissionMode).toBe('full')

    // Custom Project default 'ask' overrides App default 'full' -> switching Lead CLI resets ad-hoc 'full' to 'ask'.
    db.defaultSessionSettingsRepository.saveProjectOverride(
      projectId,
      { ...makeSettings('claude', 'codex'), permissionMode: 'ask' },
      { confirmedFullAccess: false },
    )
    const resetByProjectOverride = sessions.saveSettings(
      sessionId,
      withLead(sessions.find(sessionId)!, 'codex', 'claude'),
    )
    expect(resetByProjectOverride.session.settings.lead.agentId).toBe('codex')
    expect(resetByProjectOverride.session.settings.lead.permissionMode).toBe('ask')

    // Custom Project default 'full' retains 'full' across Lead CLI switches even when App default is 'ask'.
    db.defaultSessionSettingsRepository.save(
      { ...makeSettings('claude', 'codex'), permissionMode: 'ask' },
      { confirmedFullAccess: false },
    )
    db.defaultSessionSettingsRepository.saveProjectOverride(
      projectId,
      { ...makeSettings('codex', 'claude'), permissionMode: 'full' },
      { confirmedFullAccess: true },
    )
    sessions.savePermission({
      sessionId,
      agentId: 'codex',
      mode: 'full',
      expectedRevision: sessions.find(sessionId)!.settingsRevision,
      confirmedFullAccess: true,
    })
    const retainedProjectDefault = sessions.saveSettings(
      sessionId,
      withLead(sessions.find(sessionId)!, 'agy', 'claude'),
    )
    expect(retainedProjectDefault.session.settings.lead.agentId).toBe('agy')
    expect(retainedProjectDefault.session.settings.lead.permissionMode).toBe('full')

    // Completed foreground-ended cold unknown suppresses the buttonless background_check strip,
    // while live pending native effects still surface in nativeIssueMetadata!
    const advisorRun = runAndComplete(db, sessionId, 'claude', 'Advisor check', 'Advisor answer', {
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      roleSlug: 'advisor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
    })
    repo.recordNativeEffects(advisorRun.id, 'unknown')
    expect(repo.nativeIssueMetadata(sessionId).agents.map((a) => a.runId)).not.toContain(
      advisorRun.id,
    )
    repo.recordNativeEffects(advisorRun.id, 'pending')
    expect(repo.nativeIssueMetadata(sessionId).agents.map((a) => a.runId)).toContain(advisorRun.id)
  })

  it('rejects @mention, @gemini, skills targeting unconfigured CLIs, and retired @all without mutating DB', async () => {
    const { db, repo, sessions, sessionId } = await createFixture('claude', 'agy')
    const settingsRevision = sessions.find(sessionId)!.settingsRevision

    for (const invalid of [
      { content: '@codex inspect file', agentId: 'codex' as const },
      { content: '@gemini inspect file', agentId: 'agy' as const },
    ]) {
      expect(() =>
        repo.beginRun({
          sessionId,
          clientMessageId: randomUUID(),
          content: invalid.content,
          expectedCommentsRevision: draftRevision(db, sessionId),
          commentIds: [],
          agentId: invalid.agentId,
          settingsRevision,
          model: null,
          effort: null,
        }),
      ).toThrow(RunOperationConflictError)
    }
    expect(() =>
      repo.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        content: '/codex-skill inspect file',
        expectedCommentsRevision: draftRevision(db, sessionId),
        commentIds: [],
        agentId: 'claude',
        settingsRevision,
        model: null,
        effort: null,
        skillInvocation: {
          version: 'pact-skills-v1',
          arguments: 'inspect file',
          selections: [
            { id: 'a'.repeat(64), agentId: 'codex', name: 'codex-skill', start: 0, end: 12 },
          ],
          bindings: [
            {
              id: 'a'.repeat(64),
              agentId: 'codex',
              name: 'codex-skill',
              description: '',
              argumentHint: '',
              source: 'user',
            },
          ],
        },
      }),
    ).toThrow(RunOperationConflictError)

    expect(
      db.drizzle
        .select()
        .from(conversationMessages)
        .where(eq(conversationMessages.sessionId, sessionId))
        .all(),
    ).toHaveLength(0)
    expect(
      db.drizzle.select().from(agentRuns).where(eq(agentRuns.sessionId, sessionId)).all(),
    ).toHaveLength(0)

    // Retired @all prefix is explicitly rejected without mutating DB
    expect(() =>
      repo.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        content: '@all review architecture',
        expectedCommentsRevision: draftRevision(db, sessionId),
        commentIds: [],
        agentId: 'claude',
        settingsRevision,
        model: null,
        effort: null,
      }),
    ).toThrow(/@all has been retired/)

    const activeStarted = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'review architecture',
      expectedCommentsRevision: draftRevision(db, sessionId),
      commentIds: [],
      agentId: 'claude',
      settingsRevision,
      model: null,
      effort: null,
    })
    repo.applyEvent(sessionId, activeStarted.run.id, {
      agentId: 'claude',
      type: 'session.started',
      nativeSessionId: 'claude-native-all',
    })

    // Reject inactive @codex and @gemini in receiveQueuedInput without creating queued input
    expect(() =>
      enqueueInput(db, sessionId, activeStarted.run.id, 'codex', '@codex queued message', {
        route: { type: 'agent', agentId: 'codex' },
      }),
    ).toThrow(RunOperationConflictError)
    expect(() =>
      enqueueInput(db, sessionId, activeStarted.run.id, 'claude', '@gemini queued message'),
    ).toThrow(RunOperationConflictError)
    expect(
      db.drizzle
        .select()
        .from(collaborationInputs)
        .where(eq(collaborationInputs.sessionId, sessionId))
        .all(),
    ).toHaveLength(0)
  })

  it('tracks full handoff across Lead CLI switches A -> B -> C and resets switched Lead cursor on child Forks', async () => {
    const { db, repo, sessions, sessionId } = await createFixture('claude', 'codex')

    // Turn 1: Lead claude, Turn 2: switch Lead to codex
    runAndComplete(db, sessionId, 'claude', 'Turn 1 prompt to Claude', 'Turn 1 answer from Claude')
    sessions.saveSettings(sessionId, withLead(sessions.find(sessionId)!, 'codex', 'claude'))
    runAndComplete(db, sessionId, 'codex', 'Turn 2 prompt to Codex', 'Turn 2 answer from Codex')

    // Switch Lead to agy: newly switched Lead has cleared native context -> afterSequence === -1
    sessions.saveSettings(sessionId, withLead(sessions.find(sessionId)!, 'agy', 'claude'))
    const cRange = repo.handoffRange(sessionId, 'agy', LEAD_ROLE_ID)
    expect(cRange.afterSequence).toBe(-1)
    expect(
      repo
        .readHandoffPage(
          sessionId,
          'agy',
          cRange.afterSequence,
          cRange.throughSequence,
          LEAD_ROLE_ID,
        )
        .messages.map((m) => m.content),
    ).toEqual([
      'Turn 1 prompt to Claude',
      'Turn 1 answer from Claude',
      'Turn 2 prompt to Codex',
      'Turn 2 answer from Codex',
    ])

    const cRun = runAndComplete(
      db,
      sessionId,
      'agy',
      'Turn 3 prompt to Antigravity',
      'Turn 3 answer from Antigravity',
    )

    // Switch parent Lead back to claude, complete Turn 4, and perform 1-side Lead Fork
    sessions.saveSettings(sessionId, withLead(sessions.find(sessionId)!, 'claude', 'codex'))
    const claudeLatest = runAndComplete(
      db,
      sessionId,
      'claude',
      'Turn 4 prompt to Claude',
      'Turn 4 answer from Claude',
    )

    const parentSession = sessions.find(sessionId)!
    const selection = repo.selectForkSource(
      sessionId,
      claudeLatest.responseMessageId!,
      parentSession.settings,
      parentSession.settingsRevision,
    )
    const sourceRun = selection.runs.claude!
    const prefix = repo.forkResponse(sourceRun.id, selection.prepared.sequence)
    const claudeBoundary: AgentNativeForkBoundary = {
      provider: 'claude',
      nativeSessionId: sourceRun.nativeSessionId!,
      nativeCutId: sourceRun.nativeTurnId!,
      nativeTurnId: sourceRun.nativeTurnId!,
      bindingGeneration: sourceRun.bindingGeneration,
      throughSequence: prefix.sequence,
      deliveryCursor: prefix.deliveryCursor,
      prefixHash: createHash('sha256').update('claude:fork').digest('hex'),
      prefixRecords: 2,
      prefixBytes: 128,
    }
    const forkOp = repo.commitFork(randomUUID(), selection, { claude: claudeBoundary }, [])
    const childNativeId = 'child-claude-native'
    const evidence: AgentNativeForkWitness = {
      version: 'pact-native-fork-v1',
      provider: 'claude',
      sourceNativeSessionId: claudeBoundary.nativeSessionId,
      nativeSessionId: childNativeId,
      sourceCutId: claudeBoundary.nativeCutId,
      sourcePrefixHash: claudeBoundary.prefixHash,
      candidatePrefixHash: claudeBoundary.prefixHash,
      idMap: [[claudeBoundary.nativeTurnId, claudeBoundary.nativeTurnId]],
      model: parentSession.settings.lead.model,
      effort: parentSession.settings.lead.effort,
      permissionMode: parentSession.settings.lead.permissionMode ?? 'ask',
      initializedAt: '2026-11-19T03:00:00.000Z',
      initializedPrefixHash: createHash('sha256').update('init:claude').digest('hex'),
      initializedPrefixBytes: 128,
      initializedPrefixRecords: 2,
    }
    repo.updateForkIntent(forkOp.sessionId, forkOp.id, 'claude', {
      nativeSessionId: childNativeId,
      witnessJson: JSON.stringify(evidence),
      nativeWorkState: 'settled',
    })
    repo.completeForkSide(forkOp.sessionId, forkOp.id, 'claude', childNativeId, evidence)

    // Verify child inherited cRun ('agy') with forkSourceRunId = cRun.id and has NO 'agy' native context
    const childId = forkOp.sessionId
    const inheritedAgyRun = db.drizzle
      .select()
      .from(agentRuns)
      .where(and(eq(agentRuns.sessionId, childId), eq(agentRuns.agentId, 'agy')))
      .get()!
    expect(inheritedAgyRun.forkSourceRunId).toBe(cRun.id)

    // Switch child Lead to 'agy': handoffRange(childId, 'agy', LEAD_ROLE_ID) MUST start from -1 (full history)!
    sessions.saveSettings(childId, withLead(sessions.find(childId)!, 'agy', 'claude'))
    const childAgyRange = repo.handoffRange(childId, 'agy', LEAD_ROLE_ID)
    expect(childAgyRange.afterSequence).toBe(-1)
  })

  it('supports agy completeNativeRebuild source inheritance while rejecting cross-provider proofs', async () => {
    const { db, repo, sessions, sessionId } = await createFixture('agy', 'claude')

    const prior = runAndComplete(
      db,
      sessionId,
      'agy',
      'Original agy request',
      'Saved agy answer for rebuild inheritance.',
    )
    repo.markNativeContextsMissing(sessionId, ['agy'])
    const rebuildId = randomUUID()
    repo.beginNativeRebuild({
      id: rebuildId,
      sessionId,
      agentId: 'agy',
      roleId: LEAD_ROLE_ID,
      expectedGeneration: 1,
      abandon: false,
    })
    const sourceRevisions = new Map<string, number>()
    const chunks = []
    for await (const chunk of repo.nativeContextRebuildSource(
      sessionId,
      new AbortController().signal,
      rebuildId,
      sourceRevisions,
    )) {
      chunks.push(chunk)
    }
    repo.freezeNativeRebuildSource(rebuildId, chunks, sourceRevisions)
    repo.markNativeRebuildDispatched(rebuildId, randomUUID())
    const rebuiltNativeId = randomUUID()
    repo.recordNativeRebuildIdentity(rebuildId, rebuiltNativeId)

    // Missing initializationWitness for 'agy' is rejected
    expect(() => repo.completeNativeRebuild(rebuildId, rebuiltNativeId)).toThrow(
      /durable readback witness/i,
    )

    const frozenRebuildOp = repo.nativeRebuildOperation(rebuildId)!
    expect(frozenRebuildOp.sourceHash).toBeDefined()

    // Reject wrong kind, mismatched sourceHash, missing sourceHash, wrong stepCount, and missing coldLoadVerifiedAt
    expect(() =>
      repo.completeNativeRebuild(rebuildId, rebuiltNativeId, undefined, {
        kind: 'codex_rollout_v1',
        nativeSessionId: rebuiltNativeId,
        verifiedPrefixBytes: 512,
        verifiedPrefixSha256: 'a'.repeat(64),
        recordCount: 2,
      }),
    ).toThrow(RunOperationConflictError)
    expect(() =>
      repo.completeNativeRebuild(rebuildId, rebuiltNativeId, undefined, {
        kind: 'agy_rebuild_v1',
        nativeSessionId: rebuiltNativeId,
        pbSha256: 'a'.repeat(64),
        pbBytes: 512,
        stepCount: 2,
        sourceHash: 'f'.repeat(64),
        coldLoadVerifiedAt: '2026-11-19T04:00:00.000Z',
      }),
    ).toThrow(RunOperationConflictError)
    for (const invalidWitness of [
      {
        kind: 'agy_rebuild_v1',
        nativeSessionId: rebuiltNativeId,
        pbSha256: 'a'.repeat(64),
        pbBytes: 512,
        stepCount: 3,
        sourceHash: frozenRebuildOp.sourceHash!,
        coldLoadVerifiedAt: '2026-11-19T04:00:00.000Z',
      },
      {
        kind: 'agy_rebuild_v1',
        nativeSessionId: rebuiltNativeId,
        pbSha256: 'a'.repeat(64),
        pbBytes: 512,
        stepCount: 2,
        coldLoadVerifiedAt: '2026-11-19T04:00:00.000Z',
      },
      {
        kind: 'agy_rebuild_v1',
        nativeSessionId: rebuiltNativeId,
        pbSha256: 'a'.repeat(64),
        pbBytes: 512,
        stepCount: 2,
        sourceHash: frozenRebuildOp.sourceHash!,
      },
    ]) {
      expect(() =>
        // @ts-expect-error -- Intentional malformed runtime witness check
        repo.completeNativeRebuild(rebuildId, rebuiltNativeId, undefined, invalidWitness),
      ).toThrow(RunOperationConflictError)
    }

    repo.completeNativeRebuild(rebuildId, rebuiltNativeId, undefined, {
      kind: 'agy_rebuild_v1',
      nativeSessionId: rebuiltNativeId,
      pbSha256: 'a'.repeat(64),
      pbBytes: 512,
      stepCount: 2,
      sourceHash: frozenRebuildOp.sourceHash!,
      coldLoadVerifiedAt: '2026-11-19T04:00:00.000Z',
    })
    expect(repo.confirmedNativeInitialization(sessionId, 'agy', LEAD_ROLE_ID)?.sourceHash).toBe(
      frozenRebuildOp.sourceHash,
    )

    // Next agy run inherits conversation_run_source_refs from the rebuilt generation
    const nextRun = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Follow-up after agy rebuild',
      expectedCommentsRevision: draftRevision(db, sessionId),
      commentIds: [],
      agentId: 'agy',
      settingsRevision: sessions.find(sessionId)!.settingsRevision,
      model: null,
      effort: null,
    }).run
    const inheritedRefs = db.drizzle
      .select()
      .from(conversationRunSourceRefs)
      .where(eq(conversationRunSourceRefs.runId, nextRun.id))
      .all()
    expect(inheritedRefs.some((ref) => ref.sourceMessageId === prior.responseMessageId)).toBe(true)
  })

  it('uses indexed query plans without full table or session-history scans for exact SessionRepository replacement gate queries over hundreds of runs and queue inputs', async () => {
    const { db, sessions, sessionId } = await createFixture('claude', 'codex')
    runAndComplete(db, sessionId, 'claude', 'Seed turn 1', 'Seed answer 1')

    db.drizzle.transaction((tx) => {
      for (let i = 0; i < 300; i += 1) {
        const agentId: RuntimeAgentId = i % 2 === 0 ? 'claude' : 'codex'
        const roleId = i % 2 === 0 ? LEAD_ROLE_ID : BUILTIN_ADVISOR_ROLE_ID
        const runId = randomUUID()
        const userMsgId = randomUUID()
        const assistantMsgId = randomUUID()
        const createdAt = new Date(Date.UTC(2026, 10, 19, 1, 0, i)).toISOString()
        const baseSeq = 100 + i * 2
        tx.insert(conversationMessages)
          .values([
            {
              id: userMsgId,
              sessionId,
              runId,
              role: 'user',
              routeKind: 'primary',
              routeAgentsJson: JSON.stringify([agentId]),
              content: `Historical user prompt ${i}`,
              state: 'complete',
              sequence: baseSeq,
              createdAt,
              updatedAt: createdAt,
            },
            {
              id: assistantMsgId,
              sessionId,
              runId,
              agentId,
              roleId,
              replyToMessageId: userMsgId,
              role: 'assistant',
              content: `Historical assistant answer ${i}`,
              state: 'complete',
              sequence: baseSeq + 1,
              createdAt,
              updatedAt: createdAt,
            },
          ])
          .run()
        tx.insert(agentRuns)
          .values({
            contextMode: 'incremental_handoff' as const,
            id: runId,
            sessionId,
            userMessageId: userMsgId,
            agentId,
            roleId,
            status: 'completed',
            attemptCount: 1,
            settingsRevision: 1,
            permissionMode: agentId === 'codex' ? 'native' : 'ask',
            model: null,
            effort: null,
            speed: 'native',
            nativeSessionId: `${agentId}-native-${sessionId.slice(0, 8)}`,
            nativeTurnId: `${runId}:turn`,
            bindingGeneration: 1,
            dispatchPhase: 'ended',
            nativeOutcome: 'completed',
            nativeEffectsState: 'settled',
            createdAt,
            updatedAt: createdAt,
          })
          .run()
        if (i < 200) {
          const bodyId = randomUUID()
          const inputId = randomUUID()
          const digest = createHash('sha256').update(`queued-${i}`).digest('hex')
          tx.insert(conversationBodyInputs)
            .values({
              id: bodyId,
              sessionId,
              ownerKey: 'hist-owner',
              clientMessageId: inputId,
              purpose: 'input',
              bytes: 12,
              chars: 12,
              sealed: true,
              hash: digest,
              createdAt,
              updatedAt: createdAt,
            })
            .run()
          tx.insert(collaborationInputs)
            .values({
              id: inputId,
              sessionId,
              anchorRunId: runId,
              inputId: bodyId,
              metadataJson: JSON.stringify({
                workflowCommand: false,
                skills: [],
                imageIds: [],
                commentIds: [],
                batchId: inputId,
                freezeDrafts: true,
              }),
              digest,
              actor: agentId,
              policy: 'next_round',
              state: i % 2 === 0 ? 'materialized' : 'cancelled',
              materializedRunId: i % 2 === 0 ? runId : null,
              createdAt,
              deadline: createdAt,
              queueState: i % 2 === 0 ? 'delivered' : 'returned',
              preview: `queued-${i}`,
            })
            .run()
          tx.insert(conversationInputBatches)
            .values({
              id: randomUUID(),
              sessionId,
              sequence: 100 + i,
              clientMessageId: userMsgId,
              commentsRevision: 0,
              actor: agentId,
              runId,
              messageId: userMsgId,
              dispatchState: 'dispatched',
              inputId: bodyId,
              memberCount: 0,
              bodyState: 'resolved',
              state: 'closed',
              createdAt,
              closedAt: createdAt,
            })
            .run()
        }
        if (i < 20) {
          tx.insert(nativeRebuildOperations)
            .values({
              id: randomUUID(),
              sessionId,
              agentId: 'claude',
              roleId: LEAD_ROLE_ID,
              oldGeneration: i + 1,
              oldNativeSessionId: `old-${i}`,
              abandon: false,
              stage: 'completed',
              provisionalNativeSessionId: `rebuilt-${i}`,
              sourceHash: 'a'.repeat(64),
              sourceChunksJson: '[]',
              nativeWorkState: 'settled',
              createdAt,
              updatedAt: createdAt,
            })
            .run()
        }
      }
    })

    const dialect = new SQLiteSyncDialect()
    const explainDetails = (query: ReturnType<typeof sql>) => {
      const compiled = dialect.sqlToQuery(query)
      expect(compiled.params.length).toBeGreaterThan(0)
      return db.drizzle
        .all(sql`EXPLAIN QUERY PLAN ${query}`)
        .map((row) =>
          typeof row === 'object' && row !== null ? String(Reflect.get(row, 'detail')) : '',
        )
        .join('\n')
    }

    const gateQueries = SessionRepository.replacementGateQueries(sessionId, [LEAD_ROLE_ID])
    const topLevelEntries = [
      ['activeRun', gateQueries.activeRun],
      ['unreadyFork', gateQueries.unreadyFork],
      ['queuedInput', gateQueries.queuedInput],
      ['pendingRoute', gateQueries.pendingRoute],
      ['pendingPreparedBatch', gateQueries.pendingPreparedBatch],
      ['pendingPausedBatch', gateQueries.pendingPausedBatch],
      ['activeTask', gateQueries.activeTask],
      ['retired.unsettledRun', gateQueries.retired[0]!.unsettledRun],
      ['retired.pendingRebuildStage', gateQueries.retired[0]!.pendingRebuildStage],
      ['retired.pendingRebuildWork', gateQueries.retired[0]!.pendingRebuildWork],
      ['retired.context', gateQueries.retired[0]!.context],
    ] as const

    for (const [label, query] of topLevelEntries) {
      const plan = explainDetails(query)
      expect(plan, `${label} plan`).toContain('INDEX')
      expect(plan, `${label} must not full-scan table`).not.toMatch(
        /\bSCAN (?:agent_runs|conversation_messages|collaboration_inputs|conversation_input_batches|native_rebuild_operations|native_agent_contexts|collaboration_tasks|session_fork_operations)\b/,
      )
      expect(plan, `${label} must not scan full session history`).not.toMatch(
        /\b(?:agent_runs_session_created_idx|agent_runs_session_role_generation_idx|conversation_messages_session_visible_sequence_idx|collaboration_inputs_session_created|conversation_input_batches_nonce_idx|native_rebuild_operations_binding_idx)\b/,
      )
    }

    const handoffLastAcceptedPlan = explainDetails(sql`
      SELECT conversation_messages.sequence
      FROM agent_runs
      INNER JOIN conversation_messages ON conversation_messages.id = agent_runs.user_message_id
      WHERE agent_runs.session_id = ${sessionId}
        AND agent_runs.role_id = ${LEAD_ROLE_ID}
        AND agent_runs.fork_source_run_id IS NULL
        AND agent_runs.native_session_id = ${`claude-native-${sessionId.slice(0, 8)}`}
        AND agent_runs.binding_generation = 1
        AND agent_runs.native_turn_id IS NOT NULL
        AND (agent_runs.failure_kind IS NULL OR agent_runs.failure_kind NOT IN ('context_limit', 'unknown_delivery'))
      ORDER BY agent_runs.created_at DESC, conversation_messages.sequence DESC
      LIMIT 1
    `)
    expect(handoffLastAcceptedPlan).toContain('INDEX')
    expect(handoffLastAcceptedPlan).not.toContain('SCAN agent_runs')
    expect(handoffLastAcceptedPlan).not.toContain('SCAN conversation_messages')

    const replaced = sessions.saveSettings(
      sessionId,
      withLead(sessions.find(sessionId)!, 'agy', 'codex'),
    )
    expect(replaced.session.settings.lead.agentId).toBe('agy')
  })

  it('prevents stale settingsRevision and retired Full access bypass on ordinary Send while preserving queued input live-admission revision', async () => {
    const { db, repo, sessions, sessionId } = await createFixture('codex', 'claude')
    const fullRev = sessions.savePermission({
      sessionId,
      expectedRevision: sessions.find(sessionId)!.settingsRevision,
      agentId: 'codex',
      mode: 'full',
      confirmedFullAccess: true,
    }).session.settingsRevision

    // Revoke codex Full -> ask
    const codexDowngradedRev = sessions.savePermission({
      sessionId,
      expectedRevision: fullRev,
      agentId: 'codex',
      mode: 'ask',
      confirmedFullAccess: false,
    }).session.settingsRevision

    // 1. Ordinary Send with stale settingsRevision (fullRev) is rejected
    expect(() =>
      repo.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'Stale ordinary send',
        expectedCommentsRevision: draftRevision(db, sessionId),
        commentIds: [],
        agentId: 'codex',
        settingsRevision: fullRev,
        model: null,
        effort: null,
      }),
    ).toThrow(/Session settings changed during workflow preparation/)

    // 2. Ordinary Send at current revision uses current 'ask' permission, never old 'full'
    const freshCodexRun = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Fresh send after permission downgrade',
      expectedCommentsRevision: draftRevision(db, sessionId),
      commentIds: [],
      agentId: 'codex',
      settingsRevision: codexDowngradedRev,
      model: null,
      effort: null,
    }).run
    expect(freshCodexRun.permissionMode).toBe('ask')
    expect(freshCodexRun.settingsRevision).toBe(codexDowngradedRev)

    // 3. Queued input (receivedInputId) reads LIVE admission settingsRevision permissions/model/effort
    const turnId = `${freshCodexRun.id}:turn`
    repo.applyEvent(sessionId, freshCodexRun.id, {
      agentId: 'codex',
      type: 'session.started',
      nativeSessionId: `codex-native-${sessionId.slice(0, 8)}`,
    })
    const authorizedQueueRevision = sessions.savePermission({
      sessionId,
      expectedRevision: sessions.find(sessionId)!.settingsRevision,
      agentId: 'codex',
      mode: 'full',
      confirmedFullAccess: true,
    }).session.settingsRevision
    const queuedId = enqueueInput(db, sessionId, freshCodexRun.id, 'codex', 'Queued codex turn')
    repo.applyEvent(sessionId, freshCodexRun.id, {
      agentId: 'codex',
      type: 'turn.started',
      turnId,
    })
    repo.applyEvent(sessionId, freshCodexRun.id, {
      agentId: 'codex',
      type: 'text.completed',
      turnId,
      outputId: `${freshCodexRun.id}:out`,
      text: 'Done.',
    })
    repo.applyEvent(sessionId, freshCodexRun.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId,
      outcome: 'completed',
    })
    repo.recordNativeEffects(freshCodexRun.id, 'settled')

    // Revoke Lead Full -> ask AND update Lead effort while queuedId is waiting before admission!
    sessions.savePermission({
      sessionId,
      expectedRevision: authorizedQueueRevision,
      agentId: 'codex',
      mode: 'ask',
      confirmedFullAccess: false,
    })
    const currentBeforeAdmission = sessions.find(sessionId)!
    const liveAdmissionRev = sessions.saveSettings(sessionId, {
      lead: {
        ...currentBeforeAdmission.settings.lead,
        effort: 'low',
      },
      roles: currentBeforeAdmission.settings.roles,
    }).session.settingsRevision

    const materializedQueuedResult = repo.beginRun({
      sessionId,
      clientMessageId: queuedId,
      content: 'Queued codex turn',
      expectedCommentsRevision: draftRevision(db, sessionId),
      commentIds: [],
      agentId: 'codex',
      settingsRevision: authorizedQueueRevision,
      receivedInputId: queuedId,
      preserveDraftComments: true,
      model: 'gpt-5.4',
      effort: 'high',
    })
    expect(materializedQueuedResult.created).toBe(true)
    expect(materializedQueuedResult.run.settingsRevision).toBe(liveAdmissionRev)
    expect(materializedQueuedResult.run.permissionMode).toBe('ask')
    expect(materializedQueuedResult.run.effort).toBe('low')

    // Subsequent settings bump does not break idempotent readback of the already-created run
    sessions.saveSpeed({
      sessionId,
      expectedRevision: liveAdmissionRev,
      agentId: 'codex',
      speed: 'fast',
    })
    const replayedQueuedResult = repo.beginRun({
      sessionId,
      clientMessageId: queuedId,
      content: 'Queued codex turn',
      expectedCommentsRevision: draftRevision(db, sessionId),
      commentIds: [],
      agentId: 'codex',
      settingsRevision: authorizedQueueRevision,
      receivedInputId: queuedId,
      preserveDraftComments: true,
      model: 'gpt-5.4',
      effort: 'high',
    })
    expect(replayedQueuedResult.created).toBe(false)
    expect(replayedQueuedResult.run.id).toBe(materializedQueuedResult.run.id)
    expect(replayedQueuedResult.run.settingsRevision).toBe(liveAdmissionRev)
  })

  it('guards nested Fork against ancestor-only Lead CLI until child establishes a native run, and validates agy Fork witnesses strictly', async () => {
    const { db, repo, sessions, sessionId } = await createFixture('agy', 'claude')

    // Parent: agy Lead runs Turn 1, then switches Lead to claude for Turn 2
    runAndComplete(db, sessionId, 'agy', 'Parent agy prompt', 'Parent agy answer')
    sessions.saveSettings(sessionId, withLead(sessions.find(sessionId)!, 'claude', 'codex'))
    const claudeParent = runAndComplete(
      db,
      sessionId,
      'claude',
      'Parent claude prompt',
      'Parent claude answer',
    )

    const parentSession = sessions.find(sessionId)!
    const selection = repo.selectForkSource(
      sessionId,
      claudeParent.responseMessageId!,
      parentSession.settings,
      parentSession.settingsRevision,
    )
    const makeLegacyBoundary = (omitProvider = false): AgentNativeForkBoundary => {
      const sourceRun = selection.runs.claude!
      const prefix = repo.forkResponse(sourceRun.id, selection.prepared.sequence)
      return {
        ...(omitProvider ? {} : { provider: 'claude' }),
        nativeSessionId: sourceRun.nativeSessionId!,
        nativeCutId: sourceRun.nativeTurnId!,
        nativeTurnId: sourceRun.nativeTurnId!,
        bindingGeneration: sourceRun.bindingGeneration,
        throughSequence: prefix.sequence,
        deliveryCursor: prefix.deliveryCursor,
        prefixHash: createHash('sha256').update('claude:fork').digest('hex'),
        prefixRecords: 2,
        prefixBytes: 128,
      }
    }

    // Provider mismatch on commitFork is rejected
    expect(() =>
      repo.commitFork(
        randomUUID(),
        selection,
        {
          claude: { ...makeLegacyBoundary(), provider: 'codex' },
        },
        [],
      ),
    ).toThrow(/provider does not match/)

    // Legacy provider === undefined remains compatible for claude
    const forkOp = repo.commitFork(
      randomUUID(),
      selection,
      { claude: makeLegacyBoundary(true) },
      [],
    )
    const b = makeLegacyBoundary(true)
    const childNativeId = 'child-claude-sid'
    const legacyWitness: AgentNativeForkWitness = {
      version: 'pact-native-fork-v1',
      sourceNativeSessionId: b.nativeSessionId,
      nativeSessionId: childNativeId,
      sourceCutId: b.nativeCutId,
      sourcePrefixHash: b.prefixHash,
      candidatePrefixHash: b.prefixHash,
      idMap: [[b.nativeTurnId, b.nativeTurnId]],
      model: null,
      effort: null,
      permissionMode: 'ask',
      initializedAt: '2026-11-19T05:00:00.000Z',
    }
    // Reject provider: 'agy' on claude side
    expect(() =>
      repo.updateForkIntent(forkOp.sessionId, forkOp.id, 'claude', {
        nativeSessionId: childNativeId,
        witnessJson: JSON.stringify({
          ...legacyWitness,
          provider: 'agy',
          sourceTrajectoryId: 'traj-src',
          candidateTrajectoryId: 'traj-dst',
          cutStepIdx: 2,
          agyCut: {
            version: 'pact-agy-fork-cut-v1',
            trajectoryId: 'traj-dst',
            executionId: b.nativeTurnId,
            cutStepIdx: 2,
          },
        }),
        nativeWorkState: 'settled',
      }),
    ).toThrow(/provider does not match/)

    repo.updateForkIntent(forkOp.sessionId, forkOp.id, 'claude', {
      nativeSessionId: childNativeId,
      witnessJson: JSON.stringify(legacyWitness),
      nativeWorkState: 'settled',
    })
    repo.completeForkSide(forkOp.sessionId, forkOp.id, 'claude', childNativeId, legacyWitness)

    const childId = forkOp.sessionId
    const childMessages = repo.read(childId).messages
    const inheritedClaudeMsg = childMessages.find((m) => m.content === 'Parent claude answer')!

    // Switch child Lead to 'agy'
    sessions.saveSettings(childId, withLead(sessions.find(childId)!, 'agy', 'claude'))

    // Nested Fork BEFORE agy establishes its own child native run MUST be rejected (ancestor-only agy run ignored)
    const childBeforeAgy = sessions.find(childId)!
    expect(() =>
      repo.selectForkSource(
        childId,
        inheritedClaudeMsg.id,
        childBeforeAgy.settings,
        childBeforeAgy.settingsRevision,
      ),
    ).toThrow(/Antigravity has no confirmed native history at this message/)

    // Now agy establishes its own child native run!
    const childAgyRun = runAndComplete(db, childId, 'agy', 'Child agy prompt', 'Child agy answer', {
      nativeSessionId: 'child-agy-fresh-sid',
    })
    const childAfterAgy = sessions.find(childId)!

    // Nested Fork at the EARLIER inherited message (before childAgyRun) MUST STILL be rejected!
    expect(() =>
      repo.selectForkSource(
        childId,
        inheritedClaudeMsg.id,
        childAfterAgy.settings,
        childAfterAgy.settingsRevision,
      ),
    ).toThrow(/Antigravity has no confirmed native history at this message/)

    // Nested Fork AT childAgyRun's completed message SUCCEEDS and validates agy boundary & witness!
    const nestedSelection = repo.selectForkSource(
      childId,
      childAgyRun.responseMessageId!,
      childAfterAgy.settings,
      childAfterAgy.settingsRevision,
    )
    expect(nestedSelection.runs.agy?.id).toBe(childAgyRun.id)

    const agyNestedPrefix = repo.forkResponse(childAgyRun.id, nestedSelection.prepared.sequence)
    const agyTurnId = childAgyRun.nativeTurnId!
    const validAgyBoundary: AgentNativeForkBoundary = {
      provider: 'agy',
      nativeSessionId: 'child-agy-fresh-sid',
      nativeCutId: agyTurnId,
      nativeTurnId: agyTurnId,
      agyCut: {
        version: 'pact-agy-fork-cut-v1',
        trajectoryId: 'traj-parent-agy',
        executionId: agyTurnId,
        cutStepIdx: 2,
      },
      bindingGeneration: 2,
      throughSequence: agyNestedPrefix.sequence,
      deliveryCursor: agyNestedPrefix.deliveryCursor,
      prefixHash: 'd'.repeat(64),
      prefixRecords: 3,
      prefixBytes: 256,
    }

    // Reject provider: 'codex' boundary for agy
    expect(() =>
      repo.commitFork(
        randomUUID(),
        nestedSelection,
        {
          agy: {
            ...validAgyBoundary,
            provider: 'codex',
            agyCut: undefined,
          },
        },
        [],
      ),
    ).toThrow(/Antigravity Fork boundaries require provider "agy"/)

    // Reject agy boundary whose agyCut.executionId disagrees with boundary.nativeCutId
    expect(() =>
      repo.commitFork(
        randomUUID(),
        nestedSelection,
        {
          agy: {
            ...validAgyBoundary,
            agyCut: {
              ...validAgyBoundary.agyCut!,
              executionId: 'mismatched-cut-exec-id',
            },
          },
        },
        [],
      ),
    ).toThrow(/matching agyCut execution metadata/)

    const nestedForkOp = repo.commitFork(
      randomUUID(),
      nestedSelection,
      { agy: validAgyBoundary },
      [],
    )
    const grandchildAgySid = 'grandchild-agy-sid'
    const validAgyWitness: AgentNativeForkWitness = {
      version: 'pact-native-fork-v1',
      provider: 'agy',
      sourceNativeSessionId: validAgyBoundary.nativeSessionId,
      nativeSessionId: grandchildAgySid,
      sourceCutId: validAgyBoundary.nativeCutId,
      sourceTrajectoryId: 'traj-parent-agy',
      candidateTrajectoryId: 'traj-grandchild-agy',
      cutStepIdx: 2,
      agyCut: {
        version: 'pact-agy-fork-cut-v1',
        trajectoryId: 'traj-grandchild-agy',
        executionId: agyTurnId,
        cutStepIdx: 2,
      },
      sourcePrefixHash: validAgyBoundary.prefixHash,
      candidatePrefixHash: validAgyBoundary.prefixHash,
      candidatePrefixRecords: 3,
      idMap: [[agyTurnId, agyTurnId]],
      model: 'gemini-3.1-pro',
      effort: 'high',
      permissionMode: 'ask',
      initializedAt: '2026-11-19T05:30:00.000Z',
      initializedPrefixHash: 'f'.repeat(64),
      initializedPrefixRecords: 3,
      initializedPrefixBytes: 256,
    }

    repo.updateForkIntent(nestedForkOp.sessionId, nestedForkOp.id, 'agy', {
      nativeSessionId: grandchildAgySid,
      nativeWorkState: 'settled',
    })

    // Reject provider: 'codex' witness on 'agy' intent
    expect(() =>
      repo.completeForkSide(nestedForkOp.sessionId, nestedForkOp.id, 'agy', grandchildAgySid, {
        ...validAgyWitness,
        provider: 'codex',
        sourceTrajectoryId: undefined,
        candidateTrajectoryId: undefined,
        cutStepIdx: undefined,
        agyCut: undefined,
      }),
    ).toThrow(/Antigravity Fork witness/)

    // Reject mismatched executionId on agyCut
    expect(() =>
      repo.completeForkSide(nestedForkOp.sessionId, nestedForkOp.id, 'agy', grandchildAgySid, {
        ...validAgyWitness,
        agyCut: {
          ...validAgyWitness.agyCut!,
          executionId: 'wrong-exec-id',
        },
      }),
    ).toThrow(/Antigravity Fork witness/)

    // Reject mismatched sourceTrajectoryId vs boundary.agyCut.trajectoryId
    expect(() =>
      repo.completeForkSide(nestedForkOp.sessionId, nestedForkOp.id, 'agy', grandchildAgySid, {
        ...validAgyWitness,
        sourceTrajectoryId: 'wrong-source-trajectory-id',
      }),
    ).toThrow(/Antigravity Fork witness/)

    // Reject candidatePrefixHash !== boundary.prefixHash
    expect(() =>
      repo.completeForkSide(nestedForkOp.sessionId, nestedForkOp.id, 'agy', grandchildAgySid, {
        ...validAgyWitness,
        candidatePrefixHash: 'a'.repeat(64),
      }),
    ).toThrow(/does not belong to this source cutoff/)

    // Reject missing physical initialization fields (initializedAt / initializedPrefixHash) before marking ready
    expect(() =>
      repo.completeForkSide(nestedForkOp.sessionId, nestedForkOp.id, 'agy', grandchildAgySid, {
        ...validAgyWitness,
        initializedAt: undefined,
      }),
    ).toThrow(/initialization or settlement has not been confirmed/)
    expect(() =>
      repo.completeForkSide(nestedForkOp.sessionId, nestedForkOp.id, 'agy', grandchildAgySid, {
        ...validAgyWitness,
        initializedPrefixHash: undefined,
      }),
    ).toThrow(/Antigravity Fork witness/)
    expect(() =>
      repo.updateForkIntent(nestedForkOp.sessionId, nestedForkOp.id, 'agy', {
        state: 'ready',
        witnessJson: JSON.stringify({
          ...validAgyWitness,
          initializedPrefixHash: undefined,
        }),
      }),
    ).toThrow(/Antigravity Fork witness/)

    // Valid agy witness completes cleanly
    const completedNested = repo.completeForkSide(
      nestedForkOp.sessionId,
      nestedForkOp.id,
      'agy',
      grandchildAgySid,
      validAgyWitness,
    )
    expect(completedNested.forkOperation?.ready).toBe(true)

    // Pre-Rebuild child history remains Fork-eligible after agy rebuilds its native binding in childId
    db.drizzle
      .update(nativeAgentContexts)
      .set({
        nativeSessionId: 'rebuilt-child-agy-sid',
        bindingGeneration: 3,
      })
      .where(
        and(
          eq(nativeAgentContexts.sessionId, childId),
          eq(nativeAgentContexts.roleId, LEAD_ROLE_ID),
        ),
      )
      .run()
    const postRebuildSelection = repo.selectForkSource(
      childId,
      childAgyRun.responseMessageId!,
      childAfterAgy.settings,
      childAfterAgy.settingsRevision,
    )
    expect(postRebuildSelection.runs.agy?.id).toBe(childAgyRun.id)
    // Ancestor-only message before childAgyRun STILL remains excluded after rebuild
    expect(() =>
      repo.selectForkSource(
        childId,
        inheritedClaudeMsg.id,
        childAfterAgy.settings,
        childAfterAgy.settingsRevision,
      ),
    ).toThrow(/Antigravity has no confirmed native history at this message/)
  })

  it('includes inherited ancestor messages of newly switched Lead in first forked-child Handoff and populates ordered unique handoffSourceAgents', async () => {
    const { db, repo, sessions, sessionId } = await createFixture('agy', 'claude')

    // Parent turns: agy Lead -> claude Lead -> codex Lead
    runAndComplete(db, sessionId, 'agy', 'Ancestor prompt to agy', 'Ancestor answer from agy')
    sessions.saveSettings(sessionId, withLead(sessions.find(sessionId)!, 'claude', 'codex'))
    runAndComplete(
      db,
      sessionId,
      'claude',
      'Ancestor prompt to claude',
      'Ancestor answer from claude',
    )
    sessions.saveSettings(sessionId, withLead(sessions.find(sessionId)!, 'codex', 'claude'))
    const codexParent = runAndComplete(
      db,
      sessionId,
      'codex',
      'Ancestor prompt to codex',
      'Ancestor answer from codex',
    )

    const parentSession = sessions.find(sessionId)!
    const selection = repo.selectForkSource(
      sessionId,
      codexParent.responseMessageId!,
      parentSession.settings,
      parentSession.settingsRevision,
    )
    const sourceRun = selection.runs.codex!
    const prefix = repo.forkResponse(sourceRun.id, selection.prepared.sequence)
    const codexBoundary: AgentNativeForkBoundary = {
      provider: 'codex',
      nativeSessionId: sourceRun.nativeSessionId!,
      nativeCutId: sourceRun.nativeTurnId!,
      nativeTurnId: sourceRun.nativeTurnId!,
      bindingGeneration: sourceRun.bindingGeneration,
      throughSequence: prefix.sequence,
      deliveryCursor: prefix.deliveryCursor,
      prefixHash: createHash('sha256').update('codex:h').digest('hex'),
      prefixRecords: 2,
      prefixBytes: 128,
    }
    const forkOp = repo.commitFork(randomUUID(), selection, { codex: codexBoundary }, [])
    const childSid = 'forked-codex-sid'
    const w: AgentNativeForkWitness = {
      version: 'pact-native-fork-v1',
      provider: 'codex',
      sourceNativeSessionId: codexBoundary.nativeSessionId,
      nativeSessionId: childSid,
      sourceCutId: codexBoundary.nativeCutId,
      sourcePrefixHash: codexBoundary.prefixHash,
      candidatePrefixHash: codexBoundary.prefixHash,
      idMap: [[codexBoundary.nativeTurnId, codexBoundary.nativeTurnId]],
      model: null,
      effort: null,
      permissionMode: 'native',
      initializedAt: '2026-11-19T06:00:00.000Z',
    }
    repo.updateForkIntent(forkOp.sessionId, forkOp.id, 'codex', {
      nativeSessionId: childSid,
      witnessJson: JSON.stringify(w),
      nativeWorkState: 'settled',
    })
    repo.completeForkSide(forkOp.sessionId, forkOp.id, 'codex', childSid, w)

    const childId = forkOp.sessionId

    // Switch child Lead to 'agy': first Handoff MUST include inherited agy, claude, AND codex messages!
    sessions.saveSettings(childId, withLead(sessions.find(childId)!, 'agy', 'claude'))
    const agyRange = repo.handoffRange(childId, 'agy', LEAD_ROLE_ID)
    expect(agyRange.afterSequence).toBe(-1)

    const agyPage = repo.readHandoffPage(
      childId,
      'agy',
      agyRange.afterSequence,
      agyRange.throughSequence,
      LEAD_ROLE_ID,
    )
    expect(agyPage.messages.map((m) => m.content)).toEqual([
      'Ancestor prompt to agy',
      'Ancestor answer from agy',
      'Ancestor prompt to claude',
      'Ancestor answer from claude',
      'Ancestor prompt to codex',
      'Ancestor answer from codex',
    ])

    const streamedSources = []
    for await (const item of repo.readHandoffSources(
      childId,
      'agy',
      agyRange.afterSequence,
      agyRange.throughSequence,
      new AbortController().signal,
      LEAD_ROLE_ID,
    )) {
      streamedSources.push(item)
    }
    expect(streamedSources.map((m) => m.content)).toEqual(agyPage.messages.map((m) => m.content))

    const childSession = sessions.find(childId)!
    const newAgyRun = repo.beginRun({
      sessionId: childId,
      clientMessageId: randomUUID(),
      content: 'First child turn to agy with full 3-agent handoff',
      expectedCommentsRevision: draftRevision(db, childId),
      commentIds: [],
      agentId: 'agy',
      settingsRevision: childSession.settingsRevision,
      model: null,
      effort: null,
      handoffSourceRefs: streamedSources.map((item) => ({
        id: item.messageId,
        revision: item.contentRevision,
        digest: item.digest,
      })),
    }).run
    expect(newAgyRun.handoffMessageCount).toBe(6)
    expect(newAgyRun.handoffSourceAgents).toEqual(['agy', 'claude', 'codex'])
    expect(repo.findRun(newAgyRun.id)?.handoffSourceAgents).toEqual(['agy', 'claude', 'codex'])

    // Streaming batches preserve handoffSourceAgents in O(1) via bounded LRU cache
    const agyStreamTurnId = `${newAgyRun.id}:turn`
    repo.applyEvent(childId, newAgyRun.id, {
      agentId: 'agy',
      type: 'session.started',
      nativeSessionId: 'child-agy-handoff-sid',
    })
    repo.applyEvent(childId, newAgyRun.id, {
      agentId: 'agy',
      type: 'turn.started',
      turnId: agyStreamTurnId,
    })
    const batch1 = repo.applyStreamBatch(childId, newAgyRun.id, [
      {
        agentId: 'agy',
        type: 'text.delta',
        turnId: agyStreamTurnId,
        outputId: `${newAgyRun.id}:out`,
        text: 'Streaming ',
      },
    ])
    const batch2 = repo.applyStreamBatch(childId, newAgyRun.id, [
      {
        agentId: 'agy',
        type: 'text.delta',
        turnId: agyStreamTurnId,
        outputId: `${newAgyRun.id}:out`,
        text: 'chunk two.',
      },
    ])
    expect(batch1.runs[0]?.handoffSourceAgents).toEqual(['agy', 'claude', 'codex'])
    expect(batch2.runs[0]?.handoffSourceAgents).toEqual(['agy', 'claude', 'codex'])
  })

  it('attributes handoffSourceAgents across accepted user + assistant refs and omits attribution when any frozen ref lacks peer attribution', async () => {
    const { db, repo, sessions, sessionId } = await createFixture('claude', 'codex')

    // 1. claude accepts a user turn natively then interrupts before an assistant reply
    const claudeAcceptedOnly = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Accepted user prompt to claude',
      expectedCommentsRevision: draftRevision(db, sessionId),
      commentIds: [],
      agentId: 'claude',
      settingsRevision: sessions.find(sessionId)!.settingsRevision,
      model: null,
      effort: null,
    }).run
    repo.applyEvent(sessionId, claudeAcceptedOnly.id, {
      agentId: 'claude',
      type: 'session.started',
      nativeSessionId: 'claude-accepted-only-sid',
    })
    repo.applyEvent(sessionId, claudeAcceptedOnly.id, {
      agentId: 'claude',
      type: 'turn.started',
      turnId: `${claudeAcceptedOnly.id}:turn`,
    })
    repo.applyEvent(sessionId, claudeAcceptedOnly.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: `${claudeAcceptedOnly.id}:turn`,
      outcome: 'interrupted',
    })
    repo.recordNativeEffects(claudeAcceptedOnly.id, 'settled')

    // Switch Lead to codex: user-only accepted turn handed off to codex attributes cleanly to ['claude']!
    sessions.saveSettings(sessionId, withLead(sessions.find(sessionId)!, 'codex', 'claude'))
    const codexRange1 = repo.handoffRange(sessionId, 'codex', LEAD_ROLE_ID)
    const codexPage1 = repo.readHandoffPage(
      sessionId,
      'codex',
      codexRange1.afterSequence,
      codexRange1.throughSequence,
      LEAD_ROLE_ID,
    )
    expect(codexPage1.messages.map((m) => m.content)).toEqual(['Accepted user prompt to claude'])
    const codexRunWithAcceptedUserRef = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Codex follow-up with accepted claude user ref',
      expectedCommentsRevision: draftRevision(db, sessionId),
      commentIds: [],
      agentId: 'codex',
      settingsRevision: sessions.find(sessionId)!.settingsRevision,
      model: null,
      effort: null,
      handoffSourceRefs: codexPage1.messages.map((m) => ({
        id: m.messageId,
        revision: m.contentRevision,
        digest: m.digest,
      })),
    }).run
    expect(codexRunWithAcceptedUserRef.handoffMessageCount).toBe(1)
    expect(codexRunWithAcceptedUserRef.handoffSourceAgents).toEqual(['claude'])
    const codexTurnId = `${codexRunWithAcceptedUserRef.id}:turn`
    repo.applyEvent(sessionId, codexRunWithAcceptedUserRef.id, {
      agentId: 'codex',
      type: 'session.started',
      nativeSessionId: 'codex-handoff-sid',
    })
    repo.applyEvent(sessionId, codexRunWithAcceptedUserRef.id, {
      agentId: 'codex',
      type: 'turn.started',
      turnId: codexTurnId,
    })
    repo.applyEvent(sessionId, codexRunWithAcceptedUserRef.id, {
      agentId: 'codex',
      type: 'text.completed',
      turnId: codexTurnId,
      outputId: `${codexRunWithAcceptedUserRef.id}:out`,
      text: 'Codex completed.',
    })
    repo.applyEvent(sessionId, codexRunWithAcceptedUserRef.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: codexTurnId,
      outcome: 'completed',
    })
    repo.recordNativeEffects(codexRunWithAcceptedUserRef.id, 'settled')

    // 2. Unaccounted user message (rejected -> nativeTurnId is null, no assistant reply)
    // mixed with accounted codex assistant message leaves handoffSourceAgents undefined!
    const unacceptedCodexRun = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Unaccepted prompt before provider rejection',
      expectedCommentsRevision: draftRevision(db, sessionId),
      commentIds: [],
      agentId: 'codex',
      settingsRevision: sessions.find(sessionId)!.settingsRevision,
      model: null,
      effort: null,
    }).run
    repo.recordDispatch(unacceptedCodexRun.id, 'rejected')
    repo.recordNativeEffects(unacceptedCodexRun.id, 'settled')
    repo.failRun(unacceptedCodexRun.id, 'quota_or_rate_limit', 'Quota exceeded', false)

    sessions.saveSettings(sessionId, withLead(sessions.find(sessionId)!, 'agy', 'codex'))
    const agySession = sessions.find(sessionId)!
    const codexAssistantMsgId = repo.findRun(codexRunWithAcceptedUserRef.id)!.responseMessageId!
    const unacceptedMsgRev = db.drizzle
      .select({ contentRevision: conversationMessages.contentRevision })
      .from(conversationMessages)
      .where(eq(conversationMessages.id, unacceptedCodexRun.userMessageId))
      .get()!.contentRevision
    const codexAssistantMsgRev = db.drizzle
      .select({ contentRevision: conversationMessages.contentRevision })
      .from(conversationMessages)
      .where(eq(conversationMessages.id, codexAssistantMsgId))
      .get()!.contentRevision
    // Unaccepted rejected user message must be rejected at freezeRunSources time (Astra XHigh Finding #6).
    expect(() =>
      repo.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'Agy turn with mixed accounted + unaccounted refs',
        expectedCommentsRevision: draftRevision(db, sessionId),
        commentIds: [],
        agentId: 'agy',
        settingsRevision: agySession.settingsRevision,
        model: null,
        effort: null,
        handoffSourceRefs: [
          {
            id: unacceptedCodexRun.userMessageId,
            revision: unacceptedMsgRev,
            digest: 'a'.repeat(64),
          },
          {
            id: codexAssistantMsgId,
            revision: codexAssistantMsgRev,
            digest: 'b'.repeat(64),
          },
        ],
      }),
    ).toThrow(/outside the authorized handoff/u)
  })

  it.each([
    'quota_or_rate_limit',
    'authentication_required',
    'permission_blocked',
    'runtime_incompatible',
  ] as const)(
    'allows immediate Lead CLI replacement after settled %s rejection while blocking pending effects, possibly_sent, check action, and pending permissions',
    async (settledFailureKind) => {
      const { db, repo, sessions, sessionId } = await createFixture('codex', 'claude')
      runAndComplete(db, sessionId, 'codex', 'Initial codex turn', 'Initial codex answer')

      const failing = repo.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        content: `Trigger ${settledFailureKind}`,
        expectedCommentsRevision: draftRevision(db, sessionId),
        commentIds: [],
        agentId: 'codex',
        settingsRevision: sessions.find(sessionId)!.settingsRevision,
        model: null,
        effort: null,
      }).run
      const codexSid = `codex-native-${sessionId.slice(0, 8)}`
      repo.recordDispatch(failing.id, 'rejected', codexSid)
      repo.recordNativeEffects(failing.id, 'settled')
      repo.failRun(
        failing.id,
        settledFailureKind,
        `Provider rejected: ${settledFailureKind}`,
        false,
      )
      repo.setContinuation(
        sessionId,
        'codex',
        'recovery_required',
        'Provider rejected turn',
        1,
        {
          kind: settledFailureKind,
          message: `Provider rejected: ${settledFailureKind}`,
          action: 'retry',
        },
        LEAD_ROLE_ID,
      )

      // Block if permissionRequestsJson is non-empty
      db.drizzle
        .update(nativeAgentContexts)
        .set({
          permissionRequestsJson: JSON.stringify([
            { id: 'perm-1', kind: 'command', title: 'Run command' },
          ]),
        })
        .where(
          and(
            eq(nativeAgentContexts.sessionId, sessionId),
            eq(nativeAgentContexts.roleId, LEAD_ROLE_ID),
          ),
        )
        .run()
      expect(() =>
        sessions.saveSettings(sessionId, withLead(sessions.find(sessionId)!, 'agy', 'claude')),
      ).toThrow(/pending approval, question, or recovery check/)
      db.drizzle
        .update(nativeAgentContexts)
        .set({ permissionRequestsJson: null })
        .where(
          and(
            eq(nativeAgentContexts.sessionId, sessionId),
            eq(nativeAgentContexts.roleId, LEAD_ROLE_ID),
          ),
        )
        .run()

      // Block if live pending effects remain (terminal possibly_sent/unknown allows escape hatch)
      db.drizzle
        .update(agentRuns)
        .set({ dispatchPhase: 'possibly_sent', nativeOutcome: null, nativeEffectsState: 'pending' })
        .where(eq(agentRuns.id, failing.id))
        .run()
      expect(() =>
        sessions.saveSettings(sessionId, withLead(sessions.find(sessionId)!, 'agy', 'claude')),
      ).toThrow(/background effects and turn status to settle/)
      db.drizzle
        .update(agentRuns)
        .set({ dispatchPhase: 'rejected', nativeEffectsState: 'settled' })
        .where(eq(agentRuns.id, failing.id))
        .run()

      // Block if an explicit recovery check is in progress (continuationState = 'checking')
      db.drizzle
        .update(nativeAgentContexts)
        .set({ continuationState: 'checking' })
        .where(
          and(
            eq(nativeAgentContexts.sessionId, sessionId),
            eq(nativeAgentContexts.roleId, LEAD_ROLE_ID),
          ),
        )
        .run()
      expect(() =>
        sessions.saveSettings(sessionId, withLead(sessions.find(sessionId)!, 'agy', 'claude')),
      ).toThrow(/pending approval, question, or recovery check/)
      db.drizzle
        .update(nativeAgentContexts)
        .set({ continuationState: 'recovery_required', recoveryAction: 'retry' })
        .where(
          and(
            eq(nativeAgentContexts.sessionId, sessionId),
            eq(nativeAgentContexts.roleId, LEAD_ROLE_ID),
          ),
        )
        .run()

      // Settled quota/auth/provider rejection ALLOWS immediate Lead replacement!
      const swapped = sessions.saveSettings(
        sessionId,
        withLead(sessions.find(sessionId)!, 'agy', 'claude'),
      )
      expect(swapped.session.settings.lead.agentId).toBe('agy')
      expect(
        db.drizzle
          .select({ needsAttention: sessionsTable.needsAttention })
          .from(sessionsTable)
          .where(eq(sessionsTable.id, sessionId))
          .get()?.needsAttention,
      ).toBe(false)

      // Replaced Lead's settled recovery_required MUST NOT block the new Lead from sending!
      expect(repo.nativeRecoveryBlocksInput(sessionId, 'strict')).toBe(false)
      expect(nativeSessionIssueMetadata(db.drizzle, sessionId).issues.inputGate).toBe('open')
      const projectedAfterSwap = projectSessionIssues(
        sessionId,
        repo.nativeContexts(sessionId),
        [repo.latestAgentRun(sessionId, 'agy', undefined, LEAD_ROLE_ID)],
        [],
        [],
        repo.rebuildOperations(sessionId),
        { activeRoleIds: [LEAD_ROLE_ID, BUILTIN_ADVISOR_ROLE_ID] },
      )
      expect(projectedAfterSwap.inputGate).toBe('open')

      // New Lead sends and completes turns cleanly!
      const newLeadRun = runAndComplete(
        db,
        sessionId,
        'agy',
        'Send on new Lead after settled retirement',
        'Agy reply on new Lead',
      )
      expect(newLeadRun.status).toBe('completed')

      // Whereas unknown_delivery on Lead STILL blocks autonomous nativeRecoveryBlocksInput while keeping interactive Composer open with a notice.
      db.drizzle
        .update(nativeAgentContexts)
        .set({
          continuationState: 'recovery_required',
          recoveryFailureKind: 'unknown_delivery',
        })
        .where(
          and(
            eq(nativeAgentContexts.sessionId, sessionId),
            eq(nativeAgentContexts.roleId, LEAD_ROLE_ID),
          ),
        )
        .run()
      expect(repo.nativeRecoveryBlocksInput(sessionId, 'strict')).toBe(true)
      const unknownMeta = nativeSessionIssueMetadata(db.drizzle, sessionId)
      expect(unknownMeta.issues.inputGate).toBe('open')
      expect(unknownMeta.issues.agents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            agentId: 'agy',
            phase: 'notice',
            action: 'none',
          }),
        ]),
      )
    },
  )

  it('preserves queued input retry idempotency in receivedInputReceipt while rejecting genuine route or recipient changes', async () => {
    const { db, repo, sessions, sessionId } = await createFixture('claude', 'agy')
    const anchor = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'In-flight anchor turn',
      expectedCommentsRevision: draftRevision(db, sessionId),
      commentIds: [],
      agentId: 'claude',
      settingsRevision: sessions.find(sessionId)!.settingsRevision,
      model: null,
      effort: null,
    }).run

    // Case A: Queued with explicit route: { type: 'agent', agentId: 'claude' }
    const ownerKeyA = randomUUID()
    const messageIdA = randomUUID()
    const textA = 'Follow-up via explicit route object'
    const bodyA = repo.writeConversationInput(
      { type: 'begin', sessionId, clientMessageId: messageIdA },
      ownerKeyA,
    )
    repo.writeConversationInput(
      { type: 'append', sessionId, inputId: bodyA.inputId, offset: 0, text: textA },
      ownerKeyA,
    )
    repo.writeConversationInput({ type: 'seal', sessionId, inputId: bodyA.inputId }, ownerKeyA)
    const sendA: ConversationSendInput = {
      sessionId,
      clientMessageId: messageIdA,
      content: '',
      inputId: bodyA.inputId,
      expectedCommentsRevision: draftRevision(db, sessionId),
      commentIds: [],
      route: { type: 'agent', agentId: 'claude' },
    }
    repo.receiveQueuedInput(sendA, bodyA.inputId, 'claude', ownerKeyA, anchor.id, true)

    // Idempotent retry succeeds!
    expect(repo.receivedInputReceipt(sessionId, messageIdA, sendA, true)?.receivedInputIds).toEqual(
      [messageIdA],
    )
    expect(
      repo.receiveQueuedInput(sendA, bodyA.inputId, 'claude', ownerKeyA, anchor.id, true)
        .receivedInputIds,
    ).toEqual([messageIdA])

    // Reject genuine route/recipient changes on retry!
    expect(() =>
      repo.receivedInputReceipt(sessionId, messageIdA, {
        ...sendA,
        route: { type: 'agent', agentId: 'agy' },
      }),
    ).toThrow(/different input/)
    expect(() =>
      repo.receiveQueuedInput(sendA, bodyA.inputId, 'agy', ownerKeyA, anchor.id, true),
    ).toThrow(/different input/)

    // Case B: public IPC sealed-body shape (inputId + content: '', no structured route) starting with '@advisor '
    repo.removeQueuedConversationMessage({
      sessionId,
      inputId: messageIdA,
      operationId: randomUUID(),
      expectedRevision: repo.queueState(sessionId).revision,
    })

    const ownerKeyB = randomUUID()
    const messageIdB = randomUUID()
    const partB0 = '@ad'
    const partB1 = 'visor inspect active target'
    const bodyB = repo.writeConversationInput(
      { type: 'begin', sessionId, clientMessageId: messageIdB },
      ownerKeyB,
    )
    repo.writeConversationInput(
      { type: 'append', sessionId, inputId: bodyB.inputId, offset: 0, text: partB0 },
      ownerKeyB,
    )
    repo.writeConversationInput(
      {
        type: 'append',
        sessionId,
        inputId: bodyB.inputId,
        offset: partB0.length,
        text: partB1,
      },
      ownerKeyB,
    )
    repo.writeConversationInput({ type: 'seal', sessionId, inputId: bodyB.inputId }, ownerKeyB)
    const sendB: ConversationSendInput = {
      sessionId,
      clientMessageId: messageIdB,
      content: '',
      inputId: bodyB.inputId,
      expectedCommentsRevision: draftRevision(db, sessionId),
      commentIds: [],
    }
    repo.receiveQueuedInput(sendB, bodyB.inputId, 'agy', ownerKeyB, anchor.id, true)

    expect(repo.receivedInputReceipt(sessionId, messageIdB, sendB, true)?.receivedInputIds).toEqual(
      [messageIdB],
    )
    expect(
      repo.receiveQueuedInput(sendB, bodyB.inputId, 'agy', ownerKeyB, anchor.id, true)
        .receivedInputIds,
    ).toEqual([messageIdB])
    expect(() =>
      repo.receivedInputReceipt(sessionId, messageIdB, {
        ...sendB,
        route: { type: 'agent', agentId: 'claude' },
      }),
    ).toThrow(/different input/)
  })

  it.each(['claude', 'codex'] as const)(
    'reads legacy 0106 @all returned-input routes from historical %s actor without throwing after switching Lead CLI',
    async (legacyActor) => {
      const { db, repo, sessions, sessionId } = await createFixture('claude', 'codex')
      const anchor = repo.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'Legacy anchor turn',
        expectedCommentsRevision: draftRevision(db, sessionId),
        commentIds: [],
        agentId: 'claude',
        settingsRevision: sessions.find(sessionId)!.settingsRevision,
        model: null,
        effort: null,
      }).run

      const queuedId = enqueueInput(db, sessionId, anchor.id, legacyActor, 'legacy 0106 item')
      // Simulate pre-0107 (0106) metadataJson where route was stored as bare { type: 'all' }
      const storedRow = db.drizzle
        .select()
        .from(collaborationInputs)
        .where(eq(collaborationInputs.id, queuedId))
        .get()!
      const parsedMeta: unknown = JSON.parse(storedRow.metadataJson)
      if (typeof parsedMeta !== 'object' || parsedMeta === null) {
        throw new Error('Expected stored metadata object')
      }
      db.drizzle
        .update(collaborationInputs)
        .set({ metadataJson: JSON.stringify({ ...parsedMeta, route: { type: 'all' } }) })
        .where(eq(collaborationInputs.id, queuedId))
        .run()

      const returnOpId = randomUUID()
      repo.returnQueuedConversationMessage({
        sessionId,
        inputId: queuedId,
        operationId: returnOpId,
        expectedRevision: repo.queueState(sessionId).revision,
        phase: 'return',
      })
      const turnId = `${anchor.id}:turn`
      repo.applyEvent(sessionId, anchor.id, {
        agentId: 'claude',
        type: 'session.started',
        nativeSessionId: 'claude-legacy-sid',
      })
      repo.applyEvent(sessionId, anchor.id, { agentId: 'claude', type: 'turn.started', turnId })
      repo.applyEvent(sessionId, anchor.id, {
        agentId: 'claude',
        type: 'text.completed',
        turnId,
        outputId: 'out-1',
        text: 'Done.',
      })
      repo.applyEvent(sessionId, anchor.id, {
        agentId: 'claude',
        type: 'turn.completed',
        turnId,
        outcome: 'completed',
      })
      repo.recordNativeEffects(anchor.id, 'settled')

      const remainingLegacy = legacyActor === 'claude' ? 'codex' : 'claude'
      sessions.saveSettings(sessionId, withLead(sessions.find(sessionId)!, remainingLegacy, 'agy'))

      const page = repo.readPage({
        scope: 'queued-input',
        source: 'returned',
        sessionId,
        inputId: queuedId,
        operationId: returnOpId,
        offset: 0,
      })
      if (page.scope !== 'queued-input') {
        throw new Error('Expected queued-input page')
      }
      expect(page.route).toEqual({
        type: 'all',
        firstAgentId: legacyActor,
        secondAgentId: remainingLegacy,
      })
    },
  )
})
