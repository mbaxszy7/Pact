import { eq } from 'drizzle-orm'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { defaultBuiltInAdvisorRole, type DefaultSessionSettings } from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'
import { sessions } from '@pact/persistence/schema'

import { WorkspaceChanges } from './workspace-changes'

const gitCalls = vi.hoisted(() => ({
  listRefsCalls: 0,
  failListRefsOnce: undefined as Error | undefined,
}))

vi.mock('./git-checkpoint-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./git-checkpoint-store')>()
  return {
    ...actual,
    listCheckpointRefsForSession: async (
      ...args: Parameters<typeof actual.listCheckpointRefsForSession>
    ) => {
      gitCalls.listRefsCalls += 1
      const injected = gitCalls.failListRefsOnce
      if (injected) {
        gitCalls.failListRefsOnce = undefined
        throw injected
      }
      return actual.listCheckpointRefsForSession(...args)
    },
  }
})

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const settings: DefaultSessionSettings = {
  lead: { agentId: 'codex', model: null, effort: null },
  roles: [defaultBuiltInAdvisorRole('claude')],
}
const cleanups: Array<() => Promise<void>> = []

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'gc.autoDetach=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim()
}

async function createRepoHarness() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pact-deferred-orphan-')))
  const repoDir = join(root, 'repo')
  const storageRoot = join(root, 'storage')
  const dbPath = join(root, 'pact.sqlite')
  await mkdir(join(repoDir, 'src'), { recursive: true })
  await mkdir(storageRoot, { recursive: true })
  git(repoDir, ['init', '--quiet'])
  await writeFile(join(repoDir, 'src', 'app.ts'), 'export const v = 0\n')
  git(repoDir, ['add', '-A'])
  git(repoDir, ['commit', '-m', 'init', '--quiet'])

  const db = await PactDatabase.open({ filePath: dbPath, migrationsFolder })
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const now = new Date().toISOString()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Repo',
    directoryPath: repoDir,
    kind: 'git',
    createdAt: now,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'S1', createdAt: now },
    settings,
    null,
  )
  const changes = new WorkspaceChanges(
    db.workspaceChangesRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    storageRoot,
  )
  await changes.initialize()

  let lastRunId: string | undefined
  const beginAndStartRun = async () => {
    if (lastRunId) {
      db.conversationRepository.applyEvent(sessionId, lastRunId, {
        agentId: 'codex',
        type: 'turn.completed',
        turnId: lastRunId,
        outcome: 'completed',
      })
    }
    const sessionRow = db.drizzle
      .select({
        commentsRevision: sessions.commentsRevision,
        settingsRevision: sessions.settingsRevision,
      })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .get()
    const run = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Edit files',
      expectedCommentsRevision: sessionRow?.commentsRevision ?? 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: sessionRow?.settingsRevision ?? 1,
      model: null,
      effort: null,
    }).run
    lastRunId = run.id
    const issue = await changes.start(run, new AbortController().signal)
    return { run, issue }
  }

  cleanups.push(async () => {
    await changes.dispose()
    db.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  return { root, repoDir, db, changes, projectId, sessionId, beginAndStartRun }
}

afterEach(async () => {
  gitCalls.listRefsCalls = 0
  gitCalls.failListRefsOnce = undefined
  await Promise.all(cleanups.splice(0).map((fn) => fn()))
})

describe('WorkspaceChanges deferred orphan checkpoint prune (R09)', () => {
  it('skips orphan ref enumeration in start() when prunable === 0 and sweeps orphan refs on clean empty finish() (discardEmptyRecording)', async () => {
    const { repoDir, changes, sessionId, beginAndStartRun } = await createRepoHarness()

    // Plant an orphan checkpoint ref under this session's ref namespace (not tracked in SQLite).
    const headCommit = git(repoDir, ['rev-parse', 'HEAD'])
    const orphanRef = `refs/pact/checkpoints/${sessionId}/9999`
    git(repoDir, ['update-ref', orphanRef, headCommit])
    expect(git(repoDir, ['for-each-ref', `refs/pact/checkpoints/${sessionId}`])).toContain(
      orphanRef,
    )

    gitCalls.listRefsCalls = 0
    const { run: run1, issue: issue1 } = await beginAndStartRun()
    expect(issue1).toBeUndefined()
    // start() skipped listCheckpointRefsForSession because prunable.length === 0!
    expect(gitCalls.listRefsCalls).toBe(0)
    expect(git(repoDir, ['for-each-ref', `refs/pact/checkpoints/${sessionId}`])).toContain(
      orphanRef,
    )

    // Finish with ZERO workspace edits -> discardEmptyRecording() path still sweeps the deferred orphan ref!
    const finished = await changes.finish(run1.id)
    expect(finished).toBeUndefined()
    expect(gitCalls.listRefsCalls).toBe(1)
    expect(git(repoDir, ['for-each-ref', `refs/pact/checkpoints/${sessionId}`])).not.toContain(
      orphanRef,
    )

    // Next round with unchanged tree reuses baseline -> 0 extra listCheckpointRefsForSession calls!
    gitCalls.listRefsCalls = 0
    const { run: run2, issue: issue2 } = await beginAndStartRun()
    expect(issue2).toBeUndefined()
    expect(gitCalls.listRefsCalls).toBe(0)
    await changes.finish(run2.id)
    expect(gitCalls.listRefsCalls).toBe(0)
  })

  it('does not double-scan when finish() creates a post-checkpoint, and still prunes immediately in start() once prunable > 0', async () => {
    const { repoDir, changes, sessionId, beginAndStartRun } = await createRepoHarness()
    const headCommit = git(repoDir, ['rev-parse', 'HEAD'])

    // Round 1: new baseline (prunable === 0) -> 0 scans in start(); Agent edits a file -> 1 full prune in finish() (no double scan!).
    const orphanRef = `refs/pact/checkpoints/${sessionId}/8888`
    git(repoDir, ['update-ref', orphanRef, headCommit])
    gitCalls.listRefsCalls = 0
    const { run: run1, issue: issue1 } = await beginAndStartRun()
    expect(issue1).toBeUndefined()
    expect(gitCalls.listRefsCalls).toBe(0)
    await writeFile(join(repoDir, 'src', 'app.ts'), 'export const v = 1\n')
    const summary1 = await changes.finish(run1.id)
    expect(summary1?.fileCount).toBe(1)
    expect(gitCalls.listRefsCalls).toBe(1)
    expect(git(repoDir, ['for-each-ref', `refs/pact/checkpoints/${sessionId}`])).not.toContain(
      orphanRef,
    )

    // Session baseline + SESSION_CHECKPOINT_RETENTION (10) = 11 protected checkpoints.
    // Round 1 created 2 checkpoints (baseline + post). Rounds 2..10 reach 11 checkpoints (prunable === 0);
    // rounds 11..13 (actually round 12 & 13 once non-baseline checkpoints exceed 10) trigger immediate prune in start().
    const startScanCounts: number[] = []
    for (let i = 2; i <= 13; i += 1) {
      // User edits between turns so start() creates a new baseline each round.
      // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential turns build checkpoint history.
      await writeFile(join(repoDir, 'src', 'app.ts'), `export const v = ${i}\n`)
      gitCalls.listRefsCalls = 0
      // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential turns.
      const { run } = await beginAndStartRun()
      startScanCounts.push(gitCalls.listRefsCalls)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential turns.
      await changes.finish(run.id)
    }
    // Before exceeding retention (rounds 2..11), start() skips orphan ref scan; once exceeded (rounds 12..13), start() prunes immediately.
    expect(startScanCounts.slice(0, -2).every((count) => count === 0)).toBe(true)
    expect(startScanCounts.slice(-2)).toEqual([1, 1])
  }, 30_000)

  it('resolves finish() cleanly to undefined when post-discard deferred orphan prune rejects (never wedges write lease or queue)', async () => {
    const { repoDir, db, changes, sessionId, beginAndStartRun } = await createRepoHarness()

    const headCommit = git(repoDir, ['rev-parse', 'HEAD'])
    const orphanRef = `refs/pact/checkpoints/${sessionId}/7777`
    git(repoDir, ['update-ref', orphanRef, headCommit])

    const { run, issue } = await beginAndStartRun()
    expect(issue).toBeUndefined()
    expect(gitCalls.listRefsCalls).toBe(0)

    // Inject a rejection that actually escapes pruneSessionCheckpointsLocked() after discardEmptyRecording().
    const refNamesSpy = vi
      .spyOn(db.workspaceChangesRepository, 'listSessionCheckpointRefNames')
      .mockImplementationOnce(() => {
        throw new Error('WORKSPACE_BUSY: simulated prune failure after discard')
      })
    const finished = await changes.finish(run.id)
    expect(finished).toBeUndefined()
    expect(refNamesSpy).toHaveBeenCalledTimes(1)

    // Subsequent run starts and finishes cleanly without any wedged write lease or recording.
    const { run: nextRun, issue: nextIssue } = await beginAndStartRun()
    expect(nextIssue).toBeUndefined()
    expect(await changes.finish(nextRun.id)).toBeUndefined()
  })

  it('prepareHandoffBoundary carries deferredOrphanPrune across zero-edit handoff so successor finish() sweeps orphan refs once without loss', async () => {
    const { repoDir, db, changes, sessionId, beginAndStartRun } = await createRepoHarness()

    // Plant an orphan ref before run1 starts with prunable === 0 -> deferred in start().
    const headCommit = git(repoDir, ['rev-parse', 'HEAD'])
    const orphanRef = `refs/pact/checkpoints/${sessionId}/6666`
    git(repoDir, ['update-ref', orphanRef, headCommit])

    gitCalls.listRefsCalls = 0
    const { run: run1, issue: issue1 } = await beginAndStartRun()
    expect(issue1).toBeUndefined()
    expect(gitCalls.listRefsCalls).toBe(0)
    expect(git(repoDir, ['for-each-ref', `refs/pact/checkpoints/${sessionId}`])).toContain(
      orphanRef,
    )

    // Complete run1's foreground turn (leaving its workspace recording open for handoff), then create successor run2.
    db.conversationRepository.applyEvent(sessionId, run1.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: run1.id,
      outcome: 'completed',
    })
    const sessionRow = db.drizzle
      .select({
        commentsRevision: sessions.commentsRevision,
        settingsRevision: sessions.settingsRevision,
      })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .get()
    const run2 = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Continue after handoff',
      expectedCommentsRevision: sessionRow?.commentsRevision ?? 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: sessionRow?.settingsRevision ?? 1,
      model: null,
      effort: null,
    }).run

    const boundary = await changes.prepareHandoffBoundary(
      run1.id,
      run2,
      true,
      new AbortController().signal,
    )
    boundary.commit((persist) => {
      persist()
    })

    // Zero-edit handoff did not stage a checkpoint or scan during handoff; deferredOrphanPrune transfers to run2.
    expect(gitCalls.listRefsCalls).toBe(0)
    expect(git(repoDir, ['for-each-ref', `refs/pact/checkpoints/${sessionId}`])).toContain(
      orphanRef,
    )

    // When successor run2 finishes, the transferred deferredOrphanPrune sweeps the orphan ref cleanly once!
    await changes.finish(run2.id)
    expect(gitCalls.listRefsCalls).toBe(1)
    expect(git(repoDir, ['for-each-ref', `refs/pact/checkpoints/${sessionId}`])).not.toContain(
      orphanRef,
    )
  })
})
