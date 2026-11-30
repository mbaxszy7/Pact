/* oxlint-disable typescript/no-unsafe-type-assertion -- Minimal ACP/adapter stubs for unit testing admission isolation and pool retirement. */
import type { ChildProcessWithoutNullStreams } from 'node:child_process'

import { sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AgentAdapter } from '@pact/agent-runtime'
import type { DefaultSessionSettings } from '@pact/contracts'

import { PactDatabase } from '@pact/persistence'

import type { ProjectFileReader } from '../project-file/project-file-reader'
import type { RuntimePreparation } from '../runtime-preparation/runtime-preparation'

import {
  defaultResolveSessionWorkspaceRoot,
  type SessionWorkspaceRootResolver,
} from '../session-workspace/session-workspace-root'
import { AgyAcpConnectionPool } from './agy-acp/connection-pool'
import { ConversationAdmissionGate } from './conversation-admission-gate'
import { ConversationRuntimeCore } from './conversation-runtime-core'
import { CollaborationAndHandoffCoordinator } from './coordinators/collaboration-and-handoff-coordinator'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const settings: DefaultSessionSettings = {
  primaryAgentId: 'codex',
  secondaryAgentId: 'claude',
  agents: {
    claude: { model: null, effort: null },
    codex: { model: null, effort: null },
    agy: { model: null, effort: null },
  },
  maxDiscussionRounds: 6,
  maxReviewCycles: 3,
  maxRepairAttempts: 3,
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((fn) => fn()))
})

function fakeAcpChild() {
  const emitter = new EventEmitter()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const stdin = new Writable({
    write(_chunk, _encoding, callback) {
      callback()
    },
  })
  let killed = false
  let signalCode: NodeJS.Signals | null = null
  const child = Object.assign(emitter, {
    pid: Math.floor(Math.random() * 50_000) + 10_000,
    stdin,
    stdout,
    stderr,
    exitCode: null as number | null,
    get signalCode() {
      return signalCode
    },
    kill: vi.fn<(signal?: NodeJS.Signals) => boolean>((signal?: NodeJS.Signals) => {
      if (killed) return true
      killed = true
      signalCode = signal ?? 'SIGTERM'
      queueMicrotask(() => {
        stdout.end()
        stderr.end()
        emitter.emit('exit', null, signalCode)
        emitter.emit('close', null, signalCode)
      })
      return true
    }),
  }) as unknown as ChildProcessWithoutNullStreams & { kill: ReturnType<typeof vi.fn> }
  return child
}

describe('Phase 0 admission checkout isolation and pool/adapter cwd retirement', () => {
  it('workspaceRootHasNativeWork isolates disjoint linked worktrees while blocking same-root and overlapping child directories', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-gate-wt-')))
    const mainDir = join(base, 'repo')
    const nestedChildDir = join(mainDir, 'packages', 'sub')
    const worktreeDir = join(base, 'wt-1')
    await mkdir(nestedChildDir, { recursive: true })
    await mkdir(worktreeDir, { recursive: true })

    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    cleanups.push(async () => {
      db.close()
      await rm(base, { recursive: true, force: true })
    })

    const projectId = randomUUID()
    const childProjectId = randomUUID()
    const mainSessionId = randomUUID()
    const wtSessionId = randomUUID()
    const childSessionId = randomUUID()
    const createdAt = new Date().toISOString()

    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Main Repo',
      directoryPath: mainDir,
      kind: 'git',
      createdAt,
    })
    db.projectCatalogRepository.add({
      id: childProjectId,
      name: 'Sub Repo',
      directoryPath: nestedChildDir,
      kind: 'directory',
      createdAt,
    })
    db.sessionRepository.create(
      { id: mainSessionId, projectId, title: 'Main', createdAt },
      settings,
    )
    db.sessionRepository.create({ id: wtSessionId, projectId, title: 'WT', createdAt }, settings)
    db.sessionRepository.create(
      { id: childSessionId, projectId: childProjectId, title: 'Child', createdAt },
      settings,
    )

    const resolveSessionWorkspaceRoot: SessionWorkspaceRootResolver = (session, project) => {
      if (session.id === wtSessionId) {
        return {
          projectId: project.id,
          projectRoot: project.directoryPath,
          effectiveCwd: worktreeDir,
          worktreeId: 'wt-1',
          worktreeBranch: 'feat/wt-1',
          isIsolatedWorktree: true,
        }
      }
      return defaultResolveSessionWorkspaceRoot(session, project)
    }

    const core = new ConversationRuntimeCore(
      db.conversationRepository,
      db.sessionRepository,
      db.projectCatalogRepository,
      {} as RuntimePreparation,
      {} as ProjectFileReader,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      resolveSessionWorkspaceRoot,
    )
    const gate = new ConversationAdmissionGate(core)

    // 1. Active SQLite run in mainSession blocks mainDir & nestedChildDir, NOT worktreeDir!
    const mainRun = db.conversationRepository.beginRun({
      sessionId: mainSessionId,
      clientMessageId: randomUUID(),
      content: 'work in main',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run

    expect(gate.workspaceRootHasNativeWork(projectId, mainDir)).toBe(true)
    expect(gate.workspaceRootHasNativeWork(childProjectId, nestedChildDir)).toBe(true)
    expect(gate.workspaceRootHasNativeWork(projectId, worktreeDir)).toBe(false)

    // 2. Active SQLite run in nestedChildDir blocks parent mainDir, NOT disjoint worktreeDir!
    db.conversationRepository.failRun(mainRun.id, 'user_stopped', 'done', false)
    db.conversationRepository.recordNativeEffects(mainRun.id, 'settled')
    const childRun = db.conversationRepository.beginRun({
      sessionId: childSessionId,
      clientMessageId: randomUUID(),
      content: 'work in child',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run
    expect(gate.workspaceRootHasNativeWork(projectId, mainDir)).toBe(true)
    expect(gate.workspaceRootHasNativeWork(projectId, worktreeDir)).toBe(false)
    db.conversationRepository.failRun(childRun.id, 'user_stopped', 'done', false)
    db.conversationRepository.recordNativeEffects(childRun.id, 'settled')

    // 3. In-memory background adapter in worktreeDir blocks ONLY worktreeDir (not mainDir).
    core.adapters.set(`${wtSessionId}:codex`, {
      sessionId: wtSessionId,
      agentId: 'codex',
      executablePath: '/usr/bin/codex',
      cwd: worktreeDir,
      adapter: {
        executorId: 'exec-wt',
        hasActiveBackgroundWork: () => true,
        dispose: vi.fn<() => Promise<void>>(async () => undefined),
      } as unknown as AgentAdapter,
    })
    expect(gate.workspaceRootHasNativeWork(projectId, worktreeDir)).toBe(true)
    expect(gate.workspaceRootHasNativeWork(projectId, mainDir)).toBe(false)
    core.adapters.clear()

    // 4. Cross-worktree Fork attribution (D-2):
    //    - Before commitFork (`owner.sessionId === undefined`): blocks sourceSession's mainDir, allows worktreeDir.
    //    - After commitFork (`owner.sessionId === wtSessionId` + durable pending fork intent): blocks ONLY worktreeDir, NOT mainDir!
    const preCommitForkOwner = {
      sourceSessionId: mainSessionId,
      controller: new AbortController(),
    }
    core.nativeForks.set(mainSessionId, preCommitForkOwner)
    expect(gate.workspaceRootHasNativeWork(projectId, mainDir)).toBe(true)
    expect(gate.workspaceRootHasNativeWork(projectId, worktreeDir)).toBe(false)

    core.nativeForks.set(mainSessionId, {
      sourceSessionId: mainSessionId,
      sessionId: wtSessionId,
      controller: new AbortController(),
    })
    expect(gate.workspaceRootHasNativeWork(projectId, worktreeDir)).toBe(true)
    expect(gate.workspaceRootHasNativeWork(projectId, mainDir)).toBe(false)
    core.nativeForks.clear()

    const forkOpId = randomUUID()
    db.drizzle.run(
      sql`INSERT INTO session_fork_operations (
        id, session_id, source_session_id, source_message_id, source_sequence,
        source_revision, settings_revision, full_consent_json, revision, ready, created_at
      ) VALUES (
        ${forkOpId}, ${wtSessionId}, ${mainSessionId}, ${randomUUID()}, 0,
        'rev-1', 1, '[]', 1, 0, ${createdAt}
      )`,
    )
    db.drizzle.run(
      sql`INSERT INTO native_fork_intents (
        operation_id, agent_id, source_json, state, dispatched, candidate_missing,
        candidate_verified, phase, settings_revision, native_work_state, updated_at
      ) VALUES (
        ${forkOpId}, 'codex', '{}', 'forking', 1, 0,
        0, 'fork', 1, 'pending', ${createdAt}
      )`,
    )
    expect(gate.workspaceRootHasNativeWork(projectId, worktreeDir)).toBe(true)
    expect(gate.workspaceRootHasNativeWork(projectId, mainDir)).toBe(false)
    db.drizzle.run(
      sql`UPDATE native_fork_intents SET native_work_state = 'unknown' WHERE operation_id = ${forkOpId}`,
    )
    expect(gate.workspaceRootHasNativeWork(projectId, worktreeDir)).toBe(true)
    expect(gate.workspaceRootHasNativeWork(projectId, mainDir)).toBe(false)
  })

  it('AgyAcpConnectionPool.retireCwd closes idle standard & full connections, reports busy/unconfirmed drains accurately, and preserves active Full Access leases', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-pool-retire-')))
    const mainDir = join(base, 'main')
    const wtDir = join(base, 'wt-a')
    await mkdir(mainDir, { recursive: true })
    await mkdir(wtDir, { recursive: true })

    let hangNextClose = false
    const releaseHangingClose = Promise.withResolvers<void>()
    let hangingReleased = false
    let hangingChild: ReturnType<typeof fakeAcpChild> | undefined
    const pool = new AgyAcpConnectionPool({
      executablePath: '/usr/bin/agy',
      processFactory: () => {
        if (hangNextClose) {
          hangNextClose = false
          const child = fakeAcpChild()
          hangingChild = child
          return {
            child,
            isOwnedGroup: true,
            close: async () => {
              throw new Error('forced close timeout')
            },
            isReleased: () => hangingReleased,
            whenReleased: () => releaseHangingClose.promise,
          }
        }
        return fakeAcpChild()
      },
    })
    cleanups.push(async () => {
      hangingReleased = true
      hangingChild?.kill('SIGKILL')
      releaseHangingClose.resolve()
      await pool.dispose().catch(() => undefined)
      await rm(base, { recursive: true, force: true })
    })

    // Acquire idle standard + full entries on wtDir, and an idle full entry on mainDir.
    const wtStd = await pool.acquire({
      cwd: wtDir,
      permissionScope: 'standard',
      sessionId: 'sess-wt',
    })
    wtStd.release()
    const wtFull = await pool.acquire({
      cwd: wtDir,
      permissionScope: 'full',
      permissionMode: 'full',
      sessionId: 'sess-wt-full',
    })
    wtFull.release()
    const mainFull = await pool.acquire({
      cwd: mainDir,
      permissionScope: 'full',
      permissionMode: 'full',
      sessionId: 'sess-main-full',
    })
    mainFull.release()

    expect(pool.poolSnapshot()).toHaveLength(3)

    // retireCwd(wtDir) closes both idle entries on wtDir and returns drained: true while keeping mainDir open.
    const idleRetire = await pool.retireCwd(wtDir)
    expect(idleRetire).toEqual({ drained: true, activeCount: 0, unconfirmedCount: 0 })
    const afterWtRetire = pool.poolSnapshot()
    expect(afterWtRetire).toHaveLength(1)
    expect(afterWtRetire[0]?.canonicalCwd).toBe(mainDir)
    expect(afterWtRetire[0]?.open).toBe(true)

    // retireFullAccess({ matchesSession }) retires mainDir's full-access entry without needing its cwd.
    await pool.retireFullAccess({
      matchesSession: (sid) => sid === 'sess-main-full',
    })
    expect(pool.poolSnapshot()).toHaveLength(0)

    // Active lease in wtDir reports drained: false (activeCount: 1) and closes once released.
    const activeLease = await pool.acquire({
      cwd: wtDir,
      permissionScope: 'full',
      permissionMode: 'full',
      sessionId: 'sess-wt-active',
    })
    const busyRetire = await pool.retireCwd(wtDir)
    expect(busyRetire).toEqual({ drained: false, activeCount: 1, unconfirmedCount: 0 })
    expect(pool.poolSnapshot()[0]?.retiring).toBe(true)
    expect(pool.poolSnapshot()[0]?.fullAccessSessions).toBe(1)
    activeLease.release()
    await vi.waitFor(() => {
      expect(pool.poolSnapshot()).toHaveLength(0)
    })

    // Unconfirmed closing process in wtDir MUST report drained: false (unconfirmedCount: 1) until physically released.
    hangNextClose = true
    const hangLease = await pool.acquire({
      cwd: wtDir,
      permissionScope: 'standard',
      sessionId: 'sess-wt-hang',
    })
    hangLease.release()
    const unconfirmedRetire = await pool.retireCwd(wtDir)
    expect(unconfirmedRetire).toEqual({ drained: false, activeCount: 0, unconfirmedCount: 1 })
    hangingReleased = true
    hangingChild?.kill('SIGKILL')
    releaseHangingClose.resolve()
    await vi.waitFor(async () => {
      expect(await pool.retireCwd(wtDir)).toEqual({
        drained: true,
        activeCount: 0,
        unconfirmedCount: 0,
      })
    })
  })

  it('ConversationRuntimeCore.evictIdleAdaptersForCwd preserves Agy pool when a sibling session in cwd is active, and drains once idle', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-evict-cwd-')))
    const mainDir = join(base, 'main')
    const wtDir = join(base, 'wt-evict')
    await mkdir(mainDir, { recursive: true })
    await mkdir(wtDir, { recursive: true })

    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    const projectId = randomUUID()
    const sWtIdleId = randomUUID()
    const sWtBusyId = randomUUID()
    const sMainId = randomUUID()
    const createdAt = new Date().toISOString()
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Evict Repo',
      directoryPath: mainDir,
      kind: 'git',
      createdAt,
    })
    db.sessionRepository.create({ id: sWtIdleId, projectId, title: 'WT Idle', createdAt }, settings)
    db.sessionRepository.create({ id: sWtBusyId, projectId, title: 'WT Busy', createdAt }, settings)
    db.sessionRepository.create({ id: sMainId, projectId, title: 'Main', createdAt }, settings)

    const resolveSessionWorkspaceRoot: SessionWorkspaceRootResolver = (session, project) => {
      if (session.id === sWtIdleId || session.id === sWtBusyId) {
        return {
          projectId: project.id,
          projectRoot: project.directoryPath,
          effectiveCwd: wtDir,
          worktreeId: 'wt-evict',
          worktreeBranch: 'feat/evict',
          isIsolatedWorktree: true,
        }
      }
      return defaultResolveSessionWorkspaceRoot(session, project)
    }

    const pool = new AgyAcpConnectionPool({
      executablePath: '/usr/bin/agy',
      processFactory: () => fakeAcpChild(),
    })
    cleanups.push(async () => {
      await pool.dispose().catch(() => undefined)
      db.close()
      await rm(base, { recursive: true, force: true })
    })

    const core = new ConversationRuntimeCore(
      db.conversationRepository,
      db.sessionRepository,
      db.projectCatalogRepository,
      {} as RuntimePreparation,
      {} as ProjectFileReader,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      resolveSessionWorkspaceRoot,
    )
    core.gate = new ConversationAdmissionGate(core)
    core.interactions = {
      cancelTitleEnrichment: vi.fn<(sessionId: string) => void>(),
      cancelNativeTitleSync: vi.fn<(sessionId: string) => Promise<void>>(async () => undefined),
    } as unknown as ConversationRuntimeCore['interactions']
    core.agyConnectionPools.set('pool-1', pool)

    const wtFullLease = await pool.acquire({
      cwd: wtDir,
      permissionScope: 'full',
      permissionMode: 'full',
      sessionId: sWtBusyId,
    })
    wtFullLease.release()
    const mainLease = await pool.acquire({
      cwd: mainDir,
      permissionScope: 'standard',
      sessionId: sMainId,
    })
    mainLease.release()

    let wtBusyActive = true
    const disposeWtIdle = vi.fn<() => Promise<void>>(async () => undefined)
    const disposeWtBusy = vi.fn<() => Promise<void>>(async () => undefined)
    const disposeMainIdle = vi.fn<() => Promise<void>>(async () => undefined)
    core.adapters.set(`${sWtIdleId}:claude`, {
      sessionId: sWtIdleId,
      agentId: 'claude',
      executablePath: '/usr/bin/claude',
      cwd: wtDir,
      adapter: {
        executorId: 'e1',
        hasActiveBackgroundWork: () => false,
        dispose: disposeWtIdle,
      } as unknown as AgentAdapter,
    })
    core.adapters.set(`${sWtBusyId}:codex`, {
      sessionId: sWtBusyId,
      agentId: 'codex',
      executablePath: '/usr/bin/codex',
      cwd: wtDir,
      adapter: {
        executorId: 'e2',
        hasActiveBackgroundWork: () => wtBusyActive,
        dispose: disposeWtBusy,
      } as unknown as AgentAdapter,
    })
    core.adapters.set(`${sMainId}:claude`, {
      sessionId: sMainId,
      agentId: 'claude',
      executablePath: '/usr/bin/claude',
      cwd: mainDir,
      adapter: {
        executorId: 'e3',
        hasActiveBackgroundWork: () => false,
        dispose: disposeMainIdle,
      } as unknown as AgentAdapter,
    })

    // 1. While sWtBusyId is active in wtDir, evict ONLY sWtIdleId; preserve sWtBusyId's Full Access pool entry & return drained: false!
    const partialResult = await core.evictIdleAdaptersForCwd(wtDir)
    expect(partialResult).toEqual({ evictedAdapters: 1, drained: false })
    expect(disposeWtIdle).toHaveBeenCalledTimes(1)
    expect(disposeWtBusy).not.toHaveBeenCalled()
    expect(disposeMainIdle).not.toHaveBeenCalled()
    expect(core.adapters.has(`${sWtIdleId}:claude`)).toBe(false)
    expect(core.adapters.has(`${sWtBusyId}:codex`)).toBe(true)
    const wtPoolWhileBusy = pool.poolSnapshot().find((entry) => entry.canonicalCwd === wtDir)
    expect(wtPoolWhileBusy).toMatchObject({
      canonicalCwd: wtDir,
      permissionScope: 'full',
      open: true,
      fullAccessSessions: 1,
      retiring: false,
    })

    // 2. Once sWtBusyId becomes idle, evictIdleAdaptersForCwd(wtDir) disposes it AND retires wtDir's pool entry while preserving mainDir!
    wtBusyActive = false
    const fullResult = await core.evictIdleAdaptersForCwd(wtDir)
    expect(fullResult).toEqual({ evictedAdapters: 1, drained: true })
    expect(disposeWtBusy).toHaveBeenCalledTimes(1)
    expect(core.adapters.has(`${sWtBusyId}:codex`)).toBe(false)
    expect(core.adapters.has(`${sMainId}:claude`)).toBe(true)
    expect(pool.poolSnapshot().map((entry) => entry.canonicalCwd)).toEqual([mainDir])
  })

  it('CollaborationAndHandoffCoordinator.consultInitialTaskRoles invalidates preparedSelectionCurrent when session effectiveCwd changes across await', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-collab-cwd-')))
    const mainDir = join(base, 'main')
    const wtDir = join(base, 'wt-switched')
    await mkdir(mainDir, { recursive: true })
    await mkdir(wtDir, { recursive: true })

    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    cleanups.push(async () => {
      db.close()
      await rm(base, { recursive: true, force: true })
    })

    const projectId = randomUUID()
    const sessionId = randomUUID()
    const createdAt = new Date().toISOString()
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Collab Repo',
      directoryPath: mainDir,
      kind: 'git',
      createdAt,
    })
    db.sessionRepository.create({ id: sessionId, projectId, title: 'Collab', createdAt }, settings)
    const session = db.sessionRepository.find(sessionId)!

    let activeCwd = mainDir
    const resolveSessionWorkspaceRoot: SessionWorkspaceRootResolver = (_s, project) => ({
      projectId: project.id,
      projectRoot: project.directoryPath,
      effectiveCwd: activeCwd,
      worktreeId: activeCwd === wtDir ? 'wt-switched' : null,
      worktreeBranch: activeCwd === wtDir ? 'feat/switched' : null,
      isIsolatedWorktree: activeCwd === wtDir,
    })

    const core = new ConversationRuntimeCore(
      db.conversationRepository,
      db.sessionRepository,
      db.projectCatalogRepository,
      { catalogIdentity: (dir: string) => `catalog:${dir}` } as unknown as RuntimePreparation,
      {} as ProjectFileReader,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      resolveSessionWorkspaceRoot,
    )
    core.scheduling = {
      decisionRuntimeAdmission: () => 'may_attempt',
      evaluateDecision: vi.fn<
        (req: { prepare: (ctx: object) => Promise<object> }) => Promise<{
          kind: 'selection'
          selection: { candidateId: null }
          evaluationReceipt: { evaluationId: string; model: string; decidedAt: string }
        }>
      >(async (req) => {
        await req.prepare({
          deadlineAt: Date.now() + 10_000,
          signal: new AbortController().signal,
        })
        return {
          kind: 'selection' as const,
          selection: { candidateId: null },
          evaluationReceipt: {
            evaluationId: randomUUID(),
            model: 'test-model',
            decidedAt: new Date().toISOString(),
          },
        }
      }),
    } as unknown as ConversationRuntimeCore['scheduling']
    const conversationsStub = {
      schedulingSettings: () => ({ enabled: true, credential: { configured: true } }),
      initialTaskRoleOpportunity: () => ({
        candidates: [{ id: 'codex_plan_claude_review' }],
      }),
      prepareInputDispatch: () => ({
        batchId: randomUUID(),
        metadata: {
          taskRoles: {
            candidates: [
              {
                id: 'codex_plan_claude_review',
                roles: {
                  planAuthor: 'codex',
                  planReviewer: 'claude',
                  codeAuthor: 'codex',
                  codeReviewer: 'claude',
                },
              },
            ],
          },
        },
      }),
      metadataPatch: () => ({ sessionId }),
      readPreparedInputDecisionSources: async () => ({
        input: {},
        inputSha256: 'a'.repeat(64),
        sourceFingerprint: 'b'.repeat(64),
      }),
    }
    Reflect.set(core, 'conversations', conversationsStub)
    vi.spyOn(core, 'publish').mockImplementation(() => undefined)

    const coordinator = new CollaborationAndHandoffCoordinator(core)
    const options: {
      preparedSelectionCurrent?: () => boolean
      preparedInput?: unknown
    } = {}
    await coordinator.consultInitialTaskRoles(
      {
        sessionId,
        clientMessageId: randomUUID(),
        content: '/plan design worktree flow',
        expectedCommentsRevision: 0,
        commentIds: [],
      },
      {
        session,
        projectDirectory: mainDir,
        executablePaths: { claude: '/bin/claude', codex: '/bin/codex', agy: '' },
      },
      new AbortController(),
      options as unknown as Parameters<
        CollaborationAndHandoffCoordinator['consultInitialTaskRoles']
      >[3],
    )

    expect(options.preparedSelectionCurrent?.()).toBe(true)
    // Switching the session's effectiveCwd MUST invalidate the closure immediately!
    activeCwd = wtDir
    expect(options.preparedSelectionCurrent?.()).toBe(false)
  })
})
