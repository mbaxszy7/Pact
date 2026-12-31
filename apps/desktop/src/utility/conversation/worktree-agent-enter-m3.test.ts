import { eq } from 'drizzle-orm'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  BUILTIN_ADVISOR_ROLE_ID,
  LEAD_ROLE_ID,
  PACT_MCP_SERVER_NAMES,
  defaultBuiltInAdvisorRole,
  type DefaultSessionSettings,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'
import { agentRuns, sessions, worktreePromotionOperations } from '@pact/persistence/schema'

import {
  SessionWorktreeError,
  SessionWorktreeManager,
} from '../session-worktree/session-worktree-manager'
import { normalizeAgentBranchSlug } from '../session-worktree/worktree-branch-collision'
import { GitLockPool } from '../workspace-changes/git-lock-pool'
import { WorkspaceChanges } from '../workspace-changes/workspace-changes'
import {
  buildClaudeToolPermissionOptions,
  denyUnmanagedWorktree,
} from './claude/permissions-and-settings'
import { createClaudeTurnMcpServer } from './claude/turn-mcp-server'
import { codexRequiresColdCatalog, codexSessionControlMask } from './codex/turn-session'
import { WorktreePromotionCutoverCoordinator } from './coordinators/worktree-promotion-cutover-coordinator'
import { codexWorktreeCatalog } from './enter-worktree-mcp'
import { NativePermissionWait } from './native-permission-wait'
import { SessionControlToolBroker } from './session-control-tools'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const createdAt = '2026-12-26T00:00:00.000Z'

const defaultSettings: DefaultSessionSettings = {
  lead: { agentId: 'codex', model: null, effort: null },
  roles: [defaultBuiltInAdvisorRole('claude')],
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Pact Test',
      GIT_AUTHOR_EMAIL: 'test@pact.local',
      GIT_COMMITTER_NAME: 'Pact Test',
      GIT_COMMITTER_EMAIL: 'test@pact.local',
    },
  }).trim()
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    // oxlint-disable-next-line no-await-in-loop -- Clean up temp directories sequentially.
    await fn()
  }
})

async function createM3Fixture() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-m3-enter-wt-')))
  cleanups.push(() => rm(base, { recursive: true, force: true }))
  const storageRoot = join(base, 'storage')
  const gitRepo = join(base, 'repo')
  const nonGitDir = join(base, 'plain-folder')
  mkdirSync(storageRoot, { recursive: true })
  mkdirSync(gitRepo, { recursive: true })
  mkdirSync(nonGitDir, { recursive: true })

  git(gitRepo, ['init', '-b', 'dev'])
  writeFileSync(join(gitRepo, 'README.md'), '# Pact M3\n', 'utf8')
  writeFileSync(join(gitRepo, 'app.ts'), 'export const v = 1\n', 'utf8')
  git(gitRepo, ['add', '.'])
  git(gitRepo, ['commit', '-m', 'init'])

  const dbPath = join(storageRoot, 'pact.db')
  const db = await PactDatabase.open({
    filePath: dbPath,
    migrationsFolder,
  })

  const gitProjectId = randomUUID()
  db.projectCatalogRepository.add({
    id: gitProjectId,
    name: 'M3GitRepo',
    directoryPath: gitRepo,
    kind: 'git',
    createdAt,
  })
  const plainProjectId = randomUUID()
  db.projectCatalogRepository.add({
    id: plainProjectId,
    name: 'M3PlainDir',
    directoryPath: nonGitDir,
    kind: 'directory',
    createdAt,
  })

  const lockPool = new GitLockPool((message) => new SessionWorktreeError('WORKSPACE_BUSY', message))
  let managerRef: SessionWorktreeManager | undefined
  const workspaceChanges = new WorkspaceChanges(
    db.workspaceChangesRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    storageRoot,
    dbPath,
    (session, project) => managerRef!.resolveSessionWorkspaceRoot(session, project),
    lockPool,
  )
  await workspaceChanges.initialize()
  const manager = new SessionWorktreeManager({
    sessions: db.sessionRepository,
    projects: db.projectCatalogRepository,
    worktrees: db.sessionWorktreeRepository,
    workspaceChanges,
    storageRoot,
    lockPool,
  })
  managerRef = manager
  await manager.initialize()
  cleanups.push(async () => {
    await manager.dispose()
    await workspaceChanges.dispose()
    db.close()
  })
  const broker = new SessionControlToolBroker({
    sessions: db.sessionRepository,
    conversations: db.conversationRepository,
    projects: db.projectCatalogRepository,
    defaultSettings: db.defaultSessionSettingsRepository,
    sessionWorktrees: manager,
  })

  return { db, manager, broker, workspaceChanges, gitRepo, gitProjectId, plainProjectId }
}

function createActiveLeadRun(
  db: PactDatabase,
  sessionId: string,
  text = 'Move to an isolated worktree and implement feature X',
) {
  const rev =
    db.drizzle
      .select({ rev: sessions.commentsRevision })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .get()?.rev ?? 0
  const started = db.conversationRepository.beginRun({
    sessionId,
    clientMessageId: randomUUID(),
    content: text,
    expectedCommentsRevision: rev,
    commentIds: [],
    agentId: 'codex',
    settingsRevision: 1,
    model: null,
    effort: null,
  })
  db.drizzle
    .update(agentRuns)
    .set({ status: 'running', turnWriteAccess: 'write', roleCapability: 'write' })
    .where(eq(agentRuns.id, started.run.id))
    .run()
  return started.run
}

function settleLeadRun(db: PactDatabase, sessionId: string, runId: string) {
  db.conversationRepository.applyEvent(sessionId, runId, {
    agentId: 'codex',
    type: 'text.delta',
    turnId: `turn-${runId}`,
    outputId: `out-${runId}`,
    text: 'Switching to isolated worktree now.',
  })
  db.conversationRepository.applyEvent(sessionId, runId, {
    agentId: 'codex',
    type: 'turn.completed',
    turnId: `turn-${runId}`,
    outcome: 'completed',
  })
  db.drizzle
    .update(agentRuns)
    .set({
      status: 'completed',
      nativeOutcome: 'completed',
      dispatchPhase: 'ended',
      nativeEffectsState: 'settled',
    })
    .where(eq(agentRuns.id, runId))
    .run()
}

function makeFakeCutoverCore(
  f: Awaited<ReturnType<typeof createM3Fixture>>,
  overrides?: {
    stopEpoch?: () => number
    enqueueSend?: ReturnType<typeof vi.fn>
    hasSessionOperation?: () => boolean
  },
) {
  const patches: unknown[] = []
  const enqueueSend =
    overrides?.enqueueSend ??
    vi.fn<
      (input: { sessionId: string; clientMessageId: string; content: string }) => Promise<{
        ok: true
        value: { runs: never[]; sessionId: string; clientMessageId: string }
      }>
    >(async (input) => ({
      ok: true as const,
      value: {
        runs: [],
        sessionId: input.sessionId,
        clientMessageId: input.clientMessageId,
      },
    }))
  const core = {
    disposed: false,
    sessions: f.db.sessionRepository,
    conversations: f.db.conversationRepository,
    sessionWorktrees: f.manager,
    workspaceChanges: { hasSessionWork: () => false },
    nativeObservations: new Set<string>(),
    triage: { hasActive: () => false, userSending: () => false },
    collaborationActions: new Map<string, unknown>(),
    gate: {
      nativeQuitSealed: () => false,
      hasSessionOperation: overrides?.hasSessionOperation ?? (() => false),
      hasUnknownBackgroundForAutomaticWrite: () => false,
    },
    executor: {
      hasFailedWorkspaceFinalization: () => false,
    },
    beginStopEpochWatch: () => ({
      epoch: overrides?.stopEpoch ? overrides.stopEpoch() : 0,
      release: () => undefined,
    }),
    stopEpoch: overrides?.stopEpoch ?? (() => 0),
    publish: (patch: unknown) => patches.push(patch),
    sendAndSteer: { enqueueSend },
  }
  const coordinator = new WorktreePromotionCutoverCoordinator(
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal runtime core test double for cutover state machine tests.
    core as unknown as ConstructorParameters<typeof WorktreePromotionCutoverCoordinator>[0],
  )
  return { core, coordinator, patches, enqueueSend }
}

describe('Module 3: Unified Agent enter_worktree MCP tool, Claude hard-block & turn-boundary cutover', () => {
  it('hard-blocks Claude native EnterWorktree/ExitWorktree/Agent(isolation:"worktree") in ALL permission modes', () => {
    for (const mode of ['native', 'ask', 'auto', 'full'] as const) {
      const opts = buildClaudeToolPermissionOptions({
        nativePlanning: false,
        strictFrozenReadOnly: false,
        roleReadOnly: false,
        allowLeadInteractiveQuestions: true,
        allowReadOnlySubagents: false,
        hasDeferredMcpTools: false,
        effectivePermissionMode: mode,
        inputPermissionMode: mode,
      })
      expect(opts.disallowedTools).toEqual(['EnterWorktree', 'ExitWorktree'])
    }
    const planOpts = buildClaudeToolPermissionOptions({
      nativePlanning: true,
      strictFrozenReadOnly: false,
      roleReadOnly: false,
      allowLeadInteractiveQuestions: true,
      allowReadOnlySubagents: false,
      hasDeferredMcpTools: false,
      effectivePermissionMode: 'ask',
      inputPermissionMode: 'ask',
    })
    expect(planOpts.disallowedTools).toEqual(['Agent', 'Task', 'EnterWorktree', 'ExitWorktree'])

    // PreToolUse defense-in-depth blocks EnterWorktree, ExitWorktree, and Agent/Task isolation:worktree
    expect(
      denyUnmanagedWorktree('EnterWorktree', {})?.hookSpecificOutput.permissionDecisionReason,
    ).toMatch(/enter_worktree/u)
    expect(
      denyUnmanagedWorktree('ExitWorktree', {})?.hookSpecificOutput.permissionDecisionReason,
    ).toMatch(/enter_worktree/u)
    expect(
      denyUnmanagedWorktree('Agent', { isolation: 'worktree' })?.hookSpecificOutput
        .permissionDecisionReason,
    ).toMatch(/enter_worktree/u)
    expect(
      denyUnmanagedWorktree('Agent', { isolation: ' WORKTREE ' })?.hookSpecificOutput
        .permissionDecisionReason,
    ).toMatch(/enter_worktree/u)
    expect(
      denyUnmanagedWorktree('Task', { isolation: 'worktree' })?.hookSpecificOutput
        .permissionDecisionReason,
    ).toMatch(/enter_worktree/u)
    expect(denyUnmanagedWorktree('Agent', { subagent_type: 'Explore' })).toBeUndefined()
    expect(denyUnmanagedWorktree('Read', { file_path: 'README.md' })).toBeUndefined()
  })

  it('gates canEnterWorktree strictly to writable Main Lead root Git turns and invalidates Codex catalog cache mask', async () => {
    const f = await createM3Fixture()
    const gitSid = randomUUID()
    f.db.sessionRepository.create(
      { id: gitSid, projectId: f.gitProjectId, title: 'Git Main', createdAt },
      defaultSettings,
    )
    const runId = createActiveLeadRun(f.db, gitSid).id

    // 1. Main Lead root on Git project -> canEnterWorktree = true
    const eligiblePort = f.broker.createPortForRun({
      sessionId: gitSid,
      runId,
      roleId: LEAD_ROLE_ID,
      isSideChat: false,
      subagentDepth: 0,
      hasReviewTool: false,
      canEnterWorktree: true,
      sourceReadOnly: false,
      isTurnActive: () => true,
    })!
    expect(eligiblePort.canEnterWorktree).toBe(true)
    expect(codexWorktreeCatalog(true, eligiblePort)).toHaveLength(1)

    // Codex catalog mask MUST change when canEnterWorktree flips true -> false
    const maskTrue = codexSessionControlMask(eligiblePort, true, false, true)
    const maskFalse = codexSessionControlMask(
      { ...eligiblePort, canEnterWorktree: false },
      true,
      false,
      true,
    )
    expect(maskTrue).not.toBe(maskFalse)
    expect(
      codexRequiresColdCatalog(
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal loaded-thread owner fixture for catalog-mask invalidation test.
        {
          mcpServerName: PACT_MCP_SERVER_NAMES.lead,
          sideChat: false,
          taskControls: false,
          sessionControlMask: maskTrue,
          loadedWithExternalMcpServers: false,
        } as Parameters<typeof codexRequiresColdCatalog>[0],
        {
          mcpServerName: PACT_MCP_SERVER_NAMES.lead,
          sideChat: false,
          taskControls: false,
          sessionControlMask: maskFalse,
        },
        false,
      ),
    ).toBe(true)

    // 2. Advisor, Side Chat, subagent, read-only, clean_brief -> canEnterWorktree = false
    const advisorPort = f.broker.createPortForRun({
      sessionId: gitSid,
      runId,
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      isSideChat: false,
      subagentDepth: 0,
      hasReviewTool: false,
      canEnterWorktree: true,
      sourceReadOnly: false,
      isTurnActive: () => true,
    })!
    expect(advisorPort.canEnterWorktree).toBe(false)

    const sideChatPort = f.broker.createPortForRun({
      sessionId: gitSid,
      runId,
      roleId: LEAD_ROLE_ID,
      isSideChat: true,
      subagentDepth: 0,
      hasReviewTool: false,
      canEnterWorktree: true,
      sourceReadOnly: false,
      isTurnActive: () => true,
    })
    expect(sideChatPort?.canEnterWorktree ?? false).toBe(false)

    const readOnlyPort = f.broker.createPortForRun({
      sessionId: gitSid,
      runId,
      roleId: LEAD_ROLE_ID,
      isSideChat: false,
      subagentDepth: 0,
      hasReviewTool: false,
      canEnterWorktree: true,
      sourceReadOnly: true,
      isTurnActive: () => true,
    })!
    expect(readOnlyPort.canEnterWorktree).toBe(false)

    // 3. Non-Git project -> canEnterWorktree = false
    const plainSid = randomUUID()
    f.db.sessionRepository.create(
      { id: plainSid, projectId: f.plainProjectId, title: 'Plain Dir', createdAt },
      defaultSettings,
    )
    const plainRunId = createActiveLeadRun(f.db, plainSid).id
    const plainPort = f.broker.createPortForRun({
      sessionId: plainSid,
      runId: plainRunId,
      roleId: LEAD_ROLE_ID,
      isSideChat: false,
      subagentDepth: 0,
      hasReviewTool: false,
      canEnterWorktree: true,
      sourceReadOnly: false,
      isTurnActive: () => true,
    })!
    expect(plainPort.canEnterWorktree).toBe(false)
  })

  it('normalizes semantic branch slugs and disambiguates colliding branches atomically (-2, -3)', async () => {
    expect(normalizeAgentBranchSlug('Auth Refactor!')).toBe('feat/auth-refactor')
    expect(normalizeAgentBranchSlug('fix/Token Refresh.lock')).toBe('fix/token-refresh')
    expect(() => normalizeAgentBranchSlug('bad..slug')).toThrow(/Invalid branch slug/u)
    expect(() => normalizeAgentBranchSlug('bad@{0}')).toThrow(/Invalid branch slug/u)

    const f = await createM3Fixture()
    // Pre-create `feat/auth-fix` and `feat/auth-fix-2` in Git
    git(f.gitRepo, ['branch', 'feat/auth-fix'])
    git(f.gitRepo, ['branch', 'feat/auth-fix-2'])

    const sid = randomUUID()
    f.db.sessionRepository.create(
      { id: sid, projectId: f.gitProjectId, title: 'Branch Collision', createdAt },
      defaultSettings,
    )
    const r = createActiveLeadRun(f.db, sid)
    settleLeadRun(f.db, sid, r.id)
    const bound = await f.manager.bindSessionWorktree(
      {
        sessionId: sid,
        target: { mode: 'new', baseRef: 'dev', branchName: 'feat/auth-fix' },
      },
      { promotionSource: 'agent', allowBranchCollisionSuffix: true },
    )
    expect(bound.ok).toBe(true)
    if (!bound.ok) return
    expect(bound.value.change.session.worktree?.branchName).toBe('feat/auth-fix-3')
  })

  it('handles Phase A dirty auto -> confirmation_required, Phase B lossless cutover + at-most-once R2, and rejects mid-turn Main drift', async () => {
    const f = await createM3Fixture()
    const sid = randomUUID()
    f.db.sessionRepository.create(
      { id: sid, projectId: f.gitProjectId, title: 'Agent Enter Worktree', createdAt },
      defaultSettings,
    )
    const run1 = createActiveLeadRun(f.db, sid)

    // Make Main dirty before Phase A call
    await writeFile(join(f.gitRepo, 'app.ts'), 'export const v = 2\n', 'utf8')
    await writeFile(join(f.gitRepo, 'draft.txt'), 'untracked work\n', 'utf8')

    const port = f.broker.createPortForRun({
      sessionId: sid,
      runId: run1.id,
      roleId: LEAD_ROLE_ID,
      isSideChat: false,
      subagentDepth: 0,
      hasReviewTool: false,
      canEnterWorktree: true,
      sourceReadOnly: false,
      isTurnActive: () => true,
    })!

    // 1. Dirty Main + dirty_mode='auto' -> confirmation_required, NO scheduled op, NO physical worktree
    const autoRes = await port.enterWorktree!(
      { branch_slug: 'feat/agent-iso', dirty_mode: 'auto', summary: 'Refactor auth module' },
      { nativeCallId: 'call-auto-1' },
    )
    expect(autoRes).toMatchObject({
      ok: true,
      status: 'confirmation_required',
      dirtyFileCount: 2,
      canCopyLosslessly: true,
    })
    expect(f.db.conversationRepository.worktreePromotions.findActiveForSession(sid)).toBeUndefined()
    expect(f.db.sessionRepository.find(sid)?.worktree).toBeUndefined()

    // 2. Explicit dirty_mode='copy' -> persists pending_cutover WITHOUT touching worktree during R1
    const schedRes = await port.enterWorktree!(
      { branch_slug: 'feat/agent-iso', dirty_mode: 'copy', summary: 'Refactor auth module' },
      { nativeCallId: 'call-copy-1' },
    )
    expect(schedRes).toMatchObject({
      ok: true,
      status: 'scheduled',
      branchSlug: 'feat/agent-iso',
      dirtyMode: 'copy',
    })
    // Re-calling with same nativeCallId & args is idempotent
    const idemRes = await port.enterWorktree!(
      { branch_slug: 'feat/agent-iso', dirty_mode: 'copy', summary: 'Refactor auth module' },
      { nativeCallId: 'call-copy-1' },
    )
    expect(idemRes).toEqual(schedRes)
    expect(f.db.sessionRepository.find(sid)?.worktree).toBeUndefined()

    // 3. Phase B defers while R1 is still running
    const { coordinator: cutover, enqueueSend } = makeFakeCutoverCore(f)
    expect(await cutover.step(sid)).toBe(true)
    expect(f.db.sessionRepository.find(sid)?.worktree).toBeUndefined()
    expect(enqueueSend).not.toHaveBeenCalled()

    // 4. Settle R1 -> Phase B executes physical promotion + lossless copy + at-most-once R2
    settleLeadRun(f.db, sid, run1.id)
    const stepOk = await cutover.step(sid)
    const opRowAfter = f.db.drizzle
      .select()
      .from(worktreePromotionOperations)
      .where(eq(worktreePromotionOperations.sessionId, sid))
      .get()
    expect(opRowAfter?.failureMessage ?? null).toBeNull()
    expect(stepOk).toBe(true)
    const promotedSession = f.db.sessionRepository.find(sid)!
    expect(promotedSession.worktree?.branchName).toBe('feat/agent-iso')
    expect(promotedSession.workspaceGeneration).toBe(1)
    expect(await readFile(join(promotedSession.worktree!.canonicalPath, 'app.ts'), 'utf8')).toBe(
      'export const v = 2\n',
    )
    expect(await readFile(join(promotedSession.worktree!.canonicalPath, 'draft.txt'), 'utf8')).toBe(
      'untracked work\n',
    )
    expect(enqueueSend).toHaveBeenCalledTimes(1)

    // Calling step() again NEVER dispatches a 2nd R2, and canEnterWorktree is now structurally false
    expect(await cutover.step(sid)).toBe(false)
    expect(enqueueSend).toHaveBeenCalledTimes(1)
    const run2 = createActiveLeadRun(f.db, sid, 'Follow-up inside worktree')
    const postPort = f.broker.createPortForRun({
      sessionId: sid,
      runId: run2.id,
      roleId: LEAD_ROLE_ID,
      isSideChat: false,
      subagentDepth: 0,
      hasReviewTool: false,
      canEnterWorktree: true,
      sourceReadOnly: false,
      isTurnActive: () => true,
    })!
    expect(postPort.canEnterWorktree).toBe(false)

    // 5. Same-HEAD content drift between Phase A and Phase B MUST fail cleanly without switching!
    const sidDrift = randomUUID()
    f.db.sessionRepository.create(
      { id: sidDrift, projectId: f.gitProjectId, title: 'Drift Session', createdAt },
      defaultSettings,
    )
    const driftRun = createActiveLeadRun(f.db, sidDrift)
    const driftPort = f.broker.createPortForRun({
      sessionId: sidDrift,
      runId: driftRun.id,
      roleId: LEAD_ROLE_ID,
      isSideChat: false,
      subagentDepth: 0,
      hasReviewTool: false,
      canEnterWorktree: true,
      sourceReadOnly: false,
      isTurnActive: () => true,
    })!
    const driftSched = await driftPort.enterWorktree!(
      { branch_slug: 'feat/drift-check', dirty_mode: 'copy' },
      { nativeCallId: 'call-drift-1' },
    )
    expect(driftSched).toMatchObject({ ok: true, status: 'scheduled' })
    // Mutate app.ts AFTER enter_worktree while R1 is still running!
    await writeFile(join(f.gitRepo, 'app.ts'), 'export const v = 999 // mutated after tool call\n')
    settleLeadRun(f.db, sidDrift, driftRun.id)
    const driftCore = makeFakeCutoverCore(f)
    expect(await driftCore.coordinator.step(sidDrift)).toBe(false)
    expect(f.db.sessionRepository.find(sidDrift)?.worktree).toBeUndefined()
    expect(driftCore.enqueueSend).not.toHaveBeenCalled()
    const failedRow = f.db.drizzle
      .select()
      .from(worktreePromotionOperations)
      .where(eq(worktreePromotionOperations.sessionId, sidDrift))
      .get()
    expect(failedRow?.status).toBe('failed')
  })

  it('cancels cutover on user Stop, yields synthetic R2 when user queued a message, and cancels leftover ops on cold restart', async () => {
    const f = await createM3Fixture()

    // A. User Stop cancels pending_cutover with ZERO worktree and ZERO R2
    const sidStop = randomUUID()
    f.db.sessionRepository.create(
      { id: sidStop, projectId: f.gitProjectId, title: 'Stop Cancel', createdAt },
      defaultSettings,
    )
    const stopRun = createActiveLeadRun(f.db, sidStop)
    const stopPort = f.broker.createPortForRun({
      sessionId: sidStop,
      runId: stopRun.id,
      roleId: LEAD_ROLE_ID,
      isSideChat: false,
      subagentDepth: 0,
      hasReviewTool: false,
      canEnterWorktree: true,
      sourceReadOnly: false,
      isTurnActive: () => true,
    })!
    expect(
      await stopPort.enterWorktree!(
        { branch_slug: 'feat/should-cancel' },
        { nativeCallId: 'call-stop-1' },
      ),
    ).toMatchObject({ ok: true, status: 'scheduled' })
    f.db.drizzle
      .update(agentRuns)
      .set({ status: 'interrupted', nativeOutcome: 'interrupted', dispatchPhase: 'ended' })
      .where(eq(agentRuns.id, stopRun.id))
      .run()
    const stopCore = makeFakeCutoverCore(f)
    expect(await stopCore.coordinator.step(sidStop)).toBe(false)
    expect(f.db.sessionRepository.find(sidStop)?.worktree).toBeUndefined()
    expect(stopCore.enqueueSend).not.toHaveBeenCalled()
    const stopRow = f.db.drizzle
      .select()
      .from(worktreePromotionOperations)
      .where(eq(worktreePromotionOperations.sessionId, sidStop))
      .get()
    expect(stopRow?.status).toBe('cancelled')

    // B. Queued user follow-up supersedes synthetic R2 without double-dispatching
    const sidQueue = randomUUID()
    f.db.sessionRepository.create(
      { id: sidQueue, projectId: f.gitProjectId, title: 'Queued Priority', createdAt },
      defaultSettings,
    )
    const qRun = createActiveLeadRun(f.db, sidQueue)
    const qPort = f.broker.createPortForRun({
      sessionId: sidQueue,
      runId: qRun.id,
      roleId: LEAD_ROLE_ID,
      isSideChat: false,
      subagentDepth: 0,
      hasReviewTool: false,
      canEnterWorktree: true,
      sourceReadOnly: false,
      isTurnActive: () => true,
    })!
    expect(
      await qPort.enterWorktree!(
        { branch_slug: 'feat/queue-priority' },
        { nativeCallId: 'call-queue-1' },
      ),
    ).toMatchObject({ ok: true, status: 'scheduled' })
    const qRev =
      f.db.drizzle
        .select({ rev: sessions.commentsRevision })
        .from(sessions)
        .where(eq(sessions.id, sidQueue))
        .get()?.rev ?? 0
    const qClientMsgId = randomUUID()
    const qOwnerKey = randomUUID()
    const qBodyText = 'Also update tests while you are in that worktree'
    const qBegin = f.db.conversationRepository.writeConversationInput(
      { type: 'begin', sessionId: sidQueue, clientMessageId: qClientMsgId },
      qOwnerKey,
    )
    f.db.conversationRepository.writeConversationInput(
      { type: 'append', sessionId: sidQueue, inputId: qBegin.inputId, offset: 0, text: qBodyText },
      qOwnerKey,
    )
    f.db.conversationRepository.writeConversationInput(
      { type: 'seal', sessionId: sidQueue, inputId: qBegin.inputId },
      qOwnerKey,
    )
    f.db.conversationRepository.receiveQueuedInput(
      {
        sessionId: sidQueue,
        clientMessageId: qClientMsgId,
        content: qBodyText,
        expectedCommentsRevision: qRev,
        commentIds: [],
        freezeDrafts: false,
        route: { type: 'primary' },
      },
      qBegin.inputId,
      'codex',
      qOwnerKey,
      qRun.id,
      true,
    )
    settleLeadRun(f.db, sidQueue, qRun.id)
    const qCore = makeFakeCutoverCore(f)
    // Returns false so SessionDeliveryLoop immediately continues to dispatchReceivedInput!
    expect(await qCore.coordinator.step(sidQueue)).toBe(false)
    expect(f.db.sessionRepository.find(sidQueue)?.worktree?.branchName).toBe('feat/queue-priority')
    expect(qCore.enqueueSend).not.toHaveBeenCalled()

    // C. Cold restart reconciliation cancels leftover pending_cutover/promoting/promoted ops with ZERO auto-run
    const sidBoot = randomUUID()
    f.db.sessionRepository.create(
      { id: sidBoot, projectId: f.gitProjectId, title: 'Cold Boot', createdAt },
      defaultSettings,
    )
    const bootRun = createActiveLeadRun(f.db, sidBoot)
    const bootPort = f.broker.createPortForRun({
      sessionId: sidBoot,
      runId: bootRun.id,
      roleId: LEAD_ROLE_ID,
      isSideChat: false,
      subagentDepth: 0,
      hasReviewTool: false,
      canEnterWorktree: true,
      sourceReadOnly: false,
      isTurnActive: () => true,
    })!
    expect(
      await bootPort.enterWorktree!(
        { branch_slug: 'feat/cold-boot' },
        { nativeCallId: 'call-boot-1' },
      ),
    ).toMatchObject({ ok: true, status: 'scheduled' })

    const reconciled = f.db.conversationRepository.worktreePromotions.reconcileInterruptedOnBoot()
    expect(reconciled).toBe(1)
    expect(
      f.db.conversationRepository.worktreePromotions.findActiveForSession(sidBoot),
    ).toBeUndefined()
  })

  it('defers Phase B while a child Side Chat is active, resolves Git D/F ref-hierarchy and 80-char branch collisions, and honors Claude enter_worktree admission with or without toolUseId', async () => {
    const f = await createM3Fixture()

    // 1. Finding 1: active child /btw Side Chat defers cutover (stays pending_cutover, not failed), then succeeds once settled
    const rootSid = randomUUID()
    f.db.sessionRepository.create(
      { id: rootSid, projectId: f.gitProjectId, title: 'Parent Root', createdAt },
      defaultSettings,
    )
    const rootRun = createActiveLeadRun(f.db, rootSid)
    const rootPort = f.broker.createPortForRun({
      sessionId: rootSid,
      runId: rootRun.id,
      roleId: LEAD_ROLE_ID,
      isSideChat: false,
      subagentDepth: 0,
      hasReviewTool: false,
      canEnterWorktree: true,
      sourceReadOnly: false,
      isTurnActive: () => true,
    })!
    expect(
      await rootPort.enterWorktree!(
        { branch_slug: 'feat/defer-side-chat' },
        { nativeCallId: 'call-defer-1' },
      ),
    ).toMatchObject({ ok: true, status: 'scheduled' })
    settleLeadRun(f.db, rootSid, rootRun.id)

    // Create a child Side Chat with an active running turn
    const sideChatSid = f.db.conversationRepository.createSideChat({
      operationId: randomUUID(),
      parentSessionId: rootSid,
      origin: 'btw',
    }).sideChat.id
    const sideRun = createActiveLeadRun(f.db, sideChatSid, 'Quick side question')

    const deferCore = makeFakeCutoverCore(f)
    // While side chat is active -> step() defers (returns true), op remains pending_cutover, no worktree yet
    expect(await deferCore.coordinator.step(rootSid)).toBe(true)
    const pendingRow = f.db.conversationRepository.worktreePromotions.findActiveForSession(rootSid)
    expect(pendingRow?.status).toBe('pending_cutover')
    expect(f.db.sessionRepository.find(rootSid)?.worktree).toBeUndefined()
    expect(deferCore.enqueueSend).not.toHaveBeenCalled()

    // Once side chat settles -> step() promotes cleanly and dispatches at-most-once R2
    settleLeadRun(f.db, sideChatSid, sideRun.id)
    expect(await deferCore.coordinator.step(rootSid)).toBe(true)
    expect(f.db.sessionRepository.find(rootSid)?.worktree?.branchName).toBe('feat/defer-side-chat')
    expect(deferCore.enqueueSend).toHaveBeenCalledTimes(1)

    // 2. Finding 2: Git D/F ref-hierarchy collisions (descendant & ancestor) + 80-char slug suffix
    git(f.gitRepo, ['branch', 'feat/df-parent/child'])
    git(f.gitRepo, ['branch', 'feat/df-anc'])
    const longSlug = `feat/${'a'.repeat(75)}`
    git(f.gitRepo, ['branch', longSlug])

    for (const [slug, expected] of [
      ['feat/df-parent', 'feat/df-parent-2'],
      ['feat/df-anc/nested', 'feat/df-anc-nested'],
      [longSlug, `${longSlug.slice(0, 78)}-2`],
    ] as const) {
      const sid = randomUUID()
      f.db.sessionRepository.create(
        { id: sid, projectId: f.gitProjectId, title: `Collision ${slug}`, createdAt },
        defaultSettings,
      )
      const r = createActiveLeadRun(f.db, sid)
      settleLeadRun(f.db, sid, r.id)
      // oxlint-disable-next-line no-await-in-loop -- Sequential branch creation checks against the same fixture repo.
      const bound = await f.manager.bindSessionWorktree(
        { sessionId: sid, target: { mode: 'new', baseRef: 'dev', branchName: slug } },
        { promotionSource: 'agent', allowBranchCollisionSuffix: true },
      )
      expect(bound.ok).toBe(true)
      if (!bound.ok) return
      expect(bound.value.change.session.worktree?.branchName).toBe(expected)
    }

    // 3. Finding 3: Claude turn-mcp-server enter_worktree honors consumeAdmittedSessionControlCall with & without toolUseId
    const enterCalls: string[] = []
    const admittedQueue: Array<{ callId?: string | undefined; matchedId: string }> = [
      { callId: 'tu-explicit', matchedId: 'tu-explicit' },
      { matchedId: 'tu-fallback' },
    ]
    const fakeSessionControl = {
      canEnterWorktree: true,
      listSessions: vi.fn<() => Promise<{ ok: false; code: 'unavailable'; message: string }>>(
        async () => ({ ok: false, code: 'unavailable', message: 'unused' }),
      ),
      readSession: vi.fn<() => Promise<{ ok: false; code: 'unavailable'; message: string }>>(
        async () => ({ ok: false, code: 'unavailable', message: 'unused' }),
      ),
      readPactLogs: vi.fn<() => Promise<{ ok: false; code: 'unavailable'; message: string }>>(
        async () => ({ ok: false, code: 'unavailable', message: 'unused' }),
      ),
      listTerminals: vi.fn<() => Promise<{ ok: false; code: 'unavailable'; message: string }>>(
        async () => ({ ok: false, code: 'unavailable', message: 'unused' }),
      ),
      readTerminal: vi.fn<() => Promise<{ ok: false; code: 'unavailable'; message: string }>>(
        async () => ({ ok: false, code: 'unavailable', message: 'unused' }),
      ),
      enterWorktree: vi.fn<
        (
          input: unknown,
          options: { readonly nativeCallId: string },
        ) => Promise<{
          ok: true
          status: 'scheduled'
          operationId: string
          branchSlug: string
          baseRef: null
          dirtyMode: 'clean'
          instruction: string
        }>
      >(async (_input, options) => {
        enterCalls.push(options.nativeCallId)
        return {
          ok: true,
          status: 'scheduled',
          operationId: randomUUID(),
          branchSlug: 'feat/claude-mcp',
          baseRef: null,
          dirtyMode: 'clean',
          instruction: 'Scheduled.',
        }
      }),
    }
    const server = createClaudeTurnMcpServer({
      serverName: PACT_MCP_SERVER_NAMES.lead,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal Claude run input for MCP server tool admission test.
      input: {
        sessionId: rootSid,
        runId: rootRun.id,
        roleId: LEAD_ROLE_ID,
        isSideChat: false,
        promptEnvelope: {},
        host: { sessionControl: fakeSessionControl },
      } as unknown as Parameters<typeof createClaudeTurnMcpServer>[0]['input'],
      workflow: undefined,
      authorization: undefined,
      hasSourceReader: false,
      sourceReader: undefined,
      sourceGrant: undefined,
      openPlanPublish: { chunks: [], byteLength: 0 },
      queueDisposeSignal: new AbortController().signal,
      nativeInputResult: false,
      nativeReview: false,
      nativeOpenPlanPublish: false,
      nativeRetention: false,
      leadReadOnly: false,
      delegateRoleAllowed: false,
      sessionControlReadAllowed: false,
      sessionControlReadParentAllowed: false,
      sessionControlCreateOrMessageAllowed: false,
      sessionControlOrganizeAllowed: false,
      sessionControlEnterWorktreeAllowed: true,
      sessionControlProposeLeadHandoffAllowed: false,
      consumeAdmittedSessionControlCall: (callId, toolName) => {
        if (toolName !== 'enter_worktree') return undefined
        const next = admittedQueue.shift()
        if (!next) return undefined
        if (next.callId !== callId) return undefined
        return next.matchedId
      },
      permissionWait: new NativePermissionWait(),
      isRetired: () => false,
      isPostTerminalWakeDelegationAllowed: () => false,
      consumeAdmittedWakeDelegationCall: () => undefined,
      canRetainPlan: () => false,
      stageValidatedDelegation: () => {
        throw new Error('unused')
      },
      recordRejectedDelegationCall: () => undefined,
      stageOpenPlanChunk: () => {
        throw new Error('unused')
      },
    })
    const rawRegistered: unknown = Reflect.get(server.instance, '_registeredTools')
    const rawEnterTool: unknown =
      rawRegistered && typeof rawRegistered === 'object'
        ? Reflect.get(rawRegistered, 'enter_worktree')
        : undefined
    const rawHandler: unknown =
      rawEnterTool && typeof rawEnterTool === 'object'
        ? Reflect.get(rawEnterTool, 'handler')
        : undefined
    expect(typeof rawHandler).toBe('function')
    const enterHandler =
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Verified function above from SDK internal tool registry.
      rawHandler as (args: unknown, extra: unknown) => Promise<{ isError?: boolean }>

    // With explicit toolUseId
    const res1 = await enterHandler(
      { branch_slug: 'feat/claude-mcp' },
      { _meta: { 'claudecode/toolUseId': 'tu-explicit' } },
    )
    expect(res1.isError).toBe(false)

    // Without toolUseId (SDK omitted -> unique-match fallback)
    const res2 = await enterHandler({ branch_slug: 'feat/claude-mcp' }, {})
    expect(res2.isError).toBe(false)

    // Un-admitted call -> rejected
    const res3 = await enterHandler({ branch_slug: 'feat/claude-mcp' }, {})
    expect(res3.isError).toBe(true)

    expect(enterCalls).toEqual(['claude:tu-explicit', 'claude:tu-fallback'])
  })

  it('preserves clean-Main copy idempotency, pauses anchored queue on pre-cutover cancel, blocks unsealed response cutover, and defers while userSending is active', async () => {
    const f = await createM3Fixture()

    // 1. Clean Main + explicit dirty_mode='copy' replays idempotently with same nativeCallId and rejects conflicting dirty_mode
    const sidIdem = randomUUID()
    f.db.sessionRepository.create(
      { id: sidIdem, projectId: f.gitProjectId, title: 'Clean Idem', createdAt },
      defaultSettings,
    )
    const idemRun = createActiveLeadRun(f.db, sidIdem)
    const idemPort = f.broker.createPortForRun({
      sessionId: sidIdem,
      runId: idemRun.id,
      roleId: LEAD_ROLE_ID,
      isSideChat: false,
      subagentDepth: 0,
      hasReviewTool: false,
      canEnterWorktree: true,
      sourceReadOnly: false,
      isTurnActive: () => true,
    })!
    const first = await idemPort.enterWorktree!(
      { branch_slug: 'feat/clean-idem', dirty_mode: 'copy' },
      { nativeCallId: 'call-clean-idem' },
    )
    expect(first).toMatchObject({ ok: true, status: 'scheduled', dirtyMode: 'clean' })
    const replay = await idemPort.enterWorktree!(
      { branch_slug: 'feat/clean-idem', dirty_mode: 'copy' },
      { nativeCallId: 'call-clean-idem' },
    )
    expect(replay).toEqual(first)
    const conflict = await idemPort.enterWorktree!(
      { branch_slug: 'feat/clean-idem', dirty_mode: 'clean' },
      { nativeCallId: 'call-clean-idem' },
    )
    expect(conflict).toMatchObject({ ok: false, code: 'conflict' })

    // 2. Unsealed response body (completed run without complete assistant response) cancels cutover & pauses anchored queue
    const sidUnsealed = randomUUID()
    f.db.sessionRepository.create(
      { id: sidUnsealed, projectId: f.gitProjectId, title: 'Unsealed Body', createdAt },
      defaultSettings,
    )
    const unsealedRun = createActiveLeadRun(f.db, sidUnsealed)
    const unsealedPort = f.broker.createPortForRun({
      sessionId: sidUnsealed,
      runId: unsealedRun.id,
      roleId: LEAD_ROLE_ID,
      isSideChat: false,
      subagentDepth: 0,
      hasReviewTool: false,
      canEnterWorktree: true,
      sourceReadOnly: false,
      isTurnActive: () => true,
    })!
    expect(
      await unsealedPort.enterWorktree!(
        { branch_slug: 'feat/unsealed-body' },
        { nativeCallId: 'call-unsealed' },
      ),
    ).toMatchObject({ ok: true, status: 'scheduled' })
    // Queue a user follow-up anchored to unsealedRun
    const uRev =
      f.db.drizzle
        .select({ rev: sessions.commentsRevision })
        .from(sessions)
        .where(eq(sessions.id, sidUnsealed))
        .get()?.rev ?? 0
    const uClientId = randomUUID()
    const uOwner = randomUUID()
    const uBegin = f.db.conversationRepository.writeConversationInput(
      { type: 'begin', sessionId: sidUnsealed, clientMessageId: uClientId },
      uOwner,
    )
    f.db.conversationRepository.writeConversationInput(
      { type: 'append', sessionId: sidUnsealed, inputId: uBegin.inputId, offset: 0, text: 'Next' },
      uOwner,
    )
    f.db.conversationRepository.writeConversationInput(
      { type: 'seal', sessionId: sidUnsealed, inputId: uBegin.inputId },
      uOwner,
    )
    f.db.conversationRepository.receiveQueuedInput(
      {
        sessionId: sidUnsealed,
        clientMessageId: uClientId,
        content: 'Next',
        expectedCommentsRevision: uRev,
        commentIds: [],
        freezeDrafts: false,
        route: { type: 'primary' },
      },
      uBegin.inputId,
      'codex',
      uOwner,
      unsealedRun.id,
      true,
    )
    // Mark run completed/settled WITHOUT sealing any assistant response
    f.db.drizzle
      .update(agentRuns)
      .set({
        status: 'completed',
        nativeOutcome: 'completed',
        dispatchPhase: 'ended',
        nativeEffectsState: 'settled',
      })
      .where(eq(agentRuns.id, unsealedRun.id))
      .run()
    const unsealedCore = makeFakeCutoverCore(f)
    expect(await unsealedCore.coordinator.step(sidUnsealed)).toBe(false)
    expect(f.db.sessionRepository.find(sidUnsealed)?.worktree).toBeUndefined()
    expect(f.db.conversationRepository.receivedCollaborationInput(sidUnsealed)?.queueState).toBe(
      'paused',
    )

    // 3. userSending(sessionId) defers cutover cleanly without cancelling or failing
    let sending = true
    const sidSend = randomUUID()
    f.db.sessionRepository.create(
      { id: sidSend, projectId: f.gitProjectId, title: 'User Sending Barrier', createdAt },
      defaultSettings,
    )
    const sendRun = createActiveLeadRun(f.db, sidSend)
    const sendPort = f.broker.createPortForRun({
      sessionId: sidSend,
      runId: sendRun.id,
      roleId: LEAD_ROLE_ID,
      isSideChat: false,
      subagentDepth: 0,
      hasReviewTool: false,
      canEnterWorktree: true,
      sourceReadOnly: false,
      isTurnActive: () => true,
    })!
    expect(
      await sendPort.enterWorktree!(
        { branch_slug: 'feat/user-sending-wait' },
        { nativeCallId: 'call-user-sending' },
      ),
    ).toMatchObject({ ok: true, status: 'scheduled' })
    settleLeadRun(f.db, sidSend, sendRun.id)
    const sendCore = makeFakeCutoverCore(f)
    Reflect.set(sendCore.core.triage, 'userSending', () => sending)
    expect(await sendCore.coordinator.step(sidSend)).toBe(true)
    expect(f.db.sessionRepository.find(sidSend)?.worktree).toBeUndefined()
    sending = false
    expect(await sendCore.coordinator.step(sidSend)).toBe(true)
    expect(f.db.sessionRepository.find(sidSend)?.worktree?.branchName).toBe(
      'feat/user-sending-wait',
    )
  })
})
