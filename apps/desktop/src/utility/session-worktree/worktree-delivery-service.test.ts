import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  WORKTREE_DELIVERY_CONFLICT_PATH_LIMIT,
  type AppError,
  type RpcResult,
  defaultBuiltInAdvisorRole,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import { GitLockPool } from '../workspace-changes/git-lock-pool'
import { SessionWorktreeError, SessionWorktreeManager } from './session-worktree-manager'
import { parseMergeTreeOutputZ, WorktreeDeliveryService } from './worktree-delivery-service'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const createdAt = '2026-11-30T00:00:00.000Z'

const defaultSettings = {
  lead: { agentId: 'codex' as const, model: null, effort: null },
  roles: [defaultBuiltInAdvisorRole('claude' as const)],
}

function unwrapOk<T>(result: RpcResult<T>): T {
  if (!result.ok) {
    throw new Error(
      `Expected ok RpcResult, got error (${result.error.code}): ${result.error.message}`,
    )
  }
  return result.value
}

function unwrapErr<T>(result: RpcResult<T>): AppError {
  if (result.ok) {
    throw new Error('Expected failed RpcResult, got ok')
  }
  return result.error
}

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync(
    'git',
    [
      '-c',
      'core.longpaths=true',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'gc.autoDetach=false',
      ...args,
    ],
    {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        ...env,
      },
    },
  ).trim()
}

function countGitObjects(gitDir: string): number {
  const objectsDir = join(gitDir, 'objects')
  if (!existsSync(objectsDir)) return 0
  let count = 0
  for (const entry of readdirSync(objectsDir)) {
    if (!/^[a-f0-9]{2}$/u.test(entry)) continue
    count += readdirSync(join(objectsDir, entry)).length
  }
  return count
}

const cleanupDirs: string[] = []
const openFixtures: Array<{
  service: WorktreeDeliveryService
  manager: SessionWorktreeManager
  db: PactDatabase
}> = []

let templateRoot: string | undefined
let templateRepo: string | undefined
let templateDbPath: string | undefined

beforeAll(async () => {
  templateRoot = await realpath(await mkdtemp(join(tmpdir(), 'pact-wt-delivery-tpl-')))
  templateRepo = join(templateRoot, 'repo')
  templateDbPath = join(templateRoot, 'pact.sqlite')
  mkdirSync(join(templateRepo, 'src'), { recursive: true })
  git(templateRepo, ['init', '-b', 'dev'])
  git(templateRepo, ['config', 'user.name', 'Pact Delivery Test'])
  git(templateRepo, ['config', 'user.email', 'delivery@pact.local'])
  writeFileSync(join(templateRepo, '.gitignore'), '.env.local\nsecret.ign\n', 'utf8')
  writeFileSync(join(templateRepo, 'src/app.ts'), 'export const version = 1\n', 'utf8')
  writeFileSync(join(templateRepo, 'src/shared.ts'), 'line1\nline2\nline3\n', 'utf8')
  git(templateRepo, ['add', '-A'])
  git(templateRepo, ['commit', '-m', 'Initial commit'])
  const templateDb = await PactDatabase.open({ filePath: templateDbPath, migrationsFolder })
  templateDb.close()
})

afterAll(async () => {
  if (templateRoot) {
    await rm(templateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    templateRoot = undefined
  }
})

afterEach(async () => {
  while (openFixtures.length > 0) {
    const item = openFixtures.pop()!
    item.service.dispose()
    // oxlint-disable-next-line no-await-in-loop -- Clean disposal before removing temp roots.
    await item.manager.dispose()
    item.db.close()
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!
    // oxlint-disable-next-line no-await-in-loop
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

async function createDeliveryFixture(options?: {
  baseBranch?: string
  branchName?: string
  isQuitSealed?: () => boolean
  isSessionBlockedByArchive?: (sessionId: string) => boolean
  hasActiveWorkInRoot?: (projectId: string, canonicalRoot: string) => boolean
}) {
  const baseBranch = options?.baseBranch ?? 'dev'
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pact-wt-delivery-')))
  cleanupDirs.push(root)
  const storageRoot = join(root, 'storage')
  const gitRepo = join(root, 'repo')
  cpSync(templateRepo!, gitRepo, { recursive: true })
  if (baseBranch !== 'dev') {
    git(gitRepo, ['branch', '-M', 'dev', baseBranch])
  }
  const dbPath = join(root, 'pact.sqlite')
  copyFileSync(templateDbPath!, dbPath)

  const db = await PactDatabase.open({
    filePath: dbPath,
    migrationsFolder,
  })
  const projectId = randomUUID()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'delivery-repo',
    directoryPath: gitRepo,
    kind: 'git',
    createdAt,
  })

  const lockPool = new GitLockPool((message) => new SessionWorktreeError('WORKSPACE_BUSY', message))
  const manager = new SessionWorktreeManager({
    projects: db.projectCatalogRepository,
    sessions: db.sessionRepository,
    worktrees: db.sessionWorktreeRepository,
    storageRoot,
    lockPool,
  })
  await manager.initialize()

  const onWorktreeChanged = vi.fn<(rootSessionId: string) => void>()
  const service = new WorktreeDeliveryService({
    projects: db.projectCatalogRepository,
    sessions: db.sessionRepository,
    worktrees: db.sessionWorktreeRepository,
    manager,
    lockPool,
    onWorktreeChanged,
    ...(options?.isQuitSealed ? { isQuitSealed: options.isQuitSealed } : {}),
    ...(options?.isSessionBlockedByArchive
      ? { isSessionBlockedByArchive: options.isSessionBlockedByArchive }
      : {}),
    ...(options?.hasActiveWorkInRoot ? { hasActiveWorkInRoot: options.hasActiveWorkInRoot } : {}),
  })
  openFixtures.push({ service, manager, db })

  const sessionId = randomUUID()
  db.sessionRepository.create(
    {
      id: sessionId,
      projectId,
      title: 'Implement delivery loop',
      createdAt,
    },
    defaultSettings,
  )

  unwrapOk(
    await manager.bindSessionWorktree({
      sessionId,
      target: {
        mode: 'new',
        baseRef: baseBranch,
        ...(options?.branchName ? { branchName: options.branchName } : {}),
      },
    }),
  )

  const worktree = db.sessionWorktreeRepository.findForSession(sessionId)!
  return {
    root,
    storageRoot,
    gitRepo,
    gitDir: git(gitRepo, ['rev-parse', '--absolute-git-dir']),
    db,
    projectId,
    sessionId,
    worktree,
    manager,
    service,
    lockPool,
    onWorktreeChanged,
  }
}

describe('parseMergeTreeOutputZ', () => {
  it('parses Git 2.38+ <mode> <oid> <stage>\\t<path> conflict entries, deduplicates stages, and enforces limit', () => {
    const oid = 'a'.repeat(40)
    const blob = 'b'.repeat(40)
    const raw = Buffer.from(
      [
        oid,
        `100644 ${blob} 1\tsrc/conflict file.ts`,
        `100644 ${blob} 2\tsrc/conflict file.ts`,
        `100644 ${blob} 3\tsrc/conflict file.ts`,
        `100644 ${blob} 2\tsrc/other.ts`,
        '',
        'Auto-merging src/conflict file.ts',
      ].join('\0'),
      'utf8',
    )
    const parsed = parseMergeTreeOutputZ(raw)
    expect(parsed.treeOid).toBe(oid)
    expect(parsed.conflictPaths).toEqual(['src/conflict file.ts', 'src/other.ts'])

    const manyEntries = [oid]
    for (let i = 0; i < WORKTREE_DELIVERY_CONFLICT_PATH_LIMIT + 20; i += 1) {
      manyEntries.push(`100644 ${blob} 2\tfile-${i}.ts`)
    }
    manyEntries.push('')
    const capped = parseMergeTreeOutputZ(Buffer.from(manyEntries.join('\0'), 'utf8'))
    expect(capped.conflictPaths).toHaveLength(WORKTREE_DELIVERY_CONFLICT_PATH_LIMIT)
  })
})

describe('WorktreeDeliveryService — commit, filters, and identity guards', () => {
  it('commits verbatim #issue messages under commit.cleanup=strip, honors untracked files despite showUntrackedFiles=no, and preserves partial index on rejection', async () => {
    const f = await createDeliveryFixture({ branchName: 'feat/commit-test' })
    const wtPath = f.worktree.canonicalPath

    git(f.gitRepo, ['config', 'commit.cleanup', 'strip'])
    git(f.gitRepo, ['config', 'status.showUntrackedFiles', 'no'])

    writeFileSync(join(wtPath, 'src/app.ts'), 'export const version = 2\n', 'utf8')
    writeFileSync(join(wtPath, 'src/new-feature.ts'), 'export const added = true\n', 'utf8')
    git(wtPath, ['add', 'src/app.ts'])

    const inspected = unwrapOk(await f.service.inspectDelivery({ sessionId: f.sessionId }))
    expect(inspected.dirtyFileCount).toBe(2)
    expect(inspected.modifiedCount).toBe(1)
    expect(inspected.addedCount).toBe(1)
    expect(inspected.canCommit).toBe(true)
    expect(inspected.canSquashMerge).toBe(false)
    expect(inspected.mergeBlockCode).toBe('worktree_dirty')

    // Reject stale expectedWorktreeHeadOid without disturbing the user's partial staging!
    const staleErr = unwrapErr(
      await f.service.commitWorktree({
        sessionId: f.sessionId,
        message: 'Should fail',
        expectedWorktreeId: f.worktree.id,
        expectedWorktreeHeadOid: '0'.repeat(40),
      }),
    )
    expect(staleErr.code).toBe('CONFLICT')
    expect(git(wtPath, ['diff', '--cached', '--name-only'])).toBe('src/app.ts')
    expect(git(wtPath, ['ls-files', '--others', '--exclude-standard'])).toBe('src/new-feature.ts')

    // Reject mismatched expectedWorktreeId
    const wrongWtErr = unwrapErr(
      await f.service.commitWorktree({
        sessionId: f.sessionId,
        message: 'Should fail',
        expectedWorktreeId: randomUUID(),
      }),
    )
    expect(wrongWtErr.code).toBe('CONFLICT')

    // Reject Side chats and Main-directory sessions
    const sideReceipt = f.db.conversationRepository.createSideChat({
      origin: 'btw',
      operationId: randomUUID(),
      parentSessionId: f.sessionId,
    })
    const sideErr = unwrapErr(
      await f.service.inspectDelivery({ sessionId: sideReceipt.sideChat.id }),
    )
    expect(sideErr.code).toBe('VALIDATION')

    const mainSessionId = randomUUID()
    f.db.sessionRepository.create(
      { id: mainSessionId, projectId: f.projectId, title: 'Main dir session', createdAt },
      defaultSettings,
    )
    const mainErr = unwrapErr(await f.service.inspectDelivery({ sessionId: mainSessionId }))
    expect(mainErr.code).toBe('VALIDATION')

    // Valid commit with leading '#' subject preserved verbatim
    const committed = unwrapOk(
      await f.service.commitWorktree({
        sessionId: f.sessionId,
        message: '#42 Add offline worktree commit',
        expectedWorktreeId: f.worktree.id,
        expectedWorktreeHeadOid: inspected.worktreeHeadOid ?? undefined,
      }),
    )
    expect(git(wtPath, ['log', '-1', '--format=%B'])).toBe('#42 Add offline worktree commit')
    expect(git(wtPath, ['status', '--porcelain', '--untracked-files=all'])).toBe('')
    expect(committed.status.dirtyFileCount).toBe(0)
    expect(committed.status.aheadCommitCount).toBe(1)
    expect(committed.status.canSquashMerge).toBe(true)
    expect(f.onWorktreeChanged).toHaveBeenCalledWith(f.sessionId)
  }, 15_000)

  it('blocks offline commit when changed files require a configured Git content filter (LFS/crypt)', async () => {
    const f = await createDeliveryFixture({ branchName: 'feat/lfs-block' })
    const wtPath = f.worktree.canonicalPath

    git(f.gitRepo, ['config', 'filter.lfs.clean', 'git-lfs clean -- %f'])
    git(f.gitRepo, ['config', 'filter.lfs.required', 'true'])
    writeFileSync(join(wtPath, '.gitattributes'), '*.bin filter=lfs\n', 'utf8')
    writeFileSync(join(wtPath, 'model.bin'), 'RAW_BINARY_PAYLOAD', 'utf8')

    const inspected = unwrapOk(await f.service.inspectDelivery({ sessionId: f.sessionId }))
    expect(inspected.canCommit).toBe(false)
    expect(inspected.commitBlockReason).toMatch(/filter.*lfs/i)

    const commitErr = unwrapErr(
      await f.service.commitWorktree({
        sessionId: f.sessionId,
        message: 'Attempt LFS bypass',
        expectedWorktreeId: f.worktree.id,
      }),
    )
    expect(commitErr.message).toMatch(/filter.*lfs/i)
  })

  it('rejects symlink redirection of a worktree path onto another linked worktree (A-2)', async () => {
    const f = await createDeliveryFixture({ branchName: 'feat/symlink-victim' })
    const otherPrepared = await f.manager.prepareNewWorktree(f.projectId, {
      baseRef: 'dev',
      branchName: 'feat/other-wt',
    })
    const originalPath = f.worktree.canonicalPath
    rmSync(originalPath, { recursive: true, force: true })
    symlinkSync(otherPrepared.canonicalPath, originalPath)

    const inspectedErr = unwrapErr(await f.service.inspectDelivery({ sessionId: f.sessionId }))
    expect(inspectedErr.code).toBe('PERMISSION_DENIED')
    await otherPrepared.rollback()
  })
})

describe('WorktreeDeliveryService — zero-write squash merge, safety guards, and Undo', () => {
  async function createMergeFixture() {
    const f = await createDeliveryFixture({
      baseBranch: 'release/v2',
      branchName: 'feat/merge-loop',
    })
    const wtPath = f.worktree.canonicalPath
    writeFileSync(join(wtPath, 'src/shared.ts'), 'line1\nline2\nline3-from-wt\n', 'utf8')
    writeFileSync(join(wtPath, 'src/wt-only.ts'), 'export const wt = true\n', 'utf8')
    git(wtPath, ['add', '-A'])
    git(wtPath, ['commit', '-m', 'Worktree feature'])
    return f
  }

  it('blocks squash merge while Main is dirty or on the wrong branch', async () => {
    const f = await createMergeFixture()
    // 1. Main dirty blocks squash merge
    writeFileSync(join(f.gitRepo, 'src/untracked.tmp'), 'dirty\n', 'utf8')
    const dirtyInspect = unwrapOk(await f.service.inspectDelivery({ sessionId: f.sessionId }))
    expect(dirtyInspect.canSquashMerge).toBe(false)
    expect(dirtyInspect.mergeBlockCode).toBe('main_dirty')
    expect(dirtyInspect.baseRef).toBe('release/v2')
    rmSync(join(f.gitRepo, 'src/untracked.tmp'))

    // 2. Main on wrong branch blocks squash merge
    git(f.gitRepo, ['checkout', '-b', 'other-branch'])
    const wrongBranchInspect = unwrapOk(await f.service.inspectDelivery({ sessionId: f.sessionId }))
    expect(wrongBranchInspect.canSquashMerge).toBe(false)
    expect(wrongBranchInspect.mergeBlockCode).toBe('main_wrong_branch')
    git(f.gitRepo, ['checkout', 'release/v2'])
  })

  it('reports conflicts without changing Main or writing Git objects', async () => {
    const f = await createMergeFixture()
    // 3. Conflicting edit on Main: preview writes ZERO objects into .git/objects and leaves Main untouched
    writeFileSync(join(f.gitRepo, 'src/shared.ts'), 'line1\nline2\nline3-from-main\n', 'utf8')
    git(f.gitRepo, ['add', 'src/shared.ts'])
    git(f.gitRepo, ['commit', '-m', 'Conflicting change on release/v2'])

    const objCountBefore = countGitObjects(f.gitDir)
    const conflictInspect = unwrapOk(await f.service.inspectDelivery({ sessionId: f.sessionId }))
    const objCountAfter = countGitObjects(f.gitDir)
    expect(objCountAfter).toBe(objCountBefore)
    expect(git(f.gitRepo, ['status', '--porcelain'])).toBe('')
    expect(conflictInspect.canSquashMerge).toBe(false)
    expect(conflictInspect.mergeBlockCode).toBe('conflicts')
    expect(conflictInspect.conflictPaths).toContain('src/shared.ts')
  })

  it('squashes a clean three-way merge behind Main and blocks Undo while Main is dirty', async () => {
    const f = await createMergeFixture()
    writeFileSync(join(f.gitRepo, 'src/main-only.ts'), 'export const mainSide = 1\n', 'utf8')
    git(f.gitRepo, ['add', 'src/main-only.ts'])
    git(f.gitRepo, ['commit', '-m', 'Non-conflicting commit on release/v2'])
    const preMergeBaseOid = git(f.gitRepo, ['rev-parse', 'HEAD'])

    const readyInspect = unwrapOk(await f.service.inspectDelivery({ sessionId: f.sessionId }))
    expect(readyInspect.behindCommitCount).toBe(1)
    expect(readyInspect.canSquashMerge).toBe(true)

    const merged = unwrapOk(
      await f.service.squashMergeWorktree({
        sessionId: f.sessionId,
        message: 'Squash worktree feature into release/v2',
        expectedWorktreeId: f.worktree.id,
        expectedBaseOid: preMergeBaseOid,
        expectedWorktreeHeadOid: readyInspect.worktreeHeadOid ?? undefined,
      }),
    )
    expect(merged.baseRef).toBe('release/v2')
    expect(merged.preMergeBaseOid).toBe(preMergeBaseOid)
    expect(merged.status.mergeState).toBe('merged_undoable')
    expect(merged.status.canUndoMerge).toBe(true)
    expect(git(f.gitRepo, ['status', '--porcelain'])).toBe('')
    expect(readFileSync(join(f.gitRepo, 'src/wt-only.ts'), 'utf8')).toBe('export const wt = true\n')
    expect(readFileSync(join(f.gitRepo, 'src/main-only.ts'), 'utf8')).toBe(
      'export const mainSide = 1\n',
    )

    // Archive inspection confirms clean squash merge (populates mergedCommitOid)
    const archiveInfo = await f.manager.inspectWorktreeForArchive(f.sessionId)
    expect(archiveInfo?.mergedCommitOid).toBe(merged.mergedCommitOid)

    // Post-merge Main dirtiness keeps mergeState='merged_undoable' while blocking Undo
    writeFileSync(join(f.gitRepo, 'src/local-edit.tmp'), 'temp\n', 'utf8')
    const dirtyPostMerge = unwrapOk(await f.service.inspectDelivery({ sessionId: f.sessionId }))
    expect(dirtyPostMerge.mergeState).toBe('merged_undoable')
    expect(dirtyPostMerge.canUndoMerge).toBe(false)
    expect(dirtyPostMerge.undoBlockReason).toMatch(/uncommitted/i)
    rmSync(join(f.gitRepo, 'src/local-edit.tmp'))
  }, 15_000)

  it('blocks squash merge from overwriting an ignored file', async () => {
    const f = await createDeliveryFixture({ branchName: 'feat/ignored-guard' })
    const wtPath = f.worktree.canonicalPath

    // Direct gitignored collision
    writeFileSync(join(f.gitRepo, '.env.local'), 'KEEP_MY_SECRET=true\n', 'utf8')
    writeFileSync(join(wtPath, '.env.local'), 'OVERWRITTEN=bad\n', 'utf8')
    git(wtPath, ['add', '-f', '.env.local'])
    git(wtPath, ['commit', '-m', 'Track .env.local'])

    const collidedErr = unwrapErr(
      await f.service.squashMergeWorktree({
        sessionId: f.sessionId,
        message: 'Attempt overwrite ignored file',
        expectedWorktreeId: f.worktree.id,
      }),
    )
    expect(collidedErr.code).toBe('CONFLICT')
    expect(readFileSync(join(f.gitRepo, '.env.local'), 'utf8')).toBe('KEEP_MY_SECRET=true\n')
    expect(git(f.gitRepo, ['status', '--porcelain'])).toBe('')
  })

  it('blocks an ignored-file collision through a hardlink', async () => {
    const f = await createDeliveryFixture({ branchName: 'feat/ignored-hardlink' })
    const wtPath = f.worktree.canonicalPath
    linkSync(join(f.gitRepo, 'src/app.ts'), join(f.gitRepo, 'secret.ign'))
    rmSync(join(wtPath, 'src/app.ts'))
    writeFileSync(join(wtPath, 'secret.ign'), 'REPLACED_HARDLINK=bad\n', 'utf8')
    git(wtPath, ['add', '-f', '-A'])
    git(wtPath, ['commit', '-m', 'Delete src/app.ts and add secret.ign'])

    const hardlinkErr = unwrapErr(
      await f.service.squashMergeWorktree({
        sessionId: f.sessionId,
        message: 'Attempt hardlink bypass',
        expectedWorktreeId: f.worktree.id,
      }),
    )
    expect(hardlinkErr.code).toBe('CONFLICT')
    expect(readFileSync(join(f.gitRepo, 'secret.ign'), 'utf8')).toBe('export const version = 1\n')
    expect(git(f.gitRepo, ['status', '--porcelain'])).toBe('')
  })

  it('blocks squash merge when Main configures a custom working-tree encoding', async () => {
    const f = await createDeliveryFixture({ branchName: 'feat/working-tree-encoding' })
    const wtPath = f.worktree.canonicalPath
    writeFileSync(
      join(f.gitRepo, '.gitattributes'),
      'encoded.txt working-tree-encoding=UTF-16\n',
      'utf8',
    )
    git(f.gitRepo, ['add', '.gitattributes'])
    git(f.gitRepo, ['commit', '-m', 'Configure working-tree-encoding'])

    writeFileSync(join(wtPath, 'encoded.txt'), 'hello utf8\n', 'utf8')
    git(wtPath, ['add', 'encoded.txt'])
    git(wtPath, ['commit', '-m', 'Add encoded.txt'])

    const encErr = unwrapErr(
      await f.service.squashMergeWorktree({
        sessionId: f.sessionId,
        message: 'Merge encoded file',
        expectedWorktreeId: f.worktree.id,
      }),
    )
    expect(encErr.message).toMatch(/working-tree-encoding/i)
    expect(existsSync(join(f.gitRepo, 'encoded.txt'))).toBe(false)
    expect(git(f.gitRepo, ['status', '--porcelain'])).toBe('')
  })

  describe('0600 permissions, transitions, and consecutive squashes', () => {
    let f: Awaited<ReturnType<typeof createDeliveryFixture>>

    beforeEach(async () => {
      f = await createDeliveryFixture({ branchName: 'feat/edge-transitions' })
    })

    it('preserves 0600 file permissions (A-4), handles file<->directory transitions, consecutive squashes, Undo previousMerge restoration, and naturalAlreadyHasMerged (A-3)', async () => {
      const wtPath = f.worktree.canonicalPath

      chmodSync(join(f.gitRepo, 'src/app.ts'), 0o600)
      writeFileSync(join(f.gitRepo, 'entry'), 'file-form\n', 'utf8')
      git(f.gitRepo, ['add', 'entry'])
      git(f.gitRepo, ['commit', '-m', 'Add entry file'])
      git(wtPath, ['merge', '--ff-only', 'dev'])

      // Squash #1: modify 0600 file + replace file `entry` with dir `entry/index.ts` + add doc.txt
      writeFileSync(join(wtPath, 'src/app.ts'), 'export const version = 2\n', 'utf8')
      rmSync(join(wtPath, 'entry'))
      mkdirSync(join(wtPath, 'entry'), { recursive: true })
      writeFileSync(join(wtPath, 'entry/index.ts'), 'export const dirForm = true\n', 'utf8')
      writeFileSync(join(wtPath, 'doc.txt'), 'v1\n', 'utf8')
      unwrapOk(
        await f.service.commitWorktree({
          sessionId: f.sessionId,
          message: 'Commit 1',
          expectedWorktreeId: f.worktree.id,
        }),
      )

      const squash1 = unwrapOk(
        await f.service.squashMergeWorktree({
          sessionId: f.sessionId,
          message: 'Squash 1',
          expectedWorktreeId: f.worktree.id,
        }),
      )
      const afterFirstMerge = f.db.sessionWorktreeRepository.findById(f.worktree.id)!
      expect(afterFirstMerge.mergedAt).toBeTruthy()
      expect(afterFirstMerge.lastMainDeliveryAt).toBe(afterFirstMerge.mergedAt)
      expect(
        process.platform === 'win32' ||
          (statSync(join(f.gitRepo, 'src/app.ts')).mode & 0o777) === 0o600,
      ).toBe(true)
      expect(readFileSync(join(f.gitRepo, 'entry/index.ts'), 'utf8')).toBe(
        'export const dirForm = true\n',
      )

      // Squash #2: follow-up same-line edit on doc.txt AND delete entry/index.ts
      writeFileSync(join(wtPath, 'doc.txt'), 'v2\n', 'utf8')
      rmSync(join(wtPath, 'entry/index.ts'))
      unwrapOk(
        await f.service.commitWorktree({
          sessionId: f.sessionId,
          message: 'Commit 2',
          expectedWorktreeId: f.worktree.id,
        }),
      )

      const archiveAfterNewCommit = await f.manager.inspectWorktreeForArchive(f.sessionId)
      expect(archiveAfterNewCommit?.mergedCommitOid).toBeUndefined()

      const squash2 = unwrapOk(
        await f.service.squashMergeWorktree({
          sessionId: f.sessionId,
          message: 'Squash 2',
          expectedWorktreeId: f.worktree.id,
        }),
      )
      expect(readFileSync(join(f.gitRepo, 'doc.txt'), 'utf8')).toBe('v2\n')
      expect(existsSync(join(f.gitRepo, 'entry'))).toBe(false)

      const afterSecondMerge = f.db.sessionWorktreeRepository.findById(f.worktree.id)!
      expect(afterSecondMerge.lastMainDeliveryAt).toBe(afterSecondMerge.mergedAt)
      expect(afterSecondMerge.lastMainDeliveryAt! > afterFirstMerge.lastMainDeliveryAt!).toBe(true)

      // Undo Squash #2 restores dev to Squash #1 AND restores previousMerge receipt
      const undo2 = unwrapOk(
        await f.service.undoWorktreeMerge({
          sessionId: f.sessionId,
          expectedWorktreeId: f.worktree.id,
          expectedMergedCommitOid: squash2.mergedCommitOid,
        }),
      )
      const afterUndo = f.db.sessionWorktreeRepository.findById(f.worktree.id)!
      expect(afterUndo.mergedAt).toBe(afterFirstMerge.mergedAt)
      expect(afterUndo.lastMainDeliveryAt).toBeTruthy()
      expect(afterUndo.lastMainDeliveryAt! > afterSecondMerge.lastMainDeliveryAt!).toBe(true)
      expect(undo2.restoredBaseOid).toBe(squash1.mergedCommitOid)
      expect(readFileSync(join(f.gitRepo, 'doc.txt'), 'utf8')).toBe('v1\n')
      expect(readFileSync(join(f.gitRepo, 'entry/index.ts'), 'utf8')).toBe(
        'export const dirForm = true\n',
      )
      expect(undo2.status.mergeState).toBe('none')
      expect(undo2.status.canSquashMerge).toBe(true)

      // Re-apply Squash #2 cleanly -> must NOT conflict or resurrect entry/index.ts
      unwrapOk(
        await f.service.squashMergeWorktree({
          sessionId: f.sessionId,
          message: 'Squash 2 reapplied',
          expectedWorktreeId: f.worktree.id,
        }),
      )
      expect(readFileSync(join(f.gitRepo, 'doc.txt'), 'utf8')).toBe('v2\n')
      expect(existsSync(join(f.gitRepo, 'entry'))).toBe(false)

      // A-3: Normal `git merge <wt-branch>` into dev after a squash must keep Git's newer natural merge-base
      writeFileSync(join(wtPath, 'doc.txt'), 'v3-regular-merged\n', 'utf8')
      git(wtPath, ['add', 'doc.txt'])
      git(wtPath, ['commit', '-m', 'W3'])
      git(f.gitRepo, ['merge', '--no-edit', '-X', 'theirs', f.worktree.branchName])
      writeFileSync(join(f.gitRepo, 'src/app.ts'), 'export const version = 99\n', 'utf8')
      git(f.gitRepo, ['add', 'src/app.ts'])
      git(f.gitRepo, ['commit', '-m', 'Main edits src/app.ts after regular merge'])
      writeFileSync(join(wtPath, 'doc.txt'), 'v4-after-regular-merge\n', 'utf8')
      git(wtPath, ['add', 'doc.txt'])
      git(wtPath, ['commit', '-m', 'W4'])

      unwrapOk(
        await f.service.squashMergeWorktree({
          sessionId: f.sessionId,
          message: 'Squash W4 cleanly',
          expectedWorktreeId: f.worktree.id,
        }),
      )
      expect(readFileSync(join(f.gitRepo, 'doc.txt'), 'utf8')).toBe('v4-after-regular-merge\n')
      expect(readFileSync(join(f.gitRepo, 'src/app.ts'), 'utf8')).toBe(
        'export const version = 99\n',
      )
    }, 15_000)
  })
})

describe('WorktreeDeliveryService — admission guards, crash reconciliation, and case-only renames', () => {
  it('blocks writes when quit-sealed, archive-blocked, or root has active work', async () => {
    let quitSealed = false
    let archiveBlocked = false
    let rootBusy = false

    const f = await createDeliveryFixture({
      branchName: 'feat/admission',
      isQuitSealed: () => quitSealed,
      isSessionBlockedByArchive: () => archiveBlocked,
      hasActiveWorkInRoot: () => rootBusy,
    })
    writeFileSync(
      join(f.worktree.canonicalPath, 'src/app.ts'),
      'export const version = 9\n',
      'utf8',
    )

    rootBusy = true
    const busyInspect = unwrapOk(await f.service.inspectDelivery({ sessionId: f.sessionId }))
    expect(busyInspect.canCommit).toBe(false)
    expect(busyInspect.mergeBlockCode).toBe('workspace_busy')
    rootBusy = false

    archiveBlocked = true
    const archErr = unwrapErr(
      await f.service.commitWorktree({
        sessionId: f.sessionId,
        message: 'Blocked by archive',
        expectedWorktreeId: f.worktree.id,
      }),
    )
    expect(archErr.code).toBe('WORKSPACE_BUSY')
    archiveBlocked = false

    quitSealed = true
    const quitErr = unwrapErr(
      await f.service.commitWorktree({
        sessionId: f.sessionId,
        message: 'Blocked by quit',
        expectedWorktreeId: f.worktree.id,
      }),
    )
    expect(quitErr.code).toBe('RUNTIME_UNAVAILABLE')
  })

  describe('persisted pendingDelivery crash reconciliation', () => {
    let f: Awaited<ReturnType<typeof createDeliveryFixture>>

    beforeEach(async () => {
      f = await createDeliveryFixture({ branchName: 'feat/reconcile' })
    })

    it('reconciles persisted pendingDelivery on inspect (landed, clean-old, diverged, mismatched mainRoot, and operationId isolation)', async () => {
      const wtPath = f.worktree.canonicalPath
      const oldOid = git(f.gitRepo, ['rev-parse', 'HEAD'])

      writeFileSync(join(wtPath, 'src/app.ts'), 'export const version = 10\n', 'utf8')
      const commitRes = unwrapOk(
        await f.service.commitWorktree({
          sessionId: f.sessionId,
          message: 'Commit for reconcile',
          expectedWorktreeId: f.worktree.id,
        }),
      )
      const wtHeadOid = commitRes.commitOid

      // Case 1: mismatched mainRoot -> fails closed with recovery_required
      f.db.sessionWorktreeRepository.setPendingDelivery(f.worktree.id, {
        operationId: randomUUID(),
        kind: 'squash',
        targetRef: 'refs/heads/dev',
        baseRef: 'dev',
        oldOid,
        newOid: 'c'.repeat(40),
        mainRoot: '/some/other/checkout',
        mainGitDir: f.gitDir,
        worktreeHeadOid: wtHeadOid,
        previousMerge: null,
        startedAt: createdAt,
      })
      const mismatchInspect = unwrapOk(await f.service.inspectDelivery({ sessionId: f.sessionId }))
      expect(mismatchInspect.mergeBlockCode).toBe('recovery_required')

      // Case 2: Main cleanly stayed at oldOid -> cleared automatically
      f.db.sessionWorktreeRepository.setPendingDelivery(f.worktree.id, {
        operationId: randomUUID(),
        kind: 'squash',
        targetRef: 'refs/heads/dev',
        baseRef: 'dev',
        oldOid,
        newOid: 'c'.repeat(40),
        mainRoot: f.gitRepo,
        mainGitDir: f.gitDir,
        worktreeHeadOid: wtHeadOid,
        previousMerge: null,
        startedAt: createdAt,
      })
      const revertedInspect = unwrapOk(await f.service.inspectDelivery({ sessionId: f.sessionId }))
      expect(revertedInspect.canSquashMerge).toBe(true)
      expect(f.db.sessionWorktreeRepository.findById(f.worktree.id)?.pendingDelivery).toBeNull()

      // Case 3: Main dirty/diverged -> blocks with recovery_required
      writeFileSync(join(f.gitRepo, 'src/half-written.tmp'), 'partial\n', 'utf8')
      f.db.sessionWorktreeRepository.setPendingDelivery(f.worktree.id, {
        operationId: randomUUID(),
        kind: 'squash',
        targetRef: 'refs/heads/dev',
        baseRef: 'dev',
        oldOid,
        newOid: 'c'.repeat(40),
        mainRoot: f.gitRepo,
        mainGitDir: f.gitDir,
        worktreeHeadOid: wtHeadOid,
        previousMerge: null,
        startedAt: createdAt,
      })
      const divergedInspect = unwrapOk(await f.service.inspectDelivery({ sessionId: f.sessionId }))
      expect(divergedInspect.mergeBlockCode).toBe('recovery_required')
      expect(f.db.sessionWorktreeRepository.findById(f.worktree.id)?.pendingDelivery).not.toBeNull()
      rmSync(join(f.gitRepo, 'src/half-written.tmp'))

      // Case 4: Main already cleanly landed on newOid -> finalizes SQLite merge receipt
      writeFileSync(join(f.gitRepo, 'src/app.ts'), 'export const version = 10\n', 'utf8')
      git(f.gitRepo, ['add', 'src/app.ts'])
      git(f.gitRepo, ['commit', '-m', 'Simulated landed squash'])
      const landedOid = git(f.gitRepo, ['rev-parse', 'HEAD'])

      f.db.sessionWorktreeRepository.setPendingDelivery(f.worktree.id, {
        operationId: randomUUID(),
        kind: 'squash',
        targetRef: 'refs/heads/dev',
        baseRef: 'dev',
        oldOid,
        newOid: landedOid,
        mainRoot: f.gitRepo,
        mainGitDir: f.gitDir,
        worktreeHeadOid: wtHeadOid,
        previousMerge: null,
        startedAt: createdAt,
      })
      const landedInspect = unwrapOk(await f.service.inspectDelivery({ sessionId: f.sessionId }))
      expect(landedInspect.mergeState).toBe('merged_undoable')
      expect(landedInspect.mergedCommitOid).toBe(landedOid)
      expect(landedInspect.canUndoMerge).toBe(true)

      const persisted = f.db.sessionWorktreeRepository.findById(f.worktree.id)
      expect(persisted?.pendingDelivery).toBeNull()
      expect(persisted?.mergedCommitOid).toBe(landedOid)

      // A-1: operationId-scoped setPendingDelivery prevents stale operationId from clearing a newer pending intent
      const opA = randomUUID()
      const opB = randomUUID()
      f.db.sessionWorktreeRepository.setPendingDelivery(f.worktree.id, {
        operationId: opB,
        kind: 'undo',
        targetRef: 'refs/heads/dev',
        baseRef: 'dev',
        oldOid: landedOid,
        newOid: oldOid,
        mainRoot: f.gitRepo,
        mainGitDir: f.gitDir,
        worktreeHeadOid: wtHeadOid,
        previousMerge: null,
        startedAt: createdAt,
      })
      f.db.sessionWorktreeRepository.setPendingDelivery(f.worktree.id, null, opA)
      expect(
        f.db.sessionWorktreeRepository.findById(f.worktree.id)?.pendingDelivery?.operationId,
      ).toBe(opB)
      f.db.sessionWorktreeRepository.setPendingDelivery(f.worktree.id, null, opB)
      expect(f.db.sessionWorktreeRepository.findById(f.worktree.id)?.pendingDelivery).toBeNull()
    })
  })

  describe('case-only renames across squash and Undo', () => {
    let f: Awaited<ReturnType<typeof createDeliveryFixture>>

    beforeEach(async () => {
      f = await createDeliveryFixture({ branchName: 'feat/case-rename' })
    })

    it('handles case-only renames safely during squash merge and Undo on case-insensitive filesystems', async () => {
      const wtPath = f.worktree.canonicalPath

      writeFileSync(join(f.gitRepo, 'src/CamelCase.ts'), 'export const c = 1\n', 'utf8')
      git(f.gitRepo, ['add', 'src/CamelCase.ts'])
      git(f.gitRepo, ['commit', '-m', 'Add CamelCase.ts'])
      git(wtPath, ['merge', '--ff-only', 'dev'])

      git(wtPath, ['mv', 'src/CamelCase.ts', 'src/camelcase.ts'])
      git(wtPath, ['commit', '-m', 'Lowercase filename'])

      unwrapOk(
        await f.service.squashMergeWorktree({
          sessionId: f.sessionId,
          message: 'Squash case-only rename',
          expectedWorktreeId: f.worktree.id,
        }),
      )
      expect(readdirSync(join(f.gitRepo, 'src'))).toContain('camelcase.ts')
      expect(readdirSync(join(f.gitRepo, 'src'))).not.toContain('CamelCase.ts')
      expect(git(f.gitRepo, ['status', '--porcelain'])).toBe('')

      unwrapOk(
        await f.service.undoWorktreeMerge({
          sessionId: f.sessionId,
          expectedWorktreeId: f.worktree.id,
        }),
      )
      expect(readdirSync(join(f.gitRepo, 'src'))).toContain('CamelCase.ts')
      expect(readdirSync(join(f.gitRepo, 'src'))).not.toContain('camelcase.ts')
      expect(git(f.gitRepo, ['status', '--porcelain'])).toBe('')
    }, 15_000)
  })

  describe('long >255-char worktree branches', () => {
    let f: Awaited<ReturnType<typeof createDeliveryFixture>>
    let wtPath: string
    let longBranch: string

    beforeEach(async () => {
      f = await createDeliveryFixture({ branchName: 'feat/short-initial' })
      wtPath = f.worktree.canonicalPath
      longBranch = `feat/${'a'.repeat(120)}/${'b'.repeat(140)}`
      if (longBranch.length <= 255) {
        throw new Error(`Expected >255-char branch name, got ${longBranch.length}`)
      }
      // Switch the isolated worktree to a >255-char multi-segment branch directly in Git.
      git(wtPath, ['checkout', '-b', longBranch])
      writeFileSync(join(wtPath, 'src/long-branch.ts'), 'export const longBranch = true\n', 'utf8')
    })

    it('uses full long Git refs for Commit CAS and caps branch DTOs', async () => {
      expect(longBranch.length).toBeGreaterThan(255)

      // 1. listProjectWorktrees must filter >255-char branches so overview schema stays valid.
      const overview = unwrapOk(await f.manager.listProjectWorktrees(f.projectId))
      expect(overview.branches).not.toContain(longBranch)

      // 2. inspectDelivery clamps DTO branchName <= 255 chars cleanly.
      const inspected = unwrapOk(await f.service.inspectDelivery({ sessionId: f.sessionId }))
      expect(inspected.branchName.length).toBeLessThanOrEqual(255)
      expect(inspected.canCommit).toBe(true)

      // 3. commitWorktree must update the real full >255-char branch via CAS (no false CONFLICT!).
      const committed = unwrapOk(
        await f.service.commitWorktree({
          sessionId: f.sessionId,
          message: 'Commit on >255-char branch',
          expectedWorktreeId: f.worktree.id,
          expectedWorktreeHeadOid: inspected.worktreeHeadOid ?? undefined,
        }),
      )
      expect(git(wtPath, ['rev-parse', `refs/heads/${longBranch}`])).toBe(committed.commitOid)
      expect(committed.branchName.length).toBeLessThanOrEqual(255)
    })

    it('merges and undoes a worktree branch longer than 255 characters', async () => {
      git(wtPath, ['add', 'src/long-branch.ts'])
      git(wtPath, ['commit', '-m', 'Commit on long branch'])

      // 4. squashMergeWorktree and undoWorktreeMerge also succeed cleanly against baseRef.
      const merged = unwrapOk(
        await f.service.squashMergeWorktree({
          sessionId: f.sessionId,
          message: 'Squash >255-char branch',
          expectedWorktreeId: f.worktree.id,
        }),
      )
      expect(readFileSync(join(f.gitRepo, 'src/long-branch.ts'), 'utf8')).toContain(
        'longBranch = true',
      )
      expect(merged.branchName.length).toBeLessThanOrEqual(255)

      unwrapOk(
        await f.service.undoWorktreeMerge({
          sessionId: f.sessionId,
          expectedWorktreeId: f.worktree.id,
        }),
      )
      expect(existsSync(join(f.gitRepo, 'src/long-branch.ts'))).toBe(false)
    }, 15_000)
  })

  it('commits same-second same-byte-length edits reliably across second boundaries (racy-git protection)', async () => {
    // Align at the start of a whole second so checkout + same-size edit land in the same second `S`.
    const phaseMs = Date.now() % 1000
    if (phaseMs > 300) {
      await new Promise<void>((resolveWait) => setTimeout(resolveWait, 1020 - phaseMs))
    }
    const f = await createDeliveryFixture({ branchName: 'feat/racy-same-size' })
    const wtPath = f.worktree.canonicalPath
    writeFileSync(join(wtPath, 'src/app.ts'), 'export const version = 2\n', 'utf8')
    const editSec = Math.floor(Date.now() / 1000)

    // Cross into `editSec + 1` before copyFile(realIndexPath -> tempIndexPath) runs inside commitWorktree.
    const toNextSecondMs = (editSec + 1) * 1000 + 30 - Date.now()
    if (toNextSecondMs > 0) {
      await new Promise<void>((resolveWait) => setTimeout(resolveWait, toNextSecondMs))
    }

    const committed = unwrapOk(
      await f.service.commitWorktree({
        sessionId: f.sessionId,
        message: 'Commit same-size racy edit',
        expectedWorktreeId: f.worktree.id,
      }),
    )
    expect(committed.status.dirtyFileCount).toBe(0)
    unwrapOk(
      await f.service.squashMergeWorktree({
        sessionId: f.sessionId,
        message: 'Merge racy edit',
        expectedWorktreeId: f.worktree.id,
      }),
    )
    expect(readFileSync(join(f.gitRepo, 'src/app.ts'), 'utf8')).toBe('export const version = 2\n')
  }, 15_000)

  it('advances lastMainDeliveryAt when recovering a completed pending Undo', async () => {
    const f = await createDeliveryFixture()
    const wtPath = f.worktree.canonicalPath
    // 4. Crash-recovery reconciliation of a completed pending undo preserves pending.startedAt monotonically.
    const crashUndoAt = new Date(Date.now() + 60_000).toISOString()
    const currentMainHead = git(f.gitRepo, ['rev-parse', 'HEAD'])
    const currentMainGitDir = git(f.gitRepo, ['rev-parse', '--absolute-git-dir'])
    const currentBaseRef = git(f.gitRepo, ['rev-parse', '--abbrev-ref', 'HEAD'])
    f.db.sessionWorktreeRepository.setPendingDelivery(f.worktree.id, {
      operationId: 'recover-undo-op',
      kind: 'undo',
      targetRef: `refs/heads/${currentBaseRef}`,
      baseRef: currentBaseRef,
      oldOid: '0'.repeat(40),
      newOid: currentMainHead,
      mainRoot: f.gitRepo,
      mainGitDir: currentMainGitDir,
      worktreeHeadOid: git(wtPath, ['rev-parse', 'HEAD']),
      previousMerge: null,
      startedAt: crashUndoAt,
    })
    unwrapOk(await f.service.inspectDelivery({ sessionId: f.sessionId }))
    const afterRecoveredUndo = f.db.sessionWorktreeRepository.findById(f.worktree.id)!
    expect(afterRecoveredUndo.mergedAt).toBeNull()
    expect(afterRecoveredUndo.lastMainDeliveryAt).toBe(crashUndoAt)
  })

  it('blocks remoteRestricted worktree commit and squash merge when sensitive files (.env) are touched', async () => {
    const f = await createDeliveryFixture({ branchName: 'feat/remote-env-block' })
    const wtPath = f.worktree.canonicalPath
    writeFileSync(join(wtPath, '.env'), 'API_KEY=secret\n', 'utf8')

    // 1. Remote commit refuses to stage/commit restricted .env file
    const remoteCommit = await f.service.commitWorktree(
      {
        sessionId: f.sessionId,
        message: 'Should be blocked remotely',
        expectedWorktreeId: f.worktree.id,
      },
      { remoteRestricted: true },
    )
    expect(remoteCommit).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

    // 2. Local commit succeeds, then remote squash merge refuses because diff touches .env
    unwrapOk(
      await f.service.commitWorktree({
        sessionId: f.sessionId,
        message: 'Local commit with env',
        expectedWorktreeId: f.worktree.id,
      }),
    )
    const remoteSquash = await f.service.squashMergeWorktree(
      {
        sessionId: f.sessionId,
        message: 'Should block remote squash',
        expectedWorktreeId: f.worktree.id,
      },
      { remoteRestricted: true },
    )
    expect(remoteSquash).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
  })
})
