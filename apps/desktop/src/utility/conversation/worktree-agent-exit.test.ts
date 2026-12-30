import { eq } from 'drizzle-orm'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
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
import {
  agentRuns,
  sessionControlActions,
  sessionWorktrees,
  sessions,
  worktreePromotionOperations,
} from '@pact/persistence/schema'

import {
  SessionWorktreeError,
  SessionWorktreeManager,
} from '../session-worktree/session-worktree-manager'
import { GitLockPool } from '../workspace-changes/git-lock-pool'
import { WorkspaceChanges } from '../workspace-changes/workspace-changes'
import { AgyRunMcpServer } from './agy/peer-mcp-server'
import { decideClaudeSessionTransition } from './claude/live-session'
import {
  buildClaudeToolPermissionOptions,
  denyUnmanagedWorktree,
} from './claude/permissions-and-settings'
import { createClaudeTurnMcpServer } from './claude/turn-mcp-server'
import { codexRequiresColdCatalog, codexSessionControlMask } from './codex/turn-session'
import { WorktreePromotionCutoverCoordinator } from './coordinators/worktree-promotion-cutover-coordinator'
import { codexWorktreeCatalog, exitWorktreeTool } from './enter-worktree-mcp'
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

async function createExitFixture(options?: {
  hasActiveWorkInWorktree?: (worktreeId: string, checkoutPath: string) => boolean
  evictWorktreeAdapters?: (worktreeId: string) => Promise<{ readonly drained: boolean }>
}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-stage2-exit-wt-')))
  cleanups.push(() => rm(base, { recursive: true, force: true }))
  const storageRoot = join(base, 'storage')
  const gitRepo = join(base, 'repo')
  const nonGitDir = join(base, 'plain-folder')
  mkdirSync(storageRoot, { recursive: true })
  mkdirSync(gitRepo, { recursive: true })
  mkdirSync(nonGitDir, { recursive: true })

  git(gitRepo, ['init', '-b', 'dev'])
  writeFileSync(join(gitRepo, 'README.md'), '# Pact Stage 2\n', 'utf8')
  writeFileSync(join(gitRepo, 'app.ts'), 'export const v = 1\n', 'utf8')
  writeFileSync(join(gitRepo, '.gitignore'), '.env.local\n', 'utf8')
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
    name: 'Stage2GitRepo',
    directoryPath: gitRepo,
    kind: 'git',
    createdAt,
  })
  const plainProjectId = randomUUID()
  db.projectCatalogRepository.add({
    id: plainProjectId,
    name: 'Stage2PlainDir',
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
    ...(options?.hasActiveWorkInWorktree
      ? { hasActiveWorkInWorktree: options.hasActiveWorkInWorktree }
      : {}),
    ...(options?.evictWorktreeAdapters
      ? { evictWorktreeAdapters: options.evictWorktreeAdapters }
      : {}),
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
  text = 'Switch back to Main checkout',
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
    text: 'Switching workspace now.',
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
  f: Awaited<ReturnType<typeof createExitFixture>>,
  overrides?: {
    stopEpoch?: () => number
    enqueueSend?: ReturnType<typeof vi.fn>
    blockingTerminalWorktreeIds?: Set<string>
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
    terminalCoordinator: {
      listBlockingWorktreeSummaries: (worktreeId: string) =>
        overrides?.blockingTerminalWorktreeIds?.has(worktreeId)
          ? [{ terminalId: 'term-1', title: 'zsh' }]
          : [],
    },
    gate: {
      nativeQuitSealed: () => false,
      hasSessionOperation: () => false,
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

async function bindNewWorktree(
  f: Awaited<ReturnType<typeof createExitFixture>>,
  sessionId: string,
  branchName: string,
) {
  const bound = await f.manager.bindSessionWorktree({
    sessionId,
    target: { mode: 'new', branchName },
  })
  expect(bound.ok).toBe(true)
  if (!bound.ok) throw new Error(bound.error.message)
  const wt = bound.value.change.session.worktree
  expect(wt).toBeDefined()
  return wt!
}

describe('Stage 2: Unified 3-CLI exit_worktree MCP tool & bidirectional cutover', () => {
  it('enforces enter/exit mutual exclusion across Claude, Codex (7th-bit mask), and Antigravity while keeping Claude native tools hard-blocked', async () => {
    // 1. Claude native EnterWorktree / ExitWorktree / Agent(isolation:worktree) stay hard-blocked in ALL modes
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
    expect(
      denyUnmanagedWorktree('ExitWorktree', {})?.hookSpecificOutput.permissionDecisionReason,
    ).toMatch(/exit_worktree/u)
    expect(
      denyUnmanagedWorktree('Agent', { isolation: 'worktree' })?.hookSpecificOutput
        .permissionDecisionReason,
    ).toMatch(/enter_worktree/u)

    const f = await createExitFixture()
    const sid = randomUUID()
    f.db.sessionRepository.create(
      { id: sid, projectId: f.gitProjectId, title: 'Mutual Exclusion', createdAt },
      defaultSettings,
    )

    // 2. On Main -> canEnterWorktree=true, canExitWorktree=false
    const mainRun = createActiveLeadRun(f.db, sid, 'Main turn')
    const mainPort = f.broker.createPortForRun({
      sessionId: sid,
      runId: mainRun.id,
      roleId: LEAD_ROLE_ID,
      subagentDepth: 0,
      isSideChat: false,
      hasReviewTool: false,
      canEnterWorktree: true,
      canExitWorktree: true,
      isTurnActive: () => true,
    })!
    expect(mainPort.canEnterWorktree).toBe(true)
    expect(mainPort.canExitWorktree).toBe(false)
    expect(exitWorktreeTool.annotations.destructiveHint).toBe(true)
    expect(codexWorktreeCatalog(true, mainPort).map((t) => t.name)).toEqual(['enter_worktree'])

    const mainMask = codexSessionControlMask(mainPort, true, false, true)
    expect(mainMask).toHaveLength(8)
    expect(mainMask[1]).toBe('1')
    expect(mainMask[6]).toBe('0')
    expect(mainMask[7]).toBe('0')

    // Move session to active worktree (after settling mainRun)
    settleLeadRun(f.db, sid, mainRun.id)
    const wt = await bindNewWorktree(f, sid, 'feat/exit-gating')
    const wtRun = createActiveLeadRun(f.db, sid, 'Worktree turn')

    // 3. On active Worktree -> canEnterWorktree=false, canExitWorktree=true
    const wtPort = f.broker.createPortForRun({
      sessionId: sid,
      runId: wtRun.id,
      roleId: LEAD_ROLE_ID,
      subagentDepth: 0,
      isSideChat: false,
      hasReviewTool: false,
      canEnterWorktree: true,
      canExitWorktree: true,
      isTurnActive: () => true,
    })!
    expect(wtPort.canEnterWorktree).toBe(false)
    expect(wtPort.canExitWorktree).toBe(true)
    expect(codexWorktreeCatalog(true, wtPort).map((t) => t.name)).toEqual(['exit_worktree'])

    // Codex exit_worktree bit flips and forces cold catalog reload
    const wtMask = codexSessionControlMask(wtPort, true, false, true)
    expect(wtMask).toHaveLength(8)
    expect(wtMask[1]).toBe('0')
    expect(wtMask[6]).toBe('0')
    expect(wtMask[7]).toBe('1')
    expect(wtMask).not.toBe(mainMask)
    expect(
      codexRequiresColdCatalog(
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal loaded-thread owner fixture for catalog-mask invalidation test.
        {
          mcpServerName: PACT_MCP_SERVER_NAMES.lead,
          sideChat: false,
          taskControls: false,
          sessionControlMask: mainMask,
          loadedWithExternalMcpServers: false,
        } as Parameters<typeof codexRequiresColdCatalog>[0],
        {
          mcpServerName: PACT_MCP_SERVER_NAMES.lead,
          sideChat: false,
          taskControls: false,
          sessionControlMask: wtMask,
        },
        false,
      ),
    ).toBe(true)

    // Claude live-session signature refreshes when exitWorktree flips false -> true,
    // and reuses warm Query when narrowing true -> false (e.g. live-background handoff / synthesis turn)
    expect(
      decideClaudeSessionTransition(
        {
          key: 'k',
          sessionId: sid,
          roleId: LEAD_ROLE_ID,
          cwd: wt.canonicalPath,
          nativeSessionId: 'ns-1',
          configHash: 'same',
          enterWorktree: false,
          exitWorktree: false,
          model: undefined,
          effort: undefined,
          permissionMode: 'ask',
          speed: 'standard',
          chromeEnabled: false,
          requestSessionTitle: false,
        },
        {
          key: 'k',
          sessionId: sid,
          roleId: LEAD_ROLE_ID,
          cwd: wt.canonicalPath,
          nativeSessionId: 'ns-1',
          configHash: 'same',
          enterWorktree: false,
          exitWorktree: true,
          model: undefined,
          effort: undefined,
          permissionMode: 'ask',
          speed: 'standard',
          chromeEnabled: false,
          requestSessionTitle: false,
        },
        false,
      ),
    ).toEqual({ type: 'restart_and_resume' })
    expect(
      decideClaudeSessionTransition(
        {
          key: 'k',
          sessionId: sid,
          roleId: LEAD_ROLE_ID,
          cwd: wt.canonicalPath,
          nativeSessionId: 'ns-1',
          configHash: 'same',
          enterWorktree: false,
          exitWorktree: true,
          model: undefined,
          effort: undefined,
          permissionMode: 'ask',
          speed: 'standard',
          chromeEnabled: false,
          requestSessionTitle: false,
        },
        {
          key: 'k',
          sessionId: sid,
          roleId: LEAD_ROLE_ID,
          cwd: wt.canonicalPath,
          nativeSessionId: 'ns-1',
          configHash: 'same',
          enterWorktree: false,
          exitWorktree: false,
          model: undefined,
          effort: undefined,
          permissionMode: 'ask',
          speed: 'standard',
          chromeEnabled: false,
          requestSessionTitle: false,
        },
        false,
      ),
    ).toEqual({ type: 'reuse' })

    // 4. Non-eligible callers on active worktree -> canExitWorktree=false
    const advisorPort = f.broker.createPortForRun({
      sessionId: sid,
      runId: wtRun.id,
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      subagentDepth: 0,
      isSideChat: false,
      hasReviewTool: false,
      canExitWorktree: true,
      isTurnActive: () => true,
    })
    expect(advisorPort?.canExitWorktree ?? false).toBe(false)

    const sideChatPort = f.broker.createPortForRun({
      sessionId: sid,
      runId: wtRun.id,
      roleId: LEAD_ROLE_ID,
      subagentDepth: 0,
      isSideChat: true,
      hasReviewTool: false,
      canExitWorktree: true,
      isTurnActive: () => true,
    })
    expect(sideChatPort?.canExitWorktree ?? false).toBe(false)

    const readOnlyPort = f.broker.createPortForRun({
      sessionId: sid,
      runId: wtRun.id,
      roleId: LEAD_ROLE_ID,
      subagentDepth: 0,
      isSideChat: false,
      hasReviewTool: false,
      sourceReadOnly: true,
      canExitWorktree: true,
      isTurnActive: () => true,
    })
    expect(readOnlyPort?.canExitWorktree ?? false).toBe(false)

    const subagentPort = f.broker.createPortForRun({
      sessionId: sid,
      runId: wtRun.id,
      roleId: LEAD_ROLE_ID,
      subagentDepth: 1,
      isSideChat: false,
      hasReviewTool: false,
      canExitWorktree: true,
      isTurnActive: () => true,
    })
    expect(subagentPort?.canExitWorktree ?? false).toBe(false)

    // pendingDelivery blocks canExitWorktree
    f.db.drizzle
      .update(sessionWorktrees)
      .set({
        pendingDeliveryJson: JSON.stringify({
          operationId: randomUUID(),
          kind: 'squash',
          targetRef: 'refs/heads/dev',
          baseRef: 'dev',
          oldOid: '0'.repeat(40),
          newOid: '1'.repeat(40),
          mainRoot: f.gitRepo,
          mainGitDir: join(f.gitRepo, '.git'),
          startedAt: createdAt,
        }),
      })
      .where(eq(sessionWorktrees.id, wt.id))
      .run()
    const pendingDeliveryPort = f.broker.createPortForRun({
      sessionId: sid,
      runId: wtRun.id,
      roleId: LEAD_ROLE_ID,
      subagentDepth: 0,
      isSideChat: false,
      hasReviewTool: false,
      canExitWorktree: true,
      isTurnActive: () => true,
    })
    expect(pendingDeliveryPort?.canExitWorktree ?? false).toBe(false)
    f.db.drizzle
      .update(sessionWorktrees)
      .set({ pendingDeliveryJson: null })
      .where(eq(sessionWorktrees.id, wt.id))
      .run()

    // 5. Claude turn-mcp-server exit_worktree honors consumeAdmittedSessionControlCall with & without toolUseId
    const exitCalls: string[] = []
    const admittedQueue: Array<{ callId?: string | undefined; matchedId: string }> = [
      { callId: 'tu-exit-1', matchedId: 'tu-exit-1' },
      { matchedId: 'tu-exit-fallback' },
    ]
    const fakeExitSessionControl = {
      canEnterWorktree: false,
      canExitWorktree: true,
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
      exitWorktree: vi.fn<
        (
          input: unknown,
          options: { readonly nativeCallId: string },
        ) => Promise<{
          ok: true
          status: 'scheduled'
          operationId: string
          exitAction: 'remove'
          discardChanges: false
          mainBranch: string
          instruction: string
        }>
      >(async (_input, options) => {
        exitCalls.push(options.nativeCallId)
        return {
          ok: true,
          status: 'scheduled',
          operationId: randomUUID(),
          exitAction: 'remove',
          discardChanges: false,
          mainBranch: 'dev',
          instruction: 'Scheduled.',
        }
      }),
    }
    const claudeServer = createClaudeTurnMcpServer({
      serverName: PACT_MCP_SERVER_NAMES.lead,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal Claude run input for MCP server exit_worktree admission test.
      input: {
        sessionId: sid,
        runId: wtRun.id,
        roleId: LEAD_ROLE_ID,
        isSideChat: false,
        promptEnvelope: {},
        host: { sessionControl: fakeExitSessionControl },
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
      sessionControlEnterWorktreeAllowed: false,
      sessionControlExitWorktreeAllowed: true,
      sessionControlProposeLeadHandoffAllowed: false,
      consumeAdmittedSessionControlCall: (callId, toolName) => {
        if (toolName !== 'exit_worktree') return undefined
        const next = admittedQueue.shift()
        if (!next || next.callId !== callId) return undefined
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
    const rawRegistered: unknown = Reflect.get(claudeServer.instance, '_registeredTools')
    expect(
      rawRegistered && typeof rawRegistered === 'object'
        ? Reflect.get(rawRegistered, 'enter_worktree')
        : undefined,
    ).toBeUndefined()
    const rawExitTool: unknown =
      rawRegistered && typeof rawRegistered === 'object'
        ? Reflect.get(rawRegistered, 'exit_worktree')
        : undefined
    const rawHandler: unknown =
      rawExitTool && typeof rawExitTool === 'object'
        ? Reflect.get(rawExitTool, 'handler')
        : undefined
    expect(typeof rawHandler).toBe('function')
    const exitHandler =
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Verified function above from SDK internal tool registry.
      rawHandler as (args: unknown, extra: unknown) => Promise<{ isError?: boolean }>

    expect(
      (await exitHandler({ action: 'auto' }, { _meta: { 'claudecode/toolUseId': 'tu-exit-1' } }))
        .isError,
    ).toBe(false)
    expect((await exitHandler({ action: 'auto' }, {})).isError).toBe(false)
    expect((await exitHandler({ action: 'auto' }, {})).isError).toBe(true)
    expect(exitCalls).toEqual(['claude:tu-exit-1', 'claude:tu-exit-fallback'])

    // 6. Antigravity AgyRunMcpServer exposes exit_worktree (and NOT enter_worktree) on active worktree
    const agyServer = new AgyRunMcpServer({
      runId: wtRun.id,
      roleId: LEAD_ROLE_ID,
      subagentDepth: 0,
      isSideChat: false,
      sessionControl: fakeExitSessionControl,
      getNativeSessionId: () => 'agy-native-1',
      getExecutorId: () => 'exec-1',
      getRootStepIdx: () => 0,
      hasZeroTurnStepBoundary: () => true,
      bindingGeneration: 1,
      isRootCurrent: () => true,
      isSourceCurrent: () => true,
      workflow: undefined,
      authorization: undefined,
      requestSessionTitle: false,
      sourceGrant: undefined,
      sourceReader: undefined,
      isPlanRetentionCurrent: () => false,
    })
    expect(agyServer.allowedToolNames.has('exit_worktree')).toBe(true)
    expect(agyServer.allowedToolNames.has('enter_worktree')).toBe(false)
    expect(agyServer.formatToolUsageInstructions()).toContain('exit_worktree')
    expect(agyServer.formatToolUsageInstructions()).not.toContain('enter_worktree')
  })

  it('auto-cleans untouched worktree via exit_worktree(auto), keeps Git branch ref, writes receipt, and dispatches at-most-once R2 on Main', async () => {
    const f = await createExitFixture()
    const sid = randomUUID()
    f.db.sessionRepository.create(
      { id: sid, projectId: f.gitProjectId, title: 'Auto Clean Exit', createdAt },
      defaultSettings,
    )
    const r0 = createActiveLeadRun(f.db, sid, 'Initial Q&A on Main')
    settleLeadRun(f.db, sid, r0.id)
    const wt = await bindNewWorktree(f, sid, 'feat/untouched-exit')
    expect(existsSync(wt.canonicalPath)).toBe(true)

    const r1 = createActiveLeadRun(f.db, sid, 'Switch back to Main')
    const port = f.broker.createPortForRun({
      sessionId: sid,
      runId: r1.id,
      roleId: LEAD_ROLE_ID,
      subagentDepth: 0,
      isSideChat: false,
      hasReviewTool: false,
      canExitWorktree: true,
      isTurnActive: () => true,
    })!

    // Idempotent schedule + conflict check
    const first = await port.exitWorktree!(
      { action: 'auto', summary: 'Untouched worktree exit' },
      { nativeCallId: 'codex:turn-1:call-1' },
    )
    expect(first.ok).toBe(true)
    expect(first.ok && first.status).toBe('scheduled')
    expect(first.ok && first.status === 'scheduled' && first.exitAction).toBe('remove')
    expect(first.ok && first.status === 'scheduled' && first.discardChanges).toBe(false)
    expect(first.ok && first.status === 'scheduled' && first.mainBranch).toBe('dev')

    const replay = await port.exitWorktree!(
      { action: 'auto', summary: 'Untouched worktree exit' },
      { nativeCallId: 'codex:turn-1:call-1' },
    )
    expect(replay.ok).toBe(true)
    expect(replay.ok && replay.status === 'scheduled' && replay.operationId).toBe(
      first.ok && first.status === 'scheduled' ? first.operationId : '',
    )

    const conflict = await port.exitWorktree!(
      { action: 'keep' },
      { nativeCallId: 'codex:turn-1:call-2' },
    )
    expect(conflict.ok).toBe(false)
    expect(!conflict.ok && conflict.code).toBe('conflict')

    // Cutover waits while R1 is running, then executes once settled
    const { coordinator, enqueueSend } = makeFakeCutoverCore(f)
    expect(await coordinator.step(sid)).toBe(true)
    expect(f.db.sessionRepository.find(sid)?.worktree?.id).toBe(wt.id)

    settleLeadRun(f.db, sid, r1.id)
    expect(await coordinator.step(sid)).toBe(true)

    const updated = f.db.sessionRepository.find(sid)
    expect(updated?.worktree).toBeUndefined()
    expect(updated?.workspaceGeneration).toBe(2)
    expect(existsSync(wt.canonicalPath)).toBe(false)
    // Branch ref is preserved in Git
    expect(git(f.gitRepo, ['branch', '--list', wt.branchName])).toContain(wt.branchName)

    // 'exit_worktree' receipt persisted & R2 dispatched once on Main
    const actions = f.db.drizzle
      .select()
      .from(sessionControlActions)
      .where(eq(sessionControlActions.sourceSessionId, sid))
      .all()
    expect(actions.some((a) => a.kind === 'exit_worktree')).toBe(true)
    expect(enqueueSend).toHaveBeenCalledTimes(1)
    expect(enqueueSend).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('back on the Main checkout (dev)'),
      }),
      expect.anything(),
    )
    expect(enqueueSend).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('Untouched worktree exit'),
      }),
      expect.anything(),
    )

    // Second step() is a no-op (at-most-once R2) and Main regains canEnterWorktree
    expect(await coordinator.step(sid)).toBe(false)
    expect(enqueueSend).toHaveBeenCalledTimes(1)
    const r2 = createActiveLeadRun(f.db, sid, 'Back on Main')
    const backPort = f.broker.createPortForRun({
      sessionId: sid,
      runId: r2.id,
      roleId: LEAD_ROLE_ID,
      subagentDepth: 0,
      isSideChat: false,
      hasReviewTool: false,
      canEnterWorktree: true,
      canExitWorktree: true,
      isTurnActive: () => true,
    })!
    expect(backPort.canEnterWorktree).toBe(true)
    expect(backPort.canExitWorktree).toBe(false)
  })

  it('requires confirmation on dirty worktree, rejects invalid discard_changes combos, protects against post-schedule drift, and supports keep vs explicit discard', async () => {
    const f = await createExitFixture()
    const sid = randomUUID()
    f.db.sessionRepository.create(
      { id: sid, projectId: f.gitProjectId, title: 'Dirty Exit', createdAt },
      defaultSettings,
    )
    const r0 = createActiveLeadRun(f.db, sid, 'Initial')
    settleLeadRun(f.db, sid, r0.id)
    const wt = await bindNewWorktree(f, sid, 'feat/dirty-exit')
    await writeFile(join(wt.canonicalPath, 'app.ts'), 'export const v = 2\n', 'utf8')

    const r1 = createActiveLeadRun(f.db, sid, 'Exit dirty worktree')
    const port = f.broker.createPortForRun({
      sessionId: sid,
      runId: r1.id,
      roleId: LEAD_ROLE_ID,
      subagentDepth: 0,
      isSideChat: false,
      hasReviewTool: false,
      canExitWorktree: true,
      isTurnActive: () => true,
    })!

    // Invalid discard_changes combinations rejected
    const badAuto = await port.exitWorktree!(
      { action: 'auto', discard_changes: true },
      { nativeCallId: 'c1' },
    )
    expect(!badAuto.ok && badAuto.code).toBe('invalid_input')
    const badKeep = await port.exitWorktree!(
      { action: 'keep', discard_changes: true },
      { nativeCallId: 'c2' },
    )
    expect(!badKeep.ok && badKeep.code).toBe('invalid_input')

    // Dirty auto & omitted undefined args (Codex MCP optional params.arguments) & remove without discard_changes return confirmation_required
    const confirmUndefined = await port.exitWorktree!(undefined, { nativeCallId: 'c3-undef' })
    expect(confirmUndefined.ok && confirmUndefined.status).toBe('confirmation_required')
    const confirmAuto = await port.exitWorktree!({ action: 'auto' }, { nativeCallId: 'c3' })
    expect(confirmAuto.ok && confirmAuto.status).toBe('confirmation_required')
    expect(
      confirmAuto.ok &&
        confirmAuto.status === 'confirmation_required' &&
        confirmAuto.dirtyFileCount,
    ).toBe(1)

    const confirmRemove = await port.exitWorktree!({ action: 'remove' }, { nativeCallId: 'c4' })
    expect(confirmRemove.ok && confirmRemove.status).toBe('confirmation_required')

    // Schedule explicit discard, then mutate file before cutover -> fingerprint drift MUST fail safely!
    const schedDiscard = await port.exitWorktree!(
      { action: 'remove', discard_changes: true },
      { nativeCallId: 'c5' },
    )
    expect(schedDiscard.ok && schedDiscard.status).toBe('scheduled')
    await writeFile(join(wt.canonicalPath, 'app.ts'), 'export const v = 3 // precious\n', 'utf8')
    settleLeadRun(f.db, sid, r1.id)

    const { coordinator, enqueueSend } = makeFakeCutoverCore(f)
    expect(await coordinator.step(sid)).toBe(false)
    const opAfterDrift = f.db.drizzle
      .select()
      .from(worktreePromotionOperations)
      .where(eq(worktreePromotionOperations.triggerRunId, r1.id))
      .get()
    expect(opAfterDrift?.status).toBe('failed')
    expect(f.db.sessionRepository.find(sid)?.worktree?.id).toBe(wt.id)
    expect(await readFile(join(wt.canonicalPath, 'app.ts'), 'utf8')).toContain('precious')
    expect(enqueueSend).not.toHaveBeenCalled()

    // Now confirm action: 'keep' -> preserves dirty checkout on disk and switches to Main
    const r2 = createActiveLeadRun(f.db, sid, 'Keep worktree and switch to Main')
    const keepPort = f.broker.createPortForRun({
      sessionId: sid,
      runId: r2.id,
      roleId: LEAD_ROLE_ID,
      subagentDepth: 0,
      isSideChat: false,
      hasReviewTool: false,
      canExitWorktree: true,
      isTurnActive: () => true,
    })!
    const schedKeep = await keepPort.exitWorktree!({ action: 'keep' }, { nativeCallId: 'c6' })
    expect(schedKeep.ok && schedKeep.status === 'scheduled' && schedKeep.exitAction).toBe('keep')
    settleLeadRun(f.db, sid, r2.id)
    expect(await coordinator.step(sid)).toBe(true)

    expect(f.db.sessionRepository.find(sid)?.worktree).toBeUndefined()
    expect(existsSync(wt.canonicalPath)).toBe(true)
    expect(await readFile(join(wt.canonicalPath, 'app.ts'), 'utf8')).toContain('precious')
    expect(f.db.sessionWorktreeRepository.findById(wt.id)?.status).toBe('preserved')

    // Re-enter a new worktree (Main(2) -> WT(3)), dirty it, and explicitly discard & remove -> Main(4)
    const wt2 = await bindNewWorktree(f, sid, 'feat/discard-confirmed')
    expect(f.db.sessionRepository.find(sid)?.workspaceGeneration).toBe(3)
    await writeFile(join(wt2.canonicalPath, 'scratch.txt'), 'throwaway\n', 'utf8')
    const r3 = createActiveLeadRun(f.db, sid, 'Discard and remove')
    const discardPort = f.broker.createPortForRun({
      sessionId: sid,
      runId: r3.id,
      roleId: LEAD_ROLE_ID,
      subagentDepth: 0,
      isSideChat: false,
      hasReviewTool: false,
      canExitWorktree: true,
      isTurnActive: () => true,
    })!
    const schedConfirmed = await discardPort.exitWorktree!(
      { action: 'remove', discard_changes: true },
      { nativeCallId: 'c7' },
    )
    expect(schedConfirmed.ok && schedConfirmed.status).toBe('scheduled')
    settleLeadRun(f.db, sid, r3.id)
    expect(await coordinator.step(sid)).toBe(true)

    expect(f.db.sessionRepository.find(sid)?.worktree).toBeUndefined()
    expect(f.db.sessionRepository.find(sid)?.workspaceGeneration).toBe(4)
    expect(existsSync(wt2.canonicalPath)).toBe(false)
    expect(git(f.gitRepo, ['branch', '--list', wt2.branchName])).toContain(wt2.branchName)
  })

  it('fails fast when an open terminal occupies the worktree and cancels cleanly on User Stop', async () => {
    let terminalOpen = true
    const f = await createExitFixture({
      hasActiveWorkInWorktree: () => terminalOpen,
    })
    const sid = randomUUID()
    f.db.sessionRepository.create(
      { id: sid, projectId: f.gitProjectId, title: 'Terminal & Stop', createdAt },
      defaultSettings,
    )
    const r0 = createActiveLeadRun(f.db, sid, 'Initial')
    settleLeadRun(f.db, sid, r0.id)
    const wt = await bindNewWorktree(f, sid, 'feat/terminal-block')

    // 1. Open terminal -> fast-fail (returns false, marks op failed, stays in worktree)
    const r1 = createActiveLeadRun(f.db, sid, 'Exit with open terminal')
    const port1 = f.broker.createPortForRun({
      sessionId: sid,
      runId: r1.id,
      roleId: LEAD_ROLE_ID,
      subagentDepth: 0,
      isSideChat: false,
      hasReviewTool: false,
      canExitWorktree: true,
      isTurnActive: () => true,
    })!
    const sched1 = await port1.exitWorktree!({ action: 'auto' }, { nativeCallId: 'term-call' })
    expect(sched1.ok && sched1.status).toBe('scheduled')
    settleLeadRun(f.db, sid, r1.id)

    const { coordinator, enqueueSend } = makeFakeCutoverCore(f, {
      blockingTerminalWorktreeIds: new Set([wt.id]),
    })
    expect(await coordinator.step(sid)).toBe(false)
    const failedOp = f.db.drizzle
      .select()
      .from(worktreePromotionOperations)
      .where(eq(worktreePromotionOperations.triggerRunId, r1.id))
      .get()
    expect(failedOp?.status).toBe('failed')
    expect(failedOp?.failureMessage).toContain('Close open terminals')
    expect(f.db.sessionRepository.find(sid)?.worktree?.id).toBe(wt.id)
    expect(enqueueSend).not.toHaveBeenCalled()

    // 2. Close terminal, schedule exit, then User Stop -> cancels cleanly without switching
    terminalOpen = false
    const r2 = createActiveLeadRun(f.db, sid, 'Exit then user stop')
    const port2 = f.broker.createPortForRun({
      sessionId: sid,
      runId: r2.id,
      roleId: LEAD_ROLE_ID,
      subagentDepth: 0,
      isSideChat: false,
      hasReviewTool: false,
      canExitWorktree: true,
      isTurnActive: () => true,
    })!
    const sched2 = await port2.exitWorktree!({ action: 'keep' }, { nativeCallId: 'stop-call' })
    expect(sched2.ok && sched2.status).toBe('scheduled')
    f.db.drizzle
      .update(agentRuns)
      .set({ status: 'interrupted', nativeOutcome: 'interrupted', dispatchPhase: 'ended' })
      .where(eq(agentRuns.id, r2.id))
      .run()

    const { coordinator: stopCoord } = makeFakeCutoverCore(f)
    expect(await stopCoord.step(sid)).toBe(false)
    const cancelledOp = f.db.drizzle
      .select()
      .from(worktreePromotionOperations)
      .where(eq(worktreePromotionOperations.triggerRunId, r2.id))
      .get()
    expect(cancelledOp?.status).toBe('cancelled')
    expect(f.db.sessionRepository.find(sid)?.worktree?.id).toBe(wt.id)
  })

  it('blocks synthetic R2 ping-pong and stops post-commit checkout removal when User Stop arrives during adapter eviction', async () => {
    let currentStopEpoch = 0
    let cancelDuringEviction: (() => void) | undefined
    const f = await createExitFixture({
      evictWorktreeAdapters: async () => {
        cancelDuringEviction?.()
        return { drained: true }
      },
    })
    const sid = randomUUID()
    f.db.sessionRepository.create(
      { id: sid, projectId: f.gitProjectId, title: 'R2 & Post-Commit Stop', createdAt },
      defaultSettings,
    )
    const r0 = createActiveLeadRun(f.db, sid, 'Initial Main')
    settleLeadRun(f.db, sid, r0.id)
    const wt = await bindNewWorktree(f, sid, 'feat/post-commit-stop')

    // 1. Schedule auto-clean exit, then fire User Stop during evictWorktreeAdapters (after Main commit, before physical delete!)
    const r1 = createActiveLeadRun(f.db, sid, 'Auto exit')
    const port1 = f.broker.createPortForRun({
      sessionId: sid,
      runId: r1.id,
      roleId: LEAD_ROLE_ID,
      subagentDepth: 0,
      isSideChat: false,
      hasReviewTool: false,
      canExitWorktree: true,
      isTurnActive: () => true,
    })!
    const sched1 = await port1.exitWorktree!({ action: 'auto' }, { nativeCallId: 'stop-evict-1' })
    expect(sched1.ok && sched1.status).toBe('scheduled')
    const opId = sched1.ok && sched1.status === 'scheduled' ? sched1.operationId : ''
    settleLeadRun(f.db, sid, r1.id)

    cancelDuringEviction = () => {
      currentStopEpoch += 1
      f.db.conversationRepository.worktreePromotions.markCancelled(opId, 'user_stop')
    }
    const { coordinator, enqueueSend } = makeFakeCutoverCore(f, {
      stopEpoch: () => currentStopEpoch,
    })
    expect(await coordinator.step(sid)).toBe(false)

    // Main binding stays committed, checkout directory is NOT deleted (remains preserved), and R2 is suppressed!
    expect(f.db.sessionRepository.find(sid)?.worktree).toBeUndefined()
    expect(f.db.sessionRepository.find(sid)?.workspaceGeneration).toBe(2)
    expect(existsSync(wt.canonicalPath)).toBe(true)
    expect(f.db.sessionWorktreeRepository.findById(wt.id)?.status).toBe('preserved')
    expect(enqueueSend).not.toHaveBeenCalled()

    // 2. Synthetic R2 (userMessageId === opId) is recognized as continuation and CANNOT schedule another switch
    expect(
      f.db.conversationRepository.worktreePromotions.isContinuationUserMessage(sid, opId),
    ).toBe(true)
    const rev =
      f.db.drizzle
        .select({ rev: sessions.commentsRevision })
        .from(sessions)
        .where(eq(sessions.id, sid))
        .get()?.rev ?? 0
    const syntheticRun = f.db.conversationRepository.beginRun({
      sessionId: sid,
      clientMessageId: opId,
      content: 'The Session is now back on the Main checkout (dev).',
      expectedCommentsRevision: rev,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run
    f.db.drizzle
      .update(agentRuns)
      .set({ status: 'running', turnWriteAccess: 'write', roleCapability: 'write' })
      .where(eq(agentRuns.id, syntheticRun.id))
      .run()
    const syntheticPort = f.broker.createPortForRun({
      sessionId: sid,
      runId: syntheticRun.id,
      roleId: LEAD_ROLE_ID,
      subagentDepth: 0,
      isSideChat: false,
      hasReviewTool: false,
      canEnterWorktree: true,
      canExitWorktree: true,
      isTurnActive: () => true,
    })!
    const denied = await syntheticPort.enterWorktree!(
      { branch_slug: 'feat/ping-pong' },
      { nativeCallId: 'ping-pong-1' },
    )
    expect(denied).toMatchObject({ ok: false, code: 'unauthorized_caller' })
  })
})
