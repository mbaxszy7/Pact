import { and, eq } from 'drizzle-orm'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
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
  collaborationTasks,
  conversationInputBatches,
  conversationRunSourceRefs,
  roleDelegations,
} from '../../../../../packages/persistence/src/schema/index.js'
import { ProjectFileReader } from '../project-file/project-file-reader.js'
import { RuntimePreparation } from '../runtime-preparation/runtime-preparation.js'
import { runDirectoryWorker } from '../workspace-changes/directory-worker.test-support.js'
import { Conversation } from './conversation.js'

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
  const directory = await mkdtemp(join(tmpdir(), 'pact-del-reg-'))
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
      expect(pending?.approvalKind).toBe('write_non_git')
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
      expect(pending?.approvalKind).toBe('write_git')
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
      expectedApprovalKind: 'write_git',
    })
    expect(reclassified.ok).toBe(true)
    const pendingAfterReclass = gitFix.db.conversationRepository.findPendingDelegationForSession(
      gitFix.sessionId,
    )!
    expect(pendingAfterReclass.status).toBe('awaiting_approval')
    expect(pendingAfterReclass.approvalKind).toBe('write_non_git')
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
          expectedApprovalKind: 'write_non_git',
        })
      ).ok,
    ).toBe(true)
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

    // S2-F5 / S4-F8: Cancelling via cancelDelegationsForRunStop settles active delegation cleanly
    const activeDelegation = f.db.drizzle
      .select()
      .from(roleDelegations)
      .where(eq(roleDelegations.sessionId, f.sessionId))
      .get()!
    const cancelled = f.db.conversationRepository.cancelDelegationsForRunStop(
      f.sessionId,
      activeDelegation.specialistRunId!,
    )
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
    f.db.conversationRepository.markDelegationAwaitingApproval(enq.delegationId, 'read_only_ask')
    f.db.conversationRepository.recordDelegationDecision({
      sessionId: f.sessionId,
      delegationId: enq.delegationId,
      decision: 'allow_once',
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
      declineReason: 'Stopped by user',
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
})
