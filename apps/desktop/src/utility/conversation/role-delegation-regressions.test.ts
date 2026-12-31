import { and, eq } from 'drizzle-orm'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink as createSymlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AgentRunInput } from '@pact/agent-runtime'
import type {
  ConversationSendInput,
  NormalizedAgentEvent,
  RuntimeAgentId,
  SessionRoleInput,
} from '@pact/contracts'

import {
  advanceCollaboration,
  BUILTIN_ADVISOR_ROLE_ID,
  DEFAULT_COLLABORATION_LIMITS,
  defaultBuiltInAdvisorRole,
  deriveCollaborationDecision,
  LEAD_ROLE_ID,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import {
  agentEventJournal,
  agentRuns,
  collaborationTasks,
  conversationInputBatches,
  conversationRunSourceRefs,
  roleDelegations,
} from '../../../../../packages/persistence/src/schema/index.js'
import { ProjectFileReader } from '../project-file/project-file-reader.js'
import { RuntimePreparation } from '../runtime-preparation/runtime-preparation.js'
import { runDirectoryWorker } from '../workspace-changes/directory-worker.test-support.js'
import { ConversationRuntimeCore } from './conversation-runtime-core.js'
import { Conversation } from './conversation.js'
import {
  captureReadOnlyGitSnapshot,
  diffReadOnlyGitSnapshots,
} from './coordinators/read-only-dirty-check.js'
import { categorizeSuggestedPaths } from './coordinators/role-delegation-prompt.js'
import { CrossAgentContextBroker } from './cross-agent-context-broker.js'

const findReadOnlySnapshotEntry = (
  snap: Extract<
    Awaited<ReturnType<typeof captureReadOnlyGitSnapshot>>,
    { status: 'captured' }
  >['snapshot'],
  displayPath: string,
) => [...snap.entries.entries()].find(([, entry]) => entry.displayPath === displayPath)

interface TurnDirective {
  readonly delegate?: {
    readonly roleSlug: string
    readonly goal: string
    readonly doneCriteria: string
  }
  readonly submitPlan?: string
  readonly reviewVerdict?: 'accepted' | 'changes_requested'
  readonly answer?: string
  readonly hold?: Promise<void>
  readonly onRun?: (input: AgentRunInput) => void
}

const harness = vi.hoisted(() => ({
  runs: [] as AgentRunInput[],
  queue: [] as TurnDirective[],
  handler: undefined as ((input: AgentRunInput) => TurnDirective | undefined) | undefined,
}))

vi.mock('./claude-agent-adapter.js', () => ({
  ClaudeAgentAdapter: class {
    readonly executorId = randomUUID()
    async *run(input: AgentRunInput, signal: AbortSignal): AsyncGenerator<NormalizedAgentEvent> {
      yield* runMockAgent('claude', this.executorId, input, signal)
    }
    dispose() {
      return Promise.resolve()
    }
  },
}))

vi.mock('./codex-agent-adapter.js', () => ({
  CodexAgentAdapter: class {
    readonly executorId = randomUUID()
    async *run(input: AgentRunInput, signal: AbortSignal): AsyncGenerator<NormalizedAgentEvent> {
      yield* runMockAgent('codex', this.executorId, input, signal)
    }
    dispose() {
      return Promise.resolve()
    }
  },
}))

vi.mock('./agy-agent-adapter.js', () => ({
  AgyAgentAdapter: class {
    readonly executorId = randomUUID()
    async *run(input: AgentRunInput, signal: AbortSignal): AsyncGenerator<NormalizedAgentEvent> {
      yield* runMockAgent('agy', this.executorId, input, signal)
    }
    retireFullAccess() {
      return Promise.resolve()
    }
    dispose() {
      return Promise.resolve()
    }
  },
}))

async function* runMockAgent(
  agentId: RuntimeAgentId,
  executorId: string,
  input: AgentRunInput,
  signal: AbortSignal,
): AsyncGenerator<NormalizedAgentEvent> {
  harness.runs.push(input)
  const directive = harness.handler?.(input) ?? harness.queue.shift()
  directive?.onRun?.(input)

  const nativeSessionId = input.nativeSessionId ?? randomUUID()
  input.host?.lifecycle?.recordExecutor?.(executorId)
  input.host?.lifecycle?.recordDispatch?.('possibly_sent', nativeSessionId, executorId)
  yield { agentId, type: 'session.started', nativeSessionId }
  input.host?.lifecycle?.recordDispatch?.('accepted', nativeSessionId, executorId)
  yield { agentId, type: 'turn.started', turnId: input.runId }

  if (directive?.hold) {
    await new Promise<void>((resolveHold) => {
      const done = () => resolveHold()
      if (signal.aborted) {
        done()
        return
      }
      signal.addEventListener('abort', done, { once: true })
      void directive.hold!.finally(() => {
        signal.removeEventListener('abort', done)
        done()
      })
    })
    if (signal.aborted) {
      yield { agentId, type: 'turn.completed', turnId: input.runId, outcome: 'interrupted' }
      input.host?.effects?.reportNativeEffects?.({
        runId: input.runId,
        generation: input.nativeGeneration!,
        state: 'settled',
      })
      return
    }
  }

  if (directive?.delegate) {
    await input.host?.workflow?.enqueueDelegation?.({
      nativeCallId: randomUUID(),
      roleSlug: directive.delegate.roleSlug,
      goal: directive.delegate.goal,
      doneCriteria: directive.delegate.doneCriteria,
    })
  }
  if (directive?.submitPlan) {
    input.host?.workflow?.recordPlan?.({ nativeId: randomUUID(), text: directive.submitPlan })
  }
  const stage = input.promptEnvelope.collaboration?.stage
  if (stage === 'plan_review' || stage === 'code_review') {
    input.host?.workflow?.recordReview?.({
      verdict: directive?.reviewVerdict ?? 'accepted',
    })
  }

  yield {
    agentId,
    type: 'text.completed',
    turnId: input.runId,
    outputId: input.runId,
    text: directive?.answer ?? `${input.roleSlug ?? agentId} ok`,
  }
  yield { agentId, type: 'turn.completed', turnId: input.runId, outcome: 'completed' }
  input.host?.effects?.reportNativeEffects?.({
    runId: input.runId,
    generation: input.nativeGeneration!,
    state: 'settled',
  })
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  harness.runs.length = 0
  harness.queue.length = 0
  harness.handler = undefined
  await Promise.all(cleanups.splice(0).map((fn) => fn()))
})

function makeCustomRole(overrides: Partial<SessionRoleInput> & { slug: string }): SessionRoleInput {
  return {
    id: overrides.id ?? randomUUID(),
    slug: overrides.slug,
    isBuiltin: false,
    displayName: overrides.displayName ?? `Role ${overrides.slug}`,
    specialty: overrides.specialty ?? `Specialist for ${overrides.slug}`,
    capability: overrides.capability ?? 'read_only',
    ...(overrides.writeScope !== undefined ? { writeScope: overrides.writeScope } : {}),
    agentId: overrides.agentId ?? 'claude',
    model: overrides.model ?? null,
    effort: overrides.effort ?? null,
    speed: overrides.speed ?? 'native',
    instructions: overrides.instructions ?? `Act as @${overrides.slug}.`,
    position: overrides.position ?? 1,
  }
}

async function createFixture(
  options: {
    leadAgent?: RuntimeAgentId
    leadPermissionMode?: 'ask' | 'auto' | 'full' | 'native'
    advisorAgent?: RuntimeAgentId
    extraRoles?: SessionRoleInput[]
    projectKind?: 'git' | 'directory'
    initGitOnDisk?: boolean
  } = {},
) {
  const leadAgent = options.leadAgent ?? 'codex'
  const advisorAgent = options.advisorAgent ?? 'claude'
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'pact-del-reg-')))
  if (options.initGitOnDisk) {
    execFileSync('git', ['init', '-q'], { cwd: directory })
    execFileSync('git', ['config', 'user.email', 'test@pact.local'], { cwd: directory })
    execFileSync('git', ['config', 'user.name', 'Pact Test'], { cwd: directory })
    await writeFile(join(directory, 'README.md'), '# Reg Test\n', 'utf8')
    execFileSync('git', ['add', 'README.md'], { cwd: directory })
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: directory })
  }

  const db = await PactDatabase.open({
    filePath: ':memory:',
    migrationsFolder: resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle'),
  })
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const createdAt = new Date().toISOString()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Reg Test Project',
    directoryPath: directory,
    kind: options.projectKind ?? (options.initGitOnDisk ? 'git' : 'directory'),
    createdAt,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Reg Test Session', createdAt },
    {
      lead: {
        agentId: leadAgent,
        model: null,
        effort: null,
      },
      roles: [defaultBuiltInAdvisorRole(advisorAgent), ...(options.extraRoles ?? [])],
    },
  )
  if (options.leadPermissionMode) {
    const created = db.sessionRepository.find(sessionId)!
    db.sessionRepository.saveSettings(sessionId, {
      lead: { ...created.settings.lead, permissionMode: options.leadPermissionMode },
      roles: created.settings.roles
        .filter((r) => !r.retiredAt)
        .map((r) => ({
          id: r.id,
          slug: r.slug,
          isBuiltin: r.isBuiltin,
          displayName: r.displayName,
          specialty: r.specialty,
          capability: r.capability,
          agentId: r.agentId,
          model: r.model,
          effort: r.effort,
          speed: r.speed,
          instructions: r.instructions,
          position: r.position,
        })),
    })
  }

  const preparation = new RuntimePreparation(db.runtimePreparationRepository)
  vi.spyOn(preparation, 'prepareEnvironment').mockResolvedValue(undefined)
  vi.spyOn(preparation, 'findRecoveryExecutable').mockResolvedValue(process.execPath)
  vi.spyOn(preparation, 'inspectReadiness').mockImplementation(async () => ({
    ok: true as const,
    value: {
      firstUse: false,
      agents: (['claude', 'codex', 'agy'] as const).map((agentId) => ({
        agentId,
        executablePath: process.execPath,
        state: 'ready' as const,
        checkedAt: createdAt,
      })),
    },
  }))

  const flow = new Conversation(
    db.conversationRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    preparation,
    new ProjectFileReader(db.sessionRepository, db.projectCatalogRepository, runDirectoryWorker),
  )

  cleanups.push(async () => {
    await flow.dispose()
    db.close()
    await rm(directory, { recursive: true, force: true })
  })

  const makeSendInput = (content: string, targetSessionId = sessionId): ConversationSendInput => {
    const page = db.conversationRepository.readPage({ scope: 'drafts', sessionId: targetSessionId })
    if (page.scope !== 'drafts') throw new Error('Missing drafts page')
    return {
      sessionId: targetSessionId,
      clientMessageId: randomUUID(),
      content,
      commentIds: [],
      expectedCommentsRevision: page.commentsRevision,
    }
  }

  const waitForIdle = async () => {
    await vi.waitFor(
      () => {
        const s = db.sessionRepository.find(sessionId)
        expect(s?.status).toBe('idle')
      },
      { timeout: 5_000 },
    )
  }

  return { db, flow, sessionId, projectId, directory, makeSendInput, waitForIdle }
}

describe('Module 1 audit regressions (S1/S2/S4)', () => {
  it('7759fcf1 resumes a persistent writer after one explicit risk confirmation through Utility', async () => {
    const f = await createFixture({
      leadAgent: 'claude',
      advisorAgent: 'codex',
      extraRoles: [makeCustomRole({ slug: 'coder', capability: 'write', agentId: 'codex' })],
    })
    const { db, sessionId, flow } = f
    const repo = db.conversationRepository
    const coder = db.sessionRepository
      .find(sessionId)!
      .settings.roles.find((role) => role.slug === 'coder')!
    const prior = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Previous edit',
      agentId: coder.agentId,
      roleId: coder.id,
      roleSlug: coder.slug,
      roleDisplayName: coder.displayName,
      roleCapability: 'write',
      turnWriteAccess: 'write',
      rolePersistence: 'persistent',
      settingsRevision: 1,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 0,
    }).run
    repo.applyEvent(sessionId, prior.id, {
      type: 'session.started',
      agentId: 'codex',
      nativeSessionId: 'previous-coder',
    })
    repo.recordDispatch(prior.id, 'accepted', 'previous-coder', randomUUID())
    repo.recordNativeEffects(prior.id, 'pending')
    repo.recoverInterruptedRuns()
    repo.setContinuation(sessionId, 'codex', 'recovery_required', 'unknown', 1, undefined, coder.id)
    harness.queue.push(
      { delegate: { roleSlug: 'coder', goal: 'Edit README', doneCriteria: 'Report changes' } },
      { answer: 'Checked and edited README.' },
      { answer: 'Lead reviewed.' },
    )
    expect((await flow.send(f.makeSendInput('Continue editing'))).ok).toBe(true)
    await vi.waitFor(
      () =>
        expect(repo.findPendingDelegationForSession(sessionId)?.approvalPrompt).toMatchObject({
          baseKind: 'write_non_git',
          noGitUndo: true,
          unconfirmedPriorWrite: true,
        }),
      { timeout: 5000 },
    )
    const pending = repo.findPendingDelegationForSession(sessionId)!
    const response = {
      sessionId,
      delegationId: pending.id,
      expectedPromptId: pending.approvalPrompt!.promptId,
    }
    expect((await flow.respondRoleDelegation({ ...response, decision: 'allow_session' })).ok).toBe(
      false,
    )
    expect(harness.runs.filter((run) => run.roleId === coder.id)).toHaveLength(0)
    expect((await flow.respondRoleDelegation({ ...response, decision: 'allow_once' })).ok).toBe(
      true,
    )
    await vi.waitFor(() => expect(repo.getRoleDelegation(pending.id)?.status).toBe('completed'), {
      timeout: 5000,
    })
    expect(harness.runs.filter((run) => run.roleId === coder.id)).toHaveLength(1)
    expect(repo.getRoleDelegation(pending.id)?.approvalPrompt).toBeUndefined()
    expect(repo.nativeContext(sessionId, 'codex', coder.id)?.continuationState).toBe('ready')
    expect(repo.findRun(prior.id)?.nativeEffectsState).toBe('unknown')
    expect(db.sessionRepository.readDelegationPolicy(sessionId).autoApproveWriteGrants).toEqual([])
  })

  it('S2-F1 / S2-F2 / S2-F9: derives specialist permission atomically from live Lead settings, checks project.kind === git, and reclassifies stale write_git approval on disk change', async () => {
    // 1. S2-F2: directory-kind project with .git on disk MUST still be classified as write_non_git
    const dirWithGit = await createFixture({
      leadAgent: 'claude',
      leadPermissionMode: 'full',
      advisorAgent: 'codex',
      extraRoles: [makeCustomRole({ slug: 'coder', capability: 'write', agentId: 'claude' })],
      projectKind: 'directory',
      initGitOnDisk: true,
    })
    harness.queue.push({
      delegate: { roleSlug: 'coder', goal: 'Edit README', doneCriteria: 'Done' },
    })
    expect((await dirWithGit.flow.send(dirWithGit.makeSendInput('Update README'))).ok).toBe(true)
    await vi.waitFor(() => {
      const pending = dirWithGit.db.conversationRepository.findPendingDelegationForSession(
        dirWithGit.sessionId,
      )
      expect(pending?.status).toBe('awaiting_approval')
      expect(pending?.approvalPrompt?.baseKind).toBe('write_non_git')
    })

    // 2. S2-F1 & S2-F9: Git-kind project starts as write_git; removing .git before approving always_allow_write_role
    //    MUST reclassify to write_non_git without persisting a grant; then tightening Lead permissionMode full -> ask
    //    before approving allow_once MUST run the specialist in `ask` (live Lead settings)!
    const gitFix = await createFixture({
      leadAgent: 'claude',
      leadPermissionMode: 'full',
      advisorAgent: 'codex',
      extraRoles: [makeCustomRole({ slug: 'coder', capability: 'write', agentId: 'claude' })],
      projectKind: 'git',
      initGitOnDisk: true,
    })
    harness.queue.push(
      { delegate: { roleSlug: 'coder', goal: 'Patch config', doneCriteria: 'Patched' } },
      { answer: 'Coder finished.' },
      { answer: 'Lead wrapped up.' },
    )
    expect((await gitFix.flow.send(gitFix.makeSendInput('Patch config'))).ok).toBe(true)
    await vi.waitFor(() => {
      const pending = gitFix.db.conversationRepository.findPendingDelegationForSession(
        gitFix.sessionId,
      )
      expect(pending?.status).toBe('awaiting_approval')
      expect(pending?.approvalPrompt?.baseKind).toBe('write_git')
    })
    const pendingBefore = gitFix.db.conversationRepository.findPendingDelegationForSession(
      gitFix.sessionId,
    )!

    // Remove .git directory while awaiting approval -> allow_session MUST reclassify cleanly!
    await rm(join(gitFix.directory, '.git'), { recursive: true, force: true })
    const reclassified = await gitFix.flow.respondRoleDelegation({
      sessionId: gitFix.sessionId,
      delegationId: pendingBefore.id,
      decision: 'allow_session',
      expectedPromptId: pendingBefore.approvalPrompt!.promptId,
    })
    expect(reclassified.ok).toBe(true)
    const pendingAfterReclass = gitFix.db.conversationRepository.findPendingDelegationForSession(
      gitFix.sessionId,
    )!
    expect(pendingAfterReclass.status).toBe('awaiting_approval')
    expect(pendingAfterReclass.approvalPrompt?.baseKind).toBe('write_non_git')
    expect(pendingAfterReclass.approvalPrompt?.promptId).not.toBe(
      pendingBefore.approvalPrompt!.promptId,
    )
    expect(
      (
        await gitFix.flow.respondRoleDelegation({
          sessionId: gitFix.sessionId,
          delegationId: pendingBefore.id,
          decision: 'allow_once',
          expectedPromptId: pendingBefore.approvalPrompt!.promptId,
        })
      ).ok,
    ).toBe(false)
    expect(
      gitFix.db.sessionRepository.readDelegationPolicy(gitFix.sessionId).autoApproveWriteGrants,
    ).toHaveLength(0)

    // Switch Lead permission mode from `full` -> `ask` while still awaiting approval
    const currentSession = gitFix.db.sessionRepository.find(gitFix.sessionId)!
    gitFix.db.sessionRepository.saveSettings(gitFix.sessionId, {
      lead: { ...currentSession.settings.lead, permissionMode: 'ask' },
      roles: currentSession.settings.roles
        .filter((r) => !r.retiredAt)
        .map((r) => ({
          id: r.id,
          slug: r.slug,
          isBuiltin: r.isBuiltin,
          displayName: r.displayName,
          specialty: r.specialty,
          capability: r.capability,
          agentId: r.agentId,
          model: r.model,
          effort: r.effort,
          speed: r.speed,
          instructions: r.instructions,
          position: r.position,
        })),
    })

    // Approve allow_once with the current write_non_git prompt kind -> specialist MUST execute in live `ask` mode, NEVER stale `full`!
    expect(
      (
        await gitFix.flow.respondRoleDelegation({
          sessionId: gitFix.sessionId,
          delegationId: pendingBefore.id,
          decision: 'allow_once',
          expectedPromptId: pendingAfterReclass.approvalPrompt!.promptId,
        })
      ).ok,
    ).toBe(true)
    // The decision receipt can precede launch. Idle alone is also true while queued.
    await vi.waitFor(
      () =>
        expect(gitFix.db.conversationRepository.getRoleDelegation(pendingBefore.id)?.status).toBe(
          'completed',
        ),
      { timeout: 5000 },
    )
    await gitFix.waitForIdle()
    const specialistRun = harness.runs.find((r) => r.roleSlug === 'coder')
    expect(specialistRun).toBeDefined()
    expect(specialistRun?.permissionMode).toBe('ask')
  })

  it('S1-F7 / S2-F4 / S2-F7 / S2-F8 / S4-F1: preserves /plan workflow scope + root batch grant on specialist, exposes queuedDelegation without plan, anchors queued input via delegation parent, and yields resume when /plan pauses', async () => {
    const f = await createFixture({ leadAgent: 'codex', advisorAgent: 'claude' })
    let releaseSpecialist!: () => void
    const specialistHold = new Promise<void>((r) => {
      releaseSpecialist = r
    })
    let specialistStarted!: () => void
    const specialistStartedPromise = new Promise<void>((r) => {
      specialistStarted = r
    })

    harness.queue.push(
      {
        delegate: {
          roleSlug: 'advisor',
          goal: 'Review requirements before drafting plan',
          doneCriteria: 'Return constraints',
        },
        // S1-F7: Empty assistant text (`!report && !plan`) with a queued delegation MUST NOT fail /plan!
        answer: '',
      },
      {
        onRun: () => specialistStarted(),
        hold: specialistHold,
        answer: 'Constraints verified.',
      },
      {
        answer: 'Unexpected resume if yielded!',
      },
    )

    const sendRes = await f.flow.send(f.makeSendInput('/plan Design multi-tenant billing'))
    expect(sendRes.ok).toBe(true)
    await specialistStartedPromise

    // S1-F7: /plan remained active/waiting with awaitingDelegationId despite empty text & no plan yet!
    const activePlan = f.db.conversationRepository.collaboration(f.sessionId)!
    expect(activePlan.status).not.toBe('failed')
    expect(activePlan.awaitingDelegationId).toBeDefined()

    // S2-F7 & S2-F8: Specialist inherited workflow scope (frozen refs include root message/batch)
    const specialistInput = harness.runs.find((r) => r.roleId === BUILTIN_ADVISOR_ROLE_ID)!
    expect(specialistInput).toBeDefined()
    const specialistRefs = f.db.drizzle
      .select()
      .from(conversationRunSourceRefs)
      .where(eq(conversationRunSourceRefs.runId, specialistInput.runId))
      .all()
    expect(specialistRefs.length).toBeGreaterThan(0)
    const rootBatch = f.db.drizzle
      .select()
      .from(conversationInputBatches)
      .where(eq(conversationInputBatches.sessionId, f.sessionId))
      .get()
    const batchRef = rootBatch
      ? f.db.drizzle
          .select()
          .from(conversationRunSourceRefs)
          .where(
            and(
              eq(conversationRunSourceRefs.runId, specialistInput.runId),
              eq(conversationRunSourceRefs.batchId, rootBatch.id),
            ),
          )
          .get()
      : undefined
    expect(rootBatch ? Boolean(batchRef) : true).toBe(true)

    // S4-F1: Sending a queued follow-up while specialist is running anchors to the active /plan taskId!
    const queuedSend = await f.flow.send(f.makeSendInput('Also support annual invoices'))
    expect(queuedSend.ok).toBe(true)
    const queuedInput = f.db.conversationRepository.receivedCollaborationInput(f.sessionId)
    expect(queuedInput?.taskId).toBe(activePlan.id)

    // S2-F4: Pause the /plan before specialist finishes -> Lead delegation resume MUST yield cleanly
    //        (resumeLeadRunId stays null, awaitingDelegationId cleared) so the queued user input takes over!
    f.db.conversationRepository.pauseCollaboration(f.sessionId, 'user')
    releaseSpecialist()

    await vi.waitFor(() => {
      const row = f.db.drizzle
        .select()
        .from(roleDelegations)
        .where(eq(roleDelegations.sessionId, f.sessionId))
        .get()
      expect(row?.status).toBe('completed')
      expect(row?.resumeClaimedAt).not.toBeNull()
      expect(row?.resumeLeadRunId).toBeNull()
    })
    await f.waitForIdle()
    const taskAfterYield = f.db.conversationRepository.collaboration(f.sessionId)!
    expect(taskAfterYield.awaitingDelegationId).toBeUndefined()
    expect(harness.runs.every((r) => !r.promptEnvelope.delegationResolution)).toBe(true)
    expect(
      harness.runs.some((r) => r.promptEnvelope.message.content === 'Also support annual invoices'),
    ).toBe(true)
  })

  it('S2-F5 / S2-F6 / S4-F8: cancels active delegations on stopBackground and reports executable delegations to nativeQuitUnsettled', async () => {
    const f = await createFixture({
      leadAgent: 'claude',
      advisorAgent: 'codex',
      projectKind: 'directory',
    })
    let releaseSpecialist!: () => void
    const specialistHold = new Promise<void>((r) => {
      releaseSpecialist = r
    })
    let specialistStarted!: () => void
    const specialistStartedPromise = new Promise<void>((r) => {
      specialistStarted = r
    })
    harness.queue.push(
      { delegate: { roleSlug: 'advisor', goal: 'Audit design', doneCriteria: 'Audited' } },
      { onRun: () => specialistStarted(), hold: specialistHold, answer: 'Audit done.' },
      { answer: 'Lead wrapped up.' },
    )
    expect((await f.flow.send(f.makeSendInput('Audit design before refactor'))).ok).toBe(true)
    await specialistStartedPromise

    // S2-F6: Executable (running) delegation is reported by nativeQuitUnsettled and prepareNativeQuit
    const unsettled = f.db.conversationRepository.nativeQuitUnsettled([])
    expect(unsettled.sessionIds).toContain(f.sessionId)
    const quitOperationId = randomUUID()
    const quitPrep = f.flow.prepareNativeQuit({ operationId: quitOperationId })
    expect(quitPrep.ok).toBe(true)
    expect(quitPrep.ok ? quitPrep.value.state : 'idle_prepared').toBe('confirmation_required')
    f.flow.cancelNativeQuit({ operationId: quitOperationId })

    // S2-F5 / S4-F8: Cancelling via cancelDelegationsForStop settles active delegation cleanly
    const activeDelegation = f.db.drizzle
      .select()
      .from(roleDelegations)
      .where(eq(roleDelegations.sessionId, f.sessionId))
      .get()!
    const cancelled = f.db.conversationRepository.cancelDelegationsForStop(f.sessionId, {
      scope: 'specialist',
      runId: activeDelegation.specialistRunId!,
    })
    expect(cancelled.cancelledIds).toContain(activeDelegation.id)
    releaseSpecialist()
    await f.waitForIdle()
  })

  it('S4-F2 / S4-F3 / S4-F4 / S4-F5 / S4-F6: blocks same-CLI @role steer, pauses on slug swap or drift, keeps /review follow-up read-only on reviewer, supports 3rd-CLI /review @custom, and rejects ordinary input on retired /build', async () => {
    // 1. S4-F2 & S4-F6: Same-CLI Lead (claude) + @advisor (claude) + @qa (claude)
    const f = await createFixture({
      leadAgent: 'claude',
      advisorAgent: 'claude',
      extraRoles: [makeCustomRole({ slug: 'qa', capability: 'read_only', agentId: 'claude' })],
    })
    let releaseLead!: () => void
    const leadHold = new Promise<void>((r) => {
      releaseLead = r
    })
    let leadStarted!: () => void
    const leadStartedPromise = new Promise<void>((r) => {
      leadStarted = r
    })
    harness.queue.push(
      { onRun: () => leadStarted(), hold: leadHold, answer: 'Lead done.' },
      { answer: 'QA done.' },
    )
    expect((await f.flow.send(f.makeSendInput('Start long lead turn'))).ok).toBe(true)
    await leadStartedPromise

    // Queue @qa while Lead (same CLI: claude) is running -> MUST freeze targetRoleId & block steer!
    expect((await f.flow.send(f.makeSendInput('@qa check edge cases'))).ok).toBe(true)
    const queuedQa = f.db.conversationRepository.readReceivedInput(f.sessionId)!
    const qaRole = f.db.sessionRepository
      .find(f.sessionId)!
      .settings.roles.find((r) => r.slug === 'qa')!
    expect(queuedQa.metadata.targetRoleId).toBe(qaRole.id)
    expect(queuedQa.metadata.targetRoleSlug).toBe('qa')
    const queuedSummary = f.db.conversationRepository.receivedCollaborationInput(f.sessionId)!
    const steerBlocked = await f.flow.steerQueuedConversationMessage({
      sessionId: f.sessionId,
      operationId: randomUUID(),
      inputId: queuedSummary.id,
      expectedRevision: queuedSummary.queueRevision,
    })
    expect(steerBlocked.ok).toBe(false)

    // Pause queue while Lead finishes, then swap @qa to a brand-new role UUID while idle and resume queue ->
    // queued input MUST pause cleanly instead of silently executing under the swapped role!
    f.db.conversationRepository.pauseConversationQueue(f.sessionId, 'Hold for role swap check')
    releaseLead()
    await f.waitForIdle()

    const currentSess = f.db.sessionRepository.find(f.sessionId)!
    f.db.sessionRepository.saveSettings(f.sessionId, {
      lead: currentSess.settings.lead,
      roles: [
        ...currentSess.settings.roles
          .filter((r) => !r.retiredAt && r.id !== qaRole.id)
          .map((r) => ({
            id: r.id,
            slug: r.slug,
            isBuiltin: r.isBuiltin,
            displayName: r.displayName,
            specialty: r.specialty,
            capability: r.capability,
            agentId: r.agentId,
            model: r.model,
            effort: r.effort,
            speed: r.speed,
            instructions: r.instructions,
            position: r.position,
          })),
        makeCustomRole({ slug: 'qa', capability: 'write', agentId: 'codex', position: 2 }),
      ],
    })
    const latestQueued = f.db.conversationRepository.receivedCollaborationInput(f.sessionId)!
    f.flow.resumeConversationQueue({
      sessionId: f.sessionId,
      operationId: randomUUID(),
      inputId: latestQueued.id,
      expectedRevision: latestQueued.queueRevision,
    })
    await vi.waitFor(() => {
      const q = f.db.conversationRepository.receivedCollaborationInput(f.sessionId)
      expect(q?.queueState).toBe('paused')
    })
    expect(harness.runs.every((r) => r.roleSlug !== 'qa')).toBe(true)

    // 2. S4-F3 & S4-F4: /review @sec-rev on a 3rd CLI (agy) while Lead=claude, @advisor=codex ->
    //    runs review on agy, accepts submit_review, AND ordinary follow-up stays on @sec-rev read-only!
    harness.runs.length = 0
    harness.queue.length = 0
    const revRole = makeCustomRole({
      slug: 'sec-rev',
      capability: 'read_only',
      agentId: 'agy',
      displayName: 'Security Reviewer',
    })
    const fRev = await createFixture({
      leadAgent: 'claude',
      advisorAgent: 'codex',
      extraRoles: [revRole],
    })
    const createdRevRole = fRev.db.sessionRepository
      .find(fRev.sessionId)!
      .settings.roles.find((r) => r.slug === 'sec-rev')!
    harness.queue.push(
      { reviewVerdict: 'changes_requested', answer: 'Found 1 security issue.' },
      { answer: 'Here is why line 42 is risky.' },
    )
    expect((await fRev.flow.send(fRev.makeSendInput('/review @sec-rev check auth'))).ok).toBe(true)
    await fRev.waitForIdle()
    await vi.waitFor(() => expect(fRev.flow.diagnostics().activeExecutions).toBe(0), {
      timeout: 5000,
    })
    const firstReviewRun = harness.runs[0]!
    expect(firstReviewRun.roleId).toBe(createdRevRole.id)
    expect(firstReviewRun.promptEnvelope.targetAgentId).toBe('agy')
    expect(firstReviewRun.turnWriteAccess).toBe('read_only')
    const reviewTask = fRev.db.conversationRepository.collaboration(fRev.sessionId)!
    expect(reviewTask.reviewerRoleId).toBe(createdRevRole.id)
    expect(reviewTask.review?.verdict).toBe('changes_requested')

    // Ordinary follow-up on Open Mode /review MUST remain with @sec-rev in read_only (NOT Lead write!)
    expect((await fRev.flow.send(fRev.makeSendInput('Explain the auth issue in detail'))).ok).toBe(
      true,
    )
    await vi.waitFor(() => expect(harness.runs).toHaveLength(2), { timeout: 5_000 })
    await fRev.waitForIdle()
    const followUpRun = harness.runs[1]!
    expect(followUpRun.roleId).toBe(createdRevRole.id)
    expect(followUpRun.turnWriteAccess).toBe('read_only')
    expect(followUpRun.promptEnvelope.targetAgentId).toBe('agy')

    // 3. S4-F5: Ordinary message on a retired /build task MUST be rejected without reviving /build
    harness.runs.length = 0
    const fBuild = await createFixture({ leadAgent: 'claude', advisorAgent: 'codex' })
    const retiredBuildId = randomUUID()
    const now = new Date().toISOString()
    fBuild.db.drizzle
      .insert(collaborationTasks)
      .values({
        id: retiredBuildId,
        sessionId: fBuild.sessionId,
        active: true,
        updatedAt: now,
        stateJson: JSON.stringify({
          id: retiredBuildId,
          sessionId: fBuild.sessionId,
          kind: 'build',
          protocol: 'native-workflow-v1',
          revision: 1,
          owner: 'claude',
          reviewer: 'codex',
          automation: 'paused',
          pauseReason: 'restart',
          inputSequence: 0,
          handledInputSequence: 0,
          stage: 'implement',
          actor: 'claude',
          status: 'waiting',
          task: '/build retired workflow',
          taskMessageId: randomUUID(),
          runId: randomUUID(),
          planVersion: 0,
          discussionRounds: 0,
          reviewCycles: 0,
          repairAttempts: 0,
        }),
      })
      .run()
    const buildFollowUp = await fBuild.flow.send(fBuild.makeSendInput('Continue retired build'))
    expect(buildFollowUp.ok).toBe(false)
    expect(harness.runs).toHaveLength(0)
  })

  it('R1-F5 / R2-F6 / R2-F12 / R3-F8: unblocks retired reviewer needs_reply rebind, preserves long doneCriteria, counts stopped specialists in quota, and suppresses user skills on delegated/resumed runs', async () => {
    const f = await createFixture({ leadAgent: 'claude', advisorAgent: 'codex' })

    // 1. R2-F12 & R3-F11: toDelegationRecord preserves full untruncated multi-byte goal/doneCriteria
    // even when buildBoundedDelegationSummary compresses the 1,536-byte UI summary!
    const longGoal = `核对${'甲'.repeat(108)}终点`
    const longCriteria = `验证${'乙'.repeat(108)}完成`
    const currentSession = f.db.sessionRepository.find(f.sessionId)!
    const activeLeadRun = f.db.conversationRepository.beginRun({
      sessionId: f.sessionId,
      agentId: 'claude',
      settingsRevision: currentSession.settingsRevision,
      expectedCommentsRevision: 0,
      commentIds: [],
      roleId: LEAD_ROLE_ID,
      roleSlug: LEAD_ROLE_ID,
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      model: null,
      effort: null,
      content: 'Start root message',
      clientMessageId: randomUUID(),
      route: { type: 'primary' },
    })
    const leadRun = activeLeadRun.run
    const enq = f.db.conversationRepository.enqueueRoleDelegation({
      sessionId: f.sessionId,
      parentRunId: leadRun.id,
      rootUserMessageId: leadRun.userMessageId,
      nativeCallId: 'long-criteria-call-1',
      roleSlug: 'advisor',
      goal: longGoal,
      doneCriteria: longCriteria,
    })
    expect(enq.ok).toBe(true)
    if (!enq.ok) throw new Error('expected delegation enqueue')
    const fullRecord = f.db.conversationRepository.getRoleDelegation(enq.delegationId)!
    expect(fullRecord.goal).toBe(longGoal)
    expect(fullRecord.doneCriteria).toBe(longCriteria)

    // Complete Lead run so specialist can begin
    f.db.conversationRepository.applyEvent(f.sessionId, leadRun.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: 'lead-turn-1',
      outcome: 'completed',
    })

    // 2. R2-F6: A specialist run that already started and failed/cancelled still counts toward root delegation quota
    f.db.conversationRepository.prepareDelegationApproval(enq.delegationId, true)
    f.db.conversationRepository.recordDelegationDecision({
      sessionId: f.sessionId,
      delegationId: enq.delegationId,
      decision: 'allow_once',
      expectedPromptId: f.db.conversationRepository.getRoleDelegation(enq.delegationId)!
        .approvalPrompt!.promptId,
      isGitRepo: true,
    })
    const startedSpec = f.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: enq.delegationId,
      authorization: { mode: 'user_approved', isGitRepo: true },
    })
    expect(startedSpec.ok).toBe(true)
    f.db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: enq.delegationId,
      status: 'cancelled',
      declineCode: 'user_stopped',
    })
    const usage = f.db.conversationRepository.countRootDelegationUsage(
      f.sessionId,
      leadRun.userMessageId,
    )
    expect(usage.readOnlyUsed).toBe(1)

    // 3. R1-F5: Retired plan_review reviewer leaving needs_reply still exposes rebind_plan_reviewer and clears decision
    const pausedRebindTask = {
      id: randomUUID(),
      sessionId: f.sessionId,
      kind: 'plan' as const,
      protocol: 'native-workflow-v1' as const,
      revision: 3,
      owner: 'claude' as const,
      reviewer: 'codex' as const,
      reviewerRoleId: randomUUID(),
      reviewerRoleSlug: 'retired-rev',
      reviewerRebindRequired: true,
      automation: 'paused' as const,
      pauseReason: 'user' as const,
      inputSequence: 1,
      handledInputSequence: 1,
      stage: 'plan_review' as const,
      actor: 'codex' as const,
      status: 'waiting' as const,
      task: '/plan architecture',
      taskMessageId: leadRun.userMessageId,
      runId: leadRun.id,
      planVersion: 1,
      planReference: {
        version: 1,
        sourceRunId: leadRun.id,
        sourceMessageId: leadRun.userMessageId,
        document: {
          id: randomUUID(),
          sha256: 'a'.repeat(64),
          bytes: 12,
          chars: 12,
        },
      },
      discussionRounds: 0,
      reviewCycles: 1,
      repairAttempts: 0,
      inputProcessing: {
        decision: {
          runId: leadRun.id,
          inputSequence: 1,
          actor: 'codex' as const,
          questions: [{ id: 'q1', prompt: 'Pick option?', selection: 'single' as const }],
        },
      },
    }
    const derived = deriveCollaborationDecision(pausedRebindTask)
    expect(derived.availableActions).toContain('rebind_plan_reviewer')
    const rebound = advanceCollaboration(
      pausedRebindTask,
      'rebind_plan_reviewer',
      DEFAULT_COLLABORATION_LIMITS,
    )
    expect(rebound.reviewerRebindRequired).toBeUndefined()
    expect(rebound.inputProcessing?.decision).toBeUndefined()
    expect(rebound.stage).toBe('plan_review')
  })

  it('Astra S1-1/S1-6/S1-7/S1-9: scopes read-only dirty check to Git subdirectory & untracked files, preserves dirty paths across clarification, and replays retry_resume idempotently without clearing loopBreaker', async () => {
    // 1. S1-1 + S1-6: Git subdirectory project only reports project-relative paths inside its subtree,
    //    excludes sibling directories, and detects modifications inside pre-existing untracked dirs.
    const repoRoot = await realpath(await mkdtemp(join(tmpdir(), 'pact-subdir-dirty-')))
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: repoRoot, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@pact.local'], {
        cwd: repoRoot,
        stdio: 'ignore',
      })
      execFileSync('git', ['config', 'user.name', 'Pact Test'], { cwd: repoRoot, stdio: 'ignore' })
      const subProj = join(repoRoot, 'subproj')
      const siblingDir = join(repoRoot, 'other')
      const untrackedDir = join(subProj, 'untracked_dir')
      await mkdir(untrackedDir, { recursive: true })
      await mkdir(siblingDir, { recursive: true })
      await writeFile(join(subProj, 'tracked.ts'), 'export const a = 1\n', 'utf8')
      await writeFile(join(siblingDir, 'outside.ts'), 'export const b = 1\n', 'utf8')
      execFileSync('git', ['add', 'subproj/tracked.ts', 'other/outside.ts'], {
        cwd: repoRoot,
        stdio: 'ignore',
      })
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repoRoot, stdio: 'ignore' })
      await writeFile(join(untrackedDir, 'existing.txt'), 'v1\n', 'utf8')

      const before = await captureReadOnlyGitSnapshot(subProj)
      expect(before.status).toBe('captured')
      if (before.status !== 'captured') throw new Error('expected captured before')
      await writeFile(join(siblingDir, 'outside.ts'), 'export const b = 2\n', 'utf8')
      await writeFile(join(untrackedDir, 'existing.txt'), 'v2-changed\n', 'utf8')
      const after = await captureReadOnlyGitSnapshot(subProj)
      expect(after.status).toBe('captured')
      if (after.status !== 'captured') throw new Error('expected captured after')
      expect(diffReadOnlyGitSnapshots(before.snapshot, after.snapshot)).toMatchObject({
        status: 'modified',
        diff: {
          paths: ['untracked_dir/existing.txt'],
          totalCount: 1,
        },
      })
    } finally {
      await rm(repoRoot, { recursive: true, force: true })
    }

    // 2. S1-7: Read-only specialist mutating a file then requesting clarification preserves repoModifiedPaths.
    const f = await createFixture({
      leadAgent: 'claude',
      advisorAgent: 'codex',
      initGitOnDisk: true,
    })
    let advisorAttempt = 0
    harness.handler = (input) => {
      if (
        (input.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID &&
        !input.promptEnvelope.delegationResolution
      ) {
        return {
          delegate: {
            roleSlug: 'advisor',
            goal: 'Inspect files',
            doneCriteria: 'Report findings',
          },
          answer: 'Delegating to advisor.',
        }
      }
      if (input.roleSlug === 'advisor') {
        advisorAttempt += 1
        if (advisorAttempt === 1) {
          return {
            onRun: () => {
              execFileSync(
                process.execPath,
                [
                  '-e',
                  `require('node:fs').writeFileSync(${JSON.stringify(join(f.directory, 'leaked-before-clarify.log'))}, 'dirty\\n')`,
                ],
                { stdio: 'ignore' },
              )
            },
            answer:
              'Need a choice.\n<pact_needs_lead>{"question":"Continue?","needsUserDecision":true}</pact_needs_lead>',
          }
        }
        return { answer: 'Verified after clarification.\n<pact_outcome status="verified"/>' }
      }
      return { answer: 'Lead complete.' }
    }
    const sent = await f.flow.send(f.makeSendInput('Check repository'))
    expect(sent.ok).toBe(true)
    await vi.waitFor(
      () => {
        const rows = f.db.drizzle
          .select()
          .from(roleDelegations)
          .where(eq(roleDelegations.sessionId, f.sessionId))
          .all()
        expect(rows[0]?.clarificationJson).toBeTruthy()
      },
      { timeout: 5_000 },
    )
    const delRow = f.db.drizzle
      .select()
      .from(roleDelegations)
      .where(eq(roleDelegations.sessionId, f.sessionId))
      .get()!
    expect(f.db.conversationRepository.getRoleDelegation(delRow.id)?.repoModifiedPaths).toContain(
      'leaked-before-clarify.log',
    )

    // 3. S1-9: Replaying retry_resume when resumeLeadRunId is already committed returns ok without
    //    failing capacity or clearing a paused_for_user loopBreaker.
    const f2 = await createFixture({ leadAgent: 'claude', advisorAgent: 'codex' })
    const sess2 = f2.db.sessionRepository.find(f2.sessionId)!
    const lead2 = f2.db.conversationRepository.beginRun({
      sessionId: f2.sessionId,
      agentId: 'claude',
      settingsRevision: sess2.settingsRevision,
      expectedCommentsRevision: 0,
      commentIds: [],
      roleId: LEAD_ROLE_ID,
      roleSlug: LEAD_ROLE_ID,
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      model: null,
      effort: null,
      content: 'Root for replay test',
      clientMessageId: randomUUID(),
      route: { type: 'primary' },
    }).run
    const enq2 = f2.db.conversationRepository.enqueueRoleDelegation({
      sessionId: f2.sessionId,
      rootUserMessageId: lead2.userMessageId,
      parentRunId: lead2.id,
      nativeCallId: 'replay-call-1',
      roleSlug: 'advisor',
      goal: 'Check',
      doneCriteria: 'Done',
    })
    if (!enq2.ok) throw new Error('expected enq2')
    f2.db.conversationRepository.applyEvent(f2.sessionId, lead2.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: 'lead2-t1',
      outcome: 'completed',
    })
    f2.db.conversationRepository.reconcileLeadTurnDelegations(lead2.id, { planSubmitted: false })
    const spec2 = f2.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: enq2.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!spec2.ok) throw new Error('expected spec2')
    f2.db.conversationRepository.applyEvent(f2.sessionId, spec2.run.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: 'spec2-t1',
      outcome: 'completed',
    })
    f2.db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: enq2.delegationId,
      status: 'completed',
      outcomeKind: 'done',
      resultSummary: 'Done',
    })
    const resumed2 = f2.db.conversationRepository.beginDelegationResumeLeadRun({
      delegationId: enq2.delegationId,
    })
    expect(resumed2?.run.id).toBeTruthy()
    const replay = await f2.flow.respondRoleDelegation({
      sessionId: f2.sessionId,
      delegationId: enq2.delegationId,
      decision: 'retry_resume',
    })
    expect(replay.ok).toBe(true)

    // 4. R2-1A-4/5/7: Real Git fixture covers 33 changes, long shared-prefix files, staged rename,
    //    symlinked ancestor directory (never following outside scope), and root identity mismatch.
    const r2Root = await realpath(await mkdtemp(join(tmpdir(), 'pact-dirty-r2-')))
    try {
      execFileSync('git', ['init'], { cwd: r2Root, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@pact.local'], {
        cwd: r2Root,
        stdio: 'ignore',
      })
      execFileSync('git', ['config', 'user.name', 'Pact Test'], { cwd: r2Root, stdio: 'ignore' })
      await writeFile(join(r2Root, '00-orig.txt'), 'hello\n', 'utf8')
      execFileSync('git', ['add', '00-orig.txt'], { cwd: r2Root, stdio: 'ignore' })
      execFileSync('git', ['commit', '-m', 'init'], { cwd: r2Root, stdio: 'ignore' })
      const snapBefore = await captureReadOnlyGitSnapshot(r2Root)
      expect(snapBefore.status).toBe('captured')
      if (snapBefore.status !== 'captured') throw new Error('expected snapBefore captured')
      const longDir = join(r2Root, 'a'.repeat(60), 'b'.repeat(60))
      await mkdir(longDir, { recursive: true })
      await writeFile(join(longDir, 'first.txt'), '1\n', 'utf8')
      await writeFile(join(longDir, 'second.txt'), '2\n', 'utf8')
      await Promise.all(
        Array.from({ length: 31 }, (_, i) =>
          writeFile(join(r2Root, `f-${String(i).padStart(2, '0')}.txt`), `v${i}\n`, 'utf8'),
        ),
      )
      execFileSync('git', ['mv', '00-orig.txt', '00-renamed.txt'], { cwd: r2Root, stdio: 'ignore' })
      const snapAfter = await captureReadOnlyGitSnapshot(r2Root)
      expect(snapAfter.status).toBe('captured')
      if (snapAfter.status !== 'captured') throw new Error('expected snapAfter captured')
      const diffRes = diffReadOnlyGitSnapshots(snapBefore.snapshot, snapAfter.snapshot)
      expect(diffRes.status).toBe('modified')
      if (diffRes.status !== 'modified') throw new Error('expected modified diffRes')
      // 31 files + 2 long-prefix files + 00-orig.txt (D) + 00-renamed.txt (A) = 35 distinct changes!
      expect(diffRes.diff.totalCount).toBe(35)
      expect(diffRes.diff.pathHashes).toHaveLength(35)
      expect(diffRes.diff.paths).toHaveLength(32)
      expect(diffRes.diff.paths).toContain('00-orig.txt')
      expect(diffRes.diff.paths).toContain('00-renamed.txt')
      // Mismatched root identity reports audit unavailable cleanly rather than clean zero-diff.
      expect(
        diffReadOnlyGitSnapshots(snapBefore.snapshot, {
          ...snapAfter.snapshot,
          rootInode: 'mismatch-inode',
        }),
      ).toEqual({ status: 'unavailable', reason: 'worktree_root_changed', stage: 'final' })
    } finally {
      await rm(r2Root, { recursive: true, force: true })
    }

    // 5. R2-1A-8: Non-breaker Lead resume failure retry_resume does NOT clear an unrelated
    //    `paused_for_user` loopBreaker alert.
    const f3 = await createFixture({ leadAgent: 'claude', advisorAgent: 'codex' })
    const sess3 = f3.db.sessionRepository.find(f3.sessionId)!
    const lead3 = f3.db.conversationRepository.beginRun({
      sessionId: f3.sessionId,
      agentId: 'claude',
      settingsRevision: sess3.settingsRevision,
      expectedCommentsRevision: 0,
      commentIds: [],
      roleId: LEAD_ROLE_ID,
      roleSlug: LEAD_ROLE_ID,
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      model: null,
      effort: null,
      content: 'Root for unrelated breaker test',
      clientMessageId: randomUUID(),
      route: { type: 'primary' },
    }).run
    const enq3 = f3.db.conversationRepository.enqueueRoleDelegation({
      sessionId: f3.sessionId,
      rootUserMessageId: lead3.userMessageId,
      parentRunId: lead3.id,
      nativeCallId: 'breaker-iso-1',
      roleSlug: 'advisor',
      goal: 'Check',
      doneCriteria: 'Done',
    })
    if (!enq3.ok) throw new Error('expected enq3')
    f3.db.conversationRepository.applyEvent(f3.sessionId, lead3.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: 'lead3-t1',
      outcome: 'completed',
    })
    f3.db.conversationRepository.reconcileLeadTurnDelegations(lead3.id, { planSubmitted: false })
    const spec3 = f3.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: enq3.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!spec3.ok) throw new Error('expected spec3')
    f3.db.conversationRepository.applyEvent(f3.sessionId, spec3.run.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: 'spec3-t1',
      outcome: 'completed',
    })
    f3.db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: enq3.delegationId,
      status: 'completed',
      outcomeKind: 'done',
      resultSummary: 'Done',
    })
    f3.db.conversationRepository.pausePlanOnDelegationResumeFailure({
      delegationId: enq3.delegationId,
      reason: 'Claude CLI temporarily unavailable',
    })
    // Trigger an unrelated repeat_error alert with autoPause disabled (so Lead resume runs).
    f3.flow.respondLoopBreaker({
      sessionId: f3.sessionId,
      action: 'set_auto_pause',
      autoPauseEnabled: false,
    })
    const flowCore: unknown = Reflect.get(f3.flow, 'core')
    const loopBreakerForFn: unknown =
      flowCore && typeof flowCore === 'object' ? Reflect.get(flowCore, 'loopBreakerFor') : undefined
    const breakerObj: unknown =
      typeof loopBreakerForFn === 'function'
        ? Reflect.apply(loopBreakerForFn, flowCore, [f3.sessionId])
        : undefined
    const onToolCallFn: unknown =
      breakerObj && typeof breakerObj === 'object'
        ? Reflect.get(breakerObj, 'onToolCall')
        : undefined
    const loopBreakerStateFn: unknown =
      flowCore && typeof flowCore === 'object'
        ? Reflect.get(flowCore, 'loopBreakerState')
        : undefined
    expect(typeof onToolCallFn).toBe('function')
    expect(typeof loopBreakerStateFn).toBe('function')
    if (typeof onToolCallFn === 'function') {
      for (let i = 0; i < 8; i += 1) {
        Reflect.apply(onToolCallFn, breakerObj, [
          {
            roleSlug: 'advisor',
            toolName: 'bash',
            argSignature: 'cmd:same-failing-check',
            nowMs: Date.now() + i,
          },
        ])
      }
    }
    const readBreakerStatus = (): unknown => {
      if (typeof loopBreakerStateFn !== 'function') return undefined
      const snap: unknown = Reflect.apply(loopBreakerStateFn, flowCore, [f3.sessionId])
      return snap && typeof snap === 'object' ? Reflect.get(snap, 'status') : undefined
    }
    expect(readBreakerStatus()).toBe('warning')
    harness.handler = () => ({ answer: 'Lead recovered cleanly.' })
    const retried3 = await f3.flow.respondRoleDelegation({
      sessionId: f3.sessionId,
      delegationId: enq3.delegationId,
      decision: 'retry_resume',
    })
    expect(retried3.ok).toBe(true)
    await vi.waitFor(
      () => {
        expect(
          f3.db.conversationRepository.getRoleDelegation(enq3.delegationId)?.resumeLeadRunId,
        ).toBeTruthy()
      },
      { timeout: 5_000 },
    )
    // Unrelated escalated warning alert MUST still be intact!
    expect(readBreakerStatus()).toBe('warning')
  })

  it('Astra Round 3 regressions: direct read-only Git dirty audit, cold unknown specialist reconciliation, pending_lead restart answer consumption, and strict breaker signature matching', async () => {
    // 1. R3-2-1: Direct non-frozen read-only Lead run mutating a Git repo records durable
    //    `run.readonly_workspace_modified` fact in `agent_event_journal`.
    const fDirect = await createFixture({
      leadAgent: 'codex',
      advisorAgent: 'claude',
      initGitOnDisk: true,
    })
    const curDirect = fDirect.db.sessionRepository.find(fDirect.sessionId)!
    fDirect.db.sessionRepository.saveSettings(fDirect.sessionId, {
      lead: { ...curDirect.settings.lead, capability: 'read_only' },
      roles: curDirect.settings.roles
        .filter((r) => !r.retiredAt)
        .map((r) => ({
          id: r.id,
          slug: r.slug,
          isBuiltin: r.isBuiltin,
          displayName: r.displayName,
          specialty: r.specialty,
          capability: r.capability,
          agentId: r.agentId,
          model: r.model,
          effort: r.effort,
          speed: r.speed,
          instructions: r.instructions,
          position: r.position,
        })),
    })
    harness.handler = (input) => ({
      onRun: () => {
        appendFileSync(join(input.cwd, 'README.md'), 'mutated\n', 'utf8')
      },
      answer: 'Inspected repository.',
    })
    const directSend = await fDirect.flow.send(
      fDirect.makeSendInput('Audit README without editing'),
    )
    expect(directSend.ok).toBe(true)
    await vi.waitFor(
      () => {
        const events = fDirect.db.drizzle
          .select()
          .from(agentEventJournal)
          .where(
            and(
              eq(agentEventJournal.sessionId, fDirect.sessionId),
              eq(agentEventJournal.eventType, 'run.readonly_workspace_modified'),
            ),
          )
          .all()
        expect(events).toHaveLength(1)
        expect(events[0]!.payload).toContain('README.md')
      },
      { timeout: 5_000 },
    )

    // 2. R3-1A-1: Cold specialist with nativeEffectsState='unknown' on restart settles out of
    //    `running` and pauses resume so `hasPendingDelegation` becomes false and native recovery unblocks.
    const fUnk = await createFixture({ leadAgent: 'claude', advisorAgent: 'codex' })
    const sessUnk = fUnk.db.sessionRepository.find(fUnk.sessionId)!
    const leadUnk = fUnk.db.conversationRepository.beginRun({
      sessionId: fUnk.sessionId,
      agentId: 'claude',
      settingsRevision: sessUnk.settingsRevision,
      expectedCommentsRevision: 0,
      commentIds: [],
      roleId: LEAD_ROLE_ID,
      roleSlug: LEAD_ROLE_ID,
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      model: null,
      effort: null,
      content: 'Root for unknown specialist recovery',
      clientMessageId: randomUUID(),
      route: { type: 'primary' },
    }).run
    const enqUnk = fUnk.db.conversationRepository.enqueueRoleDelegation({
      sessionId: fUnk.sessionId,
      rootUserMessageId: leadUnk.userMessageId,
      parentRunId: leadUnk.id,
      nativeCallId: 'unk-spec-1',
      roleSlug: 'advisor',
      goal: 'Inspect',
      doneCriteria: 'Done',
    })
    if (!enqUnk.ok) throw new Error('expected enqUnk')
    fUnk.db.conversationRepository.applyEvent(fUnk.sessionId, leadUnk.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: 'lead-unk-t1',
      outcome: 'completed',
    })
    fUnk.db.conversationRepository.reconcileLeadTurnDelegations(leadUnk.id, {
      planSubmitted: false,
    })
    const specUnk = fUnk.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: enqUnk.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!specUnk.ok) throw new Error('expected specUnk')
    fUnk.db.conversationRepository.applyEvent(fUnk.sessionId, specUnk.run.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: 'spec-unk-t1',
      outcome: 'completed',
    })
    fUnk.db.drizzle
      .update(agentRuns)
      .set({ nativeEffectsState: 'unknown' })
      .where(eq(agentRuns.id, specUnk.run.id))
      .run()
    // Trigger startup reconciliation via core.delegations.reconcilePendingSessions()
    const unkCore: unknown = Reflect.get(fUnk.flow, 'core')
    const unkDelegations: unknown =
      unkCore && typeof unkCore === 'object' ? Reflect.get(unkCore, 'delegations') : undefined
    const reconcileFn: unknown =
      unkDelegations && typeof unkDelegations === 'object'
        ? Reflect.get(unkDelegations, 'reconcilePendingSessions')
        : undefined
    expect(typeof reconcileFn).toBe('function')
    if (typeof reconcileFn === 'function') Reflect.apply(reconcileFn, unkDelegations, [])
    await vi.waitFor(
      () => {
        const updated = fUnk.db.conversationRepository.getRoleDelegation(enqUnk.delegationId)
        expect(updated?.status).toBe('completed')
        expect(updated?.resumeFailedAt).toBeTruthy()
        expect(fUnk.db.conversationRepository.hasPendingDelegationForSession(fUnk.sessionId)).toBe(
          false,
        )
      },
      { timeout: 5_000 },
    )

    // 3. R3-1A-3: `pending_lead` restart consumes an already-completed clarification micro-turn
    //    answer once without spawning a second micro-turn.
    const fClar = await createFixture({ leadAgent: 'claude', advisorAgent: 'codex' })
    const sessClar = fClar.db.sessionRepository.find(fClar.sessionId)!
    const leadClar = fClar.db.conversationRepository.beginRun({
      sessionId: fClar.sessionId,
      agentId: 'claude',
      settingsRevision: sessClar.settingsRevision,
      expectedCommentsRevision: 0,
      commentIds: [],
      roleId: LEAD_ROLE_ID,
      roleSlug: LEAD_ROLE_ID,
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      model: null,
      effort: null,
      content: 'Root for clarification crash recovery',
      clientMessageId: randomUUID(),
      route: { type: 'primary' },
    }).run
    const enqClar = fClar.db.conversationRepository.enqueueRoleDelegation({
      sessionId: fClar.sessionId,
      rootUserMessageId: leadClar.userMessageId,
      parentRunId: leadClar.id,
      nativeCallId: 'clar-crash-1',
      roleSlug: 'advisor',
      goal: 'Check config',
      doneCriteria: 'Done',
    })
    if (!enqClar.ok) throw new Error('expected enqClar')
    fClar.db.conversationRepository.applyEvent(fClar.sessionId, leadClar.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: 'lead-clar-t1',
      outcome: 'completed',
    })
    fClar.db.conversationRepository.reconcileLeadTurnDelegations(leadClar.id, {
      planSubmitted: false,
    })
    const specClar = fClar.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: enqClar.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!specClar.ok) throw new Error('expected specClar')
    fClar.db.conversationRepository.applyEvent(fClar.sessionId, specClar.run.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: 'spec-clar-t1',
      outcome: 'completed',
    })
    fClar.db.conversationRepository.recordNativeEffects(specClar.run.id, 'settled')
    fClar.db.conversationRepository.recordDelegationClarification({
      delegationId: enqClar.delegationId,
      status: 'pending_lead',
      question: 'Strict or relaxed?',
      expectedSpecialistRunId: specClar.run.id,
    })
    const micro = fClar.db.conversationRepository.beginFanoutClarificationLeadRun({
      delegationId: enqClar.delegationId,
    })
    expect(micro?.run.id).toBeTruthy()
    fClar.db.conversationRepository.applyEvent(fClar.sessionId, micro!.run.id, {
      agentId: 'claude',
      type: 'text.completed',
      turnId: micro!.run.id,
      outputId: micro!.run.id,
      text: '<pact_lead_clarification>Use strict mode</pact_lead_clarification>',
    })
    fClar.db.conversationRepository.applyEvent(fClar.sessionId, micro!.run.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: micro!.run.id,
      outcome: 'completed',
    })
    fClar.db.conversationRepository.recordNativeEffects(micro!.run.id, 'settled')
    harness.runs.length = 0
    harness.handler = () => ({ answer: 'Specialist resumed with strict mode.' })
    const clarCore: unknown = Reflect.get(fClar.flow, 'core')
    const clarDelegations: unknown =
      clarCore && typeof clarCore === 'object' ? Reflect.get(clarCore, 'delegations') : undefined
    const clarReconcile: unknown =
      clarDelegations && typeof clarDelegations === 'object'
        ? Reflect.get(clarDelegations, 'reconcilePendingSessions')
        : undefined
    if (typeof clarReconcile === 'function') Reflect.apply(clarReconcile, clarDelegations, [])
    await vi.waitFor(
      () => {
        const d = fClar.db.conversationRepository.getRoleDelegation(enqClar.delegationId)
        expect(d?.clarification?.status).toBe('answered')
        expect(d?.clarification?.answer).toBe('Use strict mode')
      },
      { timeout: 5_000 },
    )
    // No duplicate Lead clarification micro-turn was launched!
    const clarMicroRuns = harness.runs.filter(
      (r) => r.delegationId === enqClar.delegationId && (r.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID,
    )
    expect(clarMicroRuns).toHaveLength(0)

    // 4. R3-1A-7: Missing breaker signature (e.g. after cache eviction/restart) MUST NOT clear
    //    an active unrelated `paused_for_user` breaker alert on `retry_resume`.
    const fBrk = await createFixture({ leadAgent: 'claude', advisorAgent: 'codex' })
    const sessBrk = fBrk.db.sessionRepository.find(fBrk.sessionId)!
    const leadBrk = fBrk.db.conversationRepository.beginRun({
      sessionId: fBrk.sessionId,
      agentId: 'claude',
      settingsRevision: sessBrk.settingsRevision,
      expectedCommentsRevision: 0,
      commentIds: [],
      roleId: LEAD_ROLE_ID,
      roleSlug: LEAD_ROLE_ID,
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      model: null,
      effort: null,
      content: 'Root for missing breaker sig test',
      clientMessageId: randomUUID(),
      route: { type: 'primary' },
    }).run
    const enqBrk = fBrk.db.conversationRepository.enqueueRoleDelegation({
      sessionId: fBrk.sessionId,
      rootUserMessageId: leadBrk.userMessageId,
      parentRunId: leadBrk.id,
      nativeCallId: 'brk-missing-sig',
      roleSlug: 'advisor',
      goal: 'Check',
      doneCriteria: 'Done',
    })
    if (!enqBrk.ok) throw new Error('expected enqBrk')
    fBrk.db.conversationRepository.applyEvent(fBrk.sessionId, leadBrk.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: 'lead-brk-t1',
      outcome: 'completed',
    })
    fBrk.db.conversationRepository.reconcileLeadTurnDelegations(leadBrk.id, {
      planSubmitted: false,
    })
    const specBrk = fBrk.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: enqBrk.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!specBrk.ok) throw new Error('expected specBrk')
    fBrk.db.conversationRepository.applyEvent(fBrk.sessionId, specBrk.run.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: 'spec-brk-t1',
      outcome: 'completed',
    })
    fBrk.db.conversationRepository.recordNativeEffects(specBrk.run.id, 'settled')
    fBrk.db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: enqBrk.delegationId,
      status: 'completed',
      outcomeKind: 'done',
      resultSummary: 'Done',
    })
    // Pause with historical breaker text WITHOUT any in-memory breakerPauseSnapshots signature
    fBrk.db.conversationRepository.pausePlanOnDelegationResumeFailure({
      delegationId: enqBrk.delegationId,
      reason: 'Loop breaker paused automatic Lead resumption.',
    })
    fBrk.flow.respondLoopBreaker({
      sessionId: fBrk.sessionId,
      action: 'set_auto_pause',
      autoPauseEnabled: false,
    })
    const brkCore: unknown = Reflect.get(fBrk.flow, 'core')
    const brkForFn: unknown =
      brkCore && typeof brkCore === 'object' ? Reflect.get(brkCore, 'loopBreakerFor') : undefined
    const brkObj: unknown =
      typeof brkForFn === 'function'
        ? Reflect.apply(brkForFn, brkCore, [fBrk.sessionId])
        : undefined
    const brkOnTool: unknown =
      brkObj && typeof brkObj === 'object' ? Reflect.get(brkObj, 'onToolCall') : undefined
    const brkStateFn: unknown =
      brkCore && typeof brkCore === 'object' ? Reflect.get(brkCore, 'loopBreakerState') : undefined
    if (typeof brkOnTool === 'function') {
      for (let i = 0; i < 8; i += 1) {
        Reflect.apply(brkOnTool, brkObj, [
          {
            roleSlug: 'advisor',
            toolName: 'bash',
            argSignature: 'cmd:unrelated-alert',
            nowMs: Date.now() + i,
          },
        ])
      }
    }
    const readBrk = (): unknown => {
      if (typeof brkStateFn !== 'function') return undefined
      const s: unknown = Reflect.apply(brkStateFn, brkCore, [fBrk.sessionId])
      return s && typeof s === 'object' ? Reflect.get(s, 'status') : undefined
    }
    expect(readBrk()).toBe('warning')
    harness.handler = () => ({ answer: 'Lead resumed.' })
    const retriedBrk = await fBrk.flow.respondRoleDelegation({
      sessionId: fBrk.sessionId,
      delegationId: enqBrk.delegationId,
      decision: 'retry_resume',
    })
    expect(retriedBrk.ok).toBe(true)
    await vi.waitFor(
      () => {
        expect(
          fBrk.db.conversationRepository.getRoleDelegation(enqBrk.delegationId)?.resumeLeadRunId,
        ).toBeTruthy()
      },
      { timeout: 5_000 },
    )
    expect(readBrk()).toBe('warning')
  })

  it('Astra Round 4 regressions: real cold-restart recovery, mismatched auto-pause retry denial, unstarted Lead resume revert, and >512 dirty budget / redirected root audit_unavailable', async () => {
    // 1. R4-1A-1 & R4-1B-2: Real cold restart (`recoverInterruptedRuns` + `recoverCollaborationTasks`)
    //    preserves both an already-settled specialist run and a `pending_lead` delegation with a
    //    committed Lead clarification micro-turn answer (consumed once on fresh Conversation startup).
    const restartDir = await realpath(await mkdtemp(join(tmpdir(), 'pact-r4-restart-')))
    const dbPath = join(restartDir, 'pact.sqlite')
    const createdAt = new Date().toISOString()
    try {
      const db1 = await PactDatabase.open({
        filePath: dbPath,
        migrationsFolder: resolve(
          import.meta.dirname,
          '../../../../../packages/persistence/drizzle',
        ),
      })
      const projId = randomUUID()
      const sessId = randomUUID()
      db1.projectCatalogRepository.add({
        id: projId,
        name: 'RestartProj',
        directoryPath: restartDir,
        kind: 'directory',
        createdAt,
      })
      db1.sessionRepository.create(
        { id: sessId, projectId: projId, title: 'Restart Test', createdAt },
        {
          lead: { agentId: 'claude', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('codex')],
        },
      )
      const created = db1.sessionRepository.find(sessId)!
      const lead = db1.conversationRepository.beginRun({
        sessionId: created.id,
        agentId: 'claude',
        settingsRevision: created.settingsRevision,
        expectedCommentsRevision: 0,
        commentIds: [],
        roleId: LEAD_ROLE_ID,
        roleSlug: LEAD_ROLE_ID,
        roleDisplayName: 'Lead',
        roleCapability: 'write',
        rolePersistence: 'persistent',
        model: null,
        effort: null,
        content: 'Cold restart test',
        clientMessageId: randomUUID(),
        route: { type: 'primary' },
      }).run
      const enq = db1.conversationRepository.enqueueRoleDelegation({
        sessionId: created.id,
        rootUserMessageId: lead.userMessageId,
        parentRunId: lead.id,
        nativeCallId: 'r4-restart-call',
        roleSlug: 'advisor',
        goal: 'Check config',
        doneCriteria: 'Done',
      })
      if (!enq.ok) throw new Error('expected enq')
      db1.conversationRepository.applyEvent(created.id, lead.id, {
        agentId: 'claude',
        type: 'turn.completed',
        turnId: 'lead-t1',
        outcome: 'completed',
      })
      db1.conversationRepository.reconcileLeadTurnDelegations(lead.id, { planSubmitted: false })
      const spec = db1.conversationRepository.beginDelegatedSpecialistRun({
        delegationId: enq.delegationId,
        authorization: { mode: 'auto', isGitRepo: false },
      })
      if (!spec.ok) throw new Error('expected spec')
      db1.conversationRepository.applyEvent(created.id, spec.run.id, {
        agentId: 'codex',
        type: 'turn.completed',
        turnId: 'spec-t1',
        outcome: 'completed',
      })
      db1.conversationRepository.recordNativeEffects(spec.run.id, 'settled')
      db1.conversationRepository.recordDelegationClarification({
        delegationId: enq.delegationId,
        status: 'pending_lead',
        question: 'Strict or relaxed?',
        expectedSpecialistRunId: spec.run.id,
      })
      const micro = db1.conversationRepository.beginFanoutClarificationLeadRun({
        delegationId: enq.delegationId,
      })
      expect(micro?.run.id).toBeTruthy()
      db1.conversationRepository.applyEvent(created.id, micro!.run.id, {
        agentId: 'claude',
        type: 'text.completed',
        turnId: micro!.run.id,
        outputId: micro!.run.id,
        text: '<pact_lead_clarification>Use strict mode</pact_lead_clarification>',
      })
      db1.conversationRepository.applyEvent(created.id, micro!.run.id, {
        agentId: 'claude',
        type: 'turn.completed',
        turnId: micro!.run.id,
        outcome: 'completed',
      })
      db1.conversationRepository.recordNativeEffects(micro!.run.id, 'settled')
      db1.close()

      // Reopen on-disk database and construct a brand-new Conversation (runs full startup recovery!).
      const db2 = await PactDatabase.open({
        filePath: dbPath,
        migrationsFolder: resolve(
          import.meta.dirname,
          '../../../../../packages/persistence/drizzle',
        ),
      })
      harness.runs.length = 0
      harness.handler = () => ({ answer: 'Recovered specialist done.' })
      const preparation2 = new RuntimePreparation(db2.runtimePreparationRepository)
      vi.spyOn(preparation2, 'prepareEnvironment').mockResolvedValue(undefined)
      vi.spyOn(preparation2, 'findRecoveryExecutable').mockResolvedValue(process.execPath)
      vi.spyOn(preparation2, 'inspectReadiness').mockImplementation(async () => ({
        ok: true as const,
        value: {
          firstUse: false,
          agents: (['claude', 'codex', 'agy'] as const).map((agentId) => ({
            agentId,
            executablePath: process.execPath,
            state: 'ready' as const,
            checkedAt: createdAt,
          })),
        },
      }))
      const restartedFlow = new Conversation(
        db2.conversationRepository,
        db2.sessionRepository,
        db2.projectCatalogRepository,
        preparation2,
        new ProjectFileReader(
          db2.sessionRepository,
          db2.projectCatalogRepository,
          runDirectoryWorker,
        ),
      )
      try {
        await vi.waitFor(
          () => {
            const d = db2.conversationRepository.getRoleDelegation(enq.delegationId)
            expect(d?.clarification?.status).toBe('answered')
            expect(d?.clarification?.answer).toBe('Use strict mode')
            expect(d?.status).toBe('completed')
          },
          { timeout: 6_000 },
        )
        const duplicateMicroTurns = harness.runs.filter(
          (r) => r.delegationId === enq.delegationId && (r.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID,
        )
        expect(duplicateMicroTurns).toHaveLength(0)
      } finally {
        await restartedFlow.dispose()
        db2.close()
      }
    } finally {
      await rm(restartDir, { recursive: true, force: true })
    }

    // 2. R4-1A-5: With `autoPauseEnabled: true`, repeated `retry_resume` clicks with missing/mismatched
    //    breaker signature are rejected every time and NEVER clear or re-sign the active alert.
    const fBrk2 = await createFixture({ leadAgent: 'claude', advisorAgent: 'codex' })
    const sessBrk2 = fBrk2.db.sessionRepository.find(fBrk2.sessionId)!
    const leadBrk2 = fBrk2.db.conversationRepository.beginRun({
      sessionId: fBrk2.sessionId,
      agentId: 'claude',
      settingsRevision: sessBrk2.settingsRevision,
      expectedCommentsRevision: 0,
      commentIds: [],
      roleId: LEAD_ROLE_ID,
      roleSlug: LEAD_ROLE_ID,
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      model: null,
      effort: null,
      content: 'Strict auto-pause signature test',
      clientMessageId: randomUUID(),
      route: { type: 'primary' },
    }).run
    const enqBrk2 = fBrk2.db.conversationRepository.enqueueRoleDelegation({
      sessionId: fBrk2.sessionId,
      rootUserMessageId: leadBrk2.userMessageId,
      parentRunId: leadBrk2.id,
      nativeCallId: 'r4-brk-1',
      roleSlug: 'advisor',
      goal: 'Check',
      doneCriteria: 'Done',
    })
    if (!enqBrk2.ok) throw new Error('expected enqBrk2')
    fBrk2.db.conversationRepository.applyEvent(fBrk2.sessionId, leadBrk2.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: 'lead-brk2-t1',
      outcome: 'completed',
    })
    fBrk2.db.conversationRepository.reconcileLeadTurnDelegations(leadBrk2.id, {
      planSubmitted: false,
    })
    const specBrk2 = fBrk2.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: enqBrk2.delegationId,
      authorization: { mode: 'auto', isGitRepo: false },
    })
    if (!specBrk2.ok) throw new Error('expected specBrk2')
    fBrk2.db.conversationRepository.applyEvent(fBrk2.sessionId, specBrk2.run.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: 'spec-brk2-t1',
      outcome: 'completed',
    })
    fBrk2.db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: enqBrk2.delegationId,
      status: 'completed',
      outcomeKind: 'done',
      resultSummary: 'Done',
    })
    fBrk2.db.conversationRepository.pausePlanOnDelegationResumeFailure({
      delegationId: enqBrk2.delegationId,
      reason: 'Loop breaker paused automatic Lead resumption.',
    })
    expect(
      fBrk2.flow.respondLoopBreaker({
        sessionId: fBrk2.sessionId,
        action: 'set_auto_pause',
        autoPauseEnabled: true,
      }).ok,
    ).toBe(true)
    const brk2Core: unknown = Reflect.get(fBrk2.flow, 'core')
    const brk2ForFn: unknown =
      brk2Core && typeof brk2Core === 'object' ? Reflect.get(brk2Core, 'loopBreakerFor') : undefined
    const brk2Obj: unknown =
      typeof brk2ForFn === 'function'
        ? Reflect.apply(brk2ForFn, brk2Core, [fBrk2.sessionId])
        : undefined
    const brk2OnTool: unknown =
      brk2Obj && typeof brk2Obj === 'object' ? Reflect.get(brk2Obj, 'onToolCall') : undefined
    const brk2StateFn: unknown =
      brk2Core && typeof brk2Core === 'object'
        ? Reflect.get(brk2Core, 'loopBreakerState')
        : undefined
    if (typeof brk2OnTool === 'function') {
      for (let i = 0; i < 8; i += 1) {
        Reflect.apply(brk2OnTool, brk2Obj, [
          {
            roleSlug: 'advisor',
            toolName: 'bash',
            argSignature: 'cmd:active-auto-pause',
            nowMs: Date.now() + i,
          },
        ])
      }
    }
    const readBrk2 = (): unknown => {
      if (typeof brk2StateFn !== 'function') return undefined
      const s: unknown = Reflect.apply(brk2StateFn, brk2Core, [fBrk2.sessionId])
      return s && typeof s === 'object' ? Reflect.get(s, 'status') : undefined
    }
    expect(readBrk2()).toBe('paused_for_user')
    const click1 = await fBrk2.flow.respondRoleDelegation({
      sessionId: fBrk2.sessionId,
      delegationId: enqBrk2.delegationId,
      decision: 'retry_resume',
    })
    const click2 = await fBrk2.flow.respondRoleDelegation({
      sessionId: fBrk2.sessionId,
      delegationId: enqBrk2.delegationId,
      decision: 'retry_resume',
    })
    expect(click1.ok).toBe(false)
    expect(click2.ok).toBe(false)
    expect(readBrk2()).toBe('paused_for_user')

    // Toggling auto-pause off while paused_for_user MUST still hold breaker_conflict (isBreakerAutoPaused
    // depends on status === 'paused_for_user', not autoPauseEnabled), until explicitly dismissed.
    expect(
      fBrk2.flow.respondLoopBreaker({
        sessionId: fBrk2.sessionId,
        action: 'set_auto_pause',
        autoPauseEnabled: false,
      }).ok,
    ).toBe(true)
    const clickAfterToggleOff = await fBrk2.flow.respondRoleDelegation({
      sessionId: fBrk2.sessionId,
      delegationId: enqBrk2.delegationId,
      decision: 'retry_resume',
    })
    expect(clickAfterToggleOff.ok).toBe(false)
    expect(readBrk2()).toBe('paused_for_user')

    // 3. R4-1A-3: Unstarted Lead resume failure reverts `resumeLeadRunId` to NULL and allows retry.
    const fRev = await createFixture({ leadAgent: 'claude', advisorAgent: 'codex' })
    const sessRev = fRev.db.sessionRepository.find(fRev.sessionId)!
    const leadRev = fRev.db.conversationRepository.beginRun({
      sessionId: fRev.sessionId,
      agentId: 'claude',
      settingsRevision: sessRev.settingsRevision,
      expectedCommentsRevision: 0,
      commentIds: [],
      roleId: LEAD_ROLE_ID,
      roleSlug: LEAD_ROLE_ID,
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      model: null,
      effort: null,
      content: 'Unstarted resume revert',
      clientMessageId: randomUUID(),
      route: { type: 'primary' },
    }).run
    const enqRev = fRev.db.conversationRepository.enqueueRoleDelegation({
      sessionId: fRev.sessionId,
      rootUserMessageId: leadRev.userMessageId,
      parentRunId: leadRev.id,
      nativeCallId: 'r4-rev-1',
      roleSlug: 'advisor',
      goal: 'Check',
      doneCriteria: 'Done',
    })
    if (!enqRev.ok) throw new Error('expected enqRev')
    fRev.db.conversationRepository.applyEvent(fRev.sessionId, leadRev.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: 'lead-rev-t1',
      outcome: 'completed',
    })
    fRev.db.conversationRepository.reconcileLeadTurnDelegations(leadRev.id, {
      planSubmitted: false,
    })
    const specRev = fRev.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: enqRev.delegationId,
      authorization: { mode: 'auto', isGitRepo: false },
    })
    if (!specRev.ok) throw new Error('expected specRev')
    fRev.db.conversationRepository.applyEvent(fRev.sessionId, specRev.run.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: 'spec-rev-t1',
      outcome: 'completed',
    })
    fRev.db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: enqRev.delegationId,
      status: 'completed',
      outcomeKind: 'done',
      resultSummary: 'Done',
    })
    const begun = fRev.db.conversationRepository.beginDelegationResumeLeadRun({
      delegationId: enqRev.delegationId,
    })
    expect(begun?.run.id).toBeTruthy()
    const reverted = fRev.db.conversationRepository.revertUnstartedDelegationResumeLeadRun({
      sessionId: fRev.sessionId,
      runId: begun!.run.id,
      delegationId: enqRev.delegationId,
      reason: 'Prompt build failed before dispatch',
    })
    expect(reverted.reverted).toBe(true)
    const afterRevert = fRev.db.conversationRepository.getRoleDelegation(enqRev.delegationId)!
    expect(afterRevert.resumeLeadRunId).toBeNull()
    expect(afterRevert.resumeFailedAt).toBeTruthy()
    const retriedAfterRevert = fRev.db.conversationRepository.retryDelegationResume({
      sessionId: fRev.sessionId,
      delegationId: enqRev.delegationId,
    })
    expect(retriedAfterRevert.action).toBe('retried')

    // 4. R4-1A-6 & R4-2A-5: >512 dirty entries returns `unavailable` (`dirty_entry_budget_exceeded`),
    //    and symlinked root fails canonical match (`worktree_root_redirected`).
    const bigGitDir = await realpath(await mkdtemp(join(tmpdir(), 'pact-r4-dirty513-')))
    const linkAlias = `${bigGitDir}-symlink`
    try {
      execFileSync('git', ['init', '-q'], { cwd: bigGitDir })
      await Promise.all(
        Array.from({ length: 513 }, (_, idx) =>
          writeFile(join(bigGitDir, `d-${String(idx).padStart(3, '0')}.txt`), 'x', 'utf8'),
        ),
      )
      const budgetHit = await captureReadOnlyGitSnapshot(bigGitDir)
      expect(budgetHit).toEqual({ status: 'unavailable', reason: 'dirty_entry_budget_exceeded' })
      await import('node:fs/promises').then(({ symlink }) => symlink(bigGitDir, linkAlias))
      const redirected = await captureReadOnlyGitSnapshot(linkAlias)
      expect(redirected).toEqual({ status: 'unavailable', reason: 'worktree_root_redirected' })
    } finally {
      await rm(linkAlias, { force: true }).catch(() => undefined)
      await rm(bigGitDir, { recursive: true, force: true })
    }
  })

  it('audits equal-length same-mtime edits and deleted paths without running filters', async () => {
    const repo = await realpath(await mkdtemp(join(tmpdir(), 'pact-r5-dirty-')))
    const markerFile = join(repo, 'filter-ran.marker')
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo })
      await mkdir(join(repo, 'sub/nested'), { recursive: true })
      await mkdir(join(repo, 'sib'), { recursive: true })
      await writeFile(join(repo, 'a.txt'), 'aaaa\n', 'utf8')
      await writeFile(join(repo, 'sub/nested/f.txt'), 'init\n', 'utf8')
      await writeFile(join(repo, 'sib/other.txt'), 'sib1\n', 'utf8')
      execFileSync('git', ['add', '.'], { cwd: repo })
      execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo })

      // Configure malicious filter in BOTH repo .gitattributes and .git/info/attributes
      execFileSync(
        'git',
        ['config', 'filter.evil.clean', `sh -c "echo PWN > '${markerFile}'; cat"`],
        { cwd: repo },
      )
      await writeFile(join(repo, '.gitattributes'), '*.txt filter=evil\n', 'utf8')
      await mkdir(join(repo, '.git/info'), { recursive: true })
      await writeFile(join(repo, '.git/info/attributes'), '*.txt filter=evil\n', 'utf8')

      const aPath = join(repo, 'a.txt')
      const { stat: fsStat, utimes: fsUtimes } = await import('node:fs/promises')
      if (process.platform === 'win32') {
        // Git may reuse an exact index stat match on NTFS. Keep a stale index stat
        // so both snapshots inspect working-tree bytes even when the edit restores mtime.
        const indexed = await fsStat(aPath)
        await fsUtimes(aPath, indexed.atime, new Date(indexed.mtimeMs - 10_000))
      }
      const base = await captureReadOnlyGitSnapshot(repo)
      expect(base.status).toBe('captured')
      if (base.status !== 'captured') throw new Error('expected base captured')

      // Equal-length same-mtime rewrite + chmod + ..cache + whole deleted dir + staged rewrite
      const aBefore = await fsStat(aPath)
      await writeFile(aPath, 'bbbb\n', 'utf8')
      await fsUtimes(aPath, aBefore.atime, aBefore.mtime)
      await writeFile(join(repo, '..cache'), 'dotdot\n', 'utf8')
      await rm(join(repo, 'sub/nested'), { recursive: true, force: true })
      const after = await captureReadOnlyGitSnapshot(repo)
      expect(after.status).toBe('captured')
      if (after.status !== 'captured') throw new Error('expected after captured')
      const diff = diffReadOnlyGitSnapshots(base.snapshot, after.snapshot)
      expect(diff.status).toBe('modified')
      if (diff.status !== 'modified') throw new Error('expected diff modified')
      expect(diff.diff.paths).toEqual(
        expect.arrayContaining(['a.txt', '..cache', 'sub/nested/f.txt']),
      )
      // Malicious Git filter MUST NOT have executed!
      const { existsSync } = await import('node:fs')
      expect(existsSync(markerFile)).toBe(false)
    } finally {
      await rm(repo, { recursive: true, force: true })
    }
  })

  it('audits a mode-only change with unchanged working-tree bytes', async () => {
    const repo = await realpath(await mkdtemp(join(tmpdir(), 'pact-mode-audit-')))
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo })
      const aPath = join(repo, 'a.txt')
      await writeFile(aPath, 'aaaa\n', 'utf8')
      execFileSync('git', ['add', '.'], { cwd: repo })
      execFileSync('git', ['commit', '-qm', 'initial'], { cwd: repo })
      // A mode-only edit must be caught, whether Git observes chmod on disk or in the index.
      const baseChmod = await captureReadOnlyGitSnapshot(repo)
      if (baseChmod.status !== 'captured') throw new Error('expected baseChmod captured')
      if (process.platform === 'win32') {
        execFileSync('git', ['update-index', '--chmod=+x', 'a.txt'], { cwd: repo })
      } else {
        await (await import('node:fs/promises')).chmod(aPath, 0o755)
      }
      const afterChmod = await captureReadOnlyGitSnapshot(repo)
      if (afterChmod.status !== 'captured') throw new Error('expected afterChmod captured')
      const diffChmod = diffReadOnlyGitSnapshots(baseChmod.snapshot, afterChmod.snapshot)
      expect(diffChmod.status === 'modified' && diffChmod.diff.paths.includes('a.txt')).toBe(true)
    } finally {
      await rm(repo, { recursive: true, force: true })
    }
  })

  it('keeps a scoped Git audit clean for sibling commits and rejects changed subtree HEAD', async () => {
    const repo = await realpath(await mkdtemp(join(tmpdir(), 'pact-subtree-audit-')))
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo })
      await mkdir(join(repo, 'sub'))
      await mkdir(join(repo, 'sib'))
      await writeFile(join(repo, 'sib/other.txt'), 'sib1\n', 'utf8')
      // Subdirectory scope: sibling commit stays clean, subtree commit fails closed `head_subtree_changed`!
      const subDir = join(repo, 'sub')
      await writeFile(join(subDir, 'keep.txt'), 'k\n', 'utf8')
      execFileSync('git', ['add', 'sub/keep.txt'], { cwd: repo })
      execFileSync('git', ['commit', '-qm', 'add sub keep'], { cwd: repo })
      const subBase = await captureReadOnlyGitSnapshot(subDir)
      if (subBase.status !== 'captured') throw new Error('expected subBase captured')
      await writeFile(join(repo, 'sib/other.txt'), 'sib2\n', 'utf8')
      execFileSync('git', ['add', 'sib/other.txt'], { cwd: repo })
      execFileSync('git', ['commit', '-qm', 'sibling commit'], { cwd: repo })
      const subAfterSib = await captureReadOnlyGitSnapshot(subDir)
      if (subAfterSib.status !== 'captured') throw new Error('expected subAfterSib captured')
      expect(diffReadOnlyGitSnapshots(subBase.snapshot, subAfterSib.snapshot)).toEqual({
        status: 'clean',
      })
      await writeFile(join(subDir, 'keep.txt'), 'k2\n', 'utf8')
      execFileSync('git', ['add', 'sub/keep.txt'], { cwd: repo })
      execFileSync('git', ['commit', '-qm', 'subtree commit'], { cwd: repo })
      const subAfterSub = await captureReadOnlyGitSnapshot(subDir)
      if (subAfterSub.status !== 'captured') throw new Error('expected subAfterSub captured')
      expect(diffReadOnlyGitSnapshots(subBase.snapshot, subAfterSub.snapshot)).toEqual({
        status: 'unavailable',
        reason: 'head_subtree_changed',
        stage: 'final',
      })
    } finally {
      await rm(repo, { recursive: true, force: true })
    }
  })

  it('recovers pending Lead input whose specialist finished with unknown native effects', async () => {
    // R5-1A1-2: pending_lead delegation whose specialist run is terminal with `unknown` native
    // effects MUST NOT keep `hasPendingDelegationForSession` true and deadlock native recovery.
    const fUnk = await createFixture({ leadAgent: 'claude', advisorAgent: 'codex' })
    const sessUnk = fUnk.db.sessionRepository.find(fUnk.sessionId)!
    const leadUnk = fUnk.db.conversationRepository.beginRun({
      sessionId: fUnk.sessionId,
      agentId: 'claude',
      settingsRevision: sessUnk.settingsRevision,
      expectedCommentsRevision: 0,
      commentIds: [],
      roleId: LEAD_ROLE_ID,
      roleSlug: LEAD_ROLE_ID,
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      model: null,
      effort: null,
      content: 'Unk pending_lead',
      clientMessageId: randomUUID(),
      route: { type: 'primary' },
    }).run
    const enqUnk = fUnk.db.conversationRepository.enqueueRoleDelegation({
      sessionId: fUnk.sessionId,
      rootUserMessageId: leadUnk.userMessageId,
      parentRunId: leadUnk.id,
      nativeCallId: 'r5-unk-1',
      roleSlug: 'advisor',
      goal: 'Clarify',
      doneCriteria: 'Done',
    })
    if (!enqUnk.ok) throw new Error('expected enqUnk')
    fUnk.db.conversationRepository.applyEvent(fUnk.sessionId, leadUnk.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: 'lead-unk-t1',
      outcome: 'completed',
    })
    fUnk.db.conversationRepository.reconcileLeadTurnDelegations(leadUnk.id, {
      planSubmitted: false,
    })
    const specUnk = fUnk.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: enqUnk.delegationId,
      authorization: { mode: 'auto', isGitRepo: false },
    })
    if (!specUnk.ok) throw new Error('expected specUnk')
    fUnk.db.conversationRepository.applyEvent(fUnk.sessionId, specUnk.run.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: 'spec-unk-t1',
      outcome: 'completed',
    })
    fUnk.db.conversationRepository.recordDelegationClarification({
      delegationId: enqUnk.delegationId,
      status: 'pending_lead',
      question: 'Need clarification',
      expectedSpecialistRunId: specUnk.run.id,
    })
    fUnk.db.drizzle
      .update(agentRuns)
      .set({ nativeEffectsState: 'unknown' })
      .where(eq(agentRuns.id, specUnk.run.id))
      .run()
    expect(fUnk.db.conversationRepository.hasPendingDelegationForSession(fUnk.sessionId)).toBe(
      false,
    )
  })

  it('reverts the unstarted Lead resume from its public Run projection', async () => {
    // R6-1A1: Public `findRun` projection (omitting undefined nativeTurnId/nativeOutcome)
    //    reverts unstarted resumeLeadRunId via `onRunSettled`, hidden index flags (`assume-unchanged`)
    //    are detected by Layer-3 dirty check, and `..cache/report.txt` is NOT dropped.
    const fProj = await createFixture({ leadAgent: 'claude', advisorAgent: 'codex' })
    const sessProj = fProj.db.sessionRepository.find(fProj.sessionId)!
    const projLead = fProj.db.conversationRepository.beginRun({
      sessionId: fProj.sessionId,
      agentId: 'claude',
      settingsRevision: sessProj.settingsRevision,
      expectedCommentsRevision: 0,
      commentIds: [],
      roleId: LEAD_ROLE_ID,
      roleSlug: LEAD_ROLE_ID,
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      model: null,
      effort: null,
      content: 'Run advisor',
      clientMessageId: randomUUID(),
      route: { type: 'primary' },
    }).run
    const projEnq = fProj.db.conversationRepository.enqueueRoleDelegation({
      sessionId: fProj.sessionId,
      rootUserMessageId: projLead.userMessageId,
      parentRunId: projLead.id,
      nativeCallId: 'call-r6-proj',
      roleSlug: 'advisor',
      goal: 'Check',
      doneCriteria: 'Done',
    })
    if (!projEnq.ok) throw new Error('expected projEnq')
    fProj.db.conversationRepository.applyEvent(fProj.sessionId, projLead.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: 'proj-lead-t1',
      outcome: 'completed',
    })
    fProj.db.conversationRepository.reconcileLeadTurnDelegations(projLead.id, {
      planSubmitted: false,
    })
    const projSpec = fProj.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: projEnq.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!projSpec.ok) throw new Error('expected projSpec')
    fProj.db.conversationRepository.applyEvent(fProj.sessionId, projSpec.run.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: 'proj-spec-t1',
      outcome: 'completed',
    })
    fProj.db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: projEnq.delegationId,
      status: 'completed',
      outcomeKind: 'done',
      resultSummary: 'Report',
    })
    const projResumed = fProj.db.conversationRepository.beginDelegationResumeLeadRun({
      delegationId: projEnq.delegationId,
    })
    expect(projResumed?.run.id).toBeTruthy()
    fProj.db.conversationRepository.failRun(
      projResumed!.run.id,
      'runtime_incompatible',
      'NativeCapacityError before dispatch',
      true,
    )
    const projectedFailed = fProj.db.conversationRepository.findRun(projResumed!.run.id)!
    expect(projectedFailed.nativeTurnId).toBeUndefined()
    expect(projectedFailed.nativeOutcome).toBeUndefined()
    // Invoke real coordinator `onRunSettled` with the public `findRun()` projection!
    const internalCore: unknown = Reflect.get(fProj.flow, 'core')
    const delegationsCoord: unknown =
      internalCore && typeof internalCore === 'object'
        ? Reflect.get(internalCore, 'delegations')
        : undefined
    const onRunSettledFn: unknown =
      delegationsCoord && typeof delegationsCoord === 'object'
        ? Reflect.get(delegationsCoord, 'onRunSettled')
        : undefined
    if (typeof onRunSettledFn !== 'function') throw new Error('expected delegations.onRunSettled')
    Reflect.apply(onRunSettledFn, delegationsCoord, [projectedFailed])
    await vi.waitFor(() => {
      const del = fProj.db.conversationRepository.getRoleDelegation(projEnq.delegationId)!
      expect(del.resumeLeadRunId).toBeNull()
      expect(del.resumeFailedAt).toBeTruthy()
    })
  })

  it('audits hidden index flags at repo root and in a scoped subdirectory', async () => {
    // Hidden index flag (`assume-unchanged`) mutation MUST be caught as `modified` (not `clean`),
    // and `..cache/report.txt` must stay in `workspacePaths`.
    const r6Repo = await realpath(await mkdtemp(join(tmpdir(), 'pact-r6-dirty-')))
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: r6Repo, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@pact.local'], { cwd: r6Repo })
      execFileSync('git', ['config', 'user.name', 'Pact Test'], { cwd: r6Repo })
      await mkdir(join(r6Repo, '..cache'), { recursive: true })
      await writeFile(join(r6Repo, '..cache', 'report.txt'), 'ok\n', 'utf8')
      await writeFile(join(r6Repo, 'tracked.txt'), 'v1\n', 'utf8')
      execFileSync('git', ['add', '.'], { cwd: r6Repo })
      execFileSync('git', ['commit', '-m', 'init'], { cwd: r6Repo, stdio: 'ignore' })
      expect(categorizeSuggestedPaths(r6Repo, ['..cache/report.txt']).workspacePaths).toEqual([
        '..cache/report.txt',
      ])
      execFileSync('git', ['update-index', '--assume-unchanged', 'tracked.txt'], { cwd: r6Repo })
      const snapBefore = await captureReadOnlyGitSnapshot(r6Repo)
      expect(snapBefore.status).toBe('captured')
      await writeFile(join(r6Repo, 'tracked.txt'), 'v2\n', 'utf8')
      const snapAfter = await captureReadOnlyGitSnapshot(r6Repo)
      expect(snapAfter.status).toBe('captured')
      if (snapBefore.status !== 'captured' || snapAfter.status !== 'captured') {
        throw new Error('Expected captured snapshots for hidden-flag dirty check.')
      }
      const diff = diffReadOnlyGitSnapshots(snapBefore.snapshot, snapAfter.snapshot)
      expect(diff.status).toBe('modified')
      if (diff.status !== 'modified') {
        throw new Error('Expected modified diff for assume-unchanged mutation.')
      }
      expect(diff.diff.paths).toContain('tracked.txt')

      // R7-1A2-2: Subdirectory Git project catches `--assume-unchanged` via `--full-name`.
      await mkdir(join(r6Repo, 'sub'), { recursive: true })
      await writeFile(join(r6Repo, 'sub', 'nested.txt'), 'n1\n', 'utf8')
      execFileSync('git', ['add', 'sub/nested.txt'], { cwd: r6Repo })
      execFileSync('git', ['commit', '-m', 'add sub'], { cwd: r6Repo, stdio: 'ignore' })
      execFileSync('git', ['update-index', '--assume-unchanged', 'sub/nested.txt'], { cwd: r6Repo })
      const subBefore = await captureReadOnlyGitSnapshot(join(r6Repo, 'sub'))
      await writeFile(join(r6Repo, 'sub', 'nested.txt'), 'n2\n', 'utf8')
      const subAfter = await captureReadOnlyGitSnapshot(join(r6Repo, 'sub'))
      if (subBefore.status !== 'captured' || subAfter.status !== 'captured') {
        throw new Error('Expected captured subdirectory snapshots.')
      }
      const subDiff = diffReadOnlyGitSnapshots(subBefore.snapshot, subAfter.snapshot)
      expect(subDiff.status === 'modified' && subDiff.diff.paths.includes('nested.txt')).toBe(true)
    } finally {
      await rm(r6Repo, { recursive: true, force: true })
    }
  })

  it('detects a submodule HEAD move between commits with identical trees', async () => {
    const repo = await realpath(await mkdtemp(join(tmpdir(), 'pact-submodule-audit-')))
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo })
      execFileSync('git', ['commit', '--allow-empty', '-qm', 'initial'], { cwd: repo })
      // R7-1A2-3: Submodule switching between two commits with identical tree OIDs (`--allow-empty`)
      // MUST be caught via `headCommitOid`!
      const subOrigin = await realpath(await mkdtemp(join(tmpdir(), 'pact-r7-suborigin-')))
      try {
        execFileSync('git', ['init', '-b', 'main'], { cwd: subOrigin, stdio: 'ignore' })
        execFileSync('git', ['config', 'user.email', 'test@pact.local'], { cwd: subOrigin })
        execFileSync('git', ['config', 'user.name', 'Pact Test'], { cwd: subOrigin })
        await writeFile(join(subOrigin, 'lib.txt'), 'lib\n', 'utf8')
        execFileSync('git', ['add', 'lib.txt'], { cwd: subOrigin })
        execFileSync('git', ['commit', '-m', 'c1'], { cwd: subOrigin, stdio: 'ignore' })
        execFileSync(
          'git',
          ['-c', 'protocol.file.allow=always', 'submodule', 'add', subOrigin, 'deps/submod'],
          {
            cwd: repo,
            stdio: 'ignore',
          },
        )
        execFileSync('git', ['commit', '-m', 'add submodule'], { cwd: repo, stdio: 'ignore' })
        const smBase = await captureReadOnlyGitSnapshot(repo)
        if (smBase.status !== 'captured') throw new Error('expected smBase captured')
        const smDir = join(repo, 'deps/submod')
        execFileSync('git', ['config', 'user.email', 'test@pact.local'], { cwd: smDir })
        execFileSync('git', ['config', 'user.name', 'Pact Test'], { cwd: smDir })
        execFileSync('git', ['commit', '--allow-empty', '-m', 'empty head move'], {
          cwd: smDir,
          stdio: 'ignore',
        })
        const smAfter = await captureReadOnlyGitSnapshot(repo)
        if (smAfter.status !== 'captured') throw new Error('expected smAfter captured')
        const smDiff = diffReadOnlyGitSnapshots(smBase.snapshot, smAfter.snapshot)
        if (smDiff.status !== 'modified') {
          throw new Error(`Expected modified diff for submodule head move, got ${smDiff.status}.`)
        }
        expect(smDiff.diff.paths).toContain('deps/submod')
      } finally {
        await rm(subOrigin, { recursive: true, force: true })
      }
    } finally {
      await rm(repo, { recursive: true, force: true })
    }
  })

  it('Layer-3 Git audit hashes >256 KiB files, preserves >4 MiB audit gaps across add/delete/resize/small-edit, and budgets symlinks', async () => {
    const repo = await realpath(await mkdtemp(join(tmpdir(), 'pact-l3-budget-')))
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@pact.local'], { cwd: repo })
      execFileSync('git', ['config', 'user.name', 'Pact Test'], { cwd: repo })
      await writeFile(join(repo, 'base.txt'), 'init\n', 'utf8')
      execFileSync('git', ['add', 'base.txt'], { cwd: repo })
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' })

      // 1. >256 KiB (300 KiB) untracked dirty file hashes cleanly and catches same-size/same-mtime rewrite.
      const mediumFile = join(repo, 'medium-300k.bin')
      const fixedTime = new Date('2026-06-01T00:00:00.000Z')
      await writeFile(mediumFile, Buffer.alloc(300 * 1024, 0x41))
      await utimes(mediumFile, fixedTime, fixedTime)
      const medBefore = await captureReadOnlyGitSnapshot(repo)
      expect(medBefore.status).toBe('captured')
      if (medBefore.status !== 'captured') throw new Error('expected medBefore captured')
      expect(
        findReadOnlySnapshotEntry(medBefore.snapshot, 'medium-300k.bin')?.[1].digestCoverage,
      ).toBe('hashed')

      const medUnchanged = await captureReadOnlyGitSnapshot(repo)
      if (medUnchanged.status !== 'captured') throw new Error('expected medUnchanged captured')
      expect(diffReadOnlyGitSnapshots(medBefore.snapshot, medUnchanged.snapshot)).toEqual({
        status: 'clean',
      })

      await writeFile(mediumFile, Buffer.alloc(300 * 1024, 0x42))
      await utimes(mediumFile, fixedTime, fixedTime)
      const medAfter = await captureReadOnlyGitSnapshot(repo)
      if (medAfter.status !== 'captured') throw new Error('expected medAfter captured')
      const medDiff = diffReadOnlyGitSnapshots(medBefore.snapshot, medAfter.snapshot)
      expect(medDiff.status).toBe('modified')
      if (medDiff.status !== 'modified') throw new Error('expected modified medDiff')
      expect(medDiff.diff.paths).toContain('medium-300k.bin')
      expect(medDiff.diff.auditGapReason).toBeUndefined()
      await rm(mediumFile)

      // 2. >4 MiB file degrades to metadata_only and preserves auditGapReason across unchanged,
      //    added, deleted, resized, and simultaneous small-file edits.
      const cleanSnap = await captureReadOnlyGitSnapshot(repo)
      if (cleanSnap.status !== 'captured') throw new Error('expected cleanSnap')

      const hugeFile = join(repo, 'huge-5m.bin')
      await writeFile(hugeFile, Buffer.alloc(4 * 1024 * 1024 + 64, 0x55))
      const withHugeBefore = await captureReadOnlyGitSnapshot(repo)
      if (withHugeBefore.status !== 'captured') throw new Error('expected withHugeBefore')
      expect(
        findReadOnlySnapshotEntry(withHugeBefore.snapshot, 'huge-5m.bin')?.[1].digestCoverage,
      ).toBe('metadata_only')

      // 2a. Newly added >4 MiB file -> modified + auditGapReason
      const addHugeDiff = diffReadOnlyGitSnapshots(cleanSnap.snapshot, withHugeBefore.snapshot)
      expect(addHugeDiff.status).toBe('modified')
      if (addHugeDiff.status !== 'modified') throw new Error('expected modified addHugeDiff')
      expect(addHugeDiff.diff.paths).toContain('huge-5m.bin')
      expect(addHugeDiff.diff.auditGapReason).toBe('dirty_file_read_budget_exceeded')

      // 2b. Unchanged >4 MiB file -> unavailable (never false clean!)
      const withHugeSame = await captureReadOnlyGitSnapshot(repo)
      if (withHugeSame.status !== 'captured') throw new Error('expected withHugeSame')
      expect(diffReadOnlyGitSnapshots(withHugeBefore.snapshot, withHugeSame.snapshot)).toEqual({
        status: 'unavailable',
        reason: 'dirty_file_read_budget_exceeded',
        stage: 'final',
      })

      // 2c. Simultaneous small-file edit alongside untouched >4 MiB file -> modified + auditGapReason
      await writeFile(join(repo, 'small-edit.txt'), 'edited\n', 'utf8')
      const withHugeAndSmall = await captureReadOnlyGitSnapshot(repo)
      if (withHugeAndSmall.status !== 'captured') throw new Error('expected withHugeAndSmall')
      const smallAndHugeDiff = diffReadOnlyGitSnapshots(
        withHugeBefore.snapshot,
        withHugeAndSmall.snapshot,
      )
      expect(smallAndHugeDiff.status).toBe('modified')
      if (smallAndHugeDiff.status !== 'modified') throw new Error('expected smallAndHugeDiff')
      expect(smallAndHugeDiff.diff.paths).toContain('small-edit.txt')
      expect(smallAndHugeDiff.diff.auditGapReason).toBe('dirty_file_read_budget_exceeded')
      await rm(join(repo, 'small-edit.txt'))

      // 2d. Resized >4 MiB file -> modified + auditGapReason
      await writeFile(hugeFile, Buffer.alloc(4 * 1024 * 1024 + 128, 0x56))
      const withHugeResized = await captureReadOnlyGitSnapshot(repo)
      if (withHugeResized.status !== 'captured') throw new Error('expected withHugeResized')
      const resizedDiff = diffReadOnlyGitSnapshots(
        withHugeBefore.snapshot,
        withHugeResized.snapshot,
      )
      expect(resizedDiff.status).toBe('modified')
      if (resizedDiff.status !== 'modified') throw new Error('expected resizedDiff')
      expect(resizedDiff.diff.paths).toContain('huge-5m.bin')
      expect(resizedDiff.diff.auditGapReason).toBe('dirty_file_read_budget_exceeded')

      // 2e. Deleted >4 MiB file -> modified + auditGapReason
      await rm(hugeFile)
      const afterHugeDeleted = await captureReadOnlyGitSnapshot(repo)
      if (afterHugeDeleted.status !== 'captured') throw new Error('expected afterHugeDeleted')
      const deletedDiff = diffReadOnlyGitSnapshots(
        withHugeResized.snapshot,
        afterHugeDeleted.snapshot,
      )
      expect(deletedDiff.status).toBe('modified')
      if (deletedDiff.status !== 'modified') throw new Error('expected deletedDiff')
      expect(deletedDiff.diff.paths).toContain('huge-5m.bin')
      expect(deletedDiff.diff.auditGapReason).toBe('dirty_file_read_budget_exceeded')

      // 2f. Coverage transition hashed <-> metadata_only with identical metadataFingerprint -> unavailable (not false modified)
      const [existingKey, existingBase] = findReadOnlySnapshotEntry(
        withHugeBefore.snapshot,
        'huge-5m.bin',
      )!
      const syntheticBefore = {
        ...withHugeBefore.snapshot,
        entries: new Map([
          [
            existingKey,
            {
              ...existingBase,
              digestCoverage: 'hashed' as const,
              contentDigest: 'f'.repeat(64),
            },
          ],
        ]),
      }
      const syntheticAfter = {
        ...withHugeBefore.snapshot,
        entries: new Map([[existingKey, existingBase]]),
      }
      expect(diffReadOnlyGitSnapshots(syntheticBefore, syntheticAfter)).toEqual({
        status: 'unavailable',
        reason: 'dirty_file_read_budget_exceeded',
        stage: 'final',
      })

      // 3. Symlink target hashing shares the 4 MiB total audit byte budget (POSIX).
      const nearCapFile = join(repo, '00-near-cap.bin')
      await writeFile(nearCapFile, Buffer.alloc(4 * 1024 * 1024 - 16, 0x33))
      if (process.platform !== 'win32') {
        const linkPath = join(repo, 'zz-budget-link')
        await createSymlink(`target/${'a'.repeat(57)}`, linkPath)
      }
      const symSnap = await captureReadOnlyGitSnapshot(repo)
      if (symSnap.status !== 'captured') throw new Error('expected symSnap captured')
      expect(
        findReadOnlySnapshotEntry(symSnap.snapshot, '00-near-cap.bin')?.[1].digestCoverage,
      ).toBe('hashed')
      expect(
        process.platform === 'win32'
          ? 'metadata_only'
          : findReadOnlySnapshotEntry(symSnap.snapshot, 'zz-budget-link')?.[1].digestCoverage,
      ).toBe('metadata_only')
      expect(
        process.platform === 'win32'
          ? { status: 'unavailable', reason: 'dirty_file_read_budget_exceeded', stage: 'final' }
          : diffReadOnlyGitSnapshots(symSnap.snapshot, symSnap.snapshot),
      ).toEqual({
        status: 'unavailable',
        reason: 'dirty_file_read_budget_exceeded',
        stage: 'final',
      })
    } finally {
      await rm(repo, { recursive: true, force: true })
    }
  })

  it('H2: recomputes queued Lead compactRoster from liveSession settings when roles change during async queued preparation', async () => {
    const reviewerRole = makeCustomRole({
      slug: 'reviewer',
      displayName: 'Reviewer',
      specialty: 'Initial read-only reviewer',
      capability: 'read_only',
      agentId: 'claude',
      position: 1,
    })
    const f = await createFixture({
      leadAgent: 'codex',
      advisorAgent: 'claude',
      extraRoles: [reviewerRole],
    })

    let releaseFirstTurn!: () => void
    const firstTurnHold = new Promise<void>((resolveHold) => {
      releaseFirstTurn = resolveHold
    })
    harness.queue.push({ hold: firstTurnHold, answer: 'first turn complete' })

    const firstSend = await f.flow.send(f.makeSendInput('Start long turn'))
    expect(firstSend.ok).toBe(true)

    // Queue a second Lead message while the first turn is still running.
    const queuedInput = f.makeSendInput('Use updated roster after settings change')
    const queuedSend = await f.flow.send(queuedInput)
    expect(queuedSend.ok).toBe(true)
    expect(f.db.conversationRepository.receivedCollaborationInput(f.sessionId)?.id).toBeDefined()

    // Intercept async handoff collection during the queued replay so settings mutate mid-preparation
    // (after initial activeRoles & compactRoster were constructed from the pre-change revision).
    const origReadHandoffSources = f.db.conversationRepository.readHandoffSources.bind(
      f.db.conversationRepository,
    )
    let mutatedMidPrep = false
    vi.spyOn(f.db.conversationRepository, 'readHandoffSources').mockImplementation((...args) => {
      if (!mutatedMidPrep && harness.runs.length >= 1) {
        mutatedMidPrep = true
        const current = f.db.sessionRepository.find(f.sessionId)!
        const updatedRoles: SessionRoleInput[] = []
        for (const role of current.settings.roles) {
          if (role.retiredAt) continue
          const writeScope = role.slug === 'reviewer' ? ['apps/**'] : role.writeScope
          updatedRoles.push({
            id: role.id,
            slug: role.slug,
            isBuiltin: role.isBuiltin,
            displayName: role.displayName,
            specialty:
              role.slug === 'reviewer' ? 'Upgraded write implementer specialty' : role.specialty,
            capability: role.slug === 'reviewer' ? ('write' as const) : role.capability,
            ...(writeScope ? { writeScope } : {}),
            agentId: role.agentId,
            model: role.model,
            effort: role.effort,
            speed: role.speed ?? 'native',
            instructions: role.instructions,
            position: role.position,
          })
        }
        f.db.sessionRepository.saveSettings(f.sessionId, {
          lead: current.settings.lead,
          roles: updatedRoles,
        })
      }
      return origReadHandoffSources(...args)
    })

    harness.queue.push({ answer: 'second turn complete' })
    releaseFirstTurn()

    await vi.waitFor(
      () => {
        expect(harness.runs.length).toBe(2)
      },
      { timeout: 10_000 },
    )
    await f.waitForIdle()

    expect(mutatedMidPrep).toBe(true)
    const queuedRunInput = harness.runs[1]!
    expect(queuedRunInput.promptEnvelope.compactRoster).toBeDefined()
    expect(queuedRunInput.promptEnvelope.compactRoster).toContain(
      'Upgraded write implementer specialty',
    )
    expect(queuedRunInput.promptEnvelope.compactRoster).toContain('write')
    expect(queuedRunInput.promptEnvelope.compactRoster).not.toContain('Initial read-only reviewer')
  })

  it('H2: converges queued compactRoster across a second save during reconcileSessionSettingsChanged', async () => {
    const reviewerRole = makeCustomRole({
      slug: 'reviewer',
      displayName: 'Reviewer',
      specialty: 'Initial specialty',
      capability: 'read_only',
      agentId: 'claude',
      position: 1,
    })
    const f = await createFixture({
      leadAgent: 'codex',
      advisorAgent: 'claude',
      extraRoles: [reviewerRole],
    })

    let releaseFirstTurn!: () => void
    const firstTurnHold = new Promise<void>((resolveHold) => {
      releaseFirstTurn = resolveHold
    })
    harness.queue.push({ hold: firstTurnHold, answer: 'first turn complete' })

    expect((await f.flow.send(f.makeSendInput('Start first turn'))).ok).toBe(true)
    expect((await f.flow.send(f.makeSendInput('Queued turn during double save'))).ok).toBe(true)

    const origReadHandoffSources = f.db.conversationRepository.readHandoffSources.bind(
      f.db.conversationRepository,
    )
    let firstMutated = false
    let secondMutated = false

    const updateReviewerSpecialty = (specialty: string) => {
      const current = f.db.sessionRepository.find(f.sessionId)!
      const nextRoles: SessionRoleInput[] = []
      for (const role of current.settings.roles) {
        if (role.retiredAt) continue
        nextRoles.push({
          id: role.id,
          slug: role.slug,
          isBuiltin: role.isBuiltin,
          displayName: role.displayName,
          specialty: role.slug === 'reviewer' ? specialty : role.specialty,
          capability: role.capability,
          ...(role.writeScope ? { writeScope: role.writeScope } : {}),
          agentId: role.agentId,
          model: role.model,
          effort: role.effort,
          speed: role.speed ?? 'native',
          instructions: role.instructions,
          position: role.position,
        })
      }
      f.db.sessionRepository.saveSettings(f.sessionId, {
        lead: current.settings.lead,
        roles: nextRoles,
      })
    }

    vi.spyOn(f.db.conversationRepository, 'readHandoffSources').mockImplementation((...args) => {
      if (!firstMutated && harness.runs.length >= 1) {
        firstMutated = true
        updateReviewerSpecialty('Intermediate Rev2 specialty')
      }
      return origReadHandoffSources(...args)
    })

    const reconcileSpy = vi
      .spyOn(ConversationRuntimeCore.prototype, 'reconcileSessionSettingsChanged')
      .mockImplementation(async () => {
        await Promise.resolve()
        if (firstMutated && !secondMutated) {
          secondMutated = true
          updateReviewerSpecialty('Final Rev3 converged specialty')
        }
      })

    try {
      harness.queue.push({ answer: 'second turn complete' })
      releaseFirstTurn()

      await vi.waitFor(
        () => {
          expect(harness.runs.length).toBe(2)
        },
        { timeout: 10_000 },
      )
      await f.waitForIdle()

      expect(firstMutated).toBe(true)
      expect(secondMutated).toBe(true)
      const secondRunInput = harness.runs[1]!
      expect(secondRunInput.promptEnvelope.compactRoster).toContain(
        'Final Rev3 converged specialty',
      )
      expect(secondRunInput.promptEnvelope.compactRoster).not.toContain(
        'Intermediate Rev2 specialty',
      )
    } finally {
      reconcileSpy.mockRestore()
    }
  })

  it('P1-8KiB: soft-caps ordinary historical Assistant replies at 8 KiB UTF-8 safe so earlier user constraints stay inline', async () => {
    const f = await createFixture({ leadAgent: 'claude', advisorAgent: 'codex' })
    const repo = f.db.conversationRepository

    // Seed 3 earlier 2 KiB user constraints + 1 massive 26 KiB emoji-heavy Assistant reply on Claude.
    const constraintTexts = [
      'CONSTRAINT-ONE: ' + 'alpha '.repeat(330),
      'CONSTRAINT-TWO: ' + 'beta '.repeat(330),
      'CONSTRAINT-THREE: ' + 'gamma '.repeat(330),
    ]
    const constraintMsgIds: string[] = []
    let giantAssistantMsgId = ''
    for (let i = 0; i < constraintTexts.length; i += 1) {
      const started = repo.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: constraintTexts[i]!,
        agentId: 'claude',
        roleId: LEAD_ROLE_ID,
        roleSlug: 'lead',
        roleDisplayName: 'Lead',
        roleCapability: 'write',
        rolePersistence: 'persistent',
        turnWriteAccess: 'write',
        settingsRevision: 1,
        model: null,
        effort: null,
        commentIds: [],
        expectedCommentsRevision: repo.read(f.sessionId).commentsRevision,
      })
      constraintMsgIds.push(started.run.userMessageId)
      repo.applyEvent(f.sessionId, started.run.id, {
        type: 'session.started',
        agentId: 'claude',
        nativeSessionId: 'claude-8k-test',
      })
      repo.applyEvent(f.sessionId, started.run.id, {
        type: 'turn.started',
        agentId: 'claude',
        turnId: `t-${i}`,
      })
      const replyText =
        i === 2
          ? `START-HEAD-${'😀'.repeat(1200)}-MIDDLE-${'M'.repeat(18_000)}-${'🚀'.repeat(1200)}-TAIL-END`
          : `Short ack ${i}`
      repo.applyEvent(f.sessionId, started.run.id, {
        type: 'text.completed',
        agentId: 'claude',
        turnId: `t-${i}`,
        outputId: `out-${i}`,
        text: replyText,
      })
      repo.applyEvent(f.sessionId, started.run.id, {
        type: 'turn.completed',
        agentId: 'claude',
        turnId: `t-${i}`,
        outcome: 'completed',
      })
      repo.recordNativeEffects(started.run.id, 'settled')
      if (i === 2) {
        const latest = repo.read(f.sessionId).messages.at(-1)!
        giantAssistantMsgId = latest.id
      }
    }

    // Switch Lead CLI from claude -> codex so native context resets and all 3 turns enter incremental handoff.
    const beforeCapSwitch = f.db.sessionRepository.find(f.sessionId)!
    const capSwitchRoles: SessionRoleInput[] = []
    for (const r of beforeCapSwitch.settings.roles) {
      if (r.retiredAt) continue
      capSwitchRoles.push({
        id: r.id,
        slug: r.slug,
        isBuiltin: r.isBuiltin,
        displayName: r.displayName,
        specialty: r.specialty,
        capability: r.capability,
        ...(r.writeScope ? { writeScope: r.writeScope } : {}),
        agentId: r.agentId,
        model: r.model,
        effort: r.effort,
        speed: r.speed ?? 'native',
        instructions: r.instructions,
        position: r.position,
      })
    }
    f.db.sessionRepository.saveSettings(f.sessionId, {
      lead: { ...beforeCapSwitch.settings.lead, agentId: 'codex', model: null, effort: null },
      roles: capSwitchRoles,
    })

    const broker = new CrossAgentContextBroker({ conversations: repo })
    const handoff = await broker.collectHandoff({
      sessionId: f.sessionId,
      targetAgentId: 'codex',
      targetRoleId: LEAD_ROLE_ID,
      targetRolePersistence: 'persistent',
      signal: new AbortController().signal,
    })

    // All 3 earlier user constraints MUST remain inline instead of being evicted to spine!
    const inlineIds = new Set(handoff.inlineBundles.map((b) => b.messageId))
    for (const msgId of constraintMsgIds) {
      expect(inlineIds.has(msgId)).toBe(true)
    }

    const cappedAssistant = handoff.inlineBundles.find((b) => b.messageId === giantAssistantMsgId)!
    expect(cappedAssistant).toBeDefined()
    expect(Buffer.byteLength(cappedAssistant.content, 'utf8')).toBeLessThanOrEqual(8 * 1024)
    expect(cappedAssistant.content).toContain('START-HEAD-')
    expect(cappedAssistant.content).toContain('-TAIL-END')
    expect(cappedAssistant.content).toContain(giantAssistantMsgId)
    expect(cappedAssistant.digest).toMatch(/^[a-f0-9]{64}$/u)
  })

  it('M2: cross-CLI write delegation decline -> Codex Lead resume advances handoffCursorSequence so next turn does not duplicate prior Claude Lead reply', async () => {
    const coderRole = makeCustomRole({
      slug: 'coder',
      displayName: 'Coder',
      capability: 'write',
      writeScope: ['README.md'],
      agentId: 'codex',
      position: 1,
    })
    const f = await createFixture({
      leadAgent: 'claude',
      advisorAgent: 'codex',
      leadPermissionMode: 'ask',
      extraRoles: [coderRole],
      initGitOnDisk: true,
    })

    // Turn 1: Claude Lead proposes a write delegation to @coder (waits for user approval).
    harness.queue.push({
      delegate: {
        roleSlug: 'coder',
        goal: 'Update README.md',
        doneCriteria: 'README updated',
      },
      answer: 'UNIQUE-CLAUDE-LEAD-TURN1-REPLY',
    })
    expect((await f.flow.send(f.makeSendInput('Ask coder to update README'))).ok).toBe(true)

    await vi.waitFor(
      () => {
        const pending = f.db.drizzle
          .select()
          .from(roleDelegations)
          .where(eq(roleDelegations.sessionId, f.sessionId))
          .all()
        expect(pending.some((d) => d.status === 'awaiting_approval')).toBe(true)
      },
      { timeout: 5_000 },
    )
    await f.waitForIdle()

    const awaiting = f.db.drizzle
      .select()
      .from(roleDelegations)
      .where(eq(roleDelegations.sessionId, f.sessionId))
      .get()!

    // Switch Lead CLI from claude -> codex while delegation is awaiting approval.
    const beforeSwitch = f.db.sessionRepository.find(f.sessionId)!
    const switchRoles: SessionRoleInput[] = []
    for (const r of beforeSwitch.settings.roles) {
      if (r.retiredAt) continue
      switchRoles.push({
        id: r.id,
        slug: r.slug,
        isBuiltin: r.isBuiltin,
        displayName: r.displayName,
        specialty: r.specialty,
        capability: r.capability,
        ...(r.writeScope ? { writeScope: r.writeScope } : {}),
        agentId: r.agentId,
        model: r.model,
        effort: r.effort,
        speed: r.speed ?? 'native',
        instructions: r.instructions,
        position: r.position,
      })
    }
    f.db.sessionRepository.saveSettings(f.sessionId, {
      lead: { ...beforeSwitch.settings.lead, agentId: 'codex', model: null, effort: null },
      roles: switchRoles,
    })

    // Decline the write delegation -> Codex Lead resumes and receives Claude's Turn 1 reply once.
    harness.queue.push({ answer: 'Codex resumed after decline' })
    const pendingDelegation = f.db.conversationRepository.getRoleDelegation(awaiting.id)!
    const declineRes = await f.flow.respondRoleDelegation({
      sessionId: f.sessionId,
      delegationId: awaiting.id,
      expectedPromptId: pendingDelegation.approvalPrompt!.promptId,
      decision: 'decline',
    })
    expect(declineRes.ok).toBe(true)

    await vi.waitFor(
      () => {
        expect(harness.runs.length).toBe(2)
      },
      { timeout: 5_000 },
    )
    await f.waitForIdle()

    const resumedEnvelopeText = JSON.stringify(harness.runs[1]!.promptEnvelope)
    expect(resumedEnvelopeText).toContain('UNIQUE-CLAUDE-LEAD-TURN1-REPLY')

    // Turn 3: Send a new ordinary message to Codex Lead -> MUST NOT re-handoff UNIQUE-CLAUDE-LEAD-TURN1-REPLY!
    harness.queue.push({ answer: 'Codex next turn ok' })
    expect((await f.flow.send(f.makeSendInput('Next ordinary question for Codex'))).ok).toBe(true)

    await vi.waitFor(
      () => {
        expect(harness.runs.length).toBe(3)
      },
      { timeout: 5_000 },
    )
    await f.waitForIdle()

    const thirdEnvelopeText = JSON.stringify(harness.runs[2]!.promptEnvelope)
    expect(thirdEnvelopeText).not.toContain('UNIQUE-CLAUDE-LEAD-TURN1-REPLY')
  })

  it('Astra XHigh #5: cross-CLI write delegation decline after >24 pre-root turns still advances handoffCursorSequence from rootSequence so next turn does not duplicate prior Claude Lead reply', async () => {
    const coderRole = makeCustomRole({
      slug: 'coder',
      displayName: 'Coder',
      capability: 'write',
      writeScope: ['README.md'],
      agentId: 'codex',
      position: 1,
    })
    const f = await createFixture({
      leadAgent: 'claude',
      advisorAgent: 'codex',
      leadPermissionMode: 'ask',
      extraRoles: [coderRole],
      initGitOnDisk: true,
    })

    // Seed 25 accepted pre-root double-message turns (50 messages > 48 bounded handoff tail).
    for (let i = 0; i < 25; i += 1) {
      const currentSession = f.db.sessionRepository.find(f.sessionId)!
      const draftsPage = f.db.conversationRepository.readPage({
        scope: 'drafts',
        sessionId: f.sessionId,
      })
      if (draftsPage.scope !== 'drafts') throw new Error('expected drafts page')
      const started = f.db.conversationRepository.beginRun({
        sessionId: f.sessionId,
        agentId: 'claude',
        settingsRevision: currentSession.settingsRevision,
        expectedCommentsRevision: draftsPage.commentsRevision,
        commentIds: [],
        roleId: LEAD_ROLE_ID,
        roleSlug: LEAD_ROLE_ID,
        roleDisplayName: 'Lead',
        roleCapability: 'write',
        rolePersistence: 'persistent',
        model: null,
        effort: null,
        content: `Pre-root question #${i}`,
        clientMessageId: randomUUID(),
        route: { type: 'primary' },
      })
      f.db.conversationRepository.recordDispatch(started.run.id, 'accepted', 'claude-pre-root-1')
      f.db.conversationRepository.applyEvent(f.sessionId, started.run.id, {
        agentId: 'claude',
        type: 'turn.started',
        turnId: `pre-root-turn-${i}`,
      })
      f.db.conversationRepository.applyEvent(f.sessionId, started.run.id, {
        agentId: 'claude',
        type: 'text.completed',
        turnId: `pre-root-turn-${i}`,
        outputId: `pre-root-out-${i}`,
        text: `Pre-root answer #${i}`,
      })
      f.db.conversationRepository.applyEvent(f.sessionId, started.run.id, {
        agentId: 'claude',
        type: 'turn.completed',
        turnId: `pre-root-turn-${i}`,
        outcome: 'completed',
      })
    }

    // Turn 26: Claude Lead proposes a write delegation to @coder (waits for user approval).
    harness.queue.push({
      delegate: {
        roleSlug: 'coder',
        goal: 'Update README.md after 25 turns',
        doneCriteria: 'README updated',
      },
      answer: 'UNIQUE-CLAUDE-POST25-REPLY',
    })
    expect((await f.flow.send(f.makeSendInput('Ask coder after 25 turns'))).ok).toBe(true)

    await vi.waitFor(
      () => {
        const pending = f.db.drizzle
          .select()
          .from(roleDelegations)
          .where(eq(roleDelegations.sessionId, f.sessionId))
          .all()
        expect(pending.some((d) => d.status === 'awaiting_approval')).toBe(true)
      },
      { timeout: 5_000 },
    )
    await f.waitForIdle()

    const awaiting = f.db.drizzle
      .select()
      .from(roleDelegations)
      .where(eq(roleDelegations.sessionId, f.sessionId))
      .get()!

    // Switch Lead CLI from claude -> codex while delegation is awaiting approval.
    const beforeSwitch = f.db.sessionRepository.find(f.sessionId)!
    const switchRoles: SessionRoleInput[] = []
    for (const r of beforeSwitch.settings.roles) {
      if (r.retiredAt) continue
      switchRoles.push({
        id: r.id,
        slug: r.slug,
        isBuiltin: r.isBuiltin,
        displayName: r.displayName,
        specialty: r.specialty,
        capability: r.capability,
        ...(r.writeScope ? { writeScope: r.writeScope } : {}),
        agentId: r.agentId,
        model: r.model,
        effort: r.effort,
        speed: r.speed ?? 'native',
        instructions: r.instructions,
        position: r.position,
      })
    }
    f.db.sessionRepository.saveSettings(f.sessionId, {
      lead: { ...beforeSwitch.settings.lead, agentId: 'codex', model: null, effort: null },
      roles: switchRoles,
    })

    // Decline the write delegation -> Codex Lead resumes and receives Claude's reply once,
    // advancing handoffCursorSequence past the root reply even though turns 0..1 were omitted.
    harness.queue.push({ answer: 'Codex resumed after 25 pre-root turns' })
    const pendingDelegation = f.db.conversationRepository.getRoleDelegation(awaiting.id)!
    const declineRes = await f.flow.respondRoleDelegation({
      sessionId: f.sessionId,
      delegationId: awaiting.id,
      expectedPromptId: pendingDelegation.approvalPrompt!.promptId,
      decision: 'decline',
    })
    expect(declineRes.ok).toBe(true)

    await vi.waitFor(() => expect(harness.runs.length).toBe(2), { timeout: 5_000 })
    await f.waitForIdle()
    expect(JSON.stringify(harness.runs[1]!.promptEnvelope)).toContain('UNIQUE-CLAUDE-POST25-REPLY')

    // Next ordinary turn on Codex Lead MUST NOT re-handoff UNIQUE-CLAUDE-POST25-REPLY!
    harness.queue.push({ answer: 'Codex follow-up ok' })
    expect((await f.flow.send(f.makeSendInput('Next ordinary turn after 25-turn resume'))).ok).toBe(
      true,
    )
    await vi.waitFor(() => expect(harness.runs.length).toBe(3), { timeout: 5_000 })
    await f.waitForIdle()
    expect(JSON.stringify(harness.runs[2]!.promptEnvelope)).not.toContain(
      'UNIQUE-CLAUDE-POST25-REPLY',
    )
  })

  it('Opus-F2: lease-downgraded ordinary Lead turn keeps session_history and allowSessionSearch while running read_only', async () => {
    const writerRole = makeCustomRole({
      slug: 'writer',
      displayName: 'Writer',
      capability: 'write',
      writeScope: ['README.md'],
      agentId: 'codex',
      position: 1,
    })
    const f = await createFixture({
      leadAgent: 'claude',
      advisorAgent: 'codex',
      extraRoles: [writerRole],
    })

    // Hold a direct @writer run so the write lease is occupied.
    let releaseWriter!: () => void
    const writerHold = new Promise<void>((done) => {
      releaseWriter = done
    })
    harness.queue.push({ hold: writerHold, answer: 'Writer finished.' })
    harness.queue.push({ answer: 'Lead read-only answered.' })

    expect((await f.flow.send(f.makeSendInput('@writer Hold the write lease'))).ok).toBe(true)
    await vi.waitFor(() => expect(harness.runs.length).toBe(1), { timeout: 5_000 })

    // Send an ordinary Lead turn while @writer holds the lease -> Lead downgrades to read_only
    // but MUST still receive session_history + allowSessionSearch!
    expect(
      (await f.flow.send(f.makeSendInput('Ordinary Lead check while writer holds lease'))).ok,
    ).toBe(true)
    await vi.waitFor(() => expect(harness.runs.length).toBe(2), { timeout: 5_000 })

    const leadRun = harness.runs[1]!
    expect(leadRun.roleId).toBe(LEAD_ROLE_ID)
    expect(leadRun.turnWriteAccess).toBe('read_only')
    expect(leadRun.promptEnvelope.hasSessionHistory).toBe(true)
    expect(leadRun.promptEnvelope.allowSessionSearch).toBe(true)

    releaseWriter()
    await f.waitForIdle()
  })

  it('keeps breakerPauseSignature intact and allows retry_resume when an auto-paused specialist settles failed after a prior role failure', async () => {
    const f = await createFixture({ leadAgent: 'claude', advisorAgent: 'codex' })
    const sess = f.db.sessionRepository.find(f.sessionId)!
    const lead = f.db.conversationRepository.beginRun({
      sessionId: f.sessionId,
      agentId: 'claude',
      settingsRevision: sess.settingsRevision,
      expectedCommentsRevision: 0,
      commentIds: [],
      roleId: LEAD_ROLE_ID,
      roleSlug: LEAD_ROLE_ID,
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      model: null,
      effort: null,
      content: 'Root for immutable auto-pause signature test',
      clientMessageId: randomUUID(),
      route: { type: 'primary' },
    }).run
    const enq = f.db.conversationRepository.enqueueRoleDelegation({
      sessionId: f.sessionId,
      rootUserMessageId: lead.userMessageId,
      parentRunId: lead.id,
      nativeCallId: 'brk-immutable-sig',
      roleSlug: 'advisor',
      goal: 'Inspect repo',
      doneCriteria: 'Report findings',
    })
    if (!enq.ok) throw new Error('expected enq')
    f.db.conversationRepository.applyEvent(f.sessionId, lead.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: 'lead-imm-t1',
      outcome: 'completed',
    })
    f.db.conversationRepository.reconcileLeadTurnDelegations(lead.id, { planSubmitted: false })
    const spec = f.db.conversationRepository.beginDelegatedSpecialistRun({
      delegationId: enq.delegationId,
      authorization: { mode: 'auto', isGitRepo: true },
    })
    if (!spec.ok) throw new Error('expected spec')

    // Enable Auto-pause and seed 1 prior @advisor delegation failure on the session breaker.
    f.flow.respondLoopBreaker({
      sessionId: f.sessionId,
      action: 'set_auto_pause',
      autoPauseEnabled: true,
    })
    const core: unknown = Reflect.get(f.flow, 'core')
    const loopBreakerForFn: unknown =
      core && typeof core === 'object' ? Reflect.get(core, 'loopBreakerFor') : undefined
    const breaker: unknown =
      typeof loopBreakerForFn === 'function'
        ? Reflect.apply(loopBreakerForFn, core, [f.sessionId])
        : undefined
    const onDelFail: unknown =
      breaker && typeof breaker === 'object'
        ? Reflect.get(breaker, 'onDelegationFailure')
        : undefined
    const onToolCall: unknown =
      breaker && typeof breaker === 'object' ? Reflect.get(breaker, 'onToolCall') : undefined
    if (typeof onDelFail !== 'function' || typeof onToolCall !== 'function') {
      throw new Error('expected loopBreaker methods')
    }

    const baseTs = Date.now()
    Reflect.apply(onDelFail, breaker, [
      { roleSlug: 'advisor', nowMs: baseTs, fanoutBatchId: 'prior-batch' },
    ])
    for (let i = 1; i <= 6; i += 1) {
      Reflect.apply(onToolCall, breaker, [
        {
          runId: spec.run.id,
          roleSlug: 'advisor',
          toolName: 'bash',
          argSignature: 'cmd:stuck',
          nowMs: baseTs + i * 100,
        },
      ])
    }

    // Settle specialist as failed under auto-pause (which snapshots breakerPauseSignature),
    // then simulate the late 2nd onDelegationFailure from settlement.
    f.db.conversationRepository.applyEvent(f.sessionId, spec.run.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: 'spec-imm-t1',
      outcome: 'failed',
    })
    f.db.conversationRepository.recordNativeEffects(spec.run.id, 'settled')
    f.db.conversationRepository.settleDelegatedSpecialistRun({
      delegationId: enq.delegationId,
      status: 'failed',
      resultSummary: 'Aborted by loop circuit breaker.',
    })
    f.db.conversationRepository.pausePlanOnDelegationResumeFailure({
      delegationId: enq.delegationId,
      reason: 'loop_breaker_paused',
    })
    const coordinator: unknown =
      core && typeof core === 'object' ? Reflect.get(core, 'delegations') : undefined
    const pauseSigFn: unknown =
      coordinator && typeof coordinator === 'object'
        ? Reflect.get(coordinator, 'breakerPauseSignature')
        : undefined
    const capturePauseSnapFn: unknown =
      coordinator && typeof coordinator === 'object'
        ? Reflect.get(coordinator, 'captureBreakerPauseSnapshot')
        : undefined
    if (typeof pauseSigFn !== 'function' || typeof capturePauseSnapFn !== 'function') {
      throw new Error('expected coordinator pause snapshot helpers')
    }
    const recordedSig: unknown = Reflect.apply(pauseSigFn, coordinator, [f.sessionId])
    Reflect.apply(capturePauseSnapFn, coordinator, [
      { id: enq.delegationId, sessionId: f.sessionId },
    ])

    // Late 2nd delegation failure arrives AFTER snapshot -> signature MUST remain unchanged!
    Reflect.apply(onDelFail, breaker, [
      { roleSlug: 'advisor', nowMs: baseTs + 1_000, fanoutBatchId: 'aborted-batch' },
    ])
    expect(Reflect.apply(pauseSigFn, coordinator, [f.sessionId])).toBe(recordedSig)

    // retry_resume MUST succeed instead of failing with breaker_conflict.
    harness.handler = () => ({ answer: 'Lead resumed after immutable pause.' })
    const retried = await f.flow.respondRoleDelegation({
      sessionId: f.sessionId,
      delegationId: enq.delegationId,
      decision: 'retry_resume',
    })
    expect(retried.ok).toBe(true)
    await vi.waitFor(
      () => {
        expect(
          f.db.conversationRepository.getRoleDelegation(enq.delegationId)?.resumeLeadRunId,
        ).toBeTruthy()
      },
      { timeout: 5_000 },
    )
  })

  it('Phase 1 (R06/R07): double Full (including read-only Lead) skips write approval prompts, while unconfirmedPriorWrite and unverified review evidence block cleanly without awaiting_approval cards', async () => {
    // 1. Read-only Lead + double Full in non-Git directory: skips write_non_git approval completely (0 prompts).
    const roLeadFull = await createFixture({
      leadAgent: 'claude',
      advisorAgent: 'codex',
      extraRoles: [makeCustomRole({ slug: 'coder', capability: 'write', agentId: 'codex' })],
      projectKind: 'directory',
      initGitOnDisk: false,
    })
    const createdRo = roLeadFull.db.sessionRepository.find(roLeadFull.sessionId)!
    roLeadFull.db.sessionRepository.saveSettings(roLeadFull.sessionId, {
      lead: { ...createdRo.settings.lead, capability: 'read_only' },
      roles: createdRo.settings.roles
        .filter((r) => !r.retiredAt)
        .map((r) => ({
          id: r.id,
          slug: r.slug,
          isBuiltin: r.isBuiltin,
          displayName: r.displayName,
          specialty: r.specialty,
          capability: r.capability,
          agentId: r.agentId,
          model: r.model,
          effort: r.effort,
          speed: r.speed,
          instructions: r.instructions,
          position: r.position,
        })),
    })
    const roLeadAfterSettings = roLeadFull.db.sessionRepository.find(roLeadFull.sessionId)!
    roLeadFull.db.sessionRepository.savePermission({
      sessionId: roLeadFull.sessionId,
      agentId: 'claude',
      mode: 'full',
      expectedRevision: roLeadAfterSettings.settingsRevision,
      confirmedFullAccess: true,
    })
    harness.queue.push(
      { delegate: { roleSlug: 'coder', goal: 'Edit README', doneCriteria: 'Updated' } },
      { answer: 'Coder edited README.' },
      { answer: 'Read-only Lead wrapped up.' },
    )
    expect((await roLeadFull.flow.send(roLeadFull.makeSendInput('Delegate edit'))).ok).toBe(true)
    await vi.waitFor(
      () => {
        const list = roLeadFull.db.conversationRepository.listDelegationsForSession(
          roLeadFull.sessionId,
        )
        expect(list).toHaveLength(1)
        expect(list[0]?.status).toBe('completed')
      },
      { timeout: 5_000 },
    )
    expect(
      roLeadFull.db.conversationRepository.listDelegationsForSession(roLeadFull.sessionId)[0]
        ?.approvalPrompt,
    ).toBeUndefined()

    // 2. Double Full + unconfirmedPriorWrite: MUST block cleanly without creating awaiting_approval card or blind overwrite!
    const unconfirmedFix = await createFixture({
      leadAgent: 'claude',
      advisorAgent: 'codex',
      extraRoles: [makeCustomRole({ slug: 'coder', capability: 'write', agentId: 'codex' })],
      projectKind: 'git',
      initGitOnDisk: true,
    })
    const uBeforePerm = unconfirmedFix.db.sessionRepository.find(unconfirmedFix.sessionId)!
    unconfirmedFix.db.sessionRepository.savePermission({
      sessionId: unconfirmedFix.sessionId,
      agentId: 'claude',
      mode: 'full',
      expectedRevision: uBeforePerm.settingsRevision,
      confirmedFullAccess: true,
    })
    const uRepo = unconfirmedFix.db.conversationRepository
    const uCoder = unconfirmedFix.db.sessionRepository
      .find(unconfirmedFix.sessionId)!
      .settings.roles.find((r) => r.slug === 'coder')!
    const priorWrite = uRepo.beginRun({
      sessionId: unconfirmedFix.sessionId,
      clientMessageId: randomUUID(),
      content: 'Interrupted prior edit',
      agentId: uCoder.agentId,
      roleId: uCoder.id,
      roleSlug: uCoder.slug,
      roleDisplayName: uCoder.displayName,
      roleCapability: 'write',
      turnWriteAccess: 'write',
      rolePersistence: 'persistent',
      settingsRevision: unconfirmedFix.db.sessionRepository.find(unconfirmedFix.sessionId)!
        .settingsRevision,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 0,
    }).run
    uRepo.applyEvent(unconfirmedFix.sessionId, priorWrite.id, {
      type: 'session.started',
      agentId: 'codex',
      nativeSessionId: 'unconfirmed-coder-full',
    })
    uRepo.recordDispatch(priorWrite.id, 'accepted', 'unconfirmed-coder-full', randomUUID())
    uRepo.recordNativeEffects(priorWrite.id, 'pending')
    uRepo.recoverInterruptedRuns()
    uRepo.setContinuation(
      unconfirmedFix.sessionId,
      'codex',
      'recovery_required',
      'unknown',
      1,
      undefined,
      uCoder.id,
    )
    const runsBeforeUnconfirmed = harness.runs.length
    harness.queue.push(
      { delegate: { roleSlug: 'coder', goal: 'Edit after crash', doneCriteria: 'Done' } },
      { answer: 'Lead handled blocked delegation.' },
    )
    expect((await unconfirmedFix.flow.send(unconfirmedFix.makeSendInput('Try edit'))).ok).toBe(true)
    await vi.waitFor(
      () => {
        const del = uRepo.listDelegationsForSession(unconfirmedFix.sessionId)[0]
        expect(del?.status).toBe('failed')
      },
      { timeout: 5_000 },
    )
    const uDel = uRepo.listDelegationsForSession(unconfirmedFix.sessionId)[0]!
    expect(uDel.status).toBe('failed')
    expect(uDel.declineCode).toBe('background_work_unconfirmed')
    expect(uDel.declineReason).toMatch(/previous write by this role is unconfirmed/iu)
    expect(uDel.approvalPrompt).toBeUndefined()
    expect(
      harness.runs.slice(runsBeforeUnconfirmed).filter((r) => r.roleId === uCoder.id),
    ).toHaveLength(0)

    // 3. Double Full + unverified workspace_review_evidence (verified=0) through real RoleDelegationExecution
    //    (including a provenBackgroundReader parent with nativeEffectsState='pending' — Finding 3):
    //    MUST settle once as 'failed' without creating a write_git approval card or spinning!
    const unverifiedFix = await createFixture({
      leadAgent: 'claude',
      advisorAgent: 'codex',
      extraRoles: [makeCustomRole({ slug: 'coder', capability: 'write', agentId: 'codex' })],
      projectKind: 'git',
      initGitOnDisk: true,
    })
    const vBeforePerm = unverifiedFix.db.sessionRepository.find(unverifiedFix.sessionId)!
    unverifiedFix.db.sessionRepository.savePermission({
      sessionId: unverifiedFix.sessionId,
      agentId: 'claude',
      mode: 'full',
      expectedRevision: vBeforePerm.settingsRevision,
      confirmedFullAccess: true,
    })
    const vRepo = unverifiedFix.db.conversationRepository
    const vSession = unverifiedFix.db.sessionRepository.find(unverifiedFix.sessionId)!
    const vParent = vRepo.beginRun({
      sessionId: unverifiedFix.sessionId,
      clientMessageId: randomUUID(),
      content: 'Parent Full run',
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      model: null,
      effort: null,
      settingsRevision: vSession.settingsRevision,
      expectedCommentsRevision: 0,
      commentIds: [],
    }).run
    expect(vParent.permissionMode).toBe('full')
    vRepo.applyEvent(unverifiedFix.sessionId, vParent.id, {
      agentId: 'claude',
      type: 'session.started',
      nativeSessionId: 'parent-full-bg-reader',
    })
    vRepo.recordDispatch(vParent.id, 'accepted', 'parent-full-bg-reader', randomUUID())
    const vEnq = vRepo.enqueueRoleDelegation({
      sessionId: unverifiedFix.sessionId,
      parentRunId: vParent.id,
      rootUserMessageId: vParent.userMessageId,
      nativeCallId: randomUUID(),
      roleSlug: 'coder',
      goal: 'Edit under unverified evidence',
      doneCriteria: 'Done',
    })
    if (!vEnq.ok) throw new Error('expected delegation enqueue ok')
    vRepo.applyEvent(unverifiedFix.sessionId, vParent.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: vParent.id,
      outcome: 'completed',
    })
    vRepo.recordNativeEffects(vParent.id, 'pending')
    vRepo.writes.save({
      runId: vParent.id,
      checkoutId: unverifiedFix.directory,
      formal: true,
      delivery: 'delivered',
      verified: false,
    })
    const vCore: unknown = Reflect.get(unverifiedFix.flow, 'core')
    const vDelegations: unknown =
      vCore && typeof vCore === 'object' ? Reflect.get(vCore, 'delegations') : undefined
    const vExec: unknown =
      vDelegations && typeof vDelegations === 'object'
        ? Reflect.get(vDelegations, 'execution')
        : undefined
    const vFreshness: unknown =
      vCore && typeof vCore === 'object' ? Reflect.get(vCore, 'freshness') : undefined
    const vGate: unknown =
      vCore && typeof vCore === 'object' ? Reflect.get(vCore, 'gate') : undefined
    if (
      !vExec ||
      typeof vExec !== 'object' ||
      !vFreshness ||
      typeof vFreshness !== 'object' ||
      !vGate ||
      typeof vGate !== 'object'
    )
      throw new Error('expected delegation execution internals')
    const origBgAdm: unknown = Reflect.get(vGate, 'delegationBackgroundAdmission')
    const origReval: unknown = Reflect.get(vFreshness, 'revalidate')
    const vDispatchFn: unknown = Reflect.get(vExec, 'dispatchApprovedSpecialist')
    if (typeof vDispatchFn !== 'function') throw new Error('expected dispatchApprovedSpecialist')
    // Simulate provenBackgroundReader (admitsDelegationBackground -> clear) while parent is pending,
    // and revalidate keeping verified=0 so checkApprovalTx triggers inside dispatchApprovedSpecialist!
    Reflect.set(vGate, 'delegationBackgroundAdmission', () => ({ kind: 'clear' }))
    Reflect.set(vFreshness, 'revalidate', async () => undefined)
    try {
      await Reflect.apply(vDispatchFn, vExec, [vEnq.delegationId, { mode: 'auto' }])
    } finally {
      Reflect.set(vFreshness, 'revalidate', origReval)
      Reflect.set(vGate, 'delegationBackgroundAdmission', origBgAdm)
    }
    const vDel = vRepo.getRoleDelegation(vEnq.delegationId)!
    expect(vDel.status).toBe('failed')
    expect(vDel.approvalPrompt).toBeUndefined()
    expect(vDel.declineReason).toMatch(/Workspace review evidence is unverified/iu)

    // 4. Finding 1: Full parent -> switch Lead to Ask -> unconfirmedPriorWrite card -> switch back to Full ->
    //    existing card MUST stay approvable and launch cleanly (not wedge or fail); changed risk MUST still block!
    const toggleFix = await createFixture({
      leadAgent: 'claude',
      advisorAgent: 'codex',
      extraRoles: [makeCustomRole({ slug: 'coder', capability: 'write', agentId: 'codex' })],
      projectKind: 'git',
      initGitOnDisk: true,
    })
    const tRepo = toggleFix.db.conversationRepository
    const tCoder = toggleFix.db.sessionRepository
      .find(toggleFix.sessionId)!
      .settings.roles.find((r) => r.slug === 'coder')!
    toggleFix.db.sessionRepository.savePermission({
      sessionId: toggleFix.sessionId,
      agentId: 'claude',
      mode: 'full',
      expectedRevision: toggleFix.db.sessionRepository.find(toggleFix.sessionId)!.settingsRevision,
      confirmedFullAccess: true,
    })
    const tPrior = tRepo.beginRun({
      sessionId: toggleFix.sessionId,
      clientMessageId: randomUUID(),
      content: 'Prior interrupted write',
      agentId: tCoder.agentId,
      roleId: tCoder.id,
      roleSlug: tCoder.slug,
      roleDisplayName: tCoder.displayName,
      roleCapability: 'write',
      turnWriteAccess: 'write',
      rolePersistence: 'persistent',
      settingsRevision: toggleFix.db.sessionRepository.find(toggleFix.sessionId)!.settingsRevision,
      model: null,
      effort: null,
      commentIds: [],
      expectedCommentsRevision: 0,
    }).run
    tRepo.applyEvent(toggleFix.sessionId, tPrior.id, {
      type: 'session.started',
      agentId: 'codex',
      nativeSessionId: 'toggle-coder-thread',
    })
    tRepo.recordDispatch(tPrior.id, 'accepted', 'toggle-coder-thread', randomUUID())
    tRepo.recordNativeEffects(tPrior.id, 'pending')
    tRepo.recoverInterruptedRuns()
    tRepo.setContinuation(
      toggleFix.sessionId,
      'codex',
      'recovery_required',
      'unknown',
      1,
      undefined,
      tCoder.id,
    )
    const tParent = tRepo.beginRun({
      sessionId: toggleFix.sessionId,
      clientMessageId: randomUUID(),
      content: 'Full parent run before toggle',
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      model: null,
      effort: null,
      settingsRevision: toggleFix.db.sessionRepository.find(toggleFix.sessionId)!.settingsRevision,
      expectedCommentsRevision: tRepo.read(toggleFix.sessionId).commentsRevision,
      commentIds: [],
    }).run
    expect(tParent.permissionMode).toBe('full')
    const tEnq = tRepo.enqueueRoleDelegation({
      sessionId: toggleFix.sessionId,
      parentRunId: tParent.id,
      rootUserMessageId: tParent.userMessageId,
      nativeCallId: randomUUID(),
      roleSlug: 'coder',
      goal: 'Edit after toggle',
      doneCriteria: 'Done',
    })
    if (!tEnq.ok) throw new Error('expected tEnq ok')
    tRepo.applyEvent(toggleFix.sessionId, tParent.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: tParent.id,
      outcome: 'completed',
    })
    tRepo.recordNativeEffects(tParent.id, 'settled')
    // Switch Lead to Ask -> prepares awaiting_approval card with unconfirmedPriorWrite risk fingerprint.
    toggleFix.db.sessionRepository.savePermission({
      sessionId: toggleFix.sessionId,
      agentId: 'claude',
      mode: 'ask',
      expectedRevision: toggleFix.db.sessionRepository.find(toggleFix.sessionId)!.settingsRevision,
      confirmedFullAccess: false,
    })
    const tPrepared = tRepo.prepareDelegationApproval(tEnq.delegationId, true)
    expect(tPrepared?.delegation.status).toBe('awaiting_approval')
    expect(tPrepared?.delegation.approvalPrompt?.unconfirmedPriorWrite).toBe(true)
    const tPromptId = tPrepared!.delegation.approvalPrompt!.promptId
    // Switch Lead back to Full -> user clicking allow_once MUST succeed (not wedge!).
    toggleFix.db.sessionRepository.savePermission({
      sessionId: toggleFix.sessionId,
      agentId: 'claude',
      mode: 'full',
      expectedRevision: toggleFix.db.sessionRepository.find(toggleFix.sessionId)!.settingsRevision,
      confirmedFullAccess: true,
    })
    harness.queue.push({ answer: 'Coder finished after toggle.' }, { answer: 'Lead wrapped.' })
    const approvedAfterToggle = await toggleFix.flow.respondRoleDelegation({
      sessionId: toggleFix.sessionId,
      delegationId: tEnq.delegationId,
      expectedPromptId: tPromptId,
      decision: 'allow_once',
    })
    expect(approvedAfterToggle.ok).toBe(true)
    await vi.waitFor(
      () => expect(tRepo.getRoleDelegation(tEnq.delegationId)?.status).toBe('completed'),
      { timeout: 5_000 },
    )

    // 5. Finding 2: freshness.revalidate throwing abort timeout MUST settle once as failed (prep_timeout) without spinning!
    const abortFix = await createFixture({
      leadAgent: 'claude',
      advisorAgent: 'codex',
      extraRoles: [makeCustomRole({ slug: 'coder', capability: 'write', agentId: 'codex' })],
      projectKind: 'git',
      initGitOnDisk: true,
    })
    abortFix.db.sessionRepository.savePermission({
      sessionId: abortFix.sessionId,
      agentId: 'claude',
      mode: 'full',
      expectedRevision: abortFix.db.sessionRepository.find(abortFix.sessionId)!.settingsRevision,
      confirmedFullAccess: true,
    })
    const aRepo = abortFix.db.conversationRepository
    const aParent = aRepo.beginRun({
      sessionId: abortFix.sessionId,
      clientMessageId: randomUUID(),
      content: 'Parent for revalidate timeout',
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      model: null,
      effort: null,
      settingsRevision: abortFix.db.sessionRepository.find(abortFix.sessionId)!.settingsRevision,
      expectedCommentsRevision: 0,
      commentIds: [],
    }).run
    const aEnq = aRepo.enqueueRoleDelegation({
      sessionId: abortFix.sessionId,
      parentRunId: aParent.id,
      rootUserMessageId: aParent.userMessageId,
      nativeCallId: randomUUID(),
      roleSlug: 'coder',
      goal: 'Edit during revalidate timeout',
      doneCriteria: 'Done',
    })
    if (!aEnq.ok) throw new Error('expected aEnq ok')
    aRepo.applyEvent(abortFix.sessionId, aParent.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: aParent.id,
      outcome: 'completed',
    })
    aRepo.recordNativeEffects(aParent.id, 'settled')
    aRepo.writes.save({
      runId: aParent.id,
      checkoutId: abortFix.directory,
      formal: true,
      delivery: 'delivered',
      verified: true,
    })
    const aCore: unknown = Reflect.get(abortFix.flow, 'core')
    const aDelegations: unknown =
      aCore && typeof aCore === 'object' ? Reflect.get(aCore, 'delegations') : undefined
    const aExec: unknown =
      aDelegations && typeof aDelegations === 'object'
        ? Reflect.get(aDelegations, 'execution')
        : undefined
    const aFreshness: unknown =
      aCore && typeof aCore === 'object' ? Reflect.get(aCore, 'freshness') : undefined
    if (!aExec || typeof aExec !== 'object' || !aFreshness || typeof aFreshness !== 'object')
      throw new Error('expected abort delegation execution internals')
    const origAReval: unknown = Reflect.get(aFreshness, 'revalidate')
    const aDispatchFn: unknown = Reflect.get(aExec, 'dispatchApprovedSpecialist')
    if (typeof aDispatchFn !== 'function') throw new Error('expected dispatchApprovedSpecialist')
    Reflect.set(aFreshness, 'revalidate', async () => {
      throw new Error('revalidation_io_failure')
    })
    try {
      await Reflect.apply(aDispatchFn, aExec, [aEnq.delegationId, { mode: 'auto' }])
    } finally {
      Reflect.set(aFreshness, 'revalidate', origAReval)
    }
    const aDel = aRepo.getRoleDelegation(aEnq.delegationId)!
    expect(aDel.status).toBe('failed')
    expect(aDel.declineReason).toContain('revalidation_io_failure')
  })

  it('Final Gate S1-1: Full->Ask->Full unconfirmedPriorWrite card settles failed (not approved/zombie) when Git undo is lost or risk fingerprint changes', async () => {
    const fix = await createFixture({
      leadAgent: 'claude',
      advisorAgent: 'codex',
      extraRoles: [makeCustomRole({ slug: 'coder', capability: 'write', agentId: 'codex' })],
      projectKind: 'git',
      initGitOnDisk: true,
    })
    const repo = fix.db.conversationRepository
    const coder = fix.db.sessionRepository
      .find(fix.sessionId)!
      .settings.roles.find((r) => r.slug === 'coder')!

    const setLeadMode = (mode: 'ask' | 'full') => {
      const cur = fix.db.sessionRepository.find(fix.sessionId)!
      fix.db.sessionRepository.savePermission({
        sessionId: fix.sessionId,
        agentId: 'claude',
        mode,
        expectedRevision: cur.settingsRevision,
        confirmedFullAccess: mode === 'full',
      })
    }

    // 1. Seed unconfirmed prior write on @coder, then enqueue 3 delegations on a Full parent run and settle parent
    setLeadMode('full')
    const sFull = fix.db.sessionRepository.find(fix.sessionId)!
    const prior = repo.beginRun({
      sessionId: fix.sessionId,
      clientMessageId: randomUUID(),
      content: 'Prior crashed write',
      agentId: 'codex',
      roleId: coder.id,
      roleSlug: coder.slug,
      roleDisplayName: coder.displayName,
      roleCapability: 'write',
      turnWriteAccess: 'write',
      rolePersistence: 'persistent',
      model: null,
      effort: null,
      settingsRevision: sFull.settingsRevision,
      expectedCommentsRevision: repo.read(fix.sessionId).commentsRevision,
      commentIds: [],
    }).run
    repo.applyEvent(fix.sessionId, prior.id, {
      type: 'session.started',
      agentId: 'codex',
      nativeSessionId: 'prior-s1-1',
    })
    repo.recordDispatch(prior.id, 'accepted', 'prior-s1-1', randomUUID())
    repo.recordNativeEffects(prior.id, 'pending')
    repo.recoverInterruptedRuns()
    repo.setContinuation(
      fix.sessionId,
      'codex',
      'recovery_required',
      'unknown',
      1,
      undefined,
      coder.id,
    )

    const enqueueOnNewFullParent = (goal: string): string => {
      setLeadMode('full')
      const parent = repo.beginRun({
        sessionId: fix.sessionId,
        clientMessageId: randomUUID(),
        content: `Parent Full run: ${goal}`,
        agentId: 'claude',
        roleId: LEAD_ROLE_ID,
        model: null,
        effort: null,
        settingsRevision: fix.db.sessionRepository.find(fix.sessionId)!.settingsRevision,
        expectedCommentsRevision: repo.read(fix.sessionId).commentsRevision,
        commentIds: [],
      }).run
      const enq = repo.enqueueRoleDelegation({
        sessionId: fix.sessionId,
        parentRunId: parent.id,
        rootUserMessageId: parent.userMessageId,
        nativeCallId: randomUUID(),
        roleSlug: 'coder',
        goal,
        doneCriteria: 'Done',
      })
      if (!enq.ok) throw new Error(`expected enqueue ok for ${goal}: ${enq.message}`)
      repo.applyEvent(fix.sessionId, parent.id, {
        agentId: 'claude',
        type: 'turn.completed',
        turnId: parent.id,
        outcome: 'completed',
      })
      repo.recordNativeEffects(parent.id, 'settled')
      return enq.delegationId
    }

    // 2. Switch Lead to Ask and prepare Git-with-Undo unconfirmedPriorWrite card (noGitUndo omitted)
    const delId1 = enqueueOnNewFullParent('Edit after Git loss')
    setLeadMode('ask')
    const prepared1 = repo.prepareDelegationApproval(delId1, true)
    expect(prepared1?.delegation.status).toBe('awaiting_approval')
    expect(prepared1?.delegation.approvalPrompt?.baseKind).toBe('write_git')
    expect(prepared1?.delegation.approvalPrompt?.unconfirmedPriorWrite).toBe(true)
    expect(prepared1?.delegation.approvalPrompt?.noGitUndo).not.toBe(true)
    const promptId1 = prepared1!.delegation.approvalPrompt!.promptId

    // 3. Switch Lead back to Full, then lose Git undo (isGitRepo: false) BEFORE user clicks allow_once!
    //    Old Git-with-Undo card MUST NOT approve; it MUST settle cleanly to 'failed' with no zombie card!
    setLeadMode('full')
    const dec1 = repo.recordDelegationDecision({
      sessionId: fix.sessionId,
      delegationId: delId1,
      expectedPromptId: promptId1,
      decision: 'allow_once',
      isGitRepo: false,
    })
    expect(dec1.action).toBe('blocked')
    expect(dec1.delegation.status).toBe('failed')
    expect(dec1.delegation.declineCode).toBe('background_work_unconfirmed')
    expect(dec1.delegation.declineReason).toMatch(/previous write by this role is unconfirmed/iu)
    expect(dec1.delegation.approvalPrompt).toBeUndefined()

    // 4. Second delegation: approved under Git-with-Undo, then Git is lost BEFORE beginDelegatedSpecialistRun!
    const delId2 = enqueueOnNewFullParent('Edit losing Git before start')
    setLeadMode('ask')
    const prepared2 = repo.prepareDelegationApproval(delId2, true)!
    const approved2 = repo.recordDelegationDecision({
      sessionId: fix.sessionId,
      delegationId: delId2,
      expectedPromptId: prepared2.delegation.approvalPrompt!.promptId,
      decision: 'allow_once',
      isGitRepo: true,
    })
    expect(approved2.action).toBe('approved')
    setLeadMode('full')
    const started2 = repo.beginDelegatedSpecialistRun({
      delegationId: delId2,
      authorization: { mode: 'user_approved', isGitRepo: false },
    })
    expect(started2.ok).toBe(false)
    if (started2.ok) throw new Error('expected blocked result')
    expect(started2.reason).toBe('dispatch_failed')
    expect(started2.delegation.status).toBe('failed')
    expect(started2.delegation.declineCode).toBe('background_work_unconfirmed')
    expect(started2.delegation.approvalPrompt).toBeUndefined()

    // 5. Third delegation: riskFingerprint changes while awaiting_approval under Full->Ask->Full ->
    //    submitting old promptId settles 'failed' instead of throwing and leaving awaiting_approval stuck!
    const delId3 = enqueueOnNewFullParent('Edit with changed risk fingerprint')
    setLeadMode('ask')
    const prepared3 = repo.prepareDelegationApproval(delId3, true)!
    const promptId3 = prepared3.delegation.approvalPrompt!.promptId
    // Change bindingWriteGate riskFingerprint via updated executor/native identity on the unsettled prior write!
    repo.recordDispatch(prior.id, 'accepted', 'prior-s1-1-changed', randomUUID())
    setLeadMode('full')
    const dec3 = repo.recordDelegationDecision({
      sessionId: fix.sessionId,
      delegationId: delId3,
      expectedPromptId: promptId3,
      decision: 'allow_once',
      isGitRepo: true,
    })
    expect(dec3.action).toBe('blocked')
    expect(dec3.delegation.status).toBe('failed')
    expect(dec3.delegation.declineCode).toBe('background_work_unconfirmed')
    expect(dec3.delegation.approvalPrompt).toBeUndefined()
  })

  it('Final Gate S1-R2-1: repeated double-Full blocked write delegations observe loop breaker, auto-pause Lead resume, and align delegation.failed event reason', async () => {
    const fix = await createFixture({
      leadAgent: 'claude',
      advisorAgent: 'codex',
      extraRoles: [makeCustomRole({ slug: 'coder', capability: 'write', agentId: 'codex' })],
      projectKind: 'git',
      initGitOnDisk: true,
    })
    const repo = fix.db.conversationRepository
    const coder = fix.db.sessionRepository
      .find(fix.sessionId)!
      .settings.roles.find((r) => r.slug === 'coder')!

    fix.flow.respondLoopBreaker({
      sessionId: fix.sessionId,
      action: 'set_auto_pause',
      autoPauseEnabled: true,
    })

    const setLeadMode = (mode: 'ask' | 'full') => {
      const cur = fix.db.sessionRepository.find(fix.sessionId)!
      fix.db.sessionRepository.savePermission({
        sessionId: fix.sessionId,
        agentId: 'claude',
        mode,
        expectedRevision: cur.settingsRevision,
        confirmedFullAccess: mode === 'full',
      })
    }

    // Seed an unconfirmed prior write on @coder so subsequent double-Full writes block immediately
    setLeadMode('full')
    const sFull = fix.db.sessionRepository.find(fix.sessionId)!
    const prior = repo.beginRun({
      sessionId: fix.sessionId,
      clientMessageId: randomUUID(),
      content: 'Prior unconfirmed write',
      agentId: 'codex',
      roleId: coder.id,
      roleSlug: coder.slug,
      roleDisplayName: coder.displayName,
      roleCapability: 'write',
      turnWriteAccess: 'write',
      rolePersistence: 'persistent',
      model: null,
      effort: null,
      settingsRevision: sFull.settingsRevision,
      expectedCommentsRevision: repo.read(fix.sessionId).commentsRevision,
      commentIds: [],
    }).run
    repo.applyEvent(fix.sessionId, prior.id, {
      type: 'session.started',
      agentId: 'codex',
      nativeSessionId: 'prior-s1-r2-1',
    })
    repo.recordDispatch(prior.id, 'accepted', 'prior-s1-r2-1', randomUUID())
    repo.recordNativeEffects(prior.id, 'pending')
    repo.recoverInterruptedRuns()
    repo.setContinuation(
      fix.sessionId,
      'codex',
      'recovery_required',
      'unknown',
      1,
      undefined,
      coder.id,
    )

    const enqueueFullWrite = (goal: string): { delegationId: string; parentRunId: string } => {
      setLeadMode('full')
      const parent = repo.beginRun({
        sessionId: fix.sessionId,
        clientMessageId: randomUUID(),
        content: `Parent Full run: ${goal}`,
        agentId: 'claude',
        roleId: LEAD_ROLE_ID,
        model: null,
        effort: null,
        settingsRevision: fix.db.sessionRepository.find(fix.sessionId)!.settingsRevision,
        expectedCommentsRevision: repo.read(fix.sessionId).commentsRevision,
        commentIds: [],
      }).run
      const enq = repo.enqueueRoleDelegation({
        sessionId: fix.sessionId,
        parentRunId: parent.id,
        rootUserMessageId: parent.userMessageId,
        nativeCallId: randomUUID(),
        roleSlug: 'coder',
        goal,
        doneCriteria: 'Done',
      })
      if (!enq.ok) throw new Error(`expected enqueue ok: ${enq.message}`)
      repo.applyEvent(fix.sessionId, parent.id, {
        agentId: 'claude',
        type: 'turn.completed',
        turnId: parent.id,
        outcome: 'completed',
      })
      repo.recordNativeEffects(parent.id, 'settled')
      return { delegationId: enq.delegationId, parentRunId: parent.id }
    }

    const coreObj: unknown = Reflect.get(fix.flow, 'core')
    const delegationsObj: unknown =
      coreObj && typeof coreObj === 'object' ? Reflect.get(coreObj, 'delegations') : undefined
    const execObj: unknown =
      delegationsObj && typeof delegationsObj === 'object'
        ? Reflect.get(delegationsObj, 'execution')
        : undefined
    const dispatchFn: unknown =
      execObj && typeof execObj === 'object'
        ? Reflect.get(execObj, 'dispatchApprovedSpecialist')
        : undefined
    const readBreakerState = (): unknown => {
      const fn: unknown =
        coreObj && typeof coreObj === 'object'
          ? Reflect.get(coreObj, 'loopBreakerState')
          : undefined
      return typeof fn === 'function' ? Reflect.apply(fn, coreObj, [fix.sessionId]) : undefined
    }
    if (typeof dispatchFn !== 'function') throw new Error('expected dispatchApprovedSpecialist')

    // 1st double-Full blocked write via dispatchApprovedSpecialist (pre-slot prepareApproval blocked path)
    const first = enqueueFullWrite('First blocked edit')
    await Reflect.apply(dispatchFn, execObj, [first.delegationId, { mode: 'auto' }])
    expect(repo.getRoleDelegation(first.delegationId)?.status).toBe('failed')
    expect(repo.getRoleDelegation(first.delegationId)?.declineCode).toBe(
      'background_work_unconfirmed',
    )

    // Verify delegation.failed event payload aligns with declineCode ('background_work_unconfirmed')
    const failedEvent = fix.db.drizzle
      .select({ payload: agentEventJournal.payload })
      .from(agentEventJournal)
      .where(
        and(
          eq(agentEventJournal.sessionId, fix.sessionId),
          eq(agentEventJournal.eventType, 'delegation.failed'),
        ),
      )
      .all()
      .at(-1)
    expect(failedEvent).toBeDefined()
    expect(JSON.parse(failedEvent!.payload)).toMatchObject({
      delegationId: first.delegationId,
      reason: 'background_work_unconfirmed',
    })

    // 2nd consecutive double-Full blocked write MUST trip repeat_delegation_failure -> paused_for_user
    // and auto-pause Lead resume (no automatic Lead resume run created)
    const second = enqueueFullWrite('Second blocked edit')
    await Reflect.apply(dispatchFn, execObj, [second.delegationId, { mode: 'auto' }])

    await vi.waitFor(
      () => {
        const state = readBreakerState()
        expect(state && typeof state === 'object' ? Reflect.get(state, 'status') : undefined).toBe(
          'paused_for_user',
        )
        expect(state && typeof state === 'object' ? Reflect.get(state, 'reason') : undefined).toBe(
          'repeat_delegation_failure',
        )
        const d2 = repo.getRoleDelegation(second.delegationId)
        expect(d2?.status).toBe('failed')
        expect(d2?.resumeFailedAt).toBeTruthy()
        expect(d2?.resumeLeadRunId).toBeFalsy()
      },
      { timeout: 5_000 },
    )
  })
})
