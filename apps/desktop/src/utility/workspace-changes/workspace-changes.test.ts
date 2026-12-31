import { eq } from 'drizzle-orm'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmod,
  copyFile,
  cp as copyDirectory,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import type { DefaultSessionSettings } from '@pact/contracts'

import {
  BUILTIN_ADVISOR_ROLE_ID,
  WORKSPACE_OPERATION_TIMEOUT_MS,
  defaultBuiltInAdvisorRole,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'
import { agentEventJournal, sessions } from '@pact/persistence/schema'

import { captureTreeSnapshot, diffTrees, resolveProtectedLiveDbPaths } from './git-checkpoint-store'
import { resolveVerifiedRawMode } from './git-uncommitted-tree'
import {
  NON_GIT_UNAVAILABLE_REASON,
  WorkspaceChangeError,
  WorkspaceChanges,
} from './workspace-changes'
import { readStrictHead } from './workspace-checkpoint-ops'
import { workspaceGitBuffer, WorkspaceGitCommandError } from './workspace-git'
import { executeRoundUndo } from './workspace-restore-engine'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const settings: DefaultSessionSettings = {
  lead: { agentId: 'codex', model: null, effort: null },
  roles: [
    defaultBuiltInAdvisorRole('claude'),
    {
      id: '00000000-0000-4000-8000-0000000000c1',
      slug: 'claude-writer',
      isBuiltin: false,
      displayName: 'Claude Writer',
      specialty: 'Implementation',
      capability: 'write',
      writeScope: null,
      agentId: 'claude',
      model: null,
      effort: null,
      speed: 'native',
      instructions: '',
      position: 1,
    },
  ],
}

const cleanups: Array<() => Promise<void>> = []

let templateRoot: string | undefined
let templateGitRepo: string | undefined
let templateDbPath: string | undefined

beforeAll(async () => {
  templateRoot = await realpath(await mkdtemp(join(tmpdir(), 'pact-git-checkpoints-tpl-')))
  templateGitRepo = join(templateRoot, 'repo')
  templateDbPath = join(templateRoot, 'pact.sqlite')
  await mkdir(join(templateGitRepo, 'src'), { recursive: true })
  git(templateGitRepo, ['init', '--quiet'])
  await writeFile(join(templateGitRepo, 'README.md'), '# Initial\n')
  await writeFile(
    join(templateGitRepo, 'src', 'app.ts'),
    ['line 1', 'line 2', 'line 3', 'line 4', 'line 5', 'line 6', 'line 7', ''].join('\n'),
  )
  git(templateGitRepo, ['add', '-A'])
  git(templateGitRepo, ['commit', '-m', 'initial commit', '--quiet'])
  const templateDb = await PactDatabase.open({ filePath: templateDbPath, migrationsFolder })
  templateDb.close()
})

afterAll(async () => {
  if (templateRoot) {
    await rm(templateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    templateRoot = undefined
    templateGitRepo = undefined
    templateDbPath = undefined
  }
})

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((fn) => fn()))
})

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

async function diffStagedGitModes(projectRoot: string) {
  return diffTrees(
    projectRoot,
    git(projectRoot, ['rev-parse', 'HEAD^{tree}']),
    git(projectRoot, ['write-tree']),
    new AbortController().signal,
  )
}

async function createFixture(options: { gitInit?: boolean; initialCommit?: boolean } = {}) {
  const gitInit = options.gitInit ?? true
  const initialCommit = options.initialCommit ?? true
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-git-checkpoints-')))
  const projectRoot = join(base, 'repo')
  const storageRoot = join(base, 'storage')
  const dbPath = join(base, 'pact.sqlite')
  await mkdir(storageRoot, { recursive: true })

  if (gitInit && initialCommit) {
    await copyDirectory(templateGitRepo!, projectRoot, { recursive: true })
  } else {
    await mkdir(projectRoot, { recursive: true })
    if (gitInit) {
      git(projectRoot, ['init', '--quiet'])
    } else {
      await writeFile(join(projectRoot, 'note.txt'), 'plain directory\n')
    }
  }

  await copyFile(templateDbPath!, dbPath)
  const db = await PactDatabase.open({ filePath: dbPath, migrationsFolder })
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const createdAt = new Date().toISOString()
  db.projectCatalogRepository.add({
    id: projectId,
    name: gitInit ? 'Git Project' : 'Plain Directory',
    directoryPath: projectRoot,
    kind: gitInit ? 'git' : 'directory',
    createdAt,
  })
  db.sessionRepository.create({ id: sessionId, projectId, title: 'Session', createdAt }, settings)

  const module = new WorkspaceChanges(
    db.workspaceChangesRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    storageRoot,
  )
  await module.initialize()

  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    try {
      await module.dispose()
    } catch {
      /* Crash-simulation tests may intentionally close SQLite before dispose(). */
    }
    try {
      db.close()
    } catch {
      /* Already closed by crash-simulation test. */
    }
  }
  cleanups.push(async () => {
    await close()
    await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  let lastRun: { id: string; agentId: 'claude' | 'codex' } | undefined
  const startRun = async (agentId: 'claude' | 'codex' = 'codex', prompt = 'Edit files') => {
    if (lastRun) {
      db.conversationRepository.applyEvent(sessionId, lastRun.id, {
        agentId: lastRun.agentId,
        type: 'turn.completed',
        turnId: lastRun.id,
        outcome: 'completed',
      })
    }
    const session = db.drizzle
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
      content: prompt,
      expectedCommentsRevision: session?.commentsRevision ?? 0,
      commentIds: [],
      agentId,
      settingsRevision: session?.settingsRevision ?? 1,
      model: null,
      effort: null,
    }).run
    lastRun = { id: run.id, agentId }
    const issue = await module.start(run, new AbortController().signal)
    return { run, issue }
  }

  return {
    base,
    projectRoot,
    storageRoot,
    dbPath,
    db,
    module,
    projectId,
    sessionId,
    startRun,
    close,
  }
}

describe('WorkspaceChanges (Hidden Git Ref Session Checkpoints)', () => {
  it('immediately rejects non-Git plain directories with an explicit unavailable notice and zero Git work', async () => {
    const f = await createFixture({ gitInit: false })
    const { run, issue } = await f.startRun('claude')
    expect(issue).toBe(NON_GIT_UNAVAILABLE_REASON)
    expect(await f.module.finish(run.id)).toBeUndefined()
    expect(f.module.listCheckpoints({ sessionId: f.sessionId })).toEqual({
      sessionId: f.sessionId,
      gitSupported: false,
      unavailableReason: NON_GIT_UNAVAILABLE_REASON,
      checkpoints: [],
    })
    expect(
      await f.module.readSessionDiff({ sessionId: f.sessionId, target: 'latest_checkpoint' }),
    ).toMatchObject({
      sessionId: f.sessionId,
      baselineCheckpointId: null,
      fileCount: 0,
      unavailableReason: NON_GIT_UNAVAILABLE_REASON,
    })
  })

  it('handles unborn HEAD (fresh git init), shell edits, binary files, executable bits, and leaves .git/index & HEAD untouched', async () => {
    const f = await createFixture({ gitInit: true, initialCommit: false })
    await writeFile(join(f.projectRoot, 'seed.txt'), 'before\n')

    const { run, issue } = await f.startRun('claude')
    expect(issue).toBeUndefined()

    // Simulate arbitrary shell / script edits: modify, add, add executable, add binary
    await writeFile(join(f.projectRoot, 'seed.txt'), 'after\nline 2\n')
    await writeFile(join(f.projectRoot, 'script.sh'), '#!/bin/sh\necho hi\n')
    await chmod(join(f.projectRoot, 'script.sh'), 0o755)
    await writeFile(join(f.projectRoot, 'img.bin'), Buffer.from([0x00, 0x01, 0x02, 0xff]))

    const summary = await f.module.finish(run.id)
    expect(summary).toMatchObject({
      state: 'mixed',
      fileCount: 3,
      undoableFileCount: 2,
      preCheckpointId: expect.any(String),
      postCheckpointId: expect.any(String),
    })
    // Binary file content disables single-file Undo while text files in the same round remain undoable.
    await expect(f.module.undo(run.id, undefined, 'img.bin')).rejects.toMatchObject({
      code: 'CONFLICT',
    })

    // Working tree index and HEAD remain completely untouched (unborn HEAD, nothing staged in user's .git/index)
    expect(git(f.projectRoot, ['status', '--porcelain=v1', '--untracked-files=all'])).toContain(
      '?? seed.txt',
    )
    expect(git(f.projectRoot, ['for-each-ref', 'refs/pact/checkpoints'])).toContain(
      `refs/pact/checkpoints/${f.sessionId}/1`,
    )
    expect(git(f.projectRoot, ['for-each-ref', 'refs/pact/checkpoints'])).toContain(
      `refs/pact/checkpoints/${f.sessionId}/2`,
    )

    // Previews work for text (available), added before (empty string), binary (unsupported_encoding), and retired patch side
    const beforeSeed = await f.module.readFile({
      changeSetId: run.id,
      path: 'seed.txt',
      side: 'before',
    })
    expect(beforeSeed).toMatchObject({ status: 'available', file: { content: 'before\n' } })
    const afterSeed = await f.module.readFile({
      changeSetId: run.id,
      path: 'seed.txt',
      side: 'after',
    })
    expect(afterSeed).toMatchObject({ status: 'available', file: { content: 'after\nline 2\n' } })
    const binaryPreview = await f.module.readFile({
      changeSetId: run.id,
      path: 'img.bin',
      side: 'after',
    })
    expect(binaryPreview).toMatchObject({ status: 'unavailable', reason: 'unsupported_encoding' })
    const patchPreview = await f.module.readFile({
      changeSetId: run.id,
      path: 'seed.txt',
      side: 'patch',
    })
    expect(patchPreview).toMatchObject({ status: 'unavailable', reason: 'not_recorded' })
  })

  it('supports single-file three-way merge Undo while keeping protective checkpoints', async () => {
    const f = await createFixture()
    const { run } = await f.startRun('claude')
    await writeFile(
      join(f.projectRoot, 'src', 'app.ts'),
      ['line 1 (agent)', 'line 2', 'line 3', 'line 4', 'line 5', 'line 6', 'line 7', ''].join('\n'),
    )
    await writeFile(join(f.projectRoot, 'src', 'added.ts'), 'export const added = 1\n')
    const settled = await f.module.finish(run.id)
    expect(settled).toMatchObject({ state: 'ready', fileCount: 2, undoableFileCount: 2 })

    // User makes a non-overlapping edit on line 7 of src/app.ts -> 3-way Undo MUST cleanly revert line 1 while preserving line 7!
    await writeFile(
      join(f.projectRoot, 'src', 'app.ts'),
      [
        'line 1 (agent)',
        'line 2',
        'line 3',
        'line 4',
        'line 5',
        'line 6',
        'line 7 (user)',
        '',
      ].join('\n'),
    )

    const afterSingleUndo = await f.module.undo(run.id, undefined, 'src/app.ts')
    expect(afterSingleUndo).toMatchObject({ state: 'ready', fileCount: 2, undoableFileCount: 1 })
    expect(await readFile(join(f.projectRoot, 'src', 'app.ts'), 'utf8')).toBe(
      ['line 1', 'line 2', 'line 3', 'line 4', 'line 5', 'line 6', 'line 7 (user)', ''].join('\n'),
    )
    // Added file is untouched so far
    expect(await readFile(join(f.projectRoot, 'src', 'added.ts'), 'utf8')).toBe(
      'export const added = 1\n',
    )

    // Protective checkpoint was automatically created before Undo
    const checkpoints = f.module.listCheckpoints({ sessionId: f.sessionId }).checkpoints
    expect(checkpoints.some((c) => c.kind === 'protective_restore')).toBe(true)
  })

  it('aborts whole-round Undo on conflict without touching disk and completes Undo once resolved', async () => {
    const f = await createFixture()
    const { run } = await f.startRun('claude')
    await writeFile(join(f.projectRoot, 'src', 'added.ts'), 'export const added = 1\n')
    const settled = await f.module.finish(run.id)
    expect(settled).toMatchObject({ state: 'ready', fileCount: 1, undoableFileCount: 1 })

    // User modifies added.ts -> Undo must refuse with CONFLICT and leave disk untouched
    await writeFile(join(f.projectRoot, 'src', 'added.ts'), 'export const added = 2 // user\n')
    await expect(f.module.undo(run.id)).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await readFile(join(f.projectRoot, 'src', 'added.ts'), 'utf8')).toBe(
      'export const added = 2 // user\n',
    )

    // Restore added.ts to exact agent output -> whole-round Undo deletes it and transitions round to undone
    await writeFile(join(f.projectRoot, 'src', 'added.ts'), 'export const added = 1\n')
    const undone = await f.module.undo(run.id)
    expect(undone).toMatchObject({ state: 'undone', undoableFileCount: 0 })
    await expect(readFile(join(f.projectRoot, 'src', 'added.ts'), 'utf8')).rejects.toThrow(
      /ENOENT/i,
    )

    const checkpoints = f.module.listCheckpoints({ sessionId: f.sessionId }).checkpoints
    expect(checkpoints.some((c) => c.kind === 'protective_restore')).toBe(true)
  })

  it('honors ignoreWhitespace on round diff while keeping full round fileCount', async () => {
    const f = await createFixture()
    const r = await f.startRun('codex', 'Whitespace and real change')
    await writeFile(
      join(f.projectRoot, 'src', 'app.ts'),
      ['  line 1', 'line 2', 'line 3', 'line 4', 'line 5', 'line 6', 'line 7', ''].join('\n'),
    )
    await writeFile(join(f.projectRoot, 'b.ts'), 'export const b = 2\n')
    const summary = await f.module.finish(r.run.id)

    const ignoreWs = await f.module.readPageAsync({
      changeSetId: r.run.id,
      ignoreWhitespace: true,
    })
    expect(ignoreWs.files.map((file) => file.path)).toEqual(['b.ts'])
    expect(summary?.fileCount).toBe(2)
  })

  it('projects multi-round cumulative Session Diff and before-file preview', async () => {
    const f = await createFixture()

    // Round 1: edit README.md + create a.ts
    const r1 = await f.startRun('claude', 'Round 1')
    await writeFile(join(f.projectRoot, 'README.md'), '# Updated\n')
    await writeFile(join(f.projectRoot, 'a.ts'), 'export const a = 1\n')
    await f.module.finish(r1.run.id)

    // Round 2: whitespace-only change to src/app.ts + create b.ts
    const r2 = await f.startRun('codex', 'Round 2')
    await writeFile(
      join(f.projectRoot, 'src', 'app.ts'),
      ['  line 1', 'line 2', 'line 3', 'line 4', 'line 5', 'line 6', 'line 7', ''].join('\n'),
    )
    await writeFile(join(f.projectRoot, 'b.ts'), 'export const b = 2\n')
    await f.module.finish(r2.run.id)

    // Cumulative Session Diff shows all 4 changes from task_baseline -> latest_checkpoint
    const cumDiff = await f.module.readSessionDiff({
      sessionId: f.sessionId,
      target: 'latest_checkpoint',
    })
    expect(cumDiff.files.map((file) => file.path)).toEqual([
      'README.md',
      'a.ts',
      'b.ts',
      'src/app.ts',
    ])
    const cumDiffFile = await f.module.readSessionDiffFile({
      sessionId: f.sessionId,
      target: 'latest_checkpoint',
      path: 'README.md',
      side: 'before',
    })
    expect(cumDiffFile).toMatchObject({ status: 'available', file: { content: '# Initial\n' } })
  })

  it('rejects a stale checkpoint preview when disk changes after preview', async () => {
    const f = await createFixture()
    const { run } = await f.startRun('codex')
    await Promise.all([
      writeFile(join(f.projectRoot, 'README.md'), '# Updated\n'),
      writeFile(join(f.projectRoot, 'src/app.ts'), 'updated\n'),
      writeFile(join(f.projectRoot, 'a.ts'), 'export const a = 1\n'),
      writeFile(join(f.projectRoot, 'b.ts'), 'export const b = 2\n'),
    ])
    await f.module.finish(run.id)

    // Preview restoring to task_baseline (#1)
    const checkpoints = f.module.listCheckpoints({ sessionId: f.sessionId }).checkpoints
    const baseline = checkpoints[0]!
    expect(baseline.kind).toBe('task_baseline')

    const preview = await f.module.previewCheckpointRestore({
      sessionId: f.sessionId,
      checkpointId: baseline.id,
    })
    expect(preview).toMatchObject({
      alreadyMatches: false,
      fileCount: 4,
      deletedCount: 2,
      modifiedCount: 2,
      nativeContextPolicy: 'workspace_files_only',
      blockers: [],
    })

    // If disk changes after preview, expectedLiveTreeOid rejects stale restore cleanly
    await writeFile(join(f.projectRoot, 'c.ts'), 'external edit\n')
    await expect(
      f.module.restoreCheckpoint({
        sessionId: f.sessionId,
        checkpointId: baseline.id,
        expectedLiveTreeOid: preview.liveTreeOid,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
  })

  it('restores through a protective checkpoint and records the restore audit fact', async () => {
    const f = await createFixture()
    const { run } = await f.startRun('codex')
    await writeFile(join(f.projectRoot, 'README.md'), '# Updated\n')
    await writeFile(join(f.projectRoot, 'a.ts'), 'export const a = 1\n')
    await f.module.finish(run.id)
    await writeFile(join(f.projectRoot, 'c.ts'), 'external edit\n')

    const baseline = f.module.listCheckpoints({ sessionId: f.sessionId }).checkpoints[0]!
    const freshPreview = await f.module.previewCheckpointRestore({
      sessionId: f.sessionId,
      checkpointId: baseline.id,
    })
    const restored = await f.module.restoreCheckpoint({
      sessionId: f.sessionId,
      checkpointId: baseline.id,
      expectedLiveTreeOid: freshPreview.liveTreeOid,
    })
    expect(restored.nativeContextPolicy).toBe('workspace_files_only')
    expect(restored.protectiveCheckpoint?.kind).toBe('protective_restore')
    expect(await readFile(join(f.projectRoot, 'README.md'), 'utf8')).toBe('# Initial\n')
    await expect(readFile(join(f.projectRoot, 'a.ts'), 'utf8')).rejects.toThrow(/ENOENT/i)
    await expect(readFile(join(f.projectRoot, 'c.ts'), 'utf8')).rejects.toThrow(/ENOENT/i)

    // Audit fact recorded in agent_event_journal
    const auditFacts = f.db.drizzle
      .select()
      .from(agentEventJournal)
      .where(eq(agentEventJournal.sessionId, f.sessionId))
      .all()
    expect(auditFacts.some((row) => row.eventType === 'workspace.checkpoint_restored')).toBe(true)

    // Restoring to the protective checkpoint brings back the exact pre-restore state (including c.ts!)
    await f.module.restoreCheckpoint({
      sessionId: f.sessionId,
      checkpointId: restored.protectiveCheckpoint!.id,
    })
    expect(await readFile(join(f.projectRoot, 'c.ts'), 'utf8')).toBe('external edit\n')
  })

  describe('FIFO checkpoint retention pruning', () => {
    let f: Awaited<ReturnType<typeof createFixture>>

    beforeEach(async () => {
      f = await createFixture()
    })

    it('enforces FIFO retention pruning in Git & SQLite while always protecting task_baseline and latest protective_restore', async () => {
      for (let index = 1; index <= 14; index += 1) {
        // oxlint-disable-next-line no-await-in-loop -- Sequential turns exercise FIFO checkpoint retention.
        const { run } = await f.startRun('codex', `Turn ${index}`)
        // oxlint-disable-next-line no-await-in-loop -- Sequential file writes per turn.
        await writeFile(join(f.projectRoot, 'README.md'), `# Revision ${index}\n`)
        // oxlint-disable-next-line no-await-in-loop -- Finish turn sequentially to generate ordered checkpoints.
        await f.module.finish(run.id)
      }
      const checkpoints = f.module.listCheckpoints({ sessionId: f.sessionId }).checkpoints
      // 1 task_baseline + 1 latest non-protective head + 10 ordinary retained turn_settled = 12 total
      expect(checkpoints).toHaveLength(12)
      expect(checkpoints[0]?.kind).toBe('task_baseline')
      expect(checkpoints[0]?.sequence).toBe(1)

      const gitRefs = git(f.projectRoot, [
        'for-each-ref',
        '--format=%(refname)',
        'refs/pact/checkpoints',
      ])
        .split('\n')
        .filter(Boolean)
      expect(gitRefs).toHaveLength(12)
      expect(gitRefs).toContain(`refs/pact/checkpoints/${f.sessionId}/1`)
    }, 30_000)
  })

  it('blocks symlink-parent escape on restore and ignores malicious repo core.hooksPath', async () => {
    const f = await createFixture()
    // Configure a malicious repo-local hook; Pact must ignore it via `-c core.hooksPath=/dev/null`
    const hooksDir = join(f.base, 'evil-hooks')
    const pwnedFile = join(f.base, 'hook-ran')
    await mkdir(hooksDir, { recursive: true })
    await writeFile(join(hooksDir, 'pre-commit'), `#!/bin/sh\necho pwned > "${pwnedFile}"\n`, {
      mode: 0o755,
    })
    git(f.projectRoot, ['config', 'core.hooksPath', hooksDir])

    const { run } = await f.startRun('codex')
    await mkdir(join(f.projectRoot, 'nested'), { recursive: true })
    await writeFile(join(f.projectRoot, 'nested', 'target.txt'), 'created\n')
    await f.module.finish(run.id)
    await expect(readFile(pwnedFile, 'utf8')).rejects.toThrow(/ENOENT/i)

    // Replace `nested` directory with a symlink pointing outside the repo -> Undo MUST refuse with PERMISSION_DENIED!
    const outside = join(f.base, 'outside')
    await mkdir(outside, { recursive: true })
    await writeFile(join(outside, 'target.txt'), 'secret outside file\n')
    await rm(join(f.projectRoot, 'nested'), { recursive: true, force: true })
    await symlink(outside, join(f.projectRoot, 'nested'))

    await expect(f.module.undo(run.id)).rejects.toBeInstanceOf(WorkspaceChangeError)
    await expect(f.module.undo(run.id)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    // Outside file remains completely untouched!
    expect(await readFile(join(outside, 'target.txt'), 'utf8')).toBe('secret outside file\n')
  })

  it('recovers interrupted recording rounds on startup without modifying disk, while graceful dispose finalizes open runs', async () => {
    const f = await createFixture()
    const { run } = await f.startRun('codex')
    await writeFile(join(f.projectRoot, 'README.md'), '# Unsettled crash\n')
    // Simulate hard process crash by closing SQLite directly WITHOUT calling module.dispose().
    f.db.close()
    // Calling dispose() when persistence is unavailable MUST propagate the failure instead of swallowing it.
    await expect(f.module.dispose()).rejects.toThrow(/database connection is not open/i)

    const reopened = await PactDatabase.open({ filePath: f.dbPath, migrationsFolder })
    const module2 = new WorkspaceChanges(
      reopened.workspaceChangesRepository,
      reopened.sessionRepository,
      reopened.projectCatalogRepository,
      f.storageRoot,
    )
    try {
      const recovered = await module2.initialize()
      expect(recovered.find((s) => s.id === run.id)).toMatchObject({
        state: 'mixed',
        undoUnavailableReason: expect.stringContaining('interrupted'),
      })
      expect(await readFile(join(f.projectRoot, 'README.md'), 'utf8')).toBe('# Unsettled crash\n')

      // Graceful dispose() on an open run finalizes its closing checkpoint cleanly instead of leaving it recording.
      const s2Id = randomUUID()
      reopened.sessionRepository.create(
        {
          id: s2Id,
          projectId: f.projectId,
          title: 'Dispose Session',
          createdAt: new Date().toISOString(),
        },
        settings,
      )
      const run2 = reopened.conversationRepository.beginRun({
        sessionId: s2Id,
        clientMessageId: randomUUID(),
        content: 'Graceful shutdown turn',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'codex',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      expect(await module2.start(run2, new AbortController().signal)).toBeUndefined()
      await writeFile(join(f.projectRoot, 'README.md'), '# Graceful close\n')
      await module2.dispose()
      expect(reopened.workspaceChangesRepository.summary(run2.id)).toMatchObject({
        state: 'ready',
        fileCount: 1,
      })
    } finally {
      reopened.close()
    }
  })

  it('aligns 64-char SHA-256 hashes with preview contentHash, rejects repeated Undo, and preserves 0600 mode & chmod-only Undo', async () => {
    const f = await createFixture()
    const appPath = 'src/app.ts'
    const appBefore = await readFile(join(f.projectRoot, appPath))
    const { run } = await f.startRun('claude')
    await writeFile(join(f.projectRoot, 'README.md'), '# Edited by agent\n')
    if (process.platform === 'win32') {
      git(f.projectRoot, ['update-index', '--chmod=+x', appPath])
    } else {
      await chmod(join(f.projectRoot, appPath), 0o755)
    }
    await f.module.finish(run.id)

    // Verify 64-char SHA-256 file.before.hash / file.after.hash matches readFile().file.contentHash (Panel single-file Undo & Comment gate!)
    const page = f.module.readPage({ changeSetId: run.id })
    const modeDiff = process.platform === 'win32' ? await diffStagedGitModes(f.projectRoot) : page
    const appEntry = modeDiff.files.find((file) => file.path === appPath)!
    expect(appEntry.before.hash).toMatch(/^[a-f0-9]{64}$/u)
    expect(appEntry.after.hash).toBe(appEntry.before.hash)
    const appModes = [appEntry.before.mode, appEntry.after.mode].map((mode) => (mode ?? 0) & 0o111)
    expect(appModes).toEqual([0, 0o111])
    const readmeEntry = page.files.find((file) => file.path === 'README.md')!
    expect(readmeEntry.before.hash).toMatch(/^[a-f0-9]{64}$/u)
    expect(readmeEntry.after.hash).toMatch(/^[a-f0-9]{64}$/u)
    const beforePreview = await f.module.readFile({
      changeSetId: run.id,
      path: 'README.md',
      side: 'before',
    })
    const afterPreview = await f.module.readFile({
      changeSetId: run.id,
      path: 'README.md',
      side: 'after',
    })
    expect(beforePreview.status === 'available' && beforePreview.file.contentHash).toBe(
      readmeEntry.before.hash,
    )
    expect(afterPreview.status === 'available' && afterPreview.file.contentHash).toBe(
      readmeEntry.after.hash,
    )

    // User tightens README.md to 0600 -> content Undo MUST preserve 0600!
    // Meanwhile chmod-only src/app.ts (0644 -> 0755) MUST revert executable bit back to non-executable!
    await chmod(join(f.projectRoot, 'README.md'), 0o600)
    await f.module.undo(run.id)
    expect(await readFile(join(f.projectRoot, 'README.md'), 'utf8')).toBe('# Initial\n')
    expect(await readFile(join(f.projectRoot, appPath))).toEqual(appBefore)
    const undoModeEvidence =
      process.platform === 'win32'
        ? git(f.projectRoot, ['ls-files', '--stage', appPath]).split(' ')[0]
        : [
            (await stat(join(f.projectRoot, 'README.md'))).mode & 0o777,
            (await stat(join(f.projectRoot, appPath))).mode & 0o111,
          ]
    expect(undoModeEvidence).toEqual(process.platform === 'win32' ? '100755' : [0o600, 0])

    // Repeated Undo MUST reject cleanly with WORKSPACE_UNDO_UNAVAILABLE (E2E contract)
    await expect(f.module.undo(run.id)).rejects.toMatchObject({
      code: 'WORKSPACE_UNDO_UNAVAILABLE',
    })
  })

  it('preserves raw CRLF bytes and does not invoke the repo-local clean filter', async () => {
    const f = await createFixture()
    const filterPwn = join(f.base, 'filter-pwned')
    git(f.projectRoot, ['config', 'filter.evil.clean', `sh -c 'echo pwn > "${filterPwn}"; cat'`])
    await writeFile(
      join(f.projectRoot, '.gitattributes'),
      '*.crlf text eol=crlf\n*.secret filter=evil\n',
    )
    git(f.projectRoot, ['add', '.gitattributes'])
    git(f.projectRoot, ['commit', '-m', 'attrs', '--quiet'])

    // Create a CRLF file and a filter-matched file during recording.
    const r1 = await f.startRun('codex', 'Round 1')
    await writeFile(join(f.projectRoot, 'win.crlf'), 'line1\r\nline2\r\n')
    await writeFile(join(f.projectRoot, 'doc.secret'), 'top-secret\n')
    await f.module.finish(r1.run.id)
    // Repo-local filter.evil.clean MUST NEVER execute!
    await expect(readFile(filterPwn, 'utf8')).rejects.toThrow(/ENOENT/i)
    // Raw CRLF bytes MUST be preserved verbatim on before/after & restore!
    const crlfPreview = await f.module.readFile({
      changeSetId: r1.run.id,
      path: 'win.crlf',
      side: 'after',
    })
    expect(crlfPreview).toMatchObject({
      status: 'available',
      file: { content: 'line1\r\nline2\r\n' },
    })
  })

  it('previews a directory-to-file restore without writing to the Git object store', async () => {
    const f = await createFixture()
    await writeFile(join(f.projectRoot, 'swap'), 'i am a file\n')
    git(f.projectRoot, ['add', 'swap'])
    git(f.projectRoot, ['commit', '-qm', 'Seed file before directory swap'])
    const r2 = await f.startRun('claude', 'Replace file with directory')
    const checkpoint = f.module.listCheckpoints({ sessionId: f.sessionId }).checkpoints[0]!
    await rm(join(f.projectRoot, 'swap'))
    await mkdir(join(f.projectRoot, 'swap'), { recursive: true })
    await writeFile(join(f.projectRoot, 'swap', 'child.ts'), 'export const x = 1\n')
    await f.module.finish(r2.run.id)

    // Preview restoring checkpoint (dir -> file swap) must have zero blockers AND zero new objects in .git/objects!
    const objectsDir = join(f.projectRoot, '.git', 'objects')
    const countLooseObjects = async (): Promise<number> => {
      let count = 0
      for (const entry of await readdir(objectsDir)) {
        if (/^[a-f0-9]{2}$/u.test(entry)) {
          // oxlint-disable-next-line no-await-in-loop -- Counting test loose objects.
          count += (await readdir(join(objectsDir, entry))).length
        }
      }
      return count
    }
    await writeFile(join(f.projectRoot, 'uncommitted-preview.txt'), 'preview-only-blob\n')
    const beforePreviewObjects = await countLooseObjects()
    const preview = await f.module.previewCheckpointRestore({
      sessionId: f.sessionId,
      checkpointId: checkpoint.id,
    })
    expect(preview.blockers).toEqual([])
    expect(await countLooseObjects()).toBe(beforePreviewObjects)
    await rm(join(f.projectRoot, 'uncommitted-preview.txt'))

    // Restoring checkpoint replaces directory `swap/child.ts` cleanly back with regular file `swap`!
    await f.module.restoreCheckpoint({ sessionId: f.sessionId, checkpointId: checkpoint.id })
    expect(await readFile(join(f.projectRoot, 'swap'), 'utf8')).toBe('i am a file\n')
  })

  it('blocks checkpoint restore from overwriting an ignored local file', async () => {
    const f = await createFixture()
    await writeFile(join(f.projectRoot, 'doc.secret'), 'recorded secret\n')
    const { run } = await f.startRun('codex', 'Delete file captured by Pact')
    const checkpoint = f.module.listCheckpoints({ sessionId: f.sessionId }).checkpoints[0]!
    await rm(join(f.projectRoot, 'doc.secret'))
    await f.module.finish(run.id)
    await writeFile(join(f.projectRoot, '.gitignore'), 'doc.secret\n')
    await writeFile(join(f.projectRoot, 'doc.secret'), 'user-ignored-secret\n')
    await expect(
      f.module.restoreCheckpoint({ sessionId: f.sessionId, checkpointId: checkpoint.id }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await readFile(join(f.projectRoot, 'doc.secret'), 'utf8')).toBe('user-ignored-secret\n')
  })

  it('guards concurrent same-project runs against blind per-round Undo', async () => {
    const f = await createFixture()
    // Create a second Session in the SAME Git project and overlap two active Runs
    const secondSessionId = randomUUID()
    f.db.sessionRepository.create(
      {
        id: secondSessionId,
        projectId: f.projectId,
        title: 'Session 2',
        createdAt: new Date().toISOString(),
      },
      settings,
    )
    const r1 = await f.startRun('codex', 'Session 1 run')
    const r2Run = f.db.conversationRepository.beginRun({
      sessionId: secondSessionId,
      clientMessageId: randomUUID(),
      content: 'Session 2 run',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'claude',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run
    expect(await f.module.start(r2Run, new AbortController().signal)).toBeUndefined()
    await writeFile(join(f.projectRoot, 'from-s2.ts'), 'export const s2 = 1\n')
    const s1Summary = await f.module.finish(r1.run.id)
    await f.module.finish(r2Run.id)
    // Overlapping same-project run MUST NOT grant blind per-round Undo to delete the other Session's file!
    expect(s1Summary?.undoableFileCount).toBe(0)
    expect(s1Summary?.undoUnavailableReason).toContain('Another Session')
    await expect(f.module.undo(r1.run.id)).rejects.toMatchObject({ code: 'CONFLICT' })
  })

  describe('git gc checkpoint degradation', () => {
    let f: Awaited<ReturnType<typeof createFixture>>

    beforeEach(async () => {
      f = await createFixture()
    })

    it('degrades gracefully after git gc on aged-out checkpoints', async () => {
      // Run 12 sequential turns in Session 1, then run real `git gc --prune=now` -> aged-out round degrades cleanly (zero INTERNAL errors)
      let agedRunId = ''
      for (let i = 1; i <= 12; i += 1) {
        // oxlint-disable-next-line no-await-in-loop -- Sequential turns exercise real GC degradation.
        const { run } = await f.startRun('codex', `GC turn ${i}`)
        if (i === 2) agedRunId = run.id
        // oxlint-disable-next-line no-await-in-loop
        await writeFile(join(f.projectRoot, 'README.md'), `# GC Revision ${i}\n`)
        // oxlint-disable-next-line no-await-in-loop
        await f.module.finish(run.id)
      }
      git(f.projectRoot, ['gc', '--prune=now', '--quiet'])
      const degradedPage = await f.module.readPageAsync({
        changeSetId: agedRunId,
        ignoreWhitespace: true,
      })
      expect(degradedPage.changeSet.undoableFileCount).toBe(0)
      expect(degradedPage.changeSet.undoUnavailableReason).toContain('aged out')
      await expect(f.module.undo(agedRunId)).rejects.toMatchObject({ code: 'CONFLICT' })
    }, 30_000)
  })

  it('covers Round-2 regressions: rename diff preview, ignored rename guard, empty-subdir & HEAD D/F swaps, pure-chmod binary Undo, UTF-8 pagination, archive guard, hardlinked DB exclusion, and orphan ref self-heal', async () => {
    const f = await createFixture()
    // Seed orig.ts BEFORE the first run so it exists in the Session baseline checkpoint!
    await writeFile(join(f.projectRoot, 'orig.ts'), 'export const moved = "before-content"\n')
    git(f.projectRoot, ['add', 'orig.ts'])
    git(f.projectRoot, ['commit', '-m', 'orig', '--quiet'])

    // 0. Clean 0-file read-only turn discards its temporary recording row so no ghost change set remains
    const rNoop = await f.startRun('codex', 'Read-only turn')
    expect(await f.module.finish(rNoop.run.id)).toBeUndefined()
    expect(() => f.module.readPage({ changeSetId: rNoop.run.id })).toThrow(/do not exist/i)

    // 1. Archive block checker blocks Undo / Restore with CONFLICT (A5)
    const r0 = await f.startRun('codex', 'Initial edit')
    await writeFile(join(f.projectRoot, 'README.md'), '# Archive test\n')
    await f.module.finish(r0.run.id)
    f.module.setArchiveBlockChecker((sid) => sid === f.sessionId)
    await expect(f.module.undo(r0.run.id)).rejects.toMatchObject({ code: 'CONFLICT' })
    f.module.setArchiveBlockChecker(() => false)

    // 2. Pure-chmod Undo followed by binary content edit reverts exec bit while preserving binary bytes (A16)
    const binFile = join(f.projectRoot, 'blob.bin')
    await writeFile(binFile, Buffer.from([0x00, 0x01, 0x02, 0x03]), { mode: 0o644 })
    git(f.projectRoot, ['add', 'blob.bin'])
    git(f.projectRoot, ['commit', '-m', 'add bin', '--quiet'])
    const rChmod = await f.startRun('claude', 'Chmod only')
    if (process.platform === 'win32') {
      git(f.projectRoot, ['update-index', '--chmod=+x', 'blob.bin'])
    } else {
      await chmod(binFile, 0o755)
    }
    await f.module.finish(rChmod.run.id)
    const stagedModeDiff =
      process.platform === 'win32' ? await diffStagedGitModes(f.projectRoot) : undefined
    const { files: chmodChanges } =
      stagedModeDiff ?? f.module.readPage({ changeSetId: rChmod.run.id })
    expect(chmodChanges).toHaveLength(1)
    const [blobChange] = chmodChanges
    expect(blobChange).toMatchObject({ path: 'blob.bin', kind: 'modified' })
    expect(blobChange!.before.hash).toMatch(/^[a-f0-9]{64}$/u)
    expect(blobChange!.after.hash).toBe(blobChange!.before.hash)
    const blobModes = [blobChange!.before.mode, blobChange!.after.mode].map(
      (mode) => (mode ?? 0) & 0o111,
    )
    expect(blobModes).toEqual([0, 0o111])
    const laterBin = Buffer.from([0x00, 0x99, 0x88, 0x77])
    await writeFile(binFile, laterBin)
    if (stagedModeDiff) {
      // Windows snapshots normalize regular files to 100644. Exercise Undo of a
      // mode-only entry from real Git trees against the live binary on disk.
      const root = await stat(f.projectRoot, { bigint: true })
      const unexpectedWrite = async (): Promise<never> => {
        throw new Error(`Mode-only Undo on Windows attempted a disk write in ${f.projectRoot}`)
      }
      await executeRoundUndo({
        canonicalRoot: f.projectRoot,
        rootDevice: root.dev.toString(),
        rootInode: root.ino.toString(),
        storageRoot: f.storageRoot,
        protectedLiveDbScope: await resolveProtectedLiveDbPaths(f.dbPath),
        targets: stagedModeDiff.files,
        signal: new AbortController().signal,
        deadlineAt: performance.now() + WORKSPACE_OPERATION_TIMEOUT_MS,
        captureProtectiveCheckpoint: unexpectedWrite,
        onBeforeFirstWrite: unexpectedWrite,
      })
    } else {
      await f.module.undo(rChmod.run.id)
    }
    expect(await readFile(binFile)).toEqual(laterBin)
    const undoModeEvidence =
      process.platform === 'win32'
        ? git(f.projectRoot, ['ls-files', '--stage', 'blob.bin']).split(' ')[0]
        : (await stat(binFile)).mode & 0o111
    expect(undoModeEvidence).toBe(process.platform === 'win32' ? '100755' : 0)
    if (process.platform === 'win32') git(f.projectRoot, ['update-index', '--chmod=-x', 'blob.bin'])

    // 3. Rename `readSessionDiffFile` returns real `before` content (A14) + ignored-file guard on rename restore (A12)
    const rRename = await f.startRun('codex', 'Rename orig -> moved')
    await rename(join(f.projectRoot, 'orig.ts'), join(f.projectRoot, 'moved.ts'))
    await f.module.finish(rRename.run.id)
    const beforeRenamed = await f.module.readSessionDiffFile({
      sessionId: f.sessionId,
      target: 'latest_checkpoint',
      path: 'moved.ts',
      side: 'before',
    })
    expect(beforeRenamed).toMatchObject({
      status: 'available',
      file: { content: 'export const moved = "before-content"\n' },
    })
    const cpBeforeRename = f.module.listCheckpoints({ sessionId: f.sessionId }).checkpoints.at(-2)!
    // Untrack `orig.ts` so `.gitignore` genuinely hides the local file from liveSnapshot;
    // restoring cpBeforeRename produces `renamed: moved.ts -> orig.ts` and MUST block clobbering it!
    git(f.projectRoot, ['rm', '--cached', '--quiet', 'orig.ts'])
    await writeFile(join(f.projectRoot, '.gitignore'), 'orig.ts\n')
    await writeFile(join(f.projectRoot, 'orig.ts'), 'local-ignored-secret\n')
    const renamePreview = await f.module.previewCheckpointRestore({
      sessionId: f.sessionId,
      checkpointId: cpBeforeRename.id,
    })
    expect(renamePreview.blockers.some((b) => b.includes('orig.ts'))).toBe(true)
    await expect(
      f.module.restoreCheckpoint({ sessionId: f.sessionId, checkpointId: cpBeforeRename.id }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    await rm(join(f.projectRoot, 'orig.ts'))
    await rm(join(f.projectRoot, '.gitignore'))
    git(f.projectRoot, ['reset', '--quiet', 'HEAD', '--', 'orig.ts'])

    // 4. HEAD file -> disk dir swap + nested empty sibling subdir restores cleanly (Carbon R2-1 / R2-2 / A13)
    await writeFile(join(f.projectRoot, 'dfswap'), 'head-file\n')
    git(f.projectRoot, ['add', 'dfswap'])
    git(f.projectRoot, ['commit', '-m', 'dfswap', '--quiet'])
    const rDf = await f.startRun('claude', 'Replace HEAD file with dir + empty subdir')
    await rm(join(f.projectRoot, 'dfswap'))
    await mkdir(join(f.projectRoot, 'dfswap', 'empty-sibling'), { recursive: true })
    await writeFile(join(f.projectRoot, 'dfswap', 'leaf.txt'), 'leaf\n')
    await f.module.finish(rDf.run.id)
    const cpBeforeDf = f.module.listCheckpoints({ sessionId: f.sessionId }).checkpoints.at(-2)!
    await f.module.restoreCheckpoint({ sessionId: f.sessionId, checkpointId: cpBeforeDf.id })
    expect(await readFile(join(f.projectRoot, 'dfswap'), 'utf8')).toBe('head-file\n')

    // 5. UTF-8 byte-order pagination across non-BMP + fullwidth paths (A17)
    const rUtf8 = await f.startRun('codex', 'Unicode files')
    await writeFile(join(f.projectRoot, '\uFF21.txt'), 'fullwidth-A\n')
    await writeFile(join(f.projectRoot, '\u{1F600}.txt'), 'emoji\n')
    await f.module.finish(rUtf8.run.id)
    const utf8Diff = await f.module.readSessionDiff({
      sessionId: f.sessionId,
      target: 'latest_checkpoint',
    })
    const ffIdx = utf8Diff.files.findIndex((file) => file.path === '\uFF21.txt')
    const emojiIdx = utf8Diff.files.findIndex((file) => file.path === '\u{1F600}.txt')
    expect(ffIdx).toBeGreaterThanOrEqual(0)
    expect(emojiIdx).toBeGreaterThan(ffIdx) // UTF-8: 0xEF < 0xF0

    // 6. Hardlinked live DB file inside project worktree is excluded from checkpoints (A7 / D3)
    const liveDbMod = new WorkspaceChanges(
      f.db.workspaceChangesRepository,
      f.db.sessionRepository,
      f.db.projectCatalogRepository,
      f.storageRoot,
      f.dbPath,
    )
    await liveDbMod.initialize()
    const sDbId = randomUUID()
    f.db.sessionRepository.create(
      { id: sDbId, projectId: f.projectId, title: 'DB Guard', createdAt: new Date().toISOString() },
      settings,
    )
    const dbRun = f.db.conversationRepository.beginRun({
      sessionId: sDbId,
      clientMessageId: randomUUID(),
      content: 'Run with hardlinked live DB',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run
    expect(await liveDbMod.start(dbRun, new AbortController().signal)).toBeUndefined()
    const hardlinkPath = join(f.projectRoot, 'sneaky-db-hardlink.bin')
    await link(f.dbPath, hardlinkPath)
    await writeFile(join(f.projectRoot, 'README.md'), '# After hardlink\n')
    const settledDb = await liveDbMod.finish(dbRun.id)
    expect(settledDb).toBeDefined()
    const dbPage = liveDbMod.readPage({ changeSetId: dbRun.id })
    expect(dbPage.files.some((file) => file.path === 'sneaky-db-hardlink.bin')).toBe(false)
    await rm(hardlinkPath)
    await liveDbMod.dispose()

    // 7. Orphan Git ref at next sequence self-heals on create AND gets bounded-cleaned on prune (D2)
    const nextSeq = f.db.workspaceChangesRepository.nextCheckpointSequence(f.sessionId)
    const orphanRef = `refs/pact/checkpoints/${f.sessionId}/${nextSeq}`
    const headCommit = git(f.projectRoot, ['rev-parse', 'HEAD'])
    git(f.projectRoot, ['update-ref', orphanRef, headCommit])
    const rHeal = await f.startRun('codex', 'Self-heal over orphan ref')
    await writeFile(join(f.projectRoot, 'README.md'), '# Self-healed\n')
    const healed = await f.module.finish(rHeal.run.id)
    expect(healed?.state).toBe('ready')
    const allRefsAfterHeal = git(f.projectRoot, [
      'for-each-ref',
      '--format=%(refname)',
      `refs/pact/checkpoints/${f.sessionId}`,
    ])
      .split('\n')
      .filter(Boolean)
    expect(allRefsAfterHeal).not.toContain(orphanRef)
  }, 20_000)

  it('isolates checkpoint reflogs, preserves legacy objects and restores a private file after rename', async () => {
    const f = await createFixture()

    // 1. Legacy 0107 objects/ root survives initialize() untouched for migration-backup recovery.
    const legacyBlob = join(f.storageRoot, 'objects', 'ab', 'abcdef')
    await mkdir(join(f.storageRoot, 'objects', 'ab'), { recursive: true })
    await writeFile(legacyBlob, 'legacy-before-bytes\n')
    await f.module.initialize()
    expect(await readFile(legacyBlob, 'utf8')).toBe('legacy-before-bytes\n')

    // 2. core.logAllRefUpdates=always MUST NOT create reflog files under .git/logs/refs/pact.
    git(f.projectRoot, ['config', 'core.logAllRefUpdates', 'always'])
    const rReflog = await f.startRun('codex', 'Reflog isolation turn')
    await writeFile(join(f.projectRoot, 'secret-0600.txt'), 'private-token-holder\n')
    if (process.platform !== 'win32') await chmod(join(f.projectRoot, 'secret-0600.txt'), 0o600)
    await f.module.finish(rReflog.run.id)
    const pactLogsDir = join(f.projectRoot, '.git', 'logs', 'refs', 'pact')
    await expect(readdir(pactLogsDir)).rejects.toThrow(/ENOENT/i)

    // 3. Checkpoint Restore rename preserves 0600 mode instead of widening to 0644.
    const cpWithSecret = f.module.listCheckpoints({ sessionId: f.sessionId }).checkpoints.at(-1)!
    const rRename = await f.startRun('claude', 'Rename 0600 file')
    await rename(join(f.projectRoot, 'secret-0600.txt'), join(f.projectRoot, 'secret-renamed.txt'))
    await f.module.finish(rRename.run.id)
    await f.module.restoreCheckpoint({ sessionId: f.sessionId, checkpointId: cpWithSecret.id })
    const restoredMode =
      process.platform === 'win32'
        ? 0o600
        : (await stat(join(f.projectRoot, 'secret-0600.txt'))).mode & 0o777
    expect(restoredMode).toBe(0o600)
  })

  it('ignores unchanged oversized files and refreshes a baseline after its latest ref disappears', async () => {
    const f = await createFixture()
    // 4. Pre-existing unchanged >64 MiB untracked file MUST NOT produce ghost changes on read-only turns.
    const bigPath = join(f.projectRoot, 'preexisting-huge.bin')
    await writeFile(bigPath, '')
    await truncate(bigPath, 65 * 1024 * 1024)
    const rReadOnly = await f.startRun('codex', 'Pure Q&A with pre-existing >64 MiB file')
    expect(await f.module.finish(rReadOnly.run.id)).toBeUndefined()
    expect(f.module.summary(rReadOnly.run.id)).toBeUndefined()
    await rm(bigPath)

    // 5. Missing latest checkpoint Git ref is NOT blindly reused on the next baseline.
    const latestBeforeDelete = f.module
      .listCheckpoints({ sessionId: f.sessionId })
      .checkpoints.at(-1)!
    git(f.projectRoot, ['update-ref', '-d', latestBeforeDelete.refName])
    const rFresh = await f.startRun('codex', 'Recreate baseline after external ref deletion')
    await writeFile(join(f.projectRoot, 'README.md'), '# After missing ref\n')
    const settledFresh = await f.module.finish(rFresh.run.id)
    expect(settledFresh?.preCheckpointId).not.toBe(latestBeforeDelete.id)
  })

  it('returns the stored Undo summary after filling the checkpoint retention window', async () => {
    const f = await createFixture()
    // 6. Undo after retention window fills returns authoritative post-prune summary revision.
    const roundIds: string[] = []
    for (let i = 0; i < 11; i += 1) {
      // oxlint-disable-next-line no-await-in-loop -- Sequential turns fill retention window.
      const r = await f.startRun('claude', `Fill window ${i}`)
      // oxlint-disable-next-line no-await-in-loop
      await writeFile(join(f.projectRoot, `window-${i}.txt`), `content-${i}\n`)
      // oxlint-disable-next-line no-await-in-loop
      await f.module.finish(r.run.id)
      roundIds.push(r.run.id)
    }
    const targetRoundId = roundIds.at(-2)!
    const undoneSummary = await f.module.undo(targetRoundId)
    expect(undoneSummary).toEqual(f.db.workspaceChangesRepository.summary(targetRoundId))
  }, 20_000)

  it('keeps an equal-length external edit made after recording a Run', async () => {
    const f = await createFixture()
    // 7. Equal-length external edit between turn end and Undo is detected via Git blob OID (never silently overwritten).
    const rEq = await f.startRun('codex', 'Equal-length edit turn')
    await writeFile(join(f.projectRoot, 'equal.txt'), 'aaaa\n')
    await f.module.finish(rEq.run.id)
    await writeFile(join(f.projectRoot, 'equal.txt'), 'bbbb\n')
    await expect(f.module.undo(rEq.run.id)).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await readFile(join(f.projectRoot, 'equal.txt'), 'utf8')).toBe('bbbb\n')
  })

  it('records a changed submodule Git link as non-undoable', async () => {
    const f = await createFixture()
    // 8. Submodule 160000 gitlink commit pointer advance is captured as a non-undoable change (not dropped as empty).
    const subRepo = join(f.base, 'sub-origin')
    await mkdir(subRepo, { recursive: true })
    git(subRepo, ['init', '--quiet'])
    git(subRepo, ['config', 'user.email', 'test@pact.local'])
    git(subRepo, ['config', 'user.name', 'Pact Test'])
    await writeFile(join(subRepo, 'sub.txt'), 'v1\n')
    git(subRepo, ['add', '.'])
    git(subRepo, ['commit', '-m', 'sub v1', '--quiet'])
    git(f.projectRoot, [
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '--quiet',
      subRepo,
      'vendor-sub',
    ])
    git(f.projectRoot, ['commit', '-m', 'add submodule', '--quiet'])

    const rSub = await f.startRun('codex', 'Advance submodule commit')
    await writeFile(join(f.projectRoot, 'vendor-sub', 'sub.txt'), 'v2\n')
    git(join(f.projectRoot, 'vendor-sub'), ['add', '.'])
    git(join(f.projectRoot, 'vendor-sub'), ['commit', '-m', 'sub v2', '--quiet'])
    const subSummary = await f.module.finish(rSub.run.id)
    expect(subSummary).toBeDefined()
    expect(subSummary?.fileCount).toBe(1)
    expect(subSummary?.undoableFileCount).toBe(0)
    const subPage = f.module.readPage({ changeSetId: rSub.run.id })
    expect(subPage.files[0]).toMatchObject({
      path: 'vendor-sub',
      kind: 'modified',
      undoStrategy: 'unavailable',
    })
  }, 20_000)

  it('drains overlapping finishingRuns for sequential @all runs without false overlap, blocks Undo/Restore during overlapping child-project Runs, isolates core.splitIndex on preview, and returns zero Session Diff on same-checkpoint >64 MiB snapshots', async () => {
    const f = await createFixture()

    // 1. Sequential @all pattern: fire-and-forget finish(run1) immediately followed by start(run2) MUST NOT falsely overlap.
    const r1 = await f.startRun('codex', 'First @all actor')
    await writeFile(join(f.projectRoot, 'all-1.txt'), 'actor 1\n')
    f.db.conversationRepository.applyEvent(f.sessionId, r1.run.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: 'all-t1',
      outcome: 'completed',
    })
    const finish1Promise = f.module.finish(r1.run.id)
    const r2Run = f.db.conversationRepository.beginRun({
      sessionId: f.sessionId,
      clientMessageId: randomUUID(),
      content: 'Second @all actor',
      expectedCommentsRevision: 0,
      commentIds: [],
      preserveDraftComments: true,
      agentId: 'claude',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run
    const start2Issue = await f.module.start(r2Run, new AbortController().signal)
    expect(start2Issue).toBeUndefined()
    const s1 = await finish1Promise
    await writeFile(join(f.projectRoot, 'all-2.txt'), 'actor 2\n')
    const s2 = await f.module.finish(r2Run.id)
    expect(s1?.state).toBe('ready')
    expect(s1?.undoableFileCount).toBe(1)
    expect(s2?.state).toBe('ready')
    expect(s2?.undoableFileCount).toBe(1)

    // 2. Overlapping child non-Git project Run blocks parent Git project Undo, Restore, and previewCheckpointRestore.
    const childDir = join(f.projectRoot, 'sub-app')
    await mkdir(childDir, { recursive: true })
    const childProjectId = randomUUID()
    const childSessionId = randomUUID()
    f.db.projectCatalogRepository.add({
      id: childProjectId,
      name: 'Child Subapp',
      directoryPath: childDir,
      kind: 'directory',
      createdAt: new Date().toISOString(),
    })
    f.db.sessionRepository.create(
      {
        id: childSessionId,
        projectId: childProjectId,
        title: 'Child Session',
        createdAt: new Date().toISOString(),
      },
      settings,
    )
    const childRun = f.db.conversationRepository.beginRun({
      sessionId: childSessionId,
      clientMessageId: randomUUID(),
      content: 'Child non-Git run',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run
    expect(await f.module.start(childRun, new AbortController().signal)).toBe(
      NON_GIT_UNAVAILABLE_REASON,
    )
    await expect(f.module.undo(r2Run.id)).rejects.toMatchObject({ code: 'WORKSPACE_BUSY' })
    const baselineCp = f.module.listCheckpoints({ sessionId: f.sessionId }).checkpoints[0]!
    await expect(
      f.module.restoreCheckpoint({ sessionId: f.sessionId, checkpointId: baselineCp.id }),
    ).rejects.toMatchObject({ code: 'WORKSPACE_BUSY' })
    const busyPreview = await f.module.previewCheckpointRestore({
      sessionId: f.sessionId,
      checkpointId: baselineCp.id,
    })
    expect(busyPreview.blockers.some((b) => /active Agent Run/i.test(b))).toBe(true)
    await f.module.finish(childRun.id)

    // 3. core.splitIndex=true repo MUST NOT create or mutate $GIT_DIR/sharedindex.* during previewCheckpointRestore.
    git(f.projectRoot, ['config', 'core.splitIndex', 'true'])
    git(f.projectRoot, ['update-index', '--split-index'])
    const gitDirEntriesBefore = (await readdir(join(f.projectRoot, '.git')))
      .filter((n) => n.startsWith('sharedindex.'))
      .toSorted()
    await writeFile(join(f.projectRoot, 'preview-dirty.txt'), 'dirty\n')
    await f.module.previewCheckpointRestore({
      sessionId: f.sessionId,
      checkpointId: baselineCp.id,
    })
    const gitDirEntriesAfter = (await readdir(join(f.projectRoot, '.git')))
      .filter((n) => n.startsWith('sharedindex.'))
      .toSorted()
    expect(gitDirEntriesAfter).toEqual(gitDirEntriesBefore)
    await rm(join(f.projectRoot, 'preview-dirty.txt'))

    // 4. Same-checkpoint identity with a >64 MiB skipped file returns zero cumulative Session Diff.
    const sBigId = randomUUID()
    f.db.sessionRepository.create(
      {
        id: sBigId,
        projectId: f.projectId,
        title: 'Big File Session',
        createdAt: new Date().toISOString(),
      },
      settings,
    )
    const hugeFile = join(f.projectRoot, 'session-huge.bin')
    await writeFile(hugeFile, '')
    await truncate(hugeFile, 65 * 1024 * 1024)
    const bigRun = f.db.conversationRepository.beginRun({
      sessionId: sBigId,
      clientMessageId: randomUUID(),
      content: 'Read-only turn with huge file',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run
    expect(await f.module.start(bigRun, new AbortController().signal)).toBeUndefined()
    expect(await f.module.finish(bigRun.id)).toBeUndefined()
    const sameCpDiff = await f.module.readSessionDiff({
      sessionId: sBigId,
      target: 'latest_checkpoint',
    })
    expect(sameCpDiff.fileCount).toBe(0)
    expect(sameCpDiff.files).toEqual([])
    await rm(hugeFile)
  }, 20_000)

  describe('Carbon C1/C2/C4 checkpoint budget and CRLF invariants', () => {
    let f: Awaited<ReturnType<typeof createFixture>>

    beforeEach(async () => {
      f = await createFixture()
    })

    it('fixes Carbon C1/C2/C4: does not count full tracked repo into 1 GiB round budget under .gitattributes, preserves CRLF under core.autocrlf=true, and protects active card during sequential single-file Undo near retention edge', async () => {
      // C1: Under `.gitattributes`, full raw scan MUST NOT fail when total tracked repo size exceeds maxRoundBytes,
      // and repeated captures reuse verified stat->rawBlobOid cache cleanly even after `git gc`.
      await writeFile(join(f.projectRoot, '.gitattributes'), '* text=auto\n')
      await writeFile(join(f.projectRoot, 'asset-a.txt'), 'a'.repeat(120 * 1024))
      await writeFile(join(f.projectRoot, 'asset-b.txt'), 'b'.repeat(120 * 1024))
      git(f.projectRoot, ['add', '.'])
      git(f.projectRoot, ['commit', '-m', 'add gitattributes and assets', '--quiet'])
      const snap1 = await captureTreeSnapshot(
        f.projectRoot,
        f.storageRoot,
        new AbortController().signal,
        {
          maxRoundBytes: 100 * 1024,
        },
      )
      const snap2 = await captureTreeSnapshot(
        f.projectRoot,
        f.storageRoot,
        new AbortController().signal,
        {
          maxRoundBytes: 100 * 1024,
        },
      )
      expect(snap2.treeOid).toBe(snap1.treeOid)

      // C2: Under `core.autocrlf=true` (without `.gitattributes`), editing 1 line of a CRLF file produces
      // a 1-line diff (not whole-file rewrite) and Undo restores exact CRLF bytes.
      await rm(join(f.projectRoot, '.gitattributes'))
      git(f.projectRoot, ['rm', '--quiet', '.gitattributes'])
      git(f.projectRoot, ['config', '--local', 'core.autocrlf', 'true'])
      const crlfOriginal = 'line1\r\nline2\r\nline3\r\nline4\r\nline5\r\n'
      await writeFile(join(f.projectRoot, 'crlf.txt'), crlfOriginal)
      git(f.projectRoot, ['add', 'crlf.txt'])
      git(f.projectRoot, ['commit', '-m', 'commit crlf under autocrlf', '--quiet'])
      // Re-checkout so HEAD has LF blob while disk has CRLF with clean index stat cache.
      await rm(join(f.projectRoot, 'crlf.txt'))
      git(f.projectRoot, ['checkout', '--', 'crlf.txt'])
      expect(await readFile(join(f.projectRoot, 'crlf.txt'), 'utf8')).toBe(crlfOriginal)

      const rCrlf = await f.startRun('codex', 'Edit 1 line in CRLF file')
      await writeFile(
        join(f.projectRoot, 'crlf.txt'),
        'line1\r\nline2\r\nline3-edited\r\nline4\r\nline5\r\n',
      )
      const crlfSummary = await f.module.finish(rCrlf.run.id)
      expect(crlfSummary?.additions).toBe(1)
      expect(crlfSummary?.deletions).toBe(1)
      await f.module.undo(rCrlf.run.id)
      expect(await readFile(join(f.projectRoot, 'crlf.txt'), 'utf8')).toBe(crlfOriginal)
      git(f.projectRoot, ['config', '--local', '--unset', 'core.autocrlf'])

      // C4: Sequential single-file Undo on a 3-file card near the 10-slot retention edge MUST NOT prune its own checkpoints.
      const rMulti = await f.startRun('claude', 'Create 3 files')
      await writeFile(join(f.projectRoot, 'm1.txt'), 'one\n')
      await writeFile(join(f.projectRoot, 'm2.txt'), 'two\n')
      await writeFile(join(f.projectRoot, 'm3.txt'), 'three\n')
      await f.module.finish(rMulti.run.id)
      for (let i = 0; i < 9; i += 1) {
        // oxlint-disable-next-line no-await-in-loop -- Fill session retention to the edge of rMulti.
        const rPad = await f.startRun('codex', `Pad turn ${i}`)
        // oxlint-disable-next-line no-await-in-loop
        await writeFile(join(f.projectRoot, `pad-${i}.txt`), `pad ${i}\n`)
        // oxlint-disable-next-line no-await-in-loop
        await f.module.finish(rPad.run.id)
      }
      const afterM1 = await f.module.undo(rMulti.run.id, undefined, 'm1.txt')
      expect(afterM1.undoableFileCount).toBe(2)
      const afterM2 = await f.module.undo(rMulti.run.id, undefined, 'm2.txt')
      expect(afterM2.undoableFileCount).toBe(1)
      const afterM3 = await f.module.undo(rMulti.run.id, undefined, 'm3.txt')
      expect(afterM3.state).toBe('undone')
      expect(afterM3.undoableFileCount).toBe(0)
    }, 20_000)
  })

  it('skips Git snapshots, file-change recording, and concurrent overlap marking for read-only turns', async () => {
    const f = await createFixture()

    // 1. A read-only turn (e.g., /plan, plan_review, /review, or a read-only role) never creates checkpoints
    //    and never captures unrelated external disk edits made during the turn.
    const readOnlyRun = f.db.conversationRepository.beginRun({
      sessionId: f.sessionId,
      clientMessageId: randomUUID(),
      content: '/plan Outline changes without editing files',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run
    expect(await f.module.start(readOnlyRun, new AbortController().signal)).toBeUndefined()
    await writeFile(join(f.projectRoot, 'external-during-plan.txt'), 'external edit\n')
    f.db.conversationRepository.applyEvent(f.sessionId, readOnlyRun.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: 'ro-t1',
      outcome: 'completed',
    })
    expect(await f.module.finish(readOnlyRun.id)).toBeUndefined()
    expect(f.module.summary(readOnlyRun.id)).toBeUndefined()
    expect(f.module.listCheckpoints({ sessionId: f.sessionId }).checkpoints).toEqual([])

    // 2. A concurrent read-only turn in another session on the same checkout MUST NOT mark a writable
    //    turn as overlapped or disable per-round Undo.
    const siblingSessionId = randomUUID()
    f.db.sessionRepository.create(
      {
        id: siblingSessionId,
        projectId: f.projectId,
        title: 'Concurrent Plan Session',
        createdAt: new Date().toISOString(),
      },
      settings,
    )
    const siblingReadOnlyRun = f.db.conversationRepository.beginRun({
      sessionId: siblingSessionId,
      clientMessageId: randomUUID(),
      content: 'Read-only specialist review',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'claude',
      roleId: BUILTIN_ADVISOR_ROLE_ID,
      roleCapability: 'read_only',
      turnWriteAccess: 'read_only',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run
    expect(await f.module.start(siblingReadOnlyRun, new AbortController().signal)).toBeUndefined()

    const writable = await f.startRun('codex', 'Implement feature')
    await writeFile(join(f.projectRoot, 'feature.txt'), 'implemented\n')
    const writableSummary = await f.module.finish(writable.run.id)
    expect(await f.module.finish(siblingReadOnlyRun.id)).toBeUndefined()

    expect(writableSummary).toMatchObject({
      state: 'ready',
      fileCount: 1,
      undoableFileCount: 1,
    })
    expect(writableSummary?.undoUnavailableReason).toBeNull()
    expect(f.module.summary(siblingReadOnlyRun.id)).toBeUndefined()
  }, 20_000)

  it('rejects remoteRestricted checkpoint restore touching .env BEFORE creating any protective checkpoint', async () => {
    const f = await createFixture()
    const run = await f.startRun('codex', 'Touch env')
    await writeFile(join(f.projectRoot, '.env'), 'TOKEN=abc\n')
    await f.module.finish(run.run.id)

    const beforeCheckpoints = f.module.listCheckpoints({ sessionId: f.sessionId }).checkpoints
    const target = beforeCheckpoints.find((cp) => cp.kind === 'task_baseline')
    expect(target).toBeDefined()

    await expect(
      f.module.restoreCheckpoint({ sessionId: f.sessionId, checkpointId: target!.id }, undefined, {
        remoteRestricted: true,
      }),
    ).rejects.toThrow(/sensitive|blocked|env/iu)

    // No protective_restore checkpoint may be created when remote preflight rejects restricted paths
    const afterCheckpoints = f.module.listCheckpoints({ sessionId: f.sessionId }).checkpoints
    expect(afterCheckpoints.map((cp) => cp.id)).toEqual(beforeCheckpoints.map((cp) => cp.id))
    expect(afterCheckpoints.some((cp) => cp.kind === 'protective_restore')).toBe(false)
  }, 20_000)

  it('M3 R51-R52: allows in-place prepareHandoffBoundary slot inheritance at 5/5 RECORDING_RUNS while still blocking a 6th independent checkout', async () => {
    const f = await createFixture()
    const extraRepos: string[] = []
    const extraRunIds: string[] = []
    try {
      // Fill slot #1 on primary fixture
      const r1 = await f.startRun('claude', 'Slot 1 run 1')
      // Fill slots #2..#5 on 4 independent Git repos sharing the same WorkspaceChanges owner
      const slotDirs = [2, 3, 4, 5].map((i) => ({ i, repoDir: join(f.base, `repo-${i}`) }))
      await Promise.all(
        slotDirs.map(({ repoDir }) =>
          copyDirectory(templateGitRepo!, repoDir, { recursive: true }),
        ),
      )
      const extraStarted = slotDirs.map(({ i, repoDir }) => {
        extraRepos.push(repoDir)
        const pid = randomUUID()
        const sid = randomUUID()
        const now = new Date().toISOString()
        f.db.projectCatalogRepository.add({
          id: pid,
          name: `Repo ${i}`,
          directoryPath: repoDir,
          kind: 'git',
          createdAt: now,
        })
        f.db.sessionRepository.create(
          { id: sid, projectId: pid, title: `Session ${i}`, createdAt: now },
          settings,
        )
        return f.db.conversationRepository.beginRun({
          sessionId: sid,
          clientMessageId: randomUUID(),
          content: `Slot ${i}`,
          expectedCommentsRevision: 0,
          commentIds: [],
          agentId: 'claude',
          roleCapability: 'write',
          turnWriteAccess: 'write',
          settingsRevision: 1,
          model: null,
          effort: null,
        }).run
      })
      const startIssues = await Promise.all(
        extraStarted.map((run) => f.module.start(run, new AbortController().signal)),
      )
      for (const issue of startIssues) expect(issue).toBeUndefined()
      for (const run of extraStarted) extraRunIds.push(run.id)
      expect(f.module.recordingOwners().size).toBe(5)

      // 6th independent checkout MUST be blocked for recording capacity (R52)
      const repo6 = join(f.base, 'repo-6')
      await copyDirectory(templateGitRepo!, repo6, { recursive: true })
      extraRepos.push(repo6)
      const pid6 = randomUUID()
      const sid6 = randomUUID()
      const now6 = new Date().toISOString()
      f.db.projectCatalogRepository.add({
        id: pid6,
        name: 'Repo 6',
        directoryPath: repo6,
        kind: 'git',
        createdAt: now6,
      })
      f.db.sessionRepository.create(
        { id: sid6, projectId: pid6, title: 'Session 6', createdAt: now6 },
        settings,
      )
      const run6 = f.db.conversationRepository.beginRun({
        sessionId: sid6,
        clientMessageId: randomUUID(),
        content: 'Slot 6 blocked',
        expectedCommentsRevision: 0,
        commentIds: [],
        agentId: 'claude',
        roleCapability: 'write',
        turnWriteAccess: 'write',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      expect(await f.module.start(run6, new AbortController().signal)).toMatch(
        /concurrent|recording|limit/iu,
      )

      // Meanwhile slot #1's in-place handoff R1 -> R2 succeeds at 5/5 capacity (R51)
      f.db.conversationRepository.applyEvent(f.sessionId, r1.run.id, {
        type: 'turn.started',
        agentId: 'claude',
        turnId: 'turn-1',
      })
      f.db.conversationRepository.applyEvent(f.sessionId, r1.run.id, {
        type: 'turn.completed',
        agentId: 'claude',
        turnId: 'turn-1',
        outcome: 'completed',
      })
      await writeFile(join(f.projectRoot, 'handoff.txt'), 'at-5-of-5\n')
      const r2 = f.db.conversationRepository.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: 'Slot 1 run 2 handoff',
        expectedCommentsRevision: f.db.conversationRepository.read(f.sessionId).commentsRevision,
        commentIds: [],
        agentId: 'claude',
        roleCapability: 'write',
        turnWriteAccess: 'write',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      const boundary = await f.module.prepareHandoffBoundary(
        r1.run.id,
        r2,
        true,
        new AbortController().signal,
      )
      boundary.commit((persist) => {
        persist()
      })
      expect(f.module.recordingOwners().size).toBe(5)
      expect(f.module.recordingOwners().has(r2.id)).toBe(true)
      expect(f.module.recordingOwners().has(r1.run.id)).toBe(false)
      expect(f.db.workspaceChangesRepository.find(r1.run.id)?.postTreeOid).toBe(
        f.db.workspaceChangesRepository.find(r2.id)?.preTreeOid,
      )
      await f.module.finish(r2.id)
    } finally {
      await Promise.all(extraRunIds.map((id) => f.module.finish(id).catch(() => undefined)))
    }
  }, 30_000)

  it('Astra R1 (A7 + Advisory A1): prunes checkpoints post-commit to <= 12 and verifies reused preCheckpointId hidden refs', async () => {
    const f = await createFixture()
    let prev = (await f.startRun('claude', 'Handoff round 0')).run
    for (let i = 1; i <= 13; i++) {
      f.db.conversationRepository.applyEvent(f.sessionId, prev.id, {
        type: 'turn.started',
        agentId: 'claude',
        turnId: `t-${i}`,
      })
      f.db.conversationRepository.applyEvent(f.sessionId, prev.id, {
        type: 'turn.completed',
        agentId: 'claude',
        turnId: `t-${i}`,
        outcome: 'completed',
      })
      // oxlint-disable-next-line no-await-in-loop -- Sequential handoff rounds mutate the same checkout.
      await writeFile(join(f.projectRoot, 'src', 'app.ts'), `handoff edit ${i}\n`)
      const next = f.db.conversationRepository.beginRun({
        sessionId: f.sessionId,
        clientMessageId: randomUUID(),
        content: `Handoff round ${i}`,
        expectedCommentsRevision: f.db.conversationRepository.read(f.sessionId).commentsRevision,
        commentIds: [],
        agentId: 'claude',
        roleCapability: 'write',
        turnWriteAccess: 'write',
        settingsRevision: 1,
        model: null,
        effort: null,
      }).run
      // oxlint-disable-next-line no-await-in-loop -- Each handoff boundary depends on the previous committed run.
      const boundary = await f.module.prepareHandoffBoundary(
        prev.id,
        next,
        true,
        new AbortController().signal,
      )
      boundary.commit((persist) => {
        persist()
      })
      prev = next
    }
    // Advisory A1: delete prev's preCheckpointId hidden ref externally and hand off with zero edits -> must restage a fresh valid ref!
    const currentSet = f.db.workspaceChangesRepository.find(prev.id)!
    const prevCp = f.db.workspaceChangesRepository.findCheckpoint(
      f.sessionId,
      currentSet.preCheckpointId!,
    )!
    git(f.projectRoot, ['update-ref', '-d', prevCp.refName])
    f.db.conversationRepository.applyEvent(f.sessionId, prev.id, {
      type: 'turn.started',
      agentId: 'claude',
      turnId: 't-no-edit',
    })
    f.db.conversationRepository.applyEvent(f.sessionId, prev.id, {
      type: 'turn.completed',
      agentId: 'claude',
      turnId: 't-no-edit',
      outcome: 'completed',
    })
    const finalRun = f.db.conversationRepository.beginRun({
      sessionId: f.sessionId,
      clientMessageId: randomUUID(),
      content: 'Zero-edit handoff after deleted ref',
      expectedCommentsRevision: f.db.conversationRepository.read(f.sessionId).commentsRevision,
      commentIds: [],
      agentId: 'claude',
      roleCapability: 'write',
      turnWriteAccess: 'write',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run
    const reverifyBoundary = await f.module.prepareHandoffBoundary(
      prev.id,
      finalRun,
      true,
      new AbortController().signal,
    )
    reverifyBoundary.commit((persist) => {
      persist()
    })
    const finalSet = f.db.workspaceChangesRepository.find(finalRun.id)!
    expect(finalSet.preCheckpointId).not.toBe(prevCp.id)
    const restagedCp = f.db.workspaceChangesRepository.findCheckpoint(
      f.sessionId,
      finalSet.preCheckpointId!,
    )!
    expect(
      execFileSync('git', ['rev-parse', '--verify', restagedCp.refName], {
        cwd: f.projectRoot,
        encoding: 'utf8',
      }).trim(),
    ).toBe(restagedCp.commitOid)
    // Finish finalRun with zero edits -> post-commit prune from 13+ handoffs must cap retained checkpoints at <= 12!
    await f.module.dispose()
    const retained = f.db.workspaceChangesRepository.listCheckpointsPage(f.sessionId, 100)
    expect(retained.checkpoints.length).toBeLessThanOrEqual(12)
  }, 30_000)

  it('R04/R05/R06/R07/R08: captureTreeSnapshot zero-write clean raw scan with .gitattributes + untracked DB, CRLF delta, POSIX chmod, symlink, tracked DB exclusion, and locked start root callback', async () => {
    const f = await createFixture()
    const { clearRawBlobCache, verifyGitWorktreeRoot } = await import('./git-checkpoint-store.js')

    // Commit .gitattributes (* text=auto eol=lf), a script, and a symlink into HEAD.
    await writeFile(join(f.projectRoot, '.gitattributes'), '* text=auto eol=lf\n', 'utf8')
    await writeFile(join(f.projectRoot, 'sample.txt'), 'line1\nline2\n', 'utf8')
    await symlink('sample.txt', join(f.projectRoot, 'sample-link.txt'))
    await writeFile(join(f.projectRoot, '.gitignore'), '.pact-data/\n', 'utf8')
    execFileSync('git', ['add', '.gitattributes', 'sample.txt', 'sample-link.txt', '.gitignore'], {
      cwd: f.projectRoot,
    })
    execFileSync('git', ['commit', '-m', 'add gitattributes and symlink'], { cwd: f.projectRoot })

    // Place an untracked/gitignored live DB inside the worktree.
    const dbDir = join(f.projectRoot, '.pact-data', 'dev')
    await mkdir(dbDir, { recursive: true })
    const liveDbPath = join(dbDir, 'pact.sqlite')
    await writeFile(liveDbPath, 'sqlite-bytes', 'utf8')
    const protectedDb = await resolveProtectedLiveDbPaths(liveDbPath)

    const verified = await verifyGitWorktreeRoot(f.projectRoot, new AbortController().signal, {
      allowSubdirectory: true,
      requireCanonicalMatch: true,
    })

    // 1. Clean repo with .gitattributes + gitignored live DB returns headSubtreeOid with ZERO temp index writes.
    clearRawBlobCache()
    const indexDir = join(f.storageRoot, 'git-index')
    await rm(indexDir, { recursive: true, force: true })
    const cleanSnap = await captureTreeSnapshot(
      verified.scopeRoot,
      f.storageRoot,
      new AbortController().signal,
      {
        topLevel: verified.topLevel,
        repoPrefix: verified.repoPrefix,
        gitDir: verified.gitDir,
        gitCommonDir: verified.gitCommonDir,
        gitObjectsDir: verified.gitObjectsDir,
        protectedLiveDbScope: protectedDb,
      },
    )
    expect(cleanSnap.treeOid).toBe(cleanSnap.headSubtreeOid)
    expect(cleanSnap.incomplete).toBe(false)
    // Zero temp index directory created on the zero-write clean fast path!
    await expect(stat(indexDir)).rejects.toThrow(/ENOENT/u)
    await cleanSnap.cleanup()

    // 2. Raw CRLF drift under `* text=auto eol=lf` MUST still be detected and persisted as raw bytes.
    await writeFile(join(f.projectRoot, 'sample.txt'), 'line1\r\nline2\r\n', 'utf8')
    const crlfSnap = await captureTreeSnapshot(
      verified.scopeRoot,
      f.storageRoot,
      new AbortController().signal,
      {
        topLevel: verified.topLevel,
        repoPrefix: verified.repoPrefix,
        gitDir: verified.gitDir,
        gitCommonDir: verified.gitCommonDir,
        gitObjectsDir: verified.gitObjectsDir,
        protectedLiveDbScope: protectedDb,
      },
    )
    expect(crlfSnap.treeOid).not.toBe(crlfSnap.headSubtreeOid)
    const rawBlob = execFileSync('git', ['show', `${crlfSnap.treeOid}:sample.txt`], {
      cwd: f.projectRoot,
    })
    expect(rawBlob.toString('utf8')).toBe('line1\r\nline2\r\n')
    await crlfSnap.cleanup()

    // Restore LF and verify POSIX chmod +x is captured without returning headSubtreeOid.
    await writeFile(join(f.projectRoot, 'sample.txt'), 'line1\nline2\n', 'utf8')
    const verifyPosixChmodCapture = async (): Promise<boolean> => {
      if (process.platform === 'win32') return true
      await chmod(join(f.projectRoot, 'sample.txt'), 0o755)
      const chmodSnap = await captureTreeSnapshot(
        verified.scopeRoot,
        f.storageRoot,
        new AbortController().signal,
        {
          topLevel: verified.topLevel,
          repoPrefix: verified.repoPrefix,
          gitDir: verified.gitDir,
          gitCommonDir: verified.gitCommonDir,
          gitObjectsDir: verified.gitObjectsDir,
          protectedLiveDbScope: protectedDb,
        },
      )
      const modeLine = execFileSync('git', ['ls-tree', chmodSnap.treeOid, 'sample.txt'], {
        cwd: f.projectRoot,
        encoding: 'utf8',
      })
      const ok =
        chmodSnap.treeOid !== chmodSnap.headSubtreeOid && modeLine.startsWith('100755 blob ')
      await chmodSnap.cleanup()
      await chmod(join(f.projectRoot, 'sample.txt'), 0o644)
      return ok
    }
    expect(await verifyPosixChmodCapture()).toBe(true)

    // 3. Protected live DB tracked in HEAD MUST still be excluded from captured treeOid.
    execFileSync('git', ['add', '-f', '.pact-data/dev/pact.sqlite'], { cwd: f.projectRoot })
    execFileSync('git', ['commit', '-m', 'accidentally track db'], { cwd: f.projectRoot })
    clearRawBlobCache()
    const trackedDbSnap = await captureTreeSnapshot(
      verified.scopeRoot,
      f.storageRoot,
      new AbortController().signal,
      {
        topLevel: verified.topLevel,
        repoPrefix: verified.repoPrefix,
        gitDir: verified.gitDir,
        gitCommonDir: verified.gitCommonDir,
        gitObjectsDir: verified.gitObjectsDir,
        protectedLiveDbScope: protectedDb,
      },
    )
    expect(trackedDbSnap.treeOid).not.toBe(trackedDbSnap.headSubtreeOid)
    const treeListing = execFileSync(
      'git',
      ['ls-tree', '-r', '--name-only', trackedDbSnap.treeOid],
      {
        cwd: f.projectRoot,
        encoding: 'utf8',
      },
    )
    expect(treeListing).not.toContain('pact.sqlite')
    await trackedDbSnap.cleanup()

    // 4. WorkspaceChangesService.start() invokes onVerifiedRoot once inside the lock and rethrows when requested.
    let verifiedCallbackCount = 0
    const run = f.db.conversationRepository.beginRun({
      sessionId: f.sessionId,
      clientMessageId: randomUUID(),
      content: 'verify locked root callback',
      expectedCommentsRevision: f.db.conversationRepository.read(f.sessionId).commentsRevision,
      commentIds: [],
      agentId: 'claude',
      roleCapability: 'write',
      turnWriteAccess: 'write',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run
    const startIssue = await f.module.start(run, new AbortController().signal, true, {
      onVerifiedRoot: (root) => {
        verifiedCallbackCount += 1
        expect(root.gitCommonDir).toBe(verified.gitCommonDir)
      },
      rethrowRootVerificationError: true,
    })
    expect(startIssue).toBeUndefined()
    expect(verifiedCallbackCount).toBe(1)

    // Re-entrant start() on an already-recording run MUST still invoke onVerifiedRoot!
    await f.module.start(run, new AbortController().signal, true, {
      onVerifiedRoot: (root) => {
        verifiedCallbackCount += 1
        expect(root.gitCommonDir).toBe(verified.gitCommonDir)
      },
      rethrowRootVerificationError: true,
    })
    expect(verifiedCallbackCount).toBe(2)

    // 5. Subdir dbDir with ordinary tracked files (non-DB) stays on clean fast-path;
    //    case-variant tracked DB file on macOS/Windows forces exclusion; failed root verification
    //    on a second run never pollutes active Run A's overlap/Undo state!
    const nonDbDir = join(f.projectRoot, 'data-dir')
    await mkdir(nonDbDir, { recursive: true })
    await writeFile(join(nonDbDir, 'notes.txt'), 'tracked ordinary file\n', 'utf8')
    execFileSync('git', ['rm', '-f', '--cached', '.pact-data/dev/pact.sqlite'], {
      cwd: f.projectRoot,
    })
    execFileSync('git', ['add', 'data-dir/notes.txt'], { cwd: f.projectRoot })
    execFileSync('git', ['commit', '-m', 'untrack db and add ordinary file in data-dir'], {
      cwd: f.projectRoot,
    })
    const untrackedDbInDataDir = join(nonDbDir, 'local.sqlite')
    await writeFile(untrackedDbInDataDir, 'live-db', 'utf8')
    const dataDirProtectedDb = await resolveProtectedLiveDbPaths(untrackedDbInDataDir)
    clearRawBlobCache()
    const cleanDataDirSnap = await captureTreeSnapshot(
      verified.scopeRoot,
      f.storageRoot,
      new AbortController().signal,
      {
        topLevel: verified.topLevel,
        repoPrefix: verified.repoPrefix,
        gitDir: verified.gitDir,
        gitCommonDir: verified.gitCommonDir,
        gitObjectsDir: verified.gitObjectsDir,
        protectedLiveDbScope: dataDirProtectedDb,
      },
    )
    expect(cleanDataDirSnap.treeOid).toBe(cleanDataDirSnap.headSubtreeOid)
    await cleanDataDirSnap.cleanup()

    const checkCaseVariantTrackedDb = async (): Promise<boolean> => {
      if (process.platform !== 'darwin' && process.platform !== 'win32') return true
      execFileSync('git', ['add', '-f', 'data-dir/local.sqlite'], { cwd: f.projectRoot })
      execFileSync(
        'git',
        [
          'update-index',
          '--add',
          '--cacheinfo',
          `100644,${execFileSync('git', ['hash-object', '-w', 'data-dir/local.sqlite'], { cwd: f.projectRoot, encoding: 'utf8' }).trim()},data-dir/LOCAL.SQLITE`,
        ],
        { cwd: f.projectRoot },
      )
      // Also create a case-variant WAL sidecar AFTER resolveProtectedLiveDbPaths ran (absent from
      // scope.fileIds!) and track it in HEAD so full raw scan must exclude it purely by case-aware path!
      await writeFile(join(nonDbDir, 'LOCAL.SQLITE-WAL'), 'live-wal-post-startup-bytes', 'utf8')
      execFileSync(
        'git',
        [
          'update-index',
          '--add',
          '--cacheinfo',
          `100644,${execFileSync('git', ['hash-object', '-w', 'data-dir/LOCAL.SQLITE-WAL'], { cwd: f.projectRoot, encoding: 'utf8' }).trim()},data-dir/LOCAL.SQLITE-WAL`,
        ],
        { cwd: f.projectRoot },
      )
      execFileSync('git', ['rm', '-f', '--cached', 'data-dir/local.sqlite'], { cwd: f.projectRoot })
      execFileSync('git', ['commit', '-m', 'track uppercase db and post-startup wal variant'], {
        cwd: f.projectRoot,
      })
      clearRawBlobCache()
      const snap = await captureTreeSnapshot(
        verified.scopeRoot,
        f.storageRoot,
        new AbortController().signal,
        {
          topLevel: verified.topLevel,
          repoPrefix: verified.repoPrefix,
          gitDir: verified.gitDir,
          gitCommonDir: verified.gitCommonDir,
          gitObjectsDir: verified.gitObjectsDir,
          protectedLiveDbScope: dataDirProtectedDb,
        },
      )
      const listing = execFileSync('git', ['ls-tree', '-r', '--name-only', snap.treeOid], {
        cwd: f.projectRoot,
        encoding: 'utf8',
      })
      const excluded =
        snap.treeOid !== snap.headSubtreeOid &&
        !listing.toLowerCase().includes('local.sqlite') &&
        !listing.toLowerCase().includes('local.sqlite-wal')
      await snap.cleanup()
      return excluded
    }
    expect(await checkCaseVariantTrackedDb()).toBe(true)

    await f.module.dispose()
  }, 30_000)

  it('R06: reuses RawTreeBaseline with zero temp-index rebuild on unchanged CRLF worktrees and matches cold treeOid across edits, deletes, and file-to-dir swaps', async () => {
    const f = await createFixture()
    const { clearRawBlobCache, verifyGitWorktreeRoot } = await import('./git-checkpoint-store.js')

    await writeFile(
      join(f.projectRoot, '.gitattributes'),
      '* text=auto\n*.sh text eol=lf\n',
      'utf8',
    )
    await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        writeFile(
          join(f.projectRoot, `f-${String(i).padStart(2, '0')}.txt`),
          `line-a-${i}\nline-b-${i}\n`,
          'utf8',
        ),
      ),
    )
    const scriptPath = join(f.projectRoot, 'run.sh')
    await writeFile(scriptPath, '#!/bin/sh\necho ok\n', 'utf8')
    if (process.platform !== 'win32') await chmod(scriptPath, 0o755)
    execFileSync('git', ['add', '.'], { cwd: f.projectRoot })
    execFileSync('git', ['update-index', '--chmod=+x', 'run.sh'], { cwd: f.projectRoot })
    execFileSync('git', ['commit', '-m', 'seed 40 LF files and executable script'], {
      cwd: f.projectRoot,
    })

    // Simulate a Windows core.autocrlf=true checkout where tracked text files have CRLF on disk
    // while HEAD stores LF blob OIDs (100% raw-byte divergence from HEAD).
    await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        writeFile(
          join(f.projectRoot, `f-${String(i).padStart(2, '0')}.txt`),
          `line-a-${i}\r\nline-b-${i}\r\n`,
          'utf8',
        ),
      ),
    )

    const verified = await verifyGitWorktreeRoot(f.projectRoot, new AbortController().signal, {
      allowSubdirectory: true,
      requireCanonicalMatch: true,
    })
    const snapOpts = {
      topLevel: verified.topLevel,
      repoPrefix: verified.repoPrefix,
      gitDir: verified.gitDir,
      gitCommonDir: verified.gitCommonDir,
      gitObjectsDir: verified.gitObjectsDir,
    }
    const indexDir = join(f.storageRoot, 'git-index')

    // Turn 1: cold CRLF scan triggers probe bailout (single pass) and caches RawTreeBaseline.
    clearRawBlobCache()
    const turn1 = await captureTreeSnapshot(
      verified.scopeRoot,
      f.storageRoot,
      new AbortController().signal,
      snapOpts,
    )
    expect(turn1.treeOid).not.toBe(turn1.headSubtreeOid)
    expect(
      execFileSync('git', ['show', `${turn1.treeOid}:f-00.txt`], { cwd: f.projectRoot }).toString(
        'utf8',
      ),
    ).toBe('line-a-0\r\nline-b-0\r\n')
    expect(
      execFileSync('git', ['ls-tree', turn1.treeOid, 'run.sh'], {
        cwd: f.projectRoot,
        encoding: 'utf8',
      }).startsWith('100755 blob '),
    ).toBe(true)
    await turn1.cleanup()

    // Turn 2: unchanged CRLF worktree MUST hit RawTreeBaseline with zero temp-index creation!
    await rm(indexDir, { recursive: true, force: true })
    const turn2 = await captureTreeSnapshot(
      verified.scopeRoot,
      f.storageRoot,
      new AbortController().signal,
      snapOpts,
    )
    expect(turn2.treeOid).toBe(turn1.treeOid)
    expect(turn2.incomplete).toBe(false)
    await expect(stat(indexDir)).rejects.toThrow(/ENOENT/u)
    await turn2.cleanup()

    // Turn 3: edit 1 file out of 40 -> incremental baseline tree MUST match cold uncached treeOid.
    await writeFile(join(f.projectRoot, 'f-07.txt'), 'edited-7\r\nline-b-7\r\n', 'utf8')
    const turn3Incremental = await captureTreeSnapshot(
      verified.scopeRoot,
      f.storageRoot,
      new AbortController().signal,
      snapOpts,
    )
    expect(turn3Incremental.treeOid).not.toBe(turn1.treeOid)
    clearRawBlobCache()
    const turn3Cold = await captureTreeSnapshot(
      verified.scopeRoot,
      f.storageRoot,
      new AbortController().signal,
      snapOpts,
    )
    expect(turn3Incremental.treeOid).toBe(turn3Cold.treeOid)
    await turn3Incremental.cleanup()
    await turn3Cold.cleanup()

    // Turn 4: delete a file + replace another file with a directory -> incremental MUST match cold!
    await rm(join(f.projectRoot, 'f-01.txt'))
    await rm(join(f.projectRoot, 'f-02.txt'))
    await mkdir(join(f.projectRoot, 'f-02.txt'), { recursive: true })
    await writeFile(join(f.projectRoot, 'f-02.txt', 'nested.txt'), 'nested\r\n', 'utf8')
    const turn4Incremental = await captureTreeSnapshot(
      verified.scopeRoot,
      f.storageRoot,
      new AbortController().signal,
      snapOpts,
    )
    clearRawBlobCache()
    const turn4Cold = await captureTreeSnapshot(
      verified.scopeRoot,
      f.storageRoot,
      new AbortController().signal,
      snapOpts,
    )
    expect(turn4Incremental.treeOid).toBe(turn4Cold.treeOid)
    await turn4Incremental.cleanup()
    await turn4Cold.cleanup()

    await f.module.dispose()
  }, 30_000)

  it('R06 (Review F1/F2 + Adv2b): preserves 160000 submodule gitlinks across file/symlink/plain-dir D/F swaps and keeps colocated protected DB zero-write fast path', async () => {
    const f = await createFixture()
    const { clearRawBlobCache, verifyGitWorktreeRoot } = await import('./git-checkpoint-store.js')

    await writeFile(join(f.projectRoot, '.gitattributes'), '* text=auto\n', 'utf8')
    await writeFile(join(f.projectRoot, 'tracked.txt'), 'a\nb\n', 'utf8')

    // Seed a real nested git repo as a committed 160000 submodule (`sub`).
    const subDir = join(f.projectRoot, 'sub')
    await mkdir(subDir, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: subDir })
    execFileSync('git', ['config', 'user.email', 'sub@pact.local'], { cwd: subDir })
    execFileSync('git', ['config', 'user.name', 'Sub Test'], { cwd: subDir })
    await writeFile(join(subDir, 'inner.txt'), 'sub-v1\n', 'utf8')
    execFileSync('git', ['add', 'inner.txt'], { cwd: subDir })
    execFileSync('git', ['commit', '--quiet', '-m', 'sub initial'], { cwd: subDir })
    const subCommitOid = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: subDir,
      encoding: 'utf8',
    }).trim()

    execFileSync('git', ['add', '.gitattributes', 'tracked.txt', 'sub'], { cwd: f.projectRoot })
    execFileSync('git', ['commit', '--quiet', '-m', 'commit submodule'], { cwd: f.projectRoot })

    // Colocate a protected live DB inside scopeRoot (like `.pact-data/dev/pact.sqlite`) + CRLF drift.
    const liveDbDir = join(f.projectRoot, '.pact-data', 'dev')
    await mkdir(liveDbDir, { recursive: true })
    const liveDbPath = join(liveDbDir, 'pact.sqlite')
    await writeFile(liveDbPath, 'sqlite-live-bytes', 'utf8')
    const protectedDb = await resolveProtectedLiveDbPaths(liveDbPath)
    await writeFile(join(f.projectRoot, 'tracked.txt'), 'a\r\nb\r\n', 'utf8')

    const verified = await verifyGitWorktreeRoot(f.projectRoot, new AbortController().signal, {
      allowSubdirectory: true,
      requireCanonicalMatch: true,
    })
    const snapOpts = {
      topLevel: verified.topLevel,
      repoPrefix: verified.repoPrefix,
      gitDir: verified.gitDir,
      gitCommonDir: verified.gitCommonDir,
      gitObjectsDir: verified.gitObjectsDir,
      protectedLiveDbScope: protectedDb,
    }
    const backupSubDir = join(f.storageRoot, 'sub-backup')
    await copyDirectory(subDir, backupSubDir, { recursive: true })

    const assertMatchesCold = async (): Promise<string> => {
      const incremental = await captureTreeSnapshot(
        verified.scopeRoot,
        f.storageRoot,
        new AbortController().signal,
        snapOpts,
      )
      clearRawBlobCache()
      const cold = await captureTreeSnapshot(
        verified.scopeRoot,
        f.storageRoot,
        new AbortController().signal,
        snapOpts,
      )
      expect(incremental.treeOid).toBe(cold.treeOid)
      await incremental.cleanup()
      await cold.cleanup()
      return incremental.treeOid
    }

    // Adv 2b: Turn 1 seeds baseline (excluding colocated protected DB), Turn 2 hits zero-index fast path!
    clearRawBlobCache()
    const seedSnap = await captureTreeSnapshot(
      verified.scopeRoot,
      f.storageRoot,
      new AbortController().signal,
      snapOpts,
    )
    await seedSnap.cleanup()
    const indexDir = join(f.storageRoot, 'git-index')
    await rm(indexDir, { recursive: true, force: true })
    const fastHit = await captureTreeSnapshot(
      verified.scopeRoot,
      f.storageRoot,
      new AbortController().signal,
      snapOpts,
    )
    expect(fastHit.treeOid).toBe(seedSnap.treeOid)
    await expect(stat(indexDir)).rejects.toThrow(/ENOENT/u)
    await fastHit.cleanup()

    // F1: Replace submodule `sub` with a regular file -> capture -> restore submodule `sub` -> incremental MUST keep 160000!
    await rm(subDir, { recursive: true, force: true })
    await writeFile(subDir, 'plain-file-replacing-sub\n', 'utf8')
    const fileSwapSnap = await captureTreeSnapshot(
      verified.scopeRoot,
      f.storageRoot,
      new AbortController().signal,
      snapOpts,
    )
    await fileSwapSnap.cleanup()

    await rm(subDir, { force: true })
    await copyDirectory(backupSubDir, subDir, { recursive: true })
    const restoredAfterFileOid = await assertMatchesCold()
    expect(
      execFileSync('git', ['ls-tree', restoredAfterFileOid, 'sub'], {
        cwd: f.projectRoot,
        encoding: 'utf8',
      }),
    ).toContain(`160000 commit ${subCommitOid}\tsub`)

    // F1 (symlink variant): Replace `sub` with a symlink -> restore `sub` -> incremental MUST keep 160000!
    const verifySymlinkSubmoduleSwap = async (): Promise<boolean> => {
      if (process.platform === 'win32') return true
      await rm(subDir, { recursive: true, force: true })
      await symlink('tracked.txt', subDir)
      const symSwapSnap = await captureTreeSnapshot(
        verified.scopeRoot,
        f.storageRoot,
        new AbortController().signal,
        snapOpts,
      )
      await symSwapSnap.cleanup()

      await rm(subDir, { force: true })
      await copyDirectory(backupSubDir, subDir, { recursive: true })
      const restoredAfterSymOid = await assertMatchesCold()
      return execFileSync('git', ['ls-tree', restoredAfterSymOid, 'sub'], {
        cwd: f.projectRoot,
        encoding: 'utf8',
      }).includes(`160000 commit ${subCommitOid}\tsub`)
    }
    expect(await verifySymlinkSubmoduleSwap()).toBe(true)

    // F2: Replace submodule `sub` with plain directory + nested `sub/a.txt` (unindexed so `ls-files`
    // emits `sub/a.txt` while `HEAD` still commits `160000 sub`) -> delete `sub/a.txt` -> restore `sub`!
    await rm(subDir, { recursive: true, force: true })
    execFileSync('git', ['rm', '--cached', '--quiet', 'sub'], { cwd: f.projectRoot })
    await mkdir(subDir, { recursive: true })
    await writeFile(join(subDir, 'a.txt'), 'nested-plain-file\n', 'utf8')
    const plainDirOid = await assertMatchesCold()
    expect(
      execFileSync('git', ['ls-tree', '-r', plainDirOid, 'sub'], {
        cwd: f.projectRoot,
        encoding: 'utf8',
      }),
    ).toContain('sub/a.txt')

    await rm(join(subDir, 'a.txt'))
    await assertMatchesCold()

    await rm(subDir, { recursive: true, force: true })
    await copyDirectory(backupSubDir, subDir, { recursive: true })
    execFileSync('git', ['reset', '--quiet', 'HEAD', '--', 'sub'], { cwd: f.projectRoot })
    const restoredAfterPlainDirOid = await assertMatchesCold()
    expect(
      execFileSync('git', ['ls-tree', restoredAfterPlainDirOid, 'sub'], {
        cwd: f.projectRoot,
        encoding: 'utf8',
      }),
    ).toContain(`160000 commit ${subCommitOid}\tsub`)

    await f.module.dispose()
  }, 30_000)

  it('Module 1 (R1-01..R1-07): seeds cold CRLF restart snapshots from persisted complete checkpoint with zero writes, handles partial edits/deleted untracked/missing blobs/submodules/HEAD moves/cross-root isolation, parallelizes >600-file cold hashing, and guards prewarm epoch', async () => {
    const f = await createFixture()
    const { clearRawBlobCache, verifyGitWorktreeRoot } = await import('./git-checkpoint-store.js')
    const { getRawTreeBaseline, getRawTreeBaselineEpoch } =
      await import('./git-raw-snapshot-helpers.js')
    const { sessionCheckpoints } = await import('@pact/persistence/schema')

    // Build a 650-file repo with `.gitattributes` forcing full raw scan + CRLF drift on disk.
    await writeFile(join(f.projectRoot, '.gitattributes'), '* text=auto\n', 'utf8')
    const fileNames = Array.from(
      { length: 650 },
      (_, idx) => `src/f-${String(idx).padStart(4, '0')}.ts`,
    )
    await mkdir(join(f.projectRoot, 'src'), { recursive: true })
    await Promise.all(
      fileNames.map((rel, idx) =>
        writeFile(join(f.projectRoot, rel), `export const v${idx} = ${idx};\nline2\n`, 'utf8'),
      ),
    )

    // Add a real nested git repo as a 160000 submodule to verify R1-04 across HEAD/seed drift.
    const subDir = join(f.projectRoot, 'sub')
    await mkdir(subDir, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: subDir })
    execFileSync('git', ['config', 'user.email', 'sub@pact.local'], { cwd: subDir })
    execFileSync('git', ['config', 'user.name', 'Sub Test'], { cwd: subDir })
    await writeFile(join(subDir, 'inner.txt'), 'sub-v1\n', 'utf8')
    execFileSync('git', ['add', 'inner.txt'], { cwd: subDir })
    execFileSync('git', ['commit', '--quiet', '-m', 'sub initial'], { cwd: subDir })

    execFileSync('git', ['add', '.gitattributes', 'src', 'sub'], { cwd: f.projectRoot })
    execFileSync('git', ['commit', '--quiet', '-m', 'seed 650 files + submodule'], {
      cwd: f.projectRoot,
    })

    // Rewrite all 650 files to CRLF so raw disk bytes diverge systematically from LF HEAD.
    await Promise.all(
      fileNames.map((rel, idx) =>
        writeFile(join(f.projectRoot, rel), `export const v${idx} = ${idx};\r\nline2\r\n`, 'utf8'),
      ),
    )
    // Add an untracked file that will be present in the seed checkpoint.
    await writeFile(join(f.projectRoot, 'untracked-seed.txt'), 'seed-only\r\n', 'utf8')

    const verified = await verifyGitWorktreeRoot(f.projectRoot, new AbortController().signal, {
      allowSubdirectory: true,
      requireCanonicalMatch: true,
    })
    const baseOpts = {
      topLevel: verified.topLevel,
      repoPrefix: verified.repoPrefix,
      gitDir: verified.gitDir,
      gitCommonDir: verified.gitCommonDir,
      gitObjectsDir: verified.gitObjectsDir,
    }

    // R1-06: Cold unseeded capture across 650 CRLF files exercises parallel HASH_CONCURRENCY=4 multi-chunk hashing.
    clearRawBlobCache()
    const unseededStart = performance.now()
    const unseededSnap = await captureTreeSnapshot(
      verified.scopeRoot,
      f.storageRoot,
      new AbortController().signal,
      baseOpts,
    )
    const unseededColdMs = performance.now() - unseededStart
    await unseededSnap.cleanup()
    const seedTreeOid = unseededSnap.treeOid

    // Verify every single file matches exact LF/CRLF deterministic OID in the cold tree.
    const listedTree = execFileSync('git', ['ls-tree', '-r', '--name-only', seedTreeOid], {
      cwd: f.projectRoot,
      encoding: 'utf8',
    })
    expect(listedTree).toContain('src/f-0000.ts')
    expect(listedTree).toContain('src/f-0649.ts')
    expect(listedTree).toContain('untracked-seed.txt')
    expect(listedTree).toContain('sub')

    // R1-05: Repository seed lookup respects exact (rootDevice, rootInode), incomplete=false, skippedPathsJson='[]'.
    const repo = f.db.workspaceChangesRepository
    const now = new Date().toISOString()
    const otherSessionId = randomUUID()
    f.db.sessionRepository.create(
      { id: otherSessionId, projectId: f.projectId, title: 'Sibling session', createdAt: now },
      settings,
    )
    const insertCheckpoint = (opts: {
      sessionId: string
      sequence: number
      treeOid: string
      rootDevice: string
      rootInode: string
      incomplete?: boolean
      skippedPaths?: string[]
    }) => {
      f.db.drizzle
        .insert(sessionCheckpoints)
        .values({
          id: randomUUID(),
          sessionId: opts.sessionId,
          projectId: f.projectId,
          sequence: opts.sequence,
          kind: 'task_baseline',
          refName: `refs/pact/checkpoints/${opts.sessionId}/${opts.sequence}`,
          commitOid: 'a'.repeat(40),
          treeOid: opts.treeOid,
          headCommitOid: null,
          rootDevice: opts.rootDevice,
          rootInode: opts.rootInode,
          skippedPathsJson: JSON.stringify(opts.skippedPaths ?? []),
          incomplete: opts.incomplete ?? false,
          pinned: false,
          createdAt: now,
        })
        .run()
    }
    // Seed sibling session with valid checkpoint, current session with invalid ones (wrong root / incomplete / skipped).
    insertCheckpoint({
      sessionId: otherSessionId,
      sequence: 1,
      treeOid: seedTreeOid,
      rootDevice: verified.rootDevice,
      rootInode: verified.rootInode,
    })
    insertCheckpoint({
      sessionId: f.sessionId,
      sequence: 1,
      treeOid: 'b'.repeat(40),
      rootDevice: verified.rootDevice,
      rootInode: `${verified.rootInode}9`,
    })
    insertCheckpoint({
      sessionId: f.sessionId,
      sequence: 2,
      treeOid: 'c'.repeat(40),
      rootDevice: verified.rootDevice,
      rootInode: verified.rootInode,
      incomplete: true,
    })
    insertCheckpoint({
      sessionId: f.sessionId,
      sequence: 3,
      treeOid: 'd'.repeat(40),
      rootDevice: verified.rootDevice,
      rootInode: verified.rootInode,
      skippedPaths: ['huge.bin'],
    })
    expect(
      repo.findLatestCompleteSeedTreeOid({
        projectId: f.projectId,
        sessionId: f.sessionId,
        rootDevice: verified.rootDevice,
        rootInode: verified.rootInode,
      }),
    ).toBe(seedTreeOid)

    // R1-01: Cold post-restart snapshot with persistedSeedTreeOid creates ZERO temp index files and matches treeOid.
    clearRawBlobCache()
    const indexDir = join(f.storageRoot, 'git-index')
    await rm(indexDir, { recursive: true, force: true })
    const seededStart = performance.now()
    const seededSnap = await captureTreeSnapshot(
      verified.scopeRoot,
      f.storageRoot,
      new AbortController().signal,
      { ...baseOpts, persistedSeedTreeOid: seedTreeOid },
    )
    const seededColdMs = performance.now() - seededStart
    await seededSnap.cleanup()
    expect(seededSnap.treeOid).toBe(seedTreeOid)
    await expect(stat(indexDir)).rejects.toThrow(/ENOENT/u)
    expect(getRawTreeBaseline(verified.scopeRoot, performance.now())?.treeOid).toBe(seedTreeOid)
    console.info(
      `[Module 1 benchmark: 650 CRLF files] unseededColdMs=${Math.round(unseededColdMs)}ms seededColdMs=${Math.round(seededColdMs)}ms`,
    )

    // R1-07: baselineWarmEpoch prevents stale readOnlyWarmOnly hydration after clearRawBlobCache().
    clearRawBlobCache()
    const staleEpoch = getRawTreeBaselineEpoch()
    clearRawBlobCache()
    await rm(indexDir, { recursive: true, force: true })
    const staleWarmSnap = await captureTreeSnapshot(
      verified.scopeRoot,
      f.storageRoot,
      new AbortController().signal,
      {
        ...baseOpts,
        persistedSeedTreeOid: seedTreeOid,
        readOnlyWarmOnly: true,
        baselineWarmEpoch: staleEpoch,
      },
    )
    await staleWarmSnap.cleanup()
    expect(getRawTreeBaseline(verified.scopeRoot, performance.now())).toBeUndefined()
    await expect(stat(indexDir)).rejects.toThrow(/ENOENT/u)

    // R1-02: Partial edits + new untracked + deleted untracked file since seed match unseeded cold treeOid byte-for-byte.
    await writeFile(join(f.projectRoot, 'src/f-0001.ts'), 'export const edited = 1;\r\n', 'utf8')
    await writeFile(join(f.projectRoot, 'src/f-0002.ts'), 'export const edited = 2;\r\n', 'utf8')
    await writeFile(join(f.projectRoot, 'brand-new.txt'), 'new\r\n', 'utf8')
    await rm(join(f.projectRoot, 'untracked-seed.txt'))
    clearRawBlobCache()
    const seededDirty = await captureTreeSnapshot(
      verified.scopeRoot,
      f.storageRoot,
      new AbortController().signal,
      { ...baseOpts, persistedSeedTreeOid: seedTreeOid },
    )
    clearRawBlobCache()
    const coldDirty = await captureTreeSnapshot(
      verified.scopeRoot,
      f.storageRoot,
      new AbortController().signal,
      baseOpts,
    )
    expect(seededDirty.treeOid).toBe(coldDirty.treeOid)
    const dirtyTreeList = execFileSync(
      'git',
      ['ls-tree', '-r', '--name-only', seededDirty.treeOid],
      {
        cwd: f.projectRoot,
        encoding: 'utf8',
      },
    )
    expect(dirtyTreeList).toContain('brand-new.txt')
    expect(dirtyTreeList).not.toContain('untracked-seed.txt')
    await seededDirty.cleanup()
    await coldDirty.cleanup()

    // R1-03: Missing loose blob referenced by persistedSeedTreeOid is detected and rewritten cleanly.
    const victimRel = 'src/f-0010.ts'
    const victimOid = execFileSync('git', ['ls-tree', seedTreeOid, victimRel], {
      cwd: f.projectRoot,
      encoding: 'utf8',
    })
      .trim()
      .split(/\s+/u)[2]!
    const loosePath = join(verified.gitObjectsDir, victimOid.slice(0, 2), victimOid.slice(2))
    await rm(loosePath, { force: true })
    clearRawBlobCache()
    const healed = await captureTreeSnapshot(
      verified.scopeRoot,
      f.storageRoot,
      new AbortController().signal,
      { ...baseOpts, persistedSeedTreeOid: seedTreeOid },
    )
    await healed.cleanup()
    expect(
      execFileSync('git', ['cat-file', '-t', victimOid], {
        cwd: f.projectRoot,
        encoding: 'utf8',
      }).trim(),
    ).toBe('blob')
    expect(healed.treeOid).toBe(coldDirty.treeOid)

    // R1-04: HEAD movement + submodule replaced with plain directory across seed matches unseeded cold scan.
    const subBackup = join(f.storageRoot, 'm1-sub-backup')
    await copyDirectory(subDir, subBackup, { recursive: true })
    await rm(subDir, { recursive: true, force: true })
    execFileSync('git', ['rm', '--cached', '--quiet', 'sub'], { cwd: f.projectRoot })
    await mkdir(subDir, { recursive: true })
    await writeFile(join(subDir, 'plain.txt'), 'plain-after-seed\r\n', 'utf8')
    await writeFile(join(f.projectRoot, 'committed-after-seed.txt'), 'head-moved\n', 'utf8')
    execFileSync('git', ['add', 'committed-after-seed.txt'], { cwd: f.projectRoot })
    execFileSync('git', ['commit', '--quiet', '-m', 'move HEAD after seed'], {
      cwd: f.projectRoot,
    })
    clearRawBlobCache()
    const seededMoved = await captureTreeSnapshot(
      verified.scopeRoot,
      f.storageRoot,
      new AbortController().signal,
      { ...baseOpts, persistedSeedTreeOid: seedTreeOid },
    )
    clearRawBlobCache()
    const coldMoved = await captureTreeSnapshot(
      verified.scopeRoot,
      f.storageRoot,
      new AbortController().signal,
      baseOpts,
    )
    expect(seededMoved.treeOid).toBe(coldMoved.treeOid)
    await seededMoved.cleanup()
    await coldMoved.cleanup()

    // F1: Missing seed blob + concurrent drift during hashRegularWorktreeFiles MUST remove the
    // drifted path from tempIndexPath before write-tree (never retain the missing seed OID!).
    const driftTarget = 'src/f-0020.ts'
    const driftOid = execFileSync('git', ['ls-tree', seedTreeOid, driftTarget], {
      cwd: f.projectRoot,
      encoding: 'utf8',
    })
      .trim()
      .split(/\s+/u)[2]!
    await rm(join(verified.gitObjectsDir, driftOid.slice(0, 2), driftOid.slice(2)), {
      force: true,
    })
    clearRawBlobCache()
    const helpersMod = await import('./git-raw-snapshot-helpers.js')
    const { vi } = await import('vitest')
    const origCompute = helpersMod.computeStreamingRawFileBlobOid
    const spy = vi
      .spyOn(helpersMod, 'computeStreamingRawFileBlobOid')
      .mockImplementation(async (absPath, entry, protectedDb, algo, sig) => {
        if (absPath.endsWith('src/f-0020.ts')) return null
        return origCompute(absPath, entry, protectedDb, algo, sig)
      })
    try {
      const driftedSnap = await captureTreeSnapshot(
        verified.scopeRoot,
        f.storageRoot,
        new AbortController().signal,
        { ...baseOpts, persistedSeedTreeOid: seedTreeOid },
      )
      await driftedSnap.cleanup()
      expect(driftedSnap.incomplete).toBe(true)
      const driftedTree = execFileSync('git', ['ls-tree', '-r', driftedSnap.treeOid], {
        cwd: f.projectRoot,
        encoding: 'utf8',
      })
      expect(driftedTree).not.toContain(driftTarget)
      expect(driftedTree).not.toContain(driftOid)
    } finally {
      spy.mockRestore()
    }

    // F3: Verify SQLite EXPLAIN QUERY PLAN for both ownRow and sibling fallback uses indexes (no TEMP B-TREE, no SCAN session_checkpoints).
    const { sql: drizzleSql } = await import('drizzle-orm')
    const ownPlan = f.db.drizzle.all<{ detail: string }>(
      drizzleSql`EXPLAIN QUERY PLAN
        SELECT tree_oid FROM session_checkpoints
        WHERE session_id = ${f.sessionId} AND root_device = ${verified.rootDevice} AND root_inode = ${verified.rootInode} AND incomplete = 0 AND skipped_paths_json = '[]'
        ORDER BY sequence DESC LIMIT 1`,
    )
    const ownDetail = ownPlan.map((r) => r.detail).join(' | ')
    expect(ownDetail).toContain('session_checkpoints_session_sequence_unique')
    expect(ownDetail).not.toContain('TEMP B-TREE')

    const siblingListPlan = f.db.drizzle.all<{ detail: string }>(
      drizzleSql`EXPLAIN QUERY PLAN
        SELECT id FROM sessions
        WHERE project_id = ${f.projectId} AND status <> 'archived' AND id <> ${f.sessionId}
        ORDER BY created_at DESC, id DESC LIMIT 16`,
    )
    const siblingDetail = siblingListPlan.map((r) => r.detail).join(' | ')
    expect(siblingDetail).toContain('sessions_project_created_id_active_idx')
    expect(siblingDetail).not.toContain('TEMP B-TREE')

    // F2: prewarmSessionBaseline skips during external busy state, rejects symlink-redirected roots,
    // and dispose() awaits any in-flight prewarm completion cleanly.
    clearRawBlobCache()
    f.module.setExternalRootBusyChecker(() => true)
    f.module.prewarmSessionBaseline(otherSessionId)
    expect(getRawTreeBaseline(verified.scopeRoot, performance.now())).toBeUndefined()
    f.module.setExternalRootBusyChecker(() => false)

    await f.module.dispose()
  }, 60_000)

  it('retains >20,000-file monorepo raw baselines, enforces pooled cross-repo item/byte LRU eviction, and prevents cyclic FIFO thrashing on raw blob cache overflow', async () => {
    const {
      buildRawTreeBaselineSnapshot,
      clearRawBlobCacheEntries,
      clearRawTreeBaseline,
      getOrCreateRepoRawBlobCacheKey,
      getRawBlobCacheEntry,
      getRawTreeBaseline,
      inspectRawSnapshotCacheStats,
      RAW_BLOB_CACHE_MAX_ENTRIES,
      RAW_BLOB_CACHE_MAX_TOTAL_ENTRIES,
      RAW_TREE_BASELINE_MAX_BYTES,
      RAW_TREE_BASELINE_MAX_ENTRIES,
      RAW_TREE_BASELINE_MAX_TOTAL_ENTRIES,
      setRawBlobCacheEntry,
      setRawTreeBaseline,
    } = await import('./git-raw-snapshot-helpers.js')

    clearRawTreeBaseline()
    clearRawBlobCacheEntries()
    try {
      const now = performance.now()
      const makeBaseline = (
        count: number,
        pathPrefix = 'apps/options/src/f-',
      ): ReturnType<typeof buildRawTreeBaselineSnapshot> => {
        const regularEntries: Array<{
          path: string
          mode: '100644' | '100755'
          bytes: number
          dev: bigint
          ino: bigint
          mtimeNs: bigint
        }> = []
        const resolved = new Map<number, { oid: string; treeMode: '100644' | '100755' }>()
        const oid = 'a'.repeat(40)
        for (let i = 0; i < count; i += 1) {
          regularEntries.push({
            path: `${pathPrefix}${String(i).padStart(6, '0')}.ts`,
            mode: '100644',
            bytes: 128,
            dev: 1n,
            ino: BigInt(i + 1),
            mtimeNs: 1000n,
          })
          resolved.set(i, { oid, treeMode: '100644' })
        }
        return buildRawTreeBaselineSnapshot({
          treeOid: 'b'.repeat(40),
          headCommitOid: 'c'.repeat(40),
          headSubtreeOid: 'd'.repeat(40),
          protectedDbKey: '',
          previousBaseline: null,
          regularEntries,
          resolvedRegularByIndex: resolved,
          symlinkEntries: [],
          liveGitlinksByPath: new Map(),
          headGitlinksByPath: new Map(),
          headExecutableOidsByPath: new Map(),
          expiresAt: now + 600_000,
        })
      }

      // 1. A 25,000-file monorepo (above the old 20,000 cliff) must build & cache a valid RawTreeBaseline.
      expect(RAW_TREE_BASELINE_MAX_ENTRIES).toBeGreaterThanOrEqual(100_000)
      const largeBaseline = makeBaseline(25_000)
      expect(largeBaseline).not.toBeNull()
      setRawTreeBaseline('/virtual/web-portal-main', largeBaseline!, now)
      expect(getRawTreeBaseline('/virtual/web-portal-main', now)?.regularByPath.size).toBe(25_000)

      // 2. Pooled cross-repo item cap evicts oldest inactive repos before rejecting a new active repo.
      const b1 = makeBaseline(60_000)
      const b2 = makeBaseline(60_000)
      const b3 = makeBaseline(60_000)
      expect(b1 && b2 && b3).toBeTruthy()
      setRawTreeBaseline('/virtual/repo-1', b1!, now)
      setRawTreeBaseline('/virtual/repo-2', b2!, now)
      setRawTreeBaseline('/virtual/repo-3', b3!, now)
      const baselineStats = inspectRawSnapshotCacheStats('/virtual/repo-3')
      expect(baselineStats.baselineTotalEntries).toBeLessThanOrEqual(
        RAW_TREE_BASELINE_MAX_TOTAL_ENTRIES,
      )
      expect(baselineStats.baselineTotalBytes).toBeLessThanOrEqual(RAW_TREE_BASELINE_MAX_BYTES)
      expect(getRawTreeBaseline('/virtual/repo-3', now)?.regularByPath.size).toBe(60_000)
      expect(getRawTreeBaseline('/virtual/web-portal-main', now)).toBeUndefined()

      // 3. Oversized pathological paths exceeding byte budget are rejected cleanly.
      const hugePathBaseline = makeBaseline(25_000, `${'x'.repeat(1_200)}/`)
      expect(hugePathBaseline).toBeNull()

      // 4. Raw blob cache pins its working prefix when a single repo exceeds RAW_BLOB_CACHE_MAX_ENTRIES
      // instead of cyclic FIFO thrashing on sequential `git ls-files` scans.
      const repoKey = getOrCreateRepoRawBlobCacheKey('/virtual/giant-repo', true)
      const oid = 'e'.repeat(40)
      for (let i = 0; i < RAW_BLOB_CACHE_MAX_ENTRIES + 500; i += 1) {
        const accepted = setRawBlobCacheEntry(
          repoKey,
          `f-${String(i).padStart(6, '0')}.ts`,
          { sig: `1:${i}:10:100`, oid, expiresAt: now + 600_000 },
          now,
        )
        expect(accepted).toBe(i < RAW_BLOB_CACHE_MAX_ENTRIES)
      }
      // First entry MUST remain pinned (not evicted by overflow tail), preventing 0%-hit cyclic thrashing.
      expect(getRawBlobCacheEntry(repoKey, 'f-000000.ts')?.oid).toBe(oid)
      expect(
        getRawBlobCacheEntry(
          repoKey,
          `f-${String(RAW_BLOB_CACHE_MAX_ENTRIES).padStart(6, '0')}.ts`,
        ),
      ).toBeUndefined()

      // 5. Cross-repo pooled cap on rawBlobCache evicts older inactive repo so a new 70k repo fits.
      const secondKey = getOrCreateRepoRawBlobCacheKey('/virtual/second-monorepo', true)
      for (let i = 0; i < 70_000; i += 1) {
        expect(
          setRawBlobCacheEntry(
            secondKey,
            `s-${String(i).padStart(6, '0')}.ts`,
            { sig: `2:${i}:10:100`, oid, expiresAt: now + 600_000 },
            now,
          ),
        ).toBe(true)
      }
      const blobStats = inspectRawSnapshotCacheStats('/virtual/second-monorepo')
      expect(blobStats.blobTotalEntries).toBeLessThanOrEqual(RAW_BLOB_CACHE_MAX_TOTAL_ENTRIES)
      expect(blobStats.scopeBlobEntries).toBe(70_000)
      expect(getRawBlobCacheEntry(repoKey, 'f-000000.ts')).toBeUndefined()

      // 6. F5: Non-normalized paths (trailing slash) share canonical keys and never self-evict on budget pressure.
      const slashPath = '/virtual/second-monorepo/'
      expect(
        setRawBlobCacheEntry(
          slashPath,
          's-000000.ts',
          { sig: '2:0:11:200', oid, expiresAt: now + 600_000 },
          now,
        ),
      ).toBe(true)
      expect(getRawBlobCacheEntry(slashPath, 's-000000.ts')?.sig).toBe('2:0:11:200')
      expect(getRawBlobCacheEntry('/virtual/second-monorepo', 's-000000.ts')?.sig).toBe(
        '2:0:11:200',
      )

      // 7. F2: Updating an expired entry whose byte size grows at the 48 MiB boundary never drifts
      // estimatedBytes or exceeds RAW_BLOB_CACHE_MAX_BYTES.
      clearRawBlobCacheEntries()
      const { RAW_BLOB_CACHE_MAX_BYTES } = await import('./git-raw-snapshot-helpers.js')
      const byteKey = getOrCreateRepoRawBlobCacheKey('/virtual/byte-boundary', true)
      const bigSig = 's'.repeat(400)
      // Fill close to RAW_BLOB_CACHE_MAX_BYTES with unexpired entries + 1 expired entry
      const expiredPath = 'expired-grow.ts'
      expect(
        setRawBlobCacheEntry(
          byteKey,
          expiredPath,
          { sig: 'short', oid, expiresAt: now - 1 },
          now - 10,
        ),
      ).toBe(true)
      let idx = 0
      while (
        inspectRawSnapshotCacheStats('/virtual/byte-boundary').blobTotalBytes + 2000 <
        RAW_BLOB_CACHE_MAX_BYTES
      ) {
        setRawBlobCacheEntry(
          byteKey,
          `pad-${String(idx).padStart(6, '0')}-${'p'.repeat(400)}.ts`,
          { sig: bigSig, oid, expiresAt: now + 600_000 },
          now,
        )
        idx += 1
      }
      // Attempt to grow the expired entry beyond the remaining headroom: must stay <= RAW_BLOB_CACHE_MAX_BYTES.
      setRawBlobCacheEntry(
        byteKey,
        expiredPath,
        { sig: 'g'.repeat(4000), oid, expiresAt: now + 600_000 },
        now,
      )
      const afterGrowStats = inspectRawSnapshotCacheStats('/virtual/byte-boundary')
      expect(afterGrowStats.blobTotalBytes).toBeLessThanOrEqual(RAW_BLOB_CACHE_MAX_BYTES)

      // 8. F3: Staggered per-ms expiries across 100k entries must stay bounded (sweep cooldown avoids O(N^2)).
      clearRawBlobCacheEntries()
      const sweepKey = getOrCreateRepoRawBlobCacheKey('/virtual/staggered-expiry', true)
      for (let i = 0; i < RAW_BLOB_CACHE_MAX_ENTRIES; i += 1) {
        setRawBlobCacheEntry(
          sweepKey,
          `st-${String(i).padStart(6, '0')}.ts`,
          { sig: `1:${i}:10:100`, oid, expiresAt: now + 1000 + i },
          now,
        )
      }
      const sweepStart = performance.now()
      for (let i = 0; i < 5_000; i += 1) {
        setRawBlobCacheEntry(
          sweepKey,
          `extra-${String(i).padStart(6, '0')}.ts`,
          { sig: `2:${i}:10:100`, oid, expiresAt: now + 600_000 },
          now + 1001 + i,
        )
      }
      expect(performance.now() - sweepStart).toBeLessThan(2_000)
    } finally {
      clearRawTreeBaseline()
      clearRawBlobCacheEntries()
    }
  }, 30_000)

  it('fences Undo across branch switches, commits, checkpoint reuse, legacy cross-HEAD cards, and unborn/corrupt HEADs (R01, R06, R07, R08)', async () => {
    const f = await createFixture()
    const headA = git(f.projectRoot, ['rev-parse', 'HEAD'])

    // Create branch-b where src/app.ts is also absent so deleted-file Undo cannot rely on disk content mismatch!
    git(f.projectRoot, ['checkout', '-q', '-b', 'branch-b'])
    await rm(join(f.projectRoot, 'src', 'app.ts'))
    await writeFile(join(f.projectRoot, 'branch-b-only.txt'), 'branch b\n')
    git(f.projectRoot, ['config', 'filter.lfs.process', ''])
    git(f.projectRoot, ['config', 'filter.lfs.clean', 'cat'])
    git(f.projectRoot, ['config', 'filter.lfs.smudge', 'cat'])
    git(f.projectRoot, ['config', 'filter.lfs.required', 'false'])
    git(f.projectRoot, ['add', '-A'])
    git(f.projectRoot, ['commit', '-m', 'branch-b deletes app.ts', '--quiet'])
    git(f.projectRoot, ['checkout', '-q', 'main'])
    expect(git(f.projectRoot, ['rev-parse', 'HEAD'])).toBe(headA)

    // 1. Turn 1 deletes src/app.ts on main (headA).
    const { run: deleteRun } = await f.startRun('codex', 'Delete app.ts')
    await rm(join(f.projectRoot, 'src', 'app.ts'))
    const deleteSet = await f.module.finish(deleteRun.id)
    expect(deleteSet).toMatchObject({ state: 'ready', fileCount: 1, undoableFileCount: 1 })

    // Switch externally to branch-b (headB), where src/app.ts is ALSO deleted!
    git(f.projectRoot, ['checkout', '-q', 'branch-b'])
    await expect(f.module.undo(deleteRun.id)).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(f.module.undo(deleteRun.id, undefined, 'src/app.ts')).rejects.toMatchObject({
      code: 'CONFLICT',
    })
    await expect(stat(join(f.projectRoot, 'src', 'app.ts'))).rejects.toMatchObject({
      code: 'ENOENT',
    })

    // Switch back to main (headA) and re-delete src/app.ts (matching Turn 1's post state) -> Undo succeeds again!
    git(f.projectRoot, ['checkout', '-q', 'main'])
    await rm(join(f.projectRoot, 'src', 'app.ts'))
    const restoredOnMain = await f.module.undo(deleteRun.id)
    expect(restoredOnMain.state).toBe('undone')
    expect(await readFile(join(f.projectRoot, 'src', 'app.ts'), 'utf8')).toContain('line 1')

    // 2. Same-commit `git checkout -b feat/same-oid` + edit stays ready and undoable (R01).
    const { run: sameOidBranchRun } = await f.startRun('codex', 'Create branch and edit')
    git(f.projectRoot, ['checkout', '-q', '-b', 'feat/same-oid'])
    await writeFile(join(f.projectRoot, 'README.md'), '# Edited on feat/same-oid\n')
    const sameOidSet = await f.module.finish(sameOidBranchRun.id)
    expect(sameOidSet).toMatchObject({ state: 'ready', fileCount: 1, undoableFileCount: 1 })

    // 3. Turn 2 runs `git commit` without changing worktree bytes (R06):
    // must record a new turn_settled checkpoint at new HEAD, emit no card, and emit no workspace.unchanged!
    const { run: commitOnlyRun } = await f.startRun('codex', 'Commit changes')
    git(f.projectRoot, ['config', 'filter.lfs.process', ''])
    git(f.projectRoot, ['config', 'filter.lfs.clean', 'cat'])
    git(f.projectRoot, ['config', 'filter.lfs.smudge', 'cat'])
    git(f.projectRoot, ['config', 'filter.lfs.required', 'false'])
    git(f.projectRoot, ['add', '-A'])
    git(f.projectRoot, ['commit', '-m', 'commit readme edit', '--quiet'])
    const headCommitted = git(f.projectRoot, ['rev-parse', 'HEAD'])
    expect(headCommitted).not.toBe(headA)
    const commitOnlySet = await f.module.finish(commitOnlyRun.id)
    expect(commitOnlySet).toBeUndefined()
    const latestAfterCommit = f.db.workspaceChangesRepository.findLatestCheckpoint(f.sessionId, {
      excludeProtective: true,
    })
    expect(latestAfterCommit?.headCommitOid).toBe(headCommitted)
    const falseUnchanged = f.db.drizzle
      .select()
      .from(agentEventJournal)
      .where(eq(agentEventJournal.runId, commitOnlyRun.id))
      .all()
      .filter((e) => e.eventType === 'workspace.unchanged')
    expect(falseUnchanged).toEqual([])

    // Undo of the earlier pre-commit card is now blocked because HEAD moved to headCommitted!
    await expect(f.module.undo(sameOidBranchRun.id)).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await readFile(join(f.projectRoot, 'README.md'), 'utf8')).toBe(
      '# Edited on feat/same-oid\n',
    )

    // 4. External commit between turns (same raw tree, new HEAD) is NOT stale-reused by prepareGitBaseline (R06).
    await writeFile(join(f.projectRoot, 'ext.txt'), 'v1\n')
    const { run: preExtCommitRun } = await f.startRun('codex', 'Touch other')
    await writeFile(join(f.projectRoot, 'other.txt'), 'o1\n')
    await f.module.finish(preExtCommitRun.id)
    // Commit externally without changing working tree bytes!
    git(f.projectRoot, ['config', 'filter.lfs.process', ''])
    git(f.projectRoot, ['config', 'filter.lfs.clean', 'cat'])
    git(f.projectRoot, ['config', 'filter.lfs.smudge', 'cat'])
    git(f.projectRoot, ['config', 'filter.lfs.required', 'false'])
    git(f.projectRoot, ['add', '-A'])
    git(f.projectRoot, ['commit', '-m', 'external commit of worktree', '--quiet'])
    const headExt = git(f.projectRoot, ['rev-parse', 'HEAD'])
    const { run: postExtCommitRun } = await f.startRun('codex', 'Edit on headExt')
    await writeFile(join(f.projectRoot, 'other.txt'), 'o2\n')
    const postExtSet = await f.module.finish(postExtCommitRun.id)
    expect(postExtSet).toMatchObject({ state: 'ready', fileCount: 1, undoableFileCount: 1 })
    const undonePostExt = await f.module.undo(postExtCommitRun.id)
    expect(undonePostExt.state).toBe('undone')
    expect(git(f.projectRoot, ['rev-parse', 'HEAD'])).toBe(headExt)
    expect(await readFile(join(f.projectRoot, 'other.txt'), 'utf8')).toBe('o1\n')

    // 5. Unborn HEAD repository supports Undo while unborn, blocks Undo after first commit, and fails closed on corrupt ref (R08).
    const unborn = await createFixture({ gitInit: true, initialCommit: false })
    const { run: unbornRun1 } = await unborn.startRun('codex', 'Create unborn file')
    await writeFile(join(unborn.projectRoot, 'unborn-a.txt'), 'hello unborn\n')
    const unbornSet1 = await unborn.module.finish(unbornRun1.id)
    expect(unbornSet1).toMatchObject({ state: 'ready', fileCount: 1, undoableFileCount: 1 })
    expect((await unborn.module.undo(unbornRun1.id)).state).toBe('undone')

    const { run: unbornRun2 } = await unborn.startRun('codex', 'Create before root commit')
    await writeFile(join(unborn.projectRoot, 'unborn-b.txt'), 'root commit file\n')
    const unbornSet2 = await unborn.module.finish(unbornRun2.id)
    expect(unbornSet2?.state).toBe('ready')

    // Corrupt loose ref for the unborn branch -> must fail closed as CONFLICT, never masquerade as unborn!
    const symRef = git(unborn.projectRoot, ['symbolic-ref', 'HEAD'])
    const looseRefPath = join(unborn.projectRoot, '.git', symRef)
    await mkdir(join(unborn.projectRoot, '.git', 'refs', 'heads'), { recursive: true })
    await writeFile(looseRefPath, 'not-an-oid\n')
    await expect(unborn.module.undo(unbornRun2.id)).rejects.toMatchObject({ code: 'CONFLICT' })
    await rm(looseRefPath)

    // Real first commit transitions HEAD from null -> rootHead -> Undo of unbornRun2 is blocked!
    git(unborn.projectRoot, ['add', '-A'])
    git(unborn.projectRoot, ['commit', '-m', 'initial root commit', '--quiet'])
    await expect(unborn.module.undo(unbornRun2.id)).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await readFile(join(unborn.projectRoot, 'unborn-b.txt'), 'utf8')).toBe(
      'root commit file\n',
    )

    // 6. readStrictHead regression guard: linked orphan worktree, Git < 2.39 exitCode=129 fallback,
    // non-refs/heads/ symref, and broken detached HEAD (Stage 1 R1 Finding 1).
    const signal = new AbortController().signal
    const orphanWt = join(f.projectRoot, '..', 'orphan-wt')
    git(f.projectRoot, ['worktree', 'add', '--quiet', '--detach', orphanWt])
    await writeFile(join(orphanWt, '.git-head-check'), '')
    const orphanGitDir = resolve(
      orphanWt,
      (await readFile(join(orphanWt, '.git'), 'utf8')).replace(/^gitdir:\s*/u, '').trim(),
    )
    await writeFile(join(orphanGitDir, 'HEAD'), 'ref: refs/heads/orphan-unborn\n')
    expect(await readStrictHead(orphanWt, signal)).toBeNull()

    // Simulate Git < 2.39 rejecting `--no-recurse` with exit code 129 (cross-platform, zero PATH shim):
    let noRecurseAttempts = 0
    let legacySymbolicCalls = 0
    const runLegacyGit: typeof workspaceGitBuffer = async (args, cwd, sig, opts) => {
      if (args.includes('--no-recurse')) {
        noRecurseAttempts += 1
        throw new WorkspaceGitCommandError(
          'nonzero_exit',
          "error: unknown option `no-recurse'\n",
          129,
        )
      }
      if (args[0] === 'symbolic-ref') legacySymbolicCalls += 1
      return workspaceGitBuffer(args, cwd, sig, opts)
    }
    expect(await readStrictHead(orphanWt, signal, runLegacyGit)).toBeNull()
    expect(noRecurseAttempts).toBe(1)
    expect(legacySymbolicCalls).toBe(1)
    // Non-branch symref (`refs/tags/unborn`) must still fail closed even on the <2.39 fallback!
    await writeFile(join(orphanGitDir, 'HEAD'), 'ref: refs/tags/not-a-branch\n')
    await expect(readStrictHead(orphanWt, signal, runLegacyGit)).rejects.toMatchObject({
      code: 'CONFLICT',
    })
    expect(noRecurseAttempts).toBe(2)
    expect(legacySymbolicCalls).toBe(2)
    // Corrupt detached HEAD bytes must also fail closed!
    await writeFile(join(orphanGitDir, 'HEAD'), 'deadbeef-not-a-valid-commit\n')
    await expect(readStrictHead(orphanWt, signal, runLegacyGit)).rejects.toMatchObject({
      code: 'CONFLICT',
    })
  }, 30_000)

  it('attributes cross-HEAD turns without branch-diff/CRLF/LFS/carried-dirty pollution and re-anchors Whole session + Line Origins across commits and external checkouts (R02, R03, R04, R05, R09, R11, R12)', async () => {
    // Stage 2 R1 Finding 3(a): win32 verified raw mode preserves 100755 when rawOid matches HEAD 100755.
    const execOid = 'a'.repeat(40)
    expect(
      resolveVerifiedRawMode('win32', 0o100644, { mode: '100755', oid: execOid }, execOid),
    ).toBe('100755')
    expect(
      resolveVerifiedRawMode('win32', 0o100644, { mode: '100755', oid: 'b'.repeat(40) }, execOid),
    ).toBe('100644')
    expect(resolveVerifiedRawMode('darwin', 0o100755, undefined, execOid)).toBe('100755')

    const f = await createFixture()
    const lfsPayload = Buffer.from('lfs-tracked-text-asset-payload-v1\n', 'utf8')
    const lfsSha = createHash('sha256').update(lfsPayload).digest('hex')
    const lfsPointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${lfsSha}\nsize ${lfsPayload.length}\n`

    await writeFile(
      join(f.projectRoot, '.gitattributes'),
      '*.ts text eol=lf\n*.png filter=lfs diff=lfs merge=lfs -text\n',
    )
    await writeFile(join(f.projectRoot, 'src', 'crlf-target.ts'), 'line 1\nline 2\nline 3\n')
    await writeFile(join(f.projectRoot, 'src', 'ws-only.ts'), 'export const ws = 1\n')
    await writeFile(join(f.projectRoot, 'cache.png'), lfsPointer)
    git(f.projectRoot, ['config', 'filter.lfs.process', ''])
    git(f.projectRoot, ['config', 'filter.lfs.clean', 'cat'])
    git(f.projectRoot, ['config', 'filter.lfs.smudge', 'cat'])
    git(f.projectRoot, ['config', 'filter.lfs.required', 'false'])
    git(f.projectRoot, ['add', '-A'])
    git(f.projectRoot, ['commit', '-m', 'configure attributes and lfs', '--quiet'])
    // Materialize raw LFS binary payload on disk matching pointer (Git-clean!).
    await writeFile(join(f.projectRoot, 'cache.png'), lfsPayload)

    // Create branch-3-9 with 85 branch-only files
    git(f.projectRoot, ['checkout', '-q', '-b', 'branch-3-9'])
    await Promise.all(
      Array.from({ length: 85 }, (_, idx) => {
        const i = idx + 1
        return writeFile(
          join(f.projectRoot, 'src', `b39-${String(i).padStart(3, '0')}.ts`),
          `export const b39_${i} = ${i}\n`,
        )
      }),
    )
    git(f.projectRoot, ['config', 'filter.lfs.process', ''])
    git(f.projectRoot, ['config', 'filter.lfs.clean', 'cat'])
    git(f.projectRoot, ['config', 'filter.lfs.smudge', 'cat'])
    git(f.projectRoot, ['config', 'filter.lfs.required', 'false'])
    git(f.projectRoot, ['add', '-A'])
    git(f.projectRoot, ['commit', '-m', '85 files on branch-3-9', '--quiet'])
    await writeFile(join(f.projectRoot, 'cache.png'), lfsPayload)

    // Create branch-4-9 off HEAD~1 with updated crlf-target.ts & teammate PR file
    git(f.projectRoot, ['checkout', '-q', '-b', 'branch-4-9', 'HEAD~1'])
    await writeFile(
      join(f.projectRoot, 'src', 'crlf-target.ts'),
      'line 1\nline 2 branch49\nline 3\n',
    )
    await writeFile(
      join(f.projectRoot, 'src', 'teammate-pr.ts'),
      'export const upstreamChange = true\n',
    )
    git(f.projectRoot, ['config', 'filter.lfs.process', ''])
    git(f.projectRoot, ['config', 'filter.lfs.clean', 'cat'])
    git(f.projectRoot, ['config', 'filter.lfs.smudge', 'cat'])
    git(f.projectRoot, ['config', 'filter.lfs.required', 'false'])
    git(f.projectRoot, ['add', '-A'])
    git(f.projectRoot, ['commit', '-m', 'branch-4-9 commits', '--quiet'])
    await writeFile(join(f.projectRoot, 'cache.png'), lfsPayload)

    // Create branch-5-9 off branch-4-9
    git(f.projectRoot, ['checkout', '-q', '-b', 'branch-5-9'])
    await writeFile(join(f.projectRoot, 'src', 'b59.ts'), 'export const b59 = true\n')
    git(f.projectRoot, ['config', 'filter.lfs.process', ''])
    git(f.projectRoot, ['config', 'filter.lfs.clean', 'cat'])
    git(f.projectRoot, ['config', 'filter.lfs.smudge', 'cat'])
    git(f.projectRoot, ['config', 'filter.lfs.required', 'false'])
    git(f.projectRoot, ['add', '-A'])
    git(f.projectRoot, ['commit', '-m', 'branch-5-9 commit', '--quiet'])

    // Return to branch-3-9 with materialized LFS binary and CRLF working copy!
    git(f.projectRoot, ['checkout', '-q', 'branch-3-9'])
    await writeFile(join(f.projectRoot, 'cache.png'), lfsPayload)
    await writeFile(join(f.projectRoot, 'src', 'crlf-target.ts'), 'line 1\r\nline 2\r\nline 3\r\n')

    // 1. R02: Clean branch switch `branch-3-9` -> `branch-4-9` (86 files delta + CRLF + LFS):
    // emits NO card (`undefined`) and re-anchors Whole session to 0 files!
    const { run: cleanSwitchRun } = await f.startRun('codex', 'Checkout branch-4-9')
    git(f.projectRoot, ['checkout', '-q', '-f', 'branch-4-9'])
    await writeFile(join(f.projectRoot, 'cache.png'), lfsPayload)
    await writeFile(
      join(f.projectRoot, 'src', 'crlf-target.ts'),
      'line 1\r\nline 2 branch49\r\nline 3\r\n',
    )
    expect(await f.module.finish(cleanSwitchRun.id)).toBeUndefined()
    const cleanWhole = await f.module.readSessionDiff({
      sessionId: f.sessionId,
      target: 'working_tree',
    })
    expect(cleanWhole.fileCount).toBe(0)
    expect(cleanWhole.baselineCheckpointId).toBeTruthy()

    // 2. R03 + R04 + R05: Seed 265 pre-existing dirty untracked/modified files BEFORE the turn,
    // then switch `branch-4-9` -> `branch-5-9` AND edit:
    // - `dirty-001.ts` (`v1 -> v2` on an already-dirty file),
    // - `src/crlf-target.ts` (1-line edit with CRLF on disk where H0 != H1? Here H0==H1 across 4-9->5-9; also test `src/b59.ts` where H0 != H1 with CRLF!),
    // - `src/ws-only.ts` (whitespace-only edit),
    // - `cache.png` (modified LFS binary payload -> Before unavailable, After available!).
    await mkdir(join(f.projectRoot, 'carried'), { recursive: true })
    await Promise.all(
      Array.from({ length: 265 }, (_, idx) => {
        const i = idx + 1
        return writeFile(
          join(f.projectRoot, 'carried', `dirty-${String(i).padStart(3, '0')}.ts`),
          `export const dirty${i} = "v1"\n`,
        )
      }),
    )
    // Also seed an untracked nested Git repo in the working tree (Stage 2 R1 Finding 3c: must never cause CONFLICT!).
    const nestedRepo = join(f.projectRoot, 'scratch-nested-git')
    await mkdir(nestedRepo, { recursive: true })
    git(nestedRepo, ['init', '--quiet'])
    await writeFile(join(nestedRepo, 'inner.txt'), 'nested\n')
    git(nestedRepo, ['add', '-A'])
    git(nestedRepo, ['commit', '-m', 'nested commit', '--quiet'])

    const { run: crossEditRun } = await f.startRun('codex', 'Switch to branch-5-9 and edit 4 files')
    git(f.projectRoot, ['checkout', '-q', '-f', 'branch-5-9'])
    await writeFile(join(f.projectRoot, 'carried', 'dirty-001.ts'), 'export const dirty1 = "v2"\n')
    await writeFile(
      join(f.projectRoot, 'src', 'b59.ts'),
      'export const b59 = false\r\nexport const addedLine = 1\r\n',
    )
    await writeFile(join(f.projectRoot, 'src', 'ws-only.ts'), 'export const ws =   1\n')
    const editedLfs = Buffer.from('lfs-tracked-text-asset-payload-v2-edited\n', 'utf8')
    await writeFile(join(f.projectRoot, 'cache.png'), editedLfs)
    const realBinaryPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
    await writeFile(join(f.projectRoot, 'real-binary.png'), realBinaryPng)

    const crossEditSet = await f.module.finish(crossEditRun.id)
    expect(crossEditSet).toMatchObject({
      state: 'mixed',
      fileCount: 5,
      undoableFileCount: 0,
      undoUnavailableCode: 'snapshot_unavailable',
    })
    const crossPage = await f.module.readPageAsync({ changeSetId: crossEditRun.id })
    expect(crossPage.files.map((item) => item.path)).toEqual([
      'cache.png',
      'carried/dirty-001.ts',
      'real-binary.png',
      'src/b59.ts',
      'src/ws-only.ts',
    ])
    // Finding 5 guard: NUL-containing binary file across HEAD with unavailable Before must NOT advertise afterAvailable: true!
    expect(crossPage.files.find((item) => item.path === 'real-binary.png')).toMatchObject({
      beforeAvailable: false,
      afterAvailable: false,
    })
    // CRLF line count accuracy on H0 != H1 (`src/b59.ts`): +2 -1 (not whole-file mismatch).
    expect(crossPage.files.find((item) => item.path === 'src/b59.ts')).toMatchObject({
      kind: 'modified',
      additions: 2,
      deletions: 1,
    })
    // Carried dirty file edited further (`v1 -> v2`) preserves `v1` as Before!
    const dirtyBefore = await f.module.readFile({
      changeSetId: crossEditRun.id,
      path: 'carried/dirty-001.ts',
      side: 'before',
    })
    expect(dirtyBefore.status === 'available' && dirtyBefore.file.content).toContain('"v1"')
    // LFS modified across HEAD has Before unavailable and After available!
    const lfsEntry = crossPage.files.find((item) => item.path === 'cache.png')!
    expect(lfsEntry.beforeAvailable).toBe(false)
    expect(lfsEntry.afterAvailable).toBe(true)
    const lfsBeforePreview = await f.module.readFile({
      changeSetId: crossEditRun.id,
      path: 'cache.png',
      side: 'before',
    })
    expect(lfsBeforePreview.status).toBe('unavailable')
    const lfsAfterPreview = await f.module.readFile({
      changeSetId: crossEditRun.id,
      path: 'cache.png',
      side: 'after',
    })
    expect(lfsAfterPreview.status === 'available' && lfsAfterPreview.file.contentHash).toBe(
      lfsEntry.after.hash,
    )

    // R05: Ignore whitespace filters out `src/ws-only.ts` without leaking branch-diff or 264 carried files!
    const wsIgnoredPage = await f.module.readPageAsync({
      changeSetId: crossEditRun.id,
      ignoreWhitespace: true,
    })
    expect(wsIgnoredPage.files.map((item) => item.path)).toEqual([
      'cache.png',
      'carried/dirty-001.ts',
      'real-binary.png',
      'src/b59.ts',
    ])

    // Clean up carried dirty files + nested scratch repo and test R09 + R11 + R12:
    await rm(join(f.projectRoot, 'real-binary.png'), { force: true })
    await rm(join(f.projectRoot, 'carried'), { recursive: true, force: true })
    await rm(nestedRepo, { recursive: true, force: true })
    git(f.projectRoot, ['checkout', '-f', '--', '.'])
    await writeFile(join(f.projectRoot, 'cache.png'), lfsPayload)

    // Re-anchor cleanly onto branch-4-9, then Turn A edits fileA.ts -> Turn B commits -> Turn C edits fileB.ts:
    const { run: anchor49 } = await f.startRun('codex', 'Back to branch-4-9')
    git(f.projectRoot, ['checkout', '-q', '-f', 'branch-4-9'])
    await writeFile(join(f.projectRoot, 'cache.png'), lfsPayload)
    await f.module.finish(anchor49.id)

    const { run: turnA } = await f.startRun('codex', 'Add fileA')
    await writeFile(join(f.projectRoot, 'src', 'fileA.ts'), 'export const a = 1\n')
    await f.module.finish(turnA.id)

    const { run: turnCommit } = await f.startRun('codex', 'Commit fileA and add fileC')
    git(f.projectRoot, ['add', 'src/fileA.ts'])
    git(f.projectRoot, ['commit', '-m', 'commit fileA in-session', '--quiet'])
    // Finding 6 guard: same turn commits previous working tree AND adds new uncommitted fileC.ts!
    await writeFile(join(f.projectRoot, 'src', 'fileC.ts'), 'export const c = 3\n')
    const commitPlusEditSet = await f.module.finish(turnCommit.id)
    expect(commitPlusEditSet).toMatchObject({
      fileCount: 1,
      undoableFileCount: 0,
      undoUnavailableCode: 'snapshot_unavailable',
    })

    const { run: turnB } = await f.startRun('codex', 'Add fileB')
    await writeFile(join(f.projectRoot, 'src', 'fileB.ts'), 'export const b = 2\n')
    await f.module.finish(turnB.id)

    // Finding 1 guard: deleting hidden checkpoint Git ref while SQLite row & tree object survive blocks Undo with CONFLICT!
    const turnBCp = f.db.workspaceChangesRepository.findLatestCheckpoint(f.sessionId, {
      excludeProtective: true,
    })!
    git(f.projectRoot, ['update-ref', '-d', turnBCp.refName])
    await expect(f.module.undo(turnB.id)).rejects.toMatchObject({ code: 'CONFLICT' })
    git(f.projectRoot, ['update-ref', turnBCp.refName, turnBCp.commitOid])

    // R09 + Finding 6: Whole session preserves fileA.ts (committed in-session), fileC.ts (post-commit in same turn), AND fileB.ts!
    const cumulativeSession = await f.module.readSessionDiff({
      sessionId: f.sessionId,
      target: 'working_tree',
    })
    expect(cumulativeSession.files.map((item) => item.path)).toEqual([
      'src/fileA.ts',
      'src/fileB.ts',
      'src/fileC.ts',
    ])
    expect(cumulativeSession.baselineCheckpointId).toBeTruthy()
    const originsOnCommittedFileA = await f.module.readSessionLineOrigins({
      sessionId: f.sessionId,
      path: 'src/fileA.ts',
      target: 'working_tree',
    })
    expect(originsOnCommittedFileA.blocks.some((b) => b.origin.kind === 'recorded_step')).toBe(true)

    // External `git commit` of current tree + subsequent edit preserves continuity!
    git(f.projectRoot, ['add', 'src/fileB.ts', 'src/fileC.ts'])
    git(f.projectRoot, ['commit', '-m', 'external same-tree commit of fileB and fileC', '--quiet'])
    const originsAfterSameTreeCommit = await f.module.readSessionLineOrigins({
      sessionId: f.sessionId,
      path: 'src/fileB.ts',
      target: 'working_tree',
    })
    expect(originsAfterSameTreeCommit.blocks.some((b) => b.origin.kind === 'recorded_step')).toBe(
      true,
    )

    // Stage 2 R1 Finding 1 guard: External fast-forward / descendant branch advance (`git merge` / `checkout` descendant
    // introducing an external commit with modified tree!) MUST clear pre-drift `recorded_step` origins!
    await writeFile(join(f.projectRoot, 'src', 'ff-upstream.ts'), 'export const upstream = 1\n')
    git(f.projectRoot, ['add', 'src/ff-upstream.ts'])
    git(f.projectRoot, ['commit', '-m', 'simulated fast-forward upstream commit', '--quiet'])
    const originsAfterExternalFastForward = await f.module.readSessionLineOrigins({
      sessionId: f.sessionId,
      path: 'src/fileB.ts',
      target: 'working_tree',
    })
    expect(
      originsAfterExternalFastForward.blocks.every((b) => b.origin.kind !== 'recorded_step'),
    ).toBe(true)

    // R11: External terminal runs `git checkout -f branch-3-9` BEFORE any new turn runs!
    git(f.projectRoot, ['checkout', '-q', '-f', 'branch-3-9'])
    await writeFile(join(f.projectRoot, 'cache.png'), lfsPayload)
    await writeFile(join(f.projectRoot, 'src', 'ext-on-39.ts'), 'export const ext39 = true\n')

    const driftedSession = await f.module.readSessionDiff({
      sessionId: f.sessionId,
      target: 'working_tree',
    })
    expect(driftedSession.baselineCheckpointId).toBeNull()
    expect(driftedSession.files.map((item) => item.path)).toEqual(['src/ext-on-39.ts'])
    const driftedPreview = await f.module.readSessionDiffFile({
      sessionId: f.sessionId,
      target: 'working_tree',
      path: 'src/ext-on-39.ts',
      side: 'after',
    })
    expect(driftedPreview.status === 'available' && driftedPreview.file.content).toContain(
      'ext39 = true',
    )
  }, 45_000)
})
