/* oxlint-disable typescript/no-unsafe-type-assertion -- Minimal ACP/adapter stubs for unit testing admission isolation and pool retirement. */
import type { ChildProcessWithoutNullStreams } from 'node:child_process'

import { sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AgentAdapter } from '@pact/agent-runtime'
import type { DefaultSessionSettings } from '@pact/contracts'

import { defaultBuiltInAdvisorRole } from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import type { ProjectFileReader } from '../project-file/project-file-reader'
import type { RuntimePreparation } from '../runtime-preparation/runtime-preparation'

import {
  defaultResolveSessionWorkspaceRoot,
  type SessionWorkspaceRootResolver,
} from '../session-workspace/session-workspace-root'
import { WorktreeOperations } from '../session-worktree/worktree-operations'
import { NativeInputWithheldError } from './agent-execution-error'
import { AgyAcpConnectionPool } from './agy-acp/connection-pool'
import { ConversationAdmissionGate } from './conversation-admission-gate'
import { ConversationRuntimeCore } from './conversation-runtime-core'
import { workspaceIdentity, overlaps } from './coordinators/workspace-write-lease-coordinator'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const settings: DefaultSessionSettings = {
  lead: { agentId: 'codex', model: null, effort: null },
  roles: [defaultBuiltInAdvisorRole('claude')],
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
  it('normalizes drive, case and separators for Windows checkout hashes', () => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!
    const root = join(tmpdir(), randomUUID())
    try {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
      const target = workspaceIdentity(join(root, 'C:\\Repo\\App'))
      expect(workspaceIdentity(join(root, 'c:/repo/app')).checkoutId).toBe(target.checkoutId)
      expect(workspaceIdentity(join(root, 'd:/repo/app')).checkoutId).not.toBe(target.checkoutId)
    } finally {
      Object.defineProperty(process, 'platform', original)
    }
  })

  it('projects canonical occupancy through a symlink and inherited side-chat worktree, including lifecycle changes', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-lease-scope-')))
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    cleanups.push(async () => {
      db.close()
      await rm(base, { recursive: true, force: true })
    })
    const repo = db.conversationRepository
    const main = join(base, 'main'),
      checkout = join(base, 'checkout'),
      alias = join(base, 'alias')
    await mkdir(main)
    await mkdir(join(checkout, 'packages'), { recursive: true })
    await symlink(checkout, alias, 'dir')
    const projectId = randomUUID(),
      sessionId = randomUUID(),
      worktreeId = randomUUID(),
      now = new Date().toISOString()
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Lease',
      directoryPath: main,
      kind: 'git',
      createdAt: now,
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Parent', createdAt: now },
      settings,
    )
    const sideId = repo.createSideChat({
      origin: 'btw',
      operationId: randomUUID(),
      parentSessionId: sessionId,
    }).sideChat.id
    db.drizzle
      .run(sql`INSERT INTO session_worktrees(id,project_id,canonical_path,branch_name,base_ref,status,created_at,updated_at)
      VALUES(${worktreeId},${projectId},${alias},'topic','main','active',${now},${now})`)
    const operations = new WorktreeOperations({
      sessions: db.sessionRepository,
      worktrees: db.sessionWorktreeRepository,
      projects: db.projectCatalogRepository,
    })
    const changes = vi.fn<(root: string) => void>()
    operations.onMutationChanged = changes
    const end = operations.beginLifecycle(sessionId, worktreeId)
    expect(operations.hasActiveOperationOverlappingRoot(main)).toBe(true)
    expect(operations.hasActiveOperationOverlappingRoot(join(checkout, 'packages'))).toBe(true)
    db.drizzle.run(sql`UPDATE sessions SET worktree_id=${worktreeId} WHERE id=${sessionId}`)
    expect(operations.hasActiveOperationOverlappingRoot(main)).toBe(true)
    end()
    expect(operations.hasActiveOperationOverlappingRoot(alias)).toBe(false)
    expect(changes.mock.calls.map(([path]) => path)).toEqual([main, checkout, main, checkout])
    const external = operations.beginExternalOperation({
      rootSessionId: sessionId,
      projectId,
      worktreeId,
      affectedRoots: [alias],
    })
    expect(changes).toHaveBeenLastCalledWith(checkout)
    external.release()
    const acquire = (cwd: string, ownerSessionId = randomUUID()) =>
      repo.writes.acquire(
        { ...workspaceIdentity(cwd), sessionId: ownerSessionId, recording: true },
        overlaps,
        5,
        () => false,
      )
    repo.writes.recover(workspaceIdentity, new Set(), overlaps)
    const mainTicket = acquire(main)
    if (mainTicket.kind !== 'acquired') throw Error('Missing main ticket')
    expect(repo.read(sideId).writerActiveReadOnly).toBe(false)
    expect(repo.read(sideId).workspaceMutationBlocked).toBe(false)
    const ticket = acquire(join(checkout, 'packages'))
    if (ticket.kind !== 'acquired') throw Error('Missing worktree ticket')
    // Cross-session lease blocks physical checkout mutation, NOT another session's writer access.
    expect(repo.read(sessionId).writerActiveReadOnly).toBe(false)
    expect(repo.read(sideId).writerActiveReadOnly).toBe(false)
    expect(repo.read(sessionId).workspaceMutationBlocked).toBe(true)
    expect(repo.read(sideId).workspaceMutationBlocked).toBe(true)
    // Same-session lease blocks that session's own writer access while leaving unrelated sessions writable.
    const ownTicket = acquire(checkout, sessionId)
    if (ownTicket.kind !== 'acquired') throw Error('Missing own session ticket')
    expect(repo.read(sessionId).writerActiveReadOnly).toBe(true)
    expect(repo.read(sideId).writerActiveReadOnly).toBe(false)
    repo.writes.abandonPreparation(ownTicket.token)
    repo.writes.abandonPreparation(ticket.token)
    expect(repo.read(sideId).writerActiveReadOnly).toBe(false)
    expect(repo.read(sideId).workspaceMutationBlocked).toBe(false)
    repo.writes.abandonPreparation(mainTicket.token)
    // SQLite's ASCII lower() is only a candidate filter on case-sensitive hosts.
    if (process.platform === 'win32') return
    const distinct = repo.writes.acquire(
      {
        canonicalRoot: checkout.toUpperCase(),
        checkoutId: 'different',
        gitCommonDir: null,
        sessionId: randomUUID(),
        recording: false,
      },
      overlaps,
      5,
      () => false,
    )
    if (distinct.kind !== 'acquired') throw Error('Missing distinct checkout')
    expect(repo.read(sessionId).writerActiveReadOnly).toBe(false)
    expect(repo.read(sessionId).workspaceMutationBlocked).toBe(false)
    repo.writes.abandonPreparation(distinct.token)
  })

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

  it('isolates a poisoned adapter dispose failure in evictIdleAdaptersForCwd and adapterFor slot eviction', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-evict-isolate-')))
    const wtDir = join(base, 'wt')
    const mainDir = join(base, 'main')
    await mkdir(wtDir, { recursive: true })
    await mkdir(mainDir, { recursive: true })

    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    cleanups.push(async () => {
      db.close()
      await rm(base, { recursive: true, force: true })
    })
    const projectId = randomUUID()
    const createdAt = new Date().toISOString()
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Main',
      directoryPath: mainDir,
      kind: 'git',
      createdAt,
    })
    const mkSession = (title: string): string => {
      const id = randomUUID()
      db.sessionRepository.create({ id, projectId, title, createdAt }, settings)
      return id
    }

    const sPoisonId = mkSession('Poisoned')
    const sHealthyWtId = mkSession('Healthy WT')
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
      defaultResolveSessionWorkspaceRoot,
    )
    core.gate = new ConversationAdmissionGate(core)
    core.interactions = {
      cancelTitleEnrichment: vi.fn<(sessionId: string) => void>(),
      cancelNativeTitleSync: vi.fn<(sessionId: string) => Promise<void>>(async () => undefined),
    } as unknown as ConversationRuntimeCore['interactions']
    core.delegations = {
      hasActiveSessionDelegation: () => false,
    } as unknown as ConversationRuntimeCore['delegations']

    const disposePoison = vi.fn<() => Promise<void>>(async () => {
      throw new Error('Windows process ownership could not be confirmed.')
    })
    const disposeHealthy = vi.fn<() => Promise<void>>(async () => undefined)
    core.adapters.set(`${sPoisonId}:codex`, {
      sessionId: sPoisonId,
      agentId: 'codex',
      executablePath: '/usr/bin/codex',
      cwd: wtDir,
      adapter: {
        executorId: 'poison',
        hasActiveBackgroundWork: () => false,
        dispose: disposePoison,
      } as unknown as AgentAdapter,
    })
    core.adapters.set(`${sHealthyWtId}:claude`, {
      sessionId: sHealthyWtId,
      agentId: 'claude',
      executablePath: '/usr/bin/claude',
      cwd: wtDir,
      adapter: {
        executorId: 'healthy-wt',
        hasActiveBackgroundWork: () => false,
        dispose: disposeHealthy,
      } as unknown as AgentAdapter,
    })

    // 1. evictIdleAdaptersForCwd must still evict the healthy sibling and report drained: false (not throw).
    const cwdEviction = await core.evictIdleAdaptersForCwd(wtDir)
    expect(cwdEviction).toEqual({ evictedAdapters: 1, drained: false })
    expect(disposePoison).toHaveBeenCalledTimes(1)
    expect(disposeHealthy).toHaveBeenCalledTimes(1)
    expect(core.adapters.has(`${sHealthyWtId}:claude`)).toBe(false)
    expect(core.adapters.has(`${sPoisonId}:codex`)).toBe(true)

    expect(core.adapters.get(`${sPoisonId}:codex`)?.disposalState?.status).toBe('unconfirmed')
    await expect(
      core.adapterFor(sPoisonId, 'codex', '/usr/bin/codex', undefined, wtDir),
    ).rejects.toThrow(/Adapter is still closing/u)
    expect(disposePoison).toHaveBeenCalledTimes(1)

    // 2. Fill remaining adapter slots (total = 12) with healthy idle adapters; adapterFor for a 13th session
    //    must skip the poisoned adapter and evict a healthy idle slot cleanly instead of throwing.
    for (let i = 0; i < 11; i += 1) {
      const sid = mkSession(`Filler-${i}`)
      core.adapters.set(`${sid}:claude`, {
        sessionId: sid,
        agentId: 'claude',
        executablePath: '/usr/bin/claude',
        cwd: mainDir,
        adapter: {
          executorId: `filler-${i}`,
          hasActiveBackgroundWork: () => false,
          dispose: async () => undefined,
        } as unknown as AgentAdapter,
      })
    }
    expect(core.adapters.size).toBe(12)
    const freshSessionId = mkSession('Fresh')
    const acquired = await core.adapterFor(
      freshSessionId,
      'codex',
      '/usr/bin/codex',
      undefined,
      mainDir,
    )
    expect(acquired.id).toBe('codex')
    expect(core.adapters.size).toBe(12)
    expect(core.adapters.has(`${freshSessionId}:codex`)).toBe(true)
    expect(core.adapters.has(`${sPoisonId}:codex`)).toBe(true)
  })

  it('F3: blocks AGY full-access pool acquisition and leaves zero pool residue when parent downgrades before acquire completes', async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'pact-f3-pool-race-')))
    const processFactory = vi.fn<() => ChildProcessWithoutNullStreams>(() => fakeAcpChild())
    const pool = new AgyAcpConnectionPool({
      executablePath: '/usr/bin/agy',
      processFactory,
    })
    cleanups.push(async () => {
      await pool.dispose()
      await rm(dir, { recursive: true, force: true })
    })

    // 1. Fresh acquisition: parent downgrades before pool.acquire checks assertFullAccessAllowed -> never spawns or adds entry
    let parentFullAccess = false
    await expect(
      pool.acquire({
        runId: 'side-run-1',
        cwd: dir,
        permissionScope: 'full',
        permissionMode: 'full',
        readOnly: false,
        sessionId: 'side-chat-1',
        assertFullAccessAllowed: () => {
          if (!parentFullAccess)
            throw new NativeInputWithheldError('Side chat permission changed before dispatch.')
        },
      }),
    ).rejects.toBeInstanceOf(NativeInputWithheldError)
    expect(processFactory).not.toHaveBeenCalled()
    expect(pool.poolSnapshot()).toEqual([])

    // 2. Existing full-access entry drained by parent downgrade: late side-chat acquire must NOT resurrect drainingFullAccess or fullAccessSessions
    parentFullAccess = true
    const parentLease = await pool.acquire({
      runId: 'parent-run-1',
      cwd: dir,
      permissionScope: 'full',
      permissionMode: 'full',
      readOnly: false,
      sessionId: 'parent-session-1',
    })
    expect(processFactory).toHaveBeenCalledTimes(1)

    // Parent downgrades while holding an active lease -> entry enters drainingFullAccess with 0 fullAccessSessions
    parentFullAccess = false
    await pool.retireFullAccess({ sessionId: 'parent-session-1', canonicalCwd: dir })

    // Side chat attempts to acquire the draining full entry after downgrade -> withheld, no session resurrection
    await expect(
      pool.acquire({
        runId: 'side-run-2',
        cwd: dir,
        permissionScope: 'full',
        permissionMode: 'full',
        readOnly: false,
        sessionId: 'side-chat-2',
        assertFullAccessAllowed: () => {
          if (!parentFullAccess)
            throw new NativeInputWithheldError('Side chat permission changed before dispatch.')
        },
      }),
    ).rejects.toBeInstanceOf(NativeInputWithheldError)
    expect(pool.poolSnapshot()[0]?.fullAccessSessions).toBe(0)

    // Once parent lease releases, the draining full-access process closes cleanly with zero residue
    parentLease.release()
    await vi.waitFor(() => {
      expect(pool.poolSnapshot()).toEqual([])
    })
  })
})
