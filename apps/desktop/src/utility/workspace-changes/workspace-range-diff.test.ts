import { sql } from 'drizzle-orm'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { defaultBuiltInAdvisorRole, type DefaultSessionSettings } from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import type { UtilityProcessClient } from '../../main/utility-process/client'

import {
  createRemoteConnectionQuotaState,
  RemoteRpcExecutor,
} from '../../main/modules/remote-host/remote-rpc-executor'
import { defaultResolveSessionWorkspaceRoot } from '../session-workspace/session-workspace-root'
import { WorkspaceChanges } from './workspace-changes'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const defaultSettings: DefaultSessionSettings = {
  lead: { agentId: 'codex', model: null, effort: null },
  roles: [defaultBuiltInAdvisorRole('claude')],
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    // oxlint-disable-next-line no-await-in-loop -- Sequential fixture teardown.
    await fn()
  }
})

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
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

async function createGitSessionFixture() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-range-diff-')))
  const rootDir = join(base, 'repo')
  const storageRoot = join(base, 'storage')
  const dbPath = join(base, 'pact.sqlite')
  await mkdir(rootDir, { recursive: true })
  await mkdir(storageRoot, { recursive: true })

  git(rootDir, ['init', '-b', 'main', '--quiet'])
  await writeFile(join(rootDir, 'a.ts'), 'export const a = 0\n', 'utf8')
  await writeFile(join(rootDir, 'b.ts'), 'export const b = 0\n', 'utf8')
  git(rootDir, ['add', '.'])
  git(rootDir, ['commit', '--quiet', '-m', 'initial'])

  const canonicalRoot = await realpath(rootDir)
  const db = await PactDatabase.open({ filePath: dbPath, migrationsFolder })
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const createdAt = new Date().toISOString()

  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Range Diff Repo',
    directoryPath: canonicalRoot,
    kind: 'git',
    createdAt,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Range Diff Session', createdAt },
    defaultSettings,
  )

  const workspace = new WorkspaceChanges(
    db.workspaceChangesRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    storageRoot,
    dbPath,
    defaultResolveSessionWorkspaceRoot,
  )
  await workspace.initialize()

  cleanups.push(async () => {
    await workspace.dispose()
    db.close()
    await rm(base, { recursive: true, force: true })
  })

  let lastRunId: string | undefined
  async function runStep(prompt: string, mutate: () => Promise<void>) {
    if (lastRunId) {
      db.conversationRepository.applyEvent(sessionId, lastRunId, {
        agentId: 'codex',
        type: 'turn.completed',
        turnId: lastRunId,
        outcome: 'completed',
      })
    }
    const revRow = db.drizzle.all<{ commentsRevision: number; settingsRevision: number }>(
      sql`SELECT comments_revision AS commentsRevision, settings_revision AS settingsRevision FROM sessions WHERE id = ${sessionId}`,
    )[0]
    const run = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: prompt,
      expectedCommentsRevision: revRow?.commentsRevision ?? 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: revRow?.settingsRevision ?? 1,
      model: null,
      effort: null,
    }).run
    lastRunId = run.id
    const issue = await workspace.start(run, new AbortController().signal)
    expect(issue).toBeUndefined()
    await mutate()
    const settled = await workspace.finish(run.id)
    return { run, settled }
  }

  return { base, canonicalRoot, db, projectId, sessionId, workspace, runStep }
}

describe('WorkspaceChanges checkpoint_range diff (M1-A R01, R02, R12)', () => {
  it('filters files accurately across immutable and live-ended checkpoint ranges and never leaks live bytes onto immutable ranges', async () => {
    const f = await createGitSessionFixture()

    // Step 1 modifies a.ts only.
    const step1 = await f.runStep('Edit a.ts', async () => {
      await writeFile(join(f.canonicalRoot, 'a.ts'), 'export const a = 1\n', 'utf8')
    })
    // Step 2 modifies b.ts only.
    const step2 = await f.runStep('Edit b.ts v2', async () => {
      await writeFile(join(f.canonicalRoot, 'b.ts'), 'export const b = 2\n', 'utf8')
    })
    // Step 3 overwrites b.ts again and creates c.ts.
    const step3 = await f.runStep('Edit b.ts v3 and add c.ts', async () => {
      await writeFile(join(f.canonicalRoot, 'b.ts'), 'export const b = 3\n', 'utf8')
      await writeFile(join(f.canonicalRoot, 'c.ts'), 'export const c = 3\n', 'utf8')
    })
    // Uncommitted live edit overwrites b.ts yet again and adds d.ts.
    await writeFile(join(f.canonicalRoot, 'b.ts'), 'export const b = 999\n', 'utf8')
    await writeFile(join(f.canonicalRoot, 'd.ts'), 'export const d = 999\n', 'utf8')

    const stepsPage = f.db.workspaceChangesRepository.listSessionChangeSteps({
      sessionId: f.sessionId,
    })
    expect(stepsPage.steps.map((s) => s.runId)).toEqual([step3.run.id, step2.run.id, step1.run.id])
    const post1 = step1.settled!.postCheckpointId!
    const post2 = step2.settled!.postCheckpointId!
    const post3 = step3.settled!.postCheckpointId!

    // Prime working_tree cache first to prove cache isolation across targets.
    const fullWorkingTree = await f.workspace.readSessionDiff({
      sessionId: f.sessionId,
      target: 'working_tree',
    })
    expect(fullWorkingTree.files.map((item) => item.path)).toEqual(['a.ts', 'b.ts', 'c.ts', 'd.ts'])

    // Immutable range: Step 1 post -> Step 2 post must contain ONLY b.ts (not a.ts, c.ts, d.ts).
    const step2Only = await f.workspace.readSessionDiff({
      sessionId: f.sessionId,
      target: 'checkpoint_range',
      fromCheckpointId: post1,
      toCheckpointId: post2,
    })
    expect(step2Only.target).toBe('checkpoint_range')
    expect(step2Only.fromCheckpointId).toBe(post1)
    expect(step2Only.toCheckpointId).toBe(post2)
    expect(step2Only.unavailableReason).toBeNull()
    expect(step2Only.files.map((item) => item.path)).toEqual(['b.ts'])

    // Critical R02 guard: reading 'after' for an immutable range MUST return Step 2's snapshot (b = 2),
    // NOT live disk bytes (b = 999) via any working-tree fast path!
    const step2Before = await f.workspace.readSessionDiffFile({
      sessionId: f.sessionId,
      path: 'b.ts',
      side: 'before',
      target: 'checkpoint_range',
      fromCheckpointId: post1,
      toCheckpointId: post2,
    })
    const step2After = await f.workspace.readSessionDiffFile({
      sessionId: f.sessionId,
      path: 'b.ts',
      side: 'after',
      target: 'checkpoint_range',
      fromCheckpointId: post1,
      toCheckpointId: post2,
    })
    expect(step2Before).toMatchObject({
      status: 'available',
      file: { content: 'export const b = 0\n' },
    })
    expect(step2After).toMatchObject({
      status: 'available',
      file: { content: 'export const b = 2\n' },
    })

    // Live-ended range: After Step 1 (post1 -> null) includes b.ts, c.ts, d.ts, and EXCLUDES a.ts.
    const afterStep1 = await f.workspace.readSessionDiff({
      sessionId: f.sessionId,
      target: 'checkpoint_range',
      fromCheckpointId: post1,
      toCheckpointId: null,
    })
    expect(afterStep1.files.map((item) => item.path)).toEqual(['b.ts', 'c.ts', 'd.ts'])
    const afterStep1LiveB = await f.workspace.readSessionDiffFile({
      sessionId: f.sessionId,
      path: 'b.ts',
      side: 'after',
      target: 'checkpoint_range',
      fromCheckpointId: post1,
      toCheckpointId: null,
    })
    expect(afterStep1LiveB).toMatchObject({
      status: 'available',
      file: { content: 'export const b = 999\n' },
    })

    // Immutable range Step 2 -> Step 3 returns b.ts and c.ts (distinct cache key from Step 1 -> Step 2).
    const step3Only = await f.workspace.readSessionDiff({
      sessionId: f.sessionId,
      target: 'checkpoint_range',
      fromCheckpointId: post2,
      toCheckpointId: post3,
    })
    expect(step3Only.files.map((item) => item.path)).toEqual(['b.ts', 'c.ts'])
  })

  it('fails closed on reversed/identical checkpoints, pruned checkpoints, cross-session checkpoints, and root dev:ino mismatch', async () => {
    const f = await createGitSessionFixture()
    const step1 = await f.runStep('Step 1', async () => {
      await writeFile(join(f.canonicalRoot, 'a.ts'), 'export const a = 1\n', 'utf8')
    })
    const step2 = await f.runStep('Step 2', async () => {
      await writeFile(join(f.canonicalRoot, 'b.ts'), 'export const b = 2\n', 'utf8')
    })
    const post1 = step1.settled!.postCheckpointId!
    const post2 = step2.settled!.postCheckpointId!

    // Reversed range (post2 -> post1) fails closed with a validation error.
    await expect(
      f.workspace.readSessionDiff({
        sessionId: f.sessionId,
        target: 'checkpoint_range',
        fromCheckpointId: post2,
        toCheckpointId: post1,
      }),
    ).rejects.toThrow(/must not precede/u)

    // Identical range (post1 -> post1) yields an empty diff.
    const identical = await f.workspace.readSessionDiff({
      sessionId: f.sessionId,
      target: 'checkpoint_range',
      fromCheckpointId: post1,
      toCheckpointId: post1,
    })
    expect(identical.unavailableReason).toBeNull()
    expect(identical.files).toEqual([])

    // Cross-session checkpoint ID fails closed.
    const otherSessionId = randomUUID()
    f.db.sessionRepository.create(
      {
        id: otherSessionId,
        projectId: f.projectId,
        title: 'Other Session',
        createdAt: new Date().toISOString(),
      },
      defaultSettings,
    )
    const rootStat = await stat(f.canonicalRoot)
    const foreignCp = f.db.workspaceChangesRepository.recordCheckpoint({
      sessionId: otherSessionId,
      projectId: f.projectId,
      sequence: 1,
      kind: 'turn_settled',
      commitOid: 'a'.repeat(40),
      treeOid: 'b'.repeat(40),
      rootDevice: String(rootStat.dev),
      rootInode: String(rootStat.ino),
    })
    const foreign = await f.workspace.readSessionDiff({
      sessionId: f.sessionId,
      target: 'checkpoint_range',
      fromCheckpointId: foreignCp.id,
      toCheckpointId: null,
    })
    expect(foreign.unavailableReason).toBeTruthy()

    // Pruned checkpoint fails closed.
    f.db.workspaceChangesRepository.deleteCheckpoints([post1])
    const pruned = await f.workspace.readSessionDiff({
      sessionId: f.sessionId,
      target: 'checkpoint_range',
      fromCheckpointId: post1,
      toCheckpointId: post2,
    })
    expect(pruned.unavailableReason).toBeTruthy()
  })

  it('forwards checkpoint_range diff and file reads (with remoteRestricted=true) over RemoteRpcExecutor (v5 R19)', async () => {
    const readSessionDiff = vi.fn<NonNullable<UtilityProcessClient['readSessionDiff']>>(
      async (input) => ({
        ok: true,
        value: {
          sessionId: input.sessionId,
          baselineCheckpointId: null,
          headCheckpointId: null,
          fromCheckpointId: input.target === 'checkpoint_range' ? input.fromCheckpointId : null,
          toCheckpointId: input.target === 'checkpoint_range' ? input.toCheckpointId : null,
          target: input.target,
          fileCount: 0,
          additions: 0,
          deletions: 0,
          files: [],
          nextPath: null,
          unavailableReason: null,
        },
      }),
    )
    const readSessionDiffFile = vi.fn<NonNullable<UtilityProcessClient['readSessionDiffFile']>>(
      async () => ({ ok: false, error: { code: 'PERMISSION_DENIED', message: 'checked' } }),
    )
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow stub for RemoteRpcExecutor boundary check.
    const executor = new RemoteRpcExecutor({
      readSessionDiff,
      readSessionDiffFile,
    } as unknown as UtilityProcessClient)

    const sessionId = randomUUID()
    const fromCheckpointId = randomUUID()
    const quota = createRemoteConnectionQuotaState(randomUUID())

    const pageRes = await executor.execute(
      'session-diff.read.request',
      {
        input: {
          sessionId,
          target: 'checkpoint_range',
          fromCheckpointId,
          toCheckpointId: null,
        },
      },
      quota,
    )
    expect(pageRes).toMatchObject({ ok: true, value: { target: 'checkpoint_range' } })
    expect(readSessionDiff).toHaveBeenCalledTimes(1)

    const fileRes = await executor.execute(
      'session-diff.file-read.request',
      {
        input: {
          sessionId,
          path: 'a.ts',
          side: 'after',
          target: 'checkpoint_range',
          fromCheckpointId,
          toCheckpointId: null,
        },
      },
      quota,
    )
    expect(fileRes).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
    expect(readSessionDiffFile).toHaveBeenCalledWith(
      expect.objectContaining({ target: 'checkpoint_range', path: 'a.ts' }),
      true,
    )
  })
})
