import { sql } from 'drizzle-orm'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  defaultBuiltInAdvisorRole,
  type AgentRun,
  type DefaultSessionSettings,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'
import { agentEventJournal, roleDelegations, workspaceChangeSets } from '@pact/persistence/schema'

import { ProjectFileReader } from '../project-file/project-file-reader'
import { RuntimePreparation as RuntimePreparationOwner } from '../runtime-preparation/runtime-preparation'
import { overlaps, workspaceIdentity } from '../session-workspace/workspace-identity'
import { SessionWorktreeManager } from '../session-worktree/session-worktree-manager'
import { runDirectoryWorker } from '../workspace-changes/directory-worker.test-support'
import { GitLockPool } from '../workspace-changes/git-lock-pool'
import { WorkspaceChanges } from '../workspace-changes/workspace-changes'
import { Conversation } from './conversation'
import {
  FreshnessDeferralError,
  FreshnessEvidenceCoordinator,
} from './coordinators/freshness-evidence-coordinator'
import { WorkspaceWriteLeaseCoordinator } from './coordinators/workspace-write-lease-coordinator'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const baseSettings: DefaultSessionSettings = {
  lead: { agentId: 'codex', model: null, effort: null },
  roles: [defaultBuiltInAdvisorRole('claude')],
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!
    // oxlint-disable-next-line no-await-in-loop -- Ordered cleanup of DBs before temp directory deletion.
    await fn()
  }
})

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' })
}

async function createGitProjectFixture() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pact-concurrent-writes-')))
  const repoDir = join(dir, 'repo')
  const storageRoot = join(dir, 'storage')
  await mkdir(repoDir, { recursive: true })
  await mkdir(storageRoot, { recursive: true })
  git(repoDir, ['init', '-b', 'main'])
  git(repoDir, ['config', 'user.name', 'Pact Test'])
  git(repoDir, ['config', 'user.email', 'test@pact.local'])
  await writeFile(join(repoDir, 'base.txt'), 'line 1\nline 2\nline 3\n', 'utf8')
  await writeFile(join(repoDir, 'shared.txt'), 'shared initial\n', 'utf8')
  git(repoDir, ['add', '.'])
  git(repoDir, ['commit', '-m', 'Initial commit'])

  const db = await PactDatabase.open({
    filePath: join(dir, 'pact.sqlite'),
    migrationsFolder,
  })
  const projectId = randomUUID()
  const now = new Date().toISOString()
  db.projectCatalogRepository.add({
    id: projectId,
    directoryPath: repoDir,
    name: 'Concurrent Repo',
    kind: 'git',
    createdAt: now,
  })
  const createSession = (title: string) => {
    const id = randomUUID()
    db.sessionRepository.create({ id, projectId, title, createdAt: now }, baseSettings)
    return id
  }
  const beginWriteRun = (sessionId: string, prompt: string): AgentRun =>
    db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: prompt,
      expectedCommentsRevision: db.conversationRepository.read(sessionId).commentsRevision,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
      turnWriteAccess: 'write',
    }).run

  const changes = new WorkspaceChanges(
    db.workspaceChangesRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    storageRoot,
    join(dir, 'pact.sqlite'),
    undefined,
    new GitLockPool((message) => new Error(message)),
  )
  await changes.initialize()

  cleanups.push(async () => {
    await changes.dispose()
    db.close()
    await rm(dir, { recursive: true, force: true })
  })

  const settleRun = (runId: string) => {
    db.drizzle.run(
      sql`UPDATE agent_runs SET status='completed', dispatch_phase='ended', native_outcome='completed', native_effects_state='settled' WHERE id=${runId}`,
    )
  }

  return {
    dir,
    repoDir,
    storageRoot,
    db,
    projectId,
    createSession,
    beginWriteRun,
    settleRun,
    changes,
  }
}

describe('Concurrent cross-session writes on shared checkout (R01-R16)', () => {
  it('R01-R08: allows concurrent same-checkout writes, preserves separate git commit, permanently disables overlapped Undo, and restores safe historical Undo cleanly', async () => {
    const f = await createGitProjectFixture()
    const sessionA = f.createSession('Feature A')
    const sessionB = f.createSession('Feature B')
    const store = f.db.conversationRepository.writes
    const identity = workspaceIdentity(f.repoDir)

    // 1. Safe non-overlapping historical turn in Session A modifies base.txt line 1.
    const safeRunA = f.beginWriteRun(sessionA, 'Edit base line 1')
    const safeClaim = store.acquire(
      { ...identity, sessionId: sessionA, recording: true },
      overlaps,
      5,
      () => false,
    )
    expect(safeClaim.kind).toBe('acquired')
    if (safeClaim.kind !== 'acquired') throw Error('Expected safe lease')
    store.bind(safeClaim.token, sessionA, safeRunA.id, true)
    expect(await f.changes.start(safeRunA, new AbortController().signal)).toBeUndefined()
    await writeFile(join(f.repoDir, 'base.txt'), 'line 1 from A\nline 2\nline 3\n', 'utf8')
    const safeSummary = await f.changes.finish(safeRunA.id)
    expect(safeSummary).toMatchObject({
      state: 'ready',
      fileCount: 1,
      undoableFileCount: 1,
      undoUnavailableReason: null,
      undoUnavailableCode: null,
    })
    f.settleRun(safeRunA.id)
    expect(store.recordingSettled(safeRunA.id)).toBe(true)
    expect(store.release(safeRunA.id)).toBe(true)

    // 2. Concurrent overlapping turns: Session A writes feature-a.ts AND Session B writes feature-b.ts + base.txt line 3.
    const runA = f.beginWriteRun(sessionA, 'Build feature A')
    const runB = f.beginWriteRun(sessionB, 'Build feature B')
    const claimA = store.acquire(
      { ...identity, sessionId: sessionA, recording: true },
      overlaps,
      5,
      () => false,
    )
    const claimB = store.acquire(
      { ...identity, sessionId: sessionB, recording: true },
      overlaps,
      5,
      () => false,
    )
    expect(claimA.kind).toBe('acquired')
    expect(claimB.kind).toBe('acquired')
    if (claimA.kind !== 'acquired' || claimB.kind !== 'acquired')
      throw Error('Expected concurrent leases')
    store.bind(claimA.token, sessionA, runA.id, true)
    store.bind(claimB.token, sessionB, runB.id, true)
    expect(store.owners(f.repoDir, identity.checkoutId)).toHaveLength(2)

    expect(await f.changes.start(runA, new AbortController().signal)).toBeUndefined()
    expect(await f.changes.start(runB, new AbortController().signal)).toBeUndefined()

    // While B is actively editing, historical safe Undo on A is blocked by backend WORKSPACE_BUSY!
    await expect(f.changes.undo(safeRunA.id)).rejects.toMatchObject({ code: 'WORKSPACE_BUSY' })

    await writeFile(join(f.repoDir, 'feature-a.ts'), 'export const a = 1\n', 'utf8')
    await writeFile(join(f.repoDir, 'feature-b.ts'), 'export const b = 2\n', 'utf8')
    await writeFile(join(f.repoDir, 'base.txt'), 'line 1 from A\nline 2\nline 3 from B\n', 'utf8')

    // Finish A early while B is still running (R05) -> BOTH must retain overlap protection!
    const summaryA = await f.changes.finish(runA.id)
    const summaryB = await f.changes.finish(runB.id)
    for (const summary of [summaryA, summaryB]) {
      expect(summary).toMatchObject({
        state: 'mixed',
        undoableFileCount: 0,
        undoUnavailableCode: 'concurrent_write_overlap',
        effectsUncertain: true,
      })
      expect(summary?.undoUnavailableReason).toContain('Another Session or Run overlapped')
    }

    // Both per-round and per-file Undo on overlapped turns are permanently rejected (R03, R04).
    await expect(f.changes.undo(runA.id)).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(f.changes.undo(runA.id, undefined, 'feature-b.ts')).rejects.toMatchObject({
      code: 'CONFLICT',
    })
    await expect(f.changes.undo(runB.id)).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await readFile(join(f.repoDir, 'feature-b.ts'), 'utf8')).toBe('export const b = 2\n')

    // R02: Committing only feature-a.ts leaves feature-b.ts intact in the working tree.
    git(f.repoDir, ['add', 'feature-a.ts'])
    git(f.repoDir, ['commit', '-m', 'Add feature A'])
    expect(await readFile(join(f.repoDir, 'feature-b.ts'), 'utf8')).toBe('export const b = 2\n')

    // R08: After both finish, safe historical turn A restores via 3-way Undo preserving B's non-conflicting line 3!
    const undoneSafe = await f.changes.undo(safeRunA.id)
    expect(undoneSafe.state).toBe('undone')
    expect(await readFile(join(f.repoDir, 'base.txt'), 'utf8')).toBe(
      'line 1\nline 2\nline 3 from B\n',
    )

    // R03 persistence check: overlapped summary stays Undo-disabled even on fresh DB summary read!
    expect(f.db.workspaceChangesRepository.summary(runA.id)).toMatchObject({
      undoableFileCount: 0,
      undoUnavailableCode: 'concurrent_write_overlap',
      effectsUncertain: true,
    })
  })

  it('R06 & sibling/worktree boundaries: zero-file overlapped turn emits no workspace.unchanged; sibling subdirs overlap while linked worktrees stay independent', async () => {
    const f = await createGitProjectFixture()
    const subA = join(f.repoDir, 'packages', 'a')
    const subB = join(f.repoDir, 'packages', 'b')
    const linkedWt = join(f.dir, 'linked-wt')
    await mkdir(subA, { recursive: true })
    await mkdir(subB, { recursive: true })
    await writeFile(join(subA, 'a.txt'), 'init-a\n', 'utf8')
    await writeFile(join(subB, 'b.txt'), 'init-b\n', 'utf8')
    git(f.repoDir, ['add', '.'])
    git(f.repoDir, ['commit', '-m', 'Add sibling packages'])
    git(f.repoDir, ['worktree', 'add', '-b', 'wt-branch', linkedWt])

    const now = new Date().toISOString()
    const projSubA = randomUUID()
    const projSubB = randomUUID()
    const projWt = randomUUID()
    for (const [id, dirPath, name] of [
      [projSubA, subA, 'Sub A'],
      [projSubB, subB, 'Sub B'],
      [projWt, linkedWt, 'Linked WT'],
    ] as const) {
      f.db.projectCatalogRepository.add({
        id,
        directoryPath: dirPath,
        name,
        kind: 'git',
        createdAt: now,
      })
    }
    const makeSession = (pid: string, title: string) => {
      const sid = randomUUID()
      f.db.sessionRepository.create(
        { id: sid, projectId: pid, title, createdAt: now },
        baseSettings,
      )
      return sid
    }
    const sSubA = makeSession(projSubA, 'Sub A Session')
    const sSubB = makeSession(projSubB, 'Sub B Session')
    const sWt = makeSession(projWt, 'Worktree Session')

    // Sibling subdirs in the same Git repo overlap conservatively; linked worktree stays clean!
    const rA = f.beginWriteRun(sSubA, 'Edit sub A')
    const rB = f.beginWriteRun(sSubB, 'No-op overlapped sub B')
    const rWt = f.beginWriteRun(sWt, 'Edit worktree')
    expect(await f.changes.start(rA, new AbortController().signal)).toBeUndefined()
    expect(await f.changes.start(rB, new AbortController().signal)).toBeUndefined()
    expect(await f.changes.start(rWt, new AbortController().signal)).toBeUndefined()

    await writeFile(join(subA, 'a.txt'), 'changed-a\n', 'utf8')
    await writeFile(join(linkedWt, 'wt.txt'), 'from-wt\n', 'utf8')

    const sumA = await f.changes.finish(rA.id)
    const sumB = await f.changes.finish(rB.id)
    const sumWt = await f.changes.finish(rWt.id)

    expect(sumA).toMatchObject({
      undoableFileCount: 0,
      undoUnavailableCode: 'concurrent_write_overlap',
      effectsUncertain: true,
    })
    // R06: Zero-file overlapped turn preserves effectsUncertain + concurrent_write_overlap without workspace.unchanged.
    expect(sumB).toMatchObject({
      state: 'mixed',
      fileCount: 0,
      undoableFileCount: 0,
      undoUnavailableCode: 'concurrent_write_overlap',
      effectsUncertain: true,
    })
    const unchangedEvents = f.db.drizzle
      .select()
      .from(agentEventJournal)
      .all()
      .filter((e) => e.runId === rB.id && e.eventType === 'workspace.unchanged')
    expect(unchangedEvents).toHaveLength(0)

    // Linked worktree stayed 100% independent and undoable!
    expect(sumWt).toMatchObject({
      state: 'ready',
      fileCount: 1,
      undoableFileCount: 1,
      undoUnavailableReason: null,
      undoUnavailableCode: null,
    })
  })

  it('R13 & R14: FreshnessDeferralError defers synthesis without failRun, narrows retry to read_only, and isolates previousPartial per Session', async () => {
    const f = await createGitProjectFixture()
    const sessionA = f.createSession('Session A')
    const sessionB = f.createSession('Session B')
    const identity = workspaceIdentity(f.repoDir)
    const store = f.db.conversationRepository.writes

    // R14: Cancelled partial paths in Session A never leak to Session B and aren't swallowed by Session B's settlement.
    const runCancelA = f.beginWriteRun(sessionA, 'Cancelled partial A')
    expect(await f.changes.start(runCancelA, new AbortController().signal)).toBeUndefined()
    await writeFile(join(f.repoDir, 'partial-a.ts'), 'export const p = 1\n', 'utf8')
    await f.changes.finish(runCancelA.id)
    f.settleRun(runCancelA.id)
    store.partial(runCancelA.id, {
      token: 't1',
      sessionId: sessionA,
      checkoutId: identity.checkoutId,
      canonicalRoot: identity.canonicalRoot,
      gitCommonDir: identity.gitCommonDir,
      runId: runCancelA.id,
      effectRunId: null,
      priorRunId: null,
      recording: true,
      createdAt: new Date().toISOString(),
    })
    expect(store.previousPartial(sessionA, identity.checkoutId)?.paths).toContain('partial-a.ts')
    expect(store.previousPartial(sessionB, identity.checkoutId)).toBeUndefined()

    // Session B settles a normal edit -> must NOT clear Session A's partial hint!
    const runCleanB = f.beginWriteRun(sessionB, 'Clean B edit')
    expect(await f.changes.start(runCleanB, new AbortController().signal)).toBeUndefined()
    await writeFile(join(f.repoDir, 'clean-b.ts'), 'export const b = 1\n', 'utf8')
    await f.changes.finish(runCleanB.id)
    f.settleRun(runCleanB.id)
    expect(store.previousPartial(sessionA, identity.checkoutId)?.paths).toContain('partial-a.ts')

    // Overlapped (effects_uncertain=1) partial write must never expose unattributed partial paths!
    f.db.drizzle.run(
      sql`UPDATE workspace_change_sets SET effects_uncertain=1 WHERE run_id=${runCancelA.id}`,
    )
    expect(store.previousPartial(sessionA, identity.checkoutId)).toBeUndefined()

    // R13 (Opus Finding 2): assertDispatch returns synchronous fence that throws FreshnessDeferralError
    // for delegation_synthesis when Session B grabs a write lease before native entry.
    let externalWriterActive = false
    const reviewRun = f.beginWriteRun(sessionA, 'Review')
    f.settleRun(reviewRun.id)
    const synthRun = f.beginWriteRun(sessionA, 'Synthesis')
    f.db.drizzle.run(
      sql`UPDATE agent_runs SET run_purpose='delegation_synthesis' WHERE id=${synthRun.id}`,
    )
    const fakeCore: any = {
      disposed: false,
      conversations: f.db.conversationRepository,
      sessions: f.db.sessionRepository,
      projects: f.db.projectCatalogRepository,
      resolveSessionWorkspaceRoot: () => ({ effectiveCwd: f.repoDir }),
      writes: {
        checkoutWriterActive: () => externalWriterActive,
        location: () => ({ cwd: f.repoDir, git: true }),
        releaseUnstarted: () => undefined,
      },
      workspaceChanges: f.changes,
    }
    const freshness = new FreshnessEvidenceCoordinator(fakeCore)
    const ac = new AbortController()
    // Seed a verified review completion matching the current checkout.
    const { captureReadOnlyGitSnapshot } = await import('./coordinators/read-only-dirty-check.js')
    const snap = await captureReadOnlyGitSnapshot(f.repoDir, ac.signal)
    await freshness.begin(
      reviewRun,
      f.repoDir,
      { cwd: f.repoDir, canonicalCwd: f.repoDir, baseline: snap, concurrentWriteOverlapped: false },
      true,
      ac.signal,
    )
    await freshness.complete(reviewRun, {
      cwd: f.repoDir,
      canonicalCwd: f.repoDir,
      baseline: snap,
      concurrentWriteOverlapped: false,
    })
    expect(store.evidence(reviewRun.id)?.verified).toBe(true)

    const synthObj = f.db.conversationRepository.findRun(synthRun.id)!
    const prompt: any = {
      collaborationAuthorization: { stage: 'implement', repairReviewRunId: reviewRun.id },
    }
    const fence = await freshness.assertDispatch(synthObj, f.repoDir, prompt, ac.signal)
    expect(fence).toBeTypeOf('function')
    // Now Session B acquires a write lease during async skill prep before native entry!
    externalWriterActive = true
    expect(() => fence!()).toThrow(FreshnessDeferralError)
    // Evidence is immediately marked unverified so retry narrows cleanly.
    expect(store.evidence(reviewRun.id)?.verified).toBe(false)
    f.settleRun(synthRun.id)

    // Already-read_only synthesis must NOT throw FreshnessDeferralError on a late writer (Fix C):
    // it invalidates stale review evidence while letting the read-only delivery finish cleanly.
    externalWriterActive = false
    const reviewRun2 = f.beginWriteRun(sessionA, 'Review 2')
    f.settleRun(reviewRun2.id)
    await freshness.begin(
      reviewRun2,
      f.repoDir,
      { cwd: f.repoDir, canonicalCwd: f.repoDir, baseline: snap, concurrentWriteOverlapped: false },
      true,
      ac.signal,
    )
    await freshness.complete(reviewRun2, {
      cwd: f.repoDir,
      canonicalCwd: f.repoDir,
      baseline: snap,
      concurrentWriteOverlapped: false,
    })
    expect(store.evidence(reviewRun2.id)?.verified).toBe(true)
    const roSynth = { ...synthObj, turnWriteAccess: 'read_only' as const }
    const roPrompt: any = {
      collaborationAuthorization: { stage: 'implement', repairReviewRunId: reviewRun2.id },
    }
    const roFence = await freshness.assertDispatch(roSynth, f.repoDir, roPrompt, ac.signal)
    expect(roFence).toBeTypeOf('function')
    externalWriterActive = true
    expect(() => roFence!()).not.toThrow()
    expect(store.evidence(reviewRun2.id)?.verified).toBe(false)
    void roleDelegations
    void workspaceChangeSets
  })

  it('R12 (Opus Finding 1) & hostBusy split: finishingRuns does not block sibling session writes; Worktree Promote checks writer-only root busy', async () => {
    const f = await createGitProjectFixture()
    const sessionA = f.createSession('Session A')
    const sessionB = f.createSession('Session B')
    const identity = workspaceIdentity(f.repoDir)

    const finishingMap: Map<string, unknown> = Reflect.get(f.changes, 'finishingRuns')
    const activeWriteOps: Set<unknown> = Reflect.get(f.changes, 'activeWriteOps')

    // Normal finishingRuns in Session A must NOT make mutationActive() true (would wrongly downgrade Session B).
    finishingMap.set('fake-finishing', {
      sessionId: sessionA,
      projectId: f.projectId,
      canonicalRoot: f.repoDir,
      checkoutId: identity.checkoutId,
      attempt: Promise.resolve(undefined),
    })
    expect(f.changes.mutationActive(f.repoDir, identity.checkoutId)).toBe(false)
    expect(f.changes.hasActiveOrFinishingRun(f.repoDir, identity.checkoutId)).toBe(true)
    finishingMap.clear()

    // Host destructive op (Undo/Restore activeWriteOps) MUST make mutationActive() true.
    const fakeOp = { canonicalRoot: f.repoDir, checkoutId: identity.checkoutId, phase: 'applying' }
    activeWriteOps.add(fakeOp)
    expect(f.changes.mutationActive(f.repoDir, identity.checkoutId)).toBe(true)
    activeWriteOps.delete(fakeOp)

    // Worktree Promote uses the real index.ts writer-only composition:
    // active read-only runs in Session B must NOT block, while an active write lease DOES block!
    const conversation = new Conversation(
      f.db.conversationRepository,
      f.db.sessionRepository,
      f.db.projectCatalogRepository,
      new RuntimePreparationOwner(f.db.runtimePreparationRepository),
      new ProjectFileReader(
        f.db.sessionRepository,
        f.db.projectCatalogRepository,
        runDirectoryWorker,
      ),
      f.changes,
    )
    cleanups.push(async () => {
      await conversation.dispose()
    })
    const wtManager = new SessionWorktreeManager({
      workspaceChanges: f.changes,
      projects: f.db.projectCatalogRepository,
      sessions: f.db.sessionRepository,
      worktrees: f.db.sessionWorktreeRepository,
      storageRoot: f.storageRoot,
      worktreesRootCandidates: [join(f.storageRoot, 'worktrees')],
      lockPool: new GitLockPool((message) => new Error(message)),
      hasActiveWriteWorkInRoot: (projectId, canonicalRoot) =>
        conversation.hasActiveWriteLeaseInRoot(canonicalRoot) ||
        f.changes.hasActiveOrUnsettledWorkInRoot(projectId, canonicalRoot),
    })
    // A read-only run in Session B does NOT hold a write lease or workspace recording.
    const readOnlyRunB = f.db.conversationRepository.beginRun({
      sessionId: sessionB,
      clientMessageId: randomUUID(),
      content: 'Read-only inspection',
      expectedCommentsRevision: f.db.conversationRepository.read(sessionB).commentsRevision,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
      turnWriteAccess: 'read_only',
    }).run
    expect(wtManager.hasActiveSwitchWrites(sessionA)).toBe(false)
    f.settleRun(readOnlyRunB.id)

    // An active write lease in Session B MUST block Promote on the shared checkout.
    const claimB = f.db.conversationRepository.writes.acquire(
      { ...identity, sessionId: sessionB, recording: true },
      overlaps,
      5,
      () => false,
    )
    expect(claimB.kind).toBe('acquired')
    if (claimB.kind !== 'acquired') throw Error('Expected write lease for B')
    expect(wtManager.hasActiveSwitchWrites(sessionA)).toBe(true)
    expect(f.db.conversationRepository.writes.abandonPreparation(claimB.token)).toBe(true)
    expect(wtManager.hasActiveSwitchWrites(sessionA)).toBe(false)

    // Non-Git FreshnessEvidenceCoordinator: writer active at T0 still saves baseline for T2 report
    // verification while failing formal review verification (and eviction/restart fails closed too).
    const nonGitDir = join(f.dir, 'non-git-dir')
    await mkdir(nonGitDir, { recursive: true })
    await writeFile(join(nonGitDir, 'notes.txt'), 'initial\n', 'utf8')
    const nonGitProjId = randomUUID()
    const nonGitSessionId = randomUUID()
    const now = new Date().toISOString()
    f.db.projectCatalogRepository.add({
      id: nonGitProjId,
      directoryPath: nonGitDir,
      name: 'Non-Git Dir',
      kind: 'directory',
      createdAt: now,
    })
    f.db.sessionRepository.create(
      { id: nonGitSessionId, projectId: nonGitProjId, title: 'Non-Git Session', createdAt: now },
      baseSettings,
    )
    let ngWriterActive = true
    const ngCore: any = {
      disposed: false,
      conversations: f.db.conversationRepository,
      sessions: f.db.sessionRepository,
      projects: f.db.projectCatalogRepository,
      resolveSessionWorkspaceRoot: () => ({ effectiveCwd: nonGitDir }),
      writes: {
        checkoutWriterActive: () => ngWriterActive,
        location: () => ({ cwd: nonGitDir, git: false }),
      },
    }
    const ngFreshness = new FreshnessEvidenceCoordinator(ngCore)
    const ac = new AbortController()
    // Positive control: writer-free non-Git formal review verifies cleanly.
    ngWriterActive = false
    const ngCleanRun = f.beginWriteRun(nonGitSessionId, 'Clean formal non-git review')
    await ngFreshness.begin(ngCleanRun, nonGitDir, undefined, true, ac.signal)
    await ngFreshness.complete(ngCleanRun, undefined)
    expect(f.db.conversationRepository.writes.evidence(ngCleanRun.id)?.verified).toBe(true)
    f.settleRun(ngCleanRun.id)

    // Mid-run mutation hook (Fix D): writer enters & exits during non-Git formal review -> verified=false!
    const ngMidMutRun = f.beginWriteRun(nonGitSessionId, 'Mid-mutated non-git review')
    await ngFreshness.begin(ngMidMutRun, nonGitDir, undefined, true, ac.signal)
    ngFreshness.markMutation(nonGitDir)
    await ngFreshness.complete(ngMidMutRun, undefined)
    expect(f.db.conversationRepository.writes.evidence(ngMidMutRun.id)?.verified).toBe(false)
    f.settleRun(ngMidMutRun.id)

    // Writer active at T0: baseline is preserved for T2 report checks while formal review stays unverified.
    const ngRun = f.beginWriteRun(nonGitSessionId, 'Formal non-git review')
    ngWriterActive = true
    await ngFreshness.begin(ngRun, nonGitDir, undefined, true, ac.signal)
    expect(f.db.conversationRepository.writes.evidence(ngRun.id)?.baseline).toContain('dir:')
    ngWriterActive = false
    await ngFreshness.complete(ngRun, undefined)
    expect(f.db.conversationRepository.writes.evidence(ngRun.id)?.verified).toBe(false)
    f.settleRun(ngRun.id)

    // WorktreePromotionRepository.deferPromoting CAS transitions promoting -> pending_cutover cleanly.
    const promoTrigger = f.beginWriteRun(sessionA, 'Trigger promote')
    const createdOp = f.db.worktreePromotionRepository.schedulePending({
      sessionId: sessionA,
      triggerRunId: promoTrigger.id,
      nativeCallId: 'promote-defer-cas',
      branchSlug: 'defer-test',
      baseRef: 'main',
      requestedDirtyMode: 'copy',
      dirtyMode: 'copy',
      expectedMainHeadOid: null,
      inspectionFingerprint: null,
      summary: 'Defer promotion CAS check',
      expectedWorkspaceGeneration: 0,
    })
    expect(f.db.worktreePromotionRepository.tryStartPromoting(createdOp.id)).toBe(true)
    expect(f.db.worktreePromotionRepository.deferPromoting(createdOp.id)).toBe(true)
    expect(f.db.worktreePromotionRepository.findActiveForSession(sessionA)?.status).toBe(
      'pending_cutover',
    )
    expect(f.db.conversationRepository.writes.hasWaitingWriter()).toBe(true)
    void WorkspaceWriteLeaseCoordinator
  })

  it('R16 Performance & 5-slot cap: measures 1 vs 2 vs 5 concurrent writers on same Git fixture and rejects 6th recording slot', async () => {
    const f = await createGitProjectFixture()
    const identity = workspaceIdentity(f.repoDir)
    const store = f.db.conversationRepository.writes

    const measureBatch = async (count: number) => {
      const t0 = performance.now()
      const sessions = Array.from({ length: count }, (_, i) =>
        f.createSession(`Perf ${count}-${i}`),
      )
      const runs = sessions.map((sid, i) => f.beginWriteRun(sid, `Perf edit ${i}`))
      const tokens: string[] = []
      for (let i = 0; i < count; i++) {
        const claim = store.acquire(
          { ...identity, sessionId: sessions[i]!, recording: true },
          overlaps,
          5,
          () => false,
        )
        expect(claim.kind).toBe('acquired')
        if (claim.kind !== 'acquired') throw Error('Expected recording slot')
        store.bind(claim.token, sessions[i]!, runs[i]!.id, true)
        tokens.push(claim.token)
      }
      const sixthKind =
        count === 5
          ? store.acquire(
              { ...identity, sessionId: f.createSession('Perf 6th'), recording: true },
              overlaps,
              5,
              () => false,
            ).kind
          : 'skipped'
      expect(sixthKind).toBe(count === 5 ? 'recording_capacity' : 'skipped')
      await Promise.all(runs.map((r) => f.changes.start(r, new AbortController().signal)))
      await Promise.all(
        runs.map((r, i) =>
          writeFile(join(f.repoDir, `perf-${count}-${i}.txt`), `val-${r.id}\n`, 'utf8'),
        ),
      )
      await Promise.all(runs.map((r) => f.changes.finish(r.id)))
      for (const r of runs) {
        f.settleRun(r.id)
        store.recordingSettled(r.id)
        store.release(r.id)
      }
      expect(tokens).toHaveLength(count)
      return performance.now() - t0
    }

    const ms1 = await measureBatch(1)
    const ms2 = await measureBatch(2)
    const ms5 = await measureBatch(5)
    expect(ms1).toBeGreaterThan(0)
    expect(ms2).toBeGreaterThan(0)
    expect(ms5).toBeGreaterThan(0)
    // Stay well within bounded 30s operation budget even at full 5-writer concurrency.
    expect(ms5).toBeLessThan(15_000)
  }, 30_000)
})
