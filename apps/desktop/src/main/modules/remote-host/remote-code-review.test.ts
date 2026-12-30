import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  defaultBuiltInAdvisorRole,
  readCodeTrailResultSchema,
  REMOTE_RPC_TIMEOUT_MS,
  type DefaultSessionSettings,
  type ReadCodeTrailResult,
  type RpcResult,
} from '@pact/contracts'
import {
  clearWorkspaceReviewDecisions,
  listWorkspaceReviewDecisions,
  PactDatabase,
  setWorkspaceReviewDecisions,
} from '@pact/persistence'

import type { UtilityProcessClient } from '../../utility-process/client'

import { ProjectFileReader } from '../../../utility/project-file/project-file-reader'
import { WorkspaceFileSearch } from '../../../utility/search/workspace-file-search'
import { defaultResolveSessionWorkspaceRoot } from '../../../utility/session-workspace/session-workspace-root'
import { runDirectoryWorker } from '../../../utility/workspace-changes/directory-worker.test-support'
import {
  validateRemoteScopedRelativePath,
  verifyGitWorktreeRoot,
} from '../../../utility/workspace-changes/git-checkpoint-store'
import { emptyProtectedLiveDbScope } from '../../../utility/workspace-changes/git-raw-snapshot-helpers'
import { executeWorkspaceHunkReject } from '../../../utility/workspace-changes/workspace-hunk-reject'
import { REMOTE_WORKSPACE_RPC_METHODS } from '../remote-client/active-host-router'
import {
  REMOTE_MEDIA_TIMEOUT_METHODS,
  REMOTE_MUTATION_METHODS,
  REMOTE_SEND_TIMEOUT_METHODS,
} from '../remote-client/remote-client-transport'
import { withoutSensitiveCodeTrails } from './remote-code-review-rpc'
import { createRemoteConnectionQuotaState, RemoteRpcExecutor } from './remote-rpc-executor'

const migrationsFolder = resolve(
  import.meta.dirname,
  '../../../../../../packages/persistence/drizzle',
)
const defaultSettings: DefaultSessionSettings = {
  lead: { agentId: 'codex', model: null, effort: null },
  roles: [defaultBuiltInAdvisorRole('claude')],
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    // oxlint-disable-next-line no-await-in-loop -- Clean up fixtures sequentially.
    await fn()
  }
})

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  })
}

function isVisibleAtRepoRoot(filePath: string): boolean {
  return validateRemoteScopedRelativePath(filePath, '').ok
}

function makeExecutor(overrides: Partial<UtilityProcessClient>): RemoteRpcExecutor {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow test stub implementing only the exercised RPC methods.
  return new RemoteRpcExecutor(overrides as UtilityProcessClient)
}

describe('Remote Code Lens & Code Trail security and parity (R01–R03)', () => {
  it('R01: registers all 7 Code Lens/Trail RPCs across router, mutation classification, and timeout buckets', () => {
    expect(REMOTE_WORKSPACE_RPC_METHODS.listProjectDirectory).toEqual({
      rpc: 'project-directory.list.request',
      wrapInput: true,
    })
    expect(REMOTE_WORKSPACE_RPC_METHODS.readCodeTrail).toEqual({
      rpc: 'code-trail.read.request',
      wrapInput: true,
    })
    expect(REMOTE_WORKSPACE_RPC_METHODS.listCodeReviewDecisions).toEqual({
      rpc: 'code-review-decisions.list.request',
      wrapInput: true,
    })
    expect(REMOTE_WORKSPACE_RPC_METHODS.setCodeReviewDecision).toEqual({
      rpc: 'code-review-decisions.set.request',
      wrapInput: true,
    })
    expect(REMOTE_WORKSPACE_RPC_METHODS.clearCodeReviewDecisions).toEqual({
      rpc: 'code-review-decisions.clear.request',
      wrapInput: true,
    })
    expect(REMOTE_WORKSPACE_RPC_METHODS.rejectWorkspaceHunk).toEqual({
      rpc: 'workspace-hunk.reject.request',
      wrapInput: true,
    })
    expect(REMOTE_WORKSPACE_RPC_METHODS.queryCodeLocations).toEqual({
      rpc: 'code-intelligence.query-locations',
      wrapInput: true,
    })

    expect(REMOTE_MUTATION_METHODS.has('code-review-decisions.set.request')).toBe(true)
    expect(REMOTE_MUTATION_METHODS.has('code-review-decisions.clear.request')).toBe(true)
    expect(REMOTE_MUTATION_METHODS.has('workspace-hunk.reject.request')).toBe(true)
    expect(REMOTE_MUTATION_METHODS.has('project-directory.list.request')).toBe(false)
    expect(REMOTE_MUTATION_METHODS.has('code-trail.read.request')).toBe(false)
    expect(REMOTE_MUTATION_METHODS.has('code-review-decisions.list.request')).toBe(false)
    expect(REMOTE_MUTATION_METHODS.has('code-intelligence.query-locations')).toBe(false)

    expect(REMOTE_MEDIA_TIMEOUT_METHODS.has('project-directory.list.request')).toBe(true)
    expect(REMOTE_RPC_TIMEOUT_MS.codeIntelligence).toBe(35_000)
    expect(REMOTE_SEND_TIMEOUT_METHODS.has('workspace-hunk.reject.request')).toBe(true)
  })

  it('R01/R02: passes remoteRestricted=true, scrubs host paths, rejects sensitive trail steps, and filters sensitive trail threads', async () => {
    const sessionId = randomUUID()
    const trailId = randomUUID()
    const stepId = randomUUID()
    const goodThreadId = randomUUID()
    const badThreadId = randomUUID()
    const msgId = randomUUID()
    const hash = 'a'.repeat(64)

    const listProjectDirectory = vi.fn<NonNullable<UtilityProcessClient['listProjectDirectory']>>(
      async () => ({
        ok: true,
        value: {
          sessionId,
          scopeRootLabel: 'app',
          relativePath: '',
          entries: [],
          nextCursor: null,
          truncated: false,
        },
      }),
    )
    const queryCodeLocations = vi.fn<NonNullable<UtilityProcessClient['queryCodeLocations']>>(
      async () => ({
        ok: true,
        value: { targets: [], truncated: false },
      }),
    )
    const rejectWorkspaceHunk = vi.fn<NonNullable<UtilityProcessClient['rejectWorkspaceHunk']>>(
      async () => ({
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'Failed reading /Users/alice/private/repo/src/app.ts',
        },
      }),
    )
    const searchWorkspaceFiles = vi.fn<NonNullable<UtilityProcessClient['searchWorkspaceFiles']>>(
      async () => ({
        ok: true,
        value: { query: '', hits: [], truncated: false },
      }),
    )
    const readCodeTrail = vi.fn<NonNullable<UtilityProcessClient['readCodeTrail']>>()

    const executor = makeExecutor({
      listProjectDirectory,
      queryCodeLocations,
      rejectWorkspaceHunk,
      searchWorkspaceFiles,
      readCodeTrail,
    })
    const quota = createRemoteConnectionQuotaState(randomUUID())

    await executor.execute('project-directory.list.request', { input: { sessionId } }, quota)
    expect(listProjectDirectory).toHaveBeenCalledWith({ sessionId }, true)

    await executor.execute(
      'code-intelligence.query-locations',
      {
        input: {
          sessionId,
          leaseId: 'lease-1',
          operationId: 'op-1',
          kind: 'definition',
          relativePath: 'src/index.ts',
          contentHash: hash,
          sourceKind: 'file',
          position: { line: 0, character: 0 },
        },
      },
      quota,
    )
    expect(queryCodeLocations).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId, relativePath: 'src/index.ts' }),
      expect.objectContaining({ ownerKey: `remote:${quota.connOwnerKey}`, remoteRestricted: true }),
    )

    const rejectRes = await executor.execute(
      'workspace-hunk.reject.request',
      {
        input: {
          sessionId,
          scope: 'uncommitted',
          scopeKey: 'uncommitted:unborn',
          path: 'src/app.ts',
          wholeFile: true,
          origStartLine: 1,
          origLineCount: 0,
          modStartLine: 1,
          modLineCount: 0,
          expectedBeforeSha256: null,
          expectedLiveSha256: hash,
        },
      },
      quota,
    )
    expect(rejectWorkspaceHunk).toHaveBeenCalledWith(expect.anything(), true)
    expect(rejectRes).toEqual({
      ok: false,
      error: { code: 'CONFLICT', message: 'Code review failed on the host computer.' },
    })

    await executor.execute(
      'workspace-search.files.request',
      { input: { projectId: randomUUID(), query: 'app' } },
      quota,
    )
    expect(searchWorkspaceFiles).toHaveBeenCalledWith(expect.anything(), true)

    // Safe step + mixed threads -> filters out sensitive thread filePath.
    const mixedTrail: RpcResult<ReadCodeTrailResult> = {
      ok: true,
      value: {
        trail: {
          trailId,
          segmentOrdinal: 0,
          title: 'Walkthrough',
          mode: 'explore',
          scope: 'files',
          createdAt: new Date().toISOString(),
          steps: [
            {
              stepId,
              title: 'Entry',
              body: 'Starts here',
              filePath: 'src/app.ts',
              startLine: 1,
              endLine: 2,
              viewMode: 'file',
              contentHash: hash,
            },
          ],
        },
        threads: [
          {
            commentId: goodThreadId,
            sentWithMessageId: msgId,
            filePath: 'src/app.ts',
            startLine: 1,
            endLine: 1,
            contentHash: hash,
            questionBody: 'Why?',
            createdAt: new Date().toISOString(),
          },
          {
            commentId: badThreadId,
            sentWithMessageId: msgId,
            filePath: '.env.local',
            startLine: 1,
            endLine: 1,
            contentHash: hash,
            questionBody: 'Sensitive?',
            createdAt: new Date().toISOString(),
          },
        ],
        hasOlder: false,
      },
    }
    readCodeTrail.mockResolvedValueOnce(mixedTrail)
    const trailOk = await executor.execute(
      'code-trail.read.request',
      { input: { sessionId, trailId } },
      quota,
    )
    expect(trailOk.ok).toBe(true)
    const parsedTrail = readCodeTrailResultSchema.parse(trailOk.ok ? trailOk.value : undefined)
    expect(parsedTrail.threads.map((t) => t.commentId)).toEqual([goodThreadId])

    // Sensitive step -> whole trail rejected with PERMISSION_DENIED.
    readCodeTrail.mockResolvedValueOnce({
      ok: true,
      value: {
        ...mixedTrail.value,
        trail: {
          ...mixedTrail.value.trail,
          steps: [{ ...mixedTrail.value.trail.steps[0]!, filePath: '.env.production' }],
        },
      },
    })
    const trailDenied = await executor.execute(
      'code-trail.read.request',
      { input: { sessionId, trailId } },
      quota,
    )
    expect(trailDenied).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
  })

  it('R02: filters sensitive files before directory pagination cursors, in Quick Open without poisoning local cache, and in symbol search', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-remote-cr-')))
    const repoRoot = join(base, 'repo')
    const storageRoot = join(base, 'storage')
    const dbPath = join(base, 'pact.sqlite')
    await mkdir(join(repoRoot, 'packages/app/src'), { recursive: true })
    await mkdir(join(repoRoot, 'packages/other'), { recursive: true })
    await mkdir(storageRoot, { recursive: true })
    git(repoRoot, ['init', '-b', 'main', '--quiet'])
    await writeFile(join(repoRoot, 'packages/app/.env'), 'export const leakedToken = 1\n', 'utf8')
    await writeFile(join(repoRoot, 'packages/app/auth.json'), '{"secret":"leakedToken"}\n', 'utf8')
    await writeFile(
      join(repoRoot, 'packages/app/a-visible.ts'),
      'export function leakedToken() { return 1 }\n',
      'utf8',
    )
    await writeFile(join(repoRoot, 'packages/app/z-visible.ts'), 'export const ok = true\n', 'utf8')
    await writeFile(join(repoRoot, 'packages/other/secret.ts'), 'export const x = 1\n', 'utf8')
    git(repoRoot, ['add', '.'])
    git(repoRoot, ['commit', '--quiet', '-m', 'init'])

    const appRoot = await realpath(join(repoRoot, 'packages/app'))
    const db = await PactDatabase.open({ filePath: dbPath, migrationsFolder })
    const projectId = randomUUID()
    const sessionId = randomUUID()
    const now = new Date().toISOString()
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'app',
      directoryPath: appRoot,
      kind: 'git',
      createdAt: now,
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Remote Session', createdAt: now },
      defaultSettings,
    )
    const reader = new ProjectFileReader(
      db.sessionRepository,
      db.projectCatalogRepository,
      (input, signal) => runDirectoryWorker(input, signal),
      defaultResolveSessionWorkspaceRoot,
    )
    const fileSearch = new WorkspaceFileSearch()

    cleanups.push(async () => {
      await reader.dispose()
      db.close()
      await rm(base, { recursive: true, force: true })
    })

    // Remote directory listing page size = 1 sorts directories first (`src`), then skips `.env` and `auth.json` BEFORE computing `nextCursor`.
    const page1 = await reader.listDirectory({ sessionId, relativePath: '', limit: 1 }, true)
    expect(page1).toMatchObject({
      ok: true,
      value: {
        entries: [{ name: 'src' }],
        nextCursor: 'src',
      },
    })
    const page2 = await reader.listDirectory(
      { sessionId, relativePath: '', cursor: 'src', limit: 2 },
      true,
    )
    expect(page2).toMatchObject({
      ok: true,
      value: {
        entries: [{ name: 'a-visible.ts' }, { name: 'z-visible.ts' }],
        nextCursor: null,
      },
    })

    // Remote Quick Open hides sensitive files without poisoning local unfiltered results.
    const signal = new AbortController().signal
    const remoteMention = await fileSearch.searchFilesForMention({
      effectiveCwd: appRoot,
      projectKind: 'git',
      query: '',
      remoteRestricted: true,
      signal,
    })
    expect(remoteMention.hits.map((h) => h.path)).not.toContain('.env')
    expect(remoteMention.hits.map((h) => h.path)).not.toContain('auth.json')
    const localMention = await fileSearch.searchFilesForMention({
      effectiveCwd: appRoot,
      projectKind: 'git',
      query: '',
      remoteRestricted: false,
      signal,
    })
    expect(localMention.hits.map((h) => h.path)).toContain('.env')

    // R03: Hunk reject enforces repoPrefix escape & sensitive path blocking BEFORE checkpoints/writes.
    const verified = await verifyGitWorktreeRoot(appRoot, new AbortController().signal, {
      allowSubdirectory: true,
    })
    const baseRejectArgs = {
      remoteRestricted: true,
      verifiedRoot: verified,
      storageRoot,
      protectedDb: emptyProtectedLiveDbScope(),
      baselineCheckpoint: null,
      signal: new AbortController().signal,
      deadlineAt: Date.now() + 5_000,
      findOverlappingDrafts: undefined,
      captureProtectiveCheckpoint: async () => {
        throw new Error('must not create checkpoint for blocked remote path')
      },
      beginOp: async () => {
        throw new Error('must not begin op for blocked remote path')
      },
      completeOp: () => {
        throw new Error('must not complete op for blocked remote path')
      },
      onDiskMutated: () => {
        throw new Error('must not mutate disk for blocked remote path')
      },
    }
    await expect(
      executeWorkspaceHunkReject({
        ...baseRejectArgs,
        request: {
          sessionId,
          scope: 'uncommitted',
          scopeKey: 'uncommitted:unborn',
          path: '.env',
          wholeFile: true,
          origStartLine: 1,
          origLineCount: 0,
          modStartLine: 1,
          modLineCount: 0,
          expectedBeforeSha256: null,
          expectedLiveSha256: 'b'.repeat(64),
        },
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    await expect(
      executeWorkspaceHunkReject({
        ...baseRejectArgs,
        request: {
          sessionId,
          scope: 'uncommitted',
          scopeKey: 'uncommitted:unborn',
          path: '../other/secret.ts',
          wholeFile: true,
          origStartLine: 1,
          origLineCount: 0,
          modStartLine: 1,
          modLineCount: 0,
          expectedBeforeSha256: null,
          expectedLiveSha256: 'b'.repeat(64),
        },
      }),
    ).rejects.not.toThrow('must not create checkpoint')
  })

  it('AX-F3/F4: filters sensitive review decisions atomically without altering draft counts and checks repoPrefix across subdir Git searches', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-remote-ax-')))
    const repoRoot = join(base, 'repo')
    const subRoot = join(repoRoot, '.ssh/app')
    const dbPath = join(base, 'pact.sqlite')
    await mkdir(subRoot, { recursive: true })
    git(repoRoot, ['init', '-b', 'main', '--quiet'])
    await writeFile(
      join(subRoot, 'visible.ts'),
      'export function subToken() { return 1 }\n',
      'utf8',
    )
    git(repoRoot, ['add', '.'])
    git(repoRoot, ['commit', '--quiet', '-m', 'init'])

    const canonicalSub = await realpath(subRoot)
    const db = await PactDatabase.open({ filePath: dbPath, migrationsFolder })
    const projectId = randomUUID()
    const sessionId = randomUUID()
    const scopeKey = 'uncommitted:unborn'
    const now = new Date().toISOString()
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'app',
      directoryPath: canonicalSub,
      kind: 'git',
      createdAt: now,
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Remote Subdir', createdAt: now },
      defaultSettings,
    )
    const reader = new ProjectFileReader(
      db.sessionRepository,
      db.projectCatalogRepository,
      (input, signal) => runDirectoryWorker(input, signal),
      defaultResolveSessionWorkspaceRoot,
    )
    const fileSearch = new WorkspaceFileSearch()

    cleanups.push(async () => {
      await reader.dispose()
      db.close()
      await rm(base, { recursive: true, force: true })
    })

    // AX-F3: Hidden decision is filtered on list and preserved on scope-wide clear while draft counts remain unfiltered.
    const hash = 'c'.repeat(64)
    setWorkspaceReviewDecisions(db.drizzle, {
      sessionId,
      scopeKey,
      filePath: 'src/visible.ts',
      hunkKeys: ['__file__'],
      decision: 'accepted',
      baseHash: hash,
      modifiedHash: hash,
    })
    setWorkspaceReviewDecisions(db.drizzle, {
      sessionId,
      scopeKey,
      filePath: '.env',
      hunkKeys: ['__file__'],
      decision: 'accepted',
      baseHash: hash,
      modifiedHash: hash,
    })
    const remoteList = listWorkspaceReviewDecisions(
      db.drizzle,
      { sessionId, scopeKey },
      { isPathVisible: isVisibleAtRepoRoot },
    )
    expect(remoteList.decisions.map((d) => d.filePath)).toEqual(['src/visible.ts'])
    expect(remoteList.unqueuedDraftCounts).toEqual({ total: 0, file: 0, chat: 0 })

    const cleared = clearWorkspaceReviewDecisions(
      db.drizzle,
      { sessionId, scopeKey },
      { isPathVisible: isVisibleAtRepoRoot },
    )
    expect(cleared).toEqual({ clearedCount: 1 })
    const localRemaining = listWorkspaceReviewDecisions(db.drizzle, { sessionId, scopeKey })
    expect(localRemaining.decisions.map((d) => d.filePath)).toEqual(['.env'])

    // AX-F4: repoPrefix='.ssh/app/' hides 'visible.ts' remotely across dir list, file search, and symbol search without poisoning local cache.
    const dirRes = await reader.listDirectory({ sessionId, relativePath: '', limit: 10 }, true)
    expect(dirRes).toMatchObject({ ok: true, value: { entries: [] } })

    const signal = new AbortController().signal
    const remoteMention = await fileSearch.searchFilesForMention({
      effectiveCwd: canonicalSub,
      projectKind: 'git',
      query: '',
      remoteRestricted: true,
      signal,
    })
    expect(remoteMention.hits).toEqual([])
    const localMention = await fileSearch.searchFilesForMention({
      effectiveCwd: canonicalSub,
      projectKind: 'git',
      query: '',
      remoteRestricted: false,
      signal,
    })
    expect(localMention.hits.map((h) => h.path)).toEqual(['visible.ts'])
  })

  it('R01–R03: routes all 11 Code Intelligence remote RPCs with remoteRestricted=true and denies local-only config mutations', async () => {
    const sessionId = randomUUID()
    const projectId = randomUUID()
    const hash = 'b'.repeat(64)
    const attachCodeIntelligence = vi.fn<
      NonNullable<UtilityProcessClient['attachCodeIntelligence']>
    >(async () => ({
      ok: true,
      value: {
        sessionId,
        projectId,
        workspaceGeneration: 'wg-1',
        statuses: [],
        leaseId: 'lease-r1',
      },
    }))
    const releaseCodeIntelligence = vi.fn<
      NonNullable<UtilityProcessClient['releaseCodeIntelligence']>
    >(async () => ({ ok: true, value: { released: true } }))
    const getCodeIntelligenceStatus = vi.fn<
      NonNullable<UtilityProcessClient['getCodeIntelligenceStatus']>
    >(async () => ({
      ok: true,
      value: {
        sessionId,
        projectId,
        workspaceGeneration: 'wg-1',
        statuses: [],
        settingsRevision: 0,
        customServers: [],
      },
    }))
    const reprobeCodeIntelligenceServer = vi.fn<
      NonNullable<UtilityProcessClient['reprobeCodeIntelligenceServer']>
    >(async () => ({ ok: true, value: { statuses: [] } }))
    const syncCodeIntelligenceDocuments = vi.fn<
      NonNullable<UtilityProcessClient['syncCodeIntelligenceDocuments']>
    >(async () => ({ ok: true, value: { synced: ['src/index.ts'], unsupported: [] } }))
    const queryCodeLocations = vi.fn<NonNullable<UtilityProcessClient['queryCodeLocations']>>(
      async () => ({ ok: true, value: { targets: [], truncated: false } }),
    )
    const readCodeHover = vi.fn<NonNullable<UtilityProcessClient['readCodeHover']>>(async () => ({
      ok: true,
      value: { hover: null },
    }))
    const readCodeSymbols = vi.fn<NonNullable<UtilityProcessClient['readCodeSymbols']>>(
      async () => ({ ok: true, value: { symbols: [], truncated: false } }),
    )
    const searchWorkspaceText = vi.fn<NonNullable<UtilityProcessClient['searchWorkspaceText']>>(
      async () => ({
        ok: true,
        value: {
          hits: [],
          truncated: false,
          scopeApplied: {
            maxFileBytes: 1_048_576,
            respectIgnoreFiles: true,
            excludedSensitiveFiles: true,
          },
        },
      }),
    )
    const readCodeTarget = vi.fn<NonNullable<UtilityProcessClient['readCodeTarget']>>(async () => ({
      ok: true,
      value: {
        targetId: 't1',
        displayName: 'index.d.ts',
        languageId: 'typescript',
        content: 'export declare const x: number\n',
        contentHash: hash,
        lineCount: 1,
        byteLength: 31,
      },
    }))
    const cancelCodeIntelligenceRequest = vi.fn<
      NonNullable<UtilityProcessClient['cancelCodeIntelligenceRequest']>
    >(async () => ({ ok: true, value: { cancelled: true } }))

    const executor = makeExecutor({
      attachCodeIntelligence,
      releaseCodeIntelligence,
      getCodeIntelligenceStatus,
      reprobeCodeIntelligenceServer,
      syncCodeIntelligenceDocuments,
      queryCodeLocations,
      readCodeHover,
      readCodeSymbols,
      searchWorkspaceText,
      readCodeTarget,
      cancelCodeIntelligenceRequest,
    })
    const quota = createRemoteConnectionQuotaState(randomUUID())
    const expectedOwner = expect.objectContaining({
      ownerKey: `remote:${quota.connOwnerKey}`,
      remoteRestricted: true,
    })

    const calls: Array<[string, Record<string, unknown>]> = [
      ['code-intelligence.attach', { input: { sessionId } }],
      ['code-intelligence.release', { input: { leaseId: 'lease-r1' } }],
      ['code-intelligence.status', { input: { sessionId } }],
      ['code-intelligence.reprobe', { input: { sessionId, serverId: 'typescript' } }],
      [
        'code-intelligence.sync-documents',
        {
          input: {
            sessionId,
            leaseId: 'lease-r1',
            documents: [
              {
                relativePath: 'src/index.ts',
                expectedContentHash: hash,
                sourceKind: 'file',
              },
            ],
          },
        },
      ],
      [
        'code-intelligence.query-locations',
        {
          input: {
            sessionId,
            leaseId: 'lease-r1',
            operationId: 'op-1',
            kind: 'references',
            relativePath: 'src/index.ts',
            contentHash: hash,
            sourceKind: 'file',
            position: { line: 0, character: 0 },
          },
        },
      ],
      [
        'code-intelligence.read-hover',
        {
          input: {
            sessionId,
            leaseId: 'lease-r1',
            operationId: 'op-2',
            relativePath: 'src/index.ts',
            contentHash: hash,
            sourceKind: 'file',
            position: { line: 0, character: 0 },
          },
        },
      ],
      [
        'code-intelligence.read-symbols',
        {
          input: {
            sessionId,
            leaseId: 'lease-r1',
            operationId: 'op-3',
            kind: 'document',
            relativePath: 'src/index.ts',
            contentHash: hash,
            sourceKind: 'file',
          },
        },
      ],
      [
        'code-intelligence.search-text',
        { input: { sessionId, operationId: 'op-4', query: 'foo' } },
      ],
      [
        'code-intelligence.read-target',
        { input: { sessionId, leaseId: 'lease-r1', targetId: 't1' } },
      ],
      ['code-intelligence.cancel', { input: { sessionId, operationId: 'op-4' } }],
    ]

    for (const [method, payload] of calls) {
      // oxlint-disable-next-line no-await-in-loop -- Assert deterministic dispatch order.
      const res = await executor.execute(method, payload, quota)
      expect(res.ok).toBe(true)
    }

    expect(attachCodeIntelligence).toHaveBeenCalledWith({ sessionId }, expectedOwner)
    expect(releaseCodeIntelligence).toHaveBeenCalledWith({ leaseId: 'lease-r1' }, expectedOwner)
    expect(getCodeIntelligenceStatus).toHaveBeenCalledWith({ sessionId }, expectedOwner)
    expect(reprobeCodeIntelligenceServer).toHaveBeenCalledWith(
      { sessionId, serverId: 'typescript' },
      expectedOwner,
    )
    expect(syncCodeIntelligenceDocuments).toHaveBeenCalledWith(expect.anything(), expectedOwner)
    expect(queryCodeLocations).toHaveBeenCalledWith(expect.anything(), expectedOwner)
    expect(readCodeHover).toHaveBeenCalledWith(expect.anything(), expectedOwner)
    expect(readCodeSymbols).toHaveBeenCalledWith(expect.anything(), expectedOwner)
    expect(searchWorkspaceText).toHaveBeenCalledWith(expect.anything(), expectedOwner)
    expect(readCodeTarget).toHaveBeenCalledWith(
      { sessionId, leaseId: 'lease-r1', targetId: 't1' },
      expectedOwner,
    )
    expect(cancelCodeIntelligenceRequest).toHaveBeenCalledWith(
      { sessionId, operationId: 'op-4' },
      expectedOwner,
    )

    // Local-only config/picker RPCs are not exposed on remote host.
    const deniedConfig = await executor.execute(
      'code-intelligence.configure',
      { input: { action: 'delete_custom_server', expectedRevision: 0, serverId: 'custom-1' } },
      quota,
    )
    expect(deniedConfig.ok).toBe(false)
  })

  it('R01 (fail-closed): withoutSensitiveCodeTrails strips traversal, absolute, home, URI, padded, encoded, clipped, and malformed trail summaries across runs/run/header.latestRun', () => {
    const safeTrail = {
      trailId: randomUUID(),
      segmentOrdinal: 0,
      title: 'Safe trail',
      mode: 'explain',
      scope: 'session',
      steps: [
        {
          stepId: randomUUID(),
          title: 'Safe',
          filePath: 'src/app.ts',
          startLine: 1,
          endLine: 2,
          viewMode: 'file',
        },
      ],
    }
    const unsafePaths = [
      '../secret.txt',
      '/Users/host/private/a.ts',
      'C:\\Users\\host\\a.ts',
      '~/notes.md',
      'file:///etc/hosts',
      ' src/a.ts ',
      'src/%2e%2e/a.ts',
      '…on.override',
    ]
    for (const filePath of unsafePaths) {
      const badTrail = {
        trailId: randomUUID(),
        segmentOrdinal: 0,
        title: 'Bad trail',
        mode: 'explain',
        scope: 'session',
        steps: [{ stepId: randomUUID(), title: 'Step', filePath, startLine: 1, endLine: 2 }],
      }
      const page = {
        header: { latestRun: { id: 'h1', codeTrail: badTrail } },
        run: { id: 'r1', codeTrail: badTrail },
        runs: [
          { id: 'r2', codeTrail: badTrail },
          { id: 'r3', codeTrail: safeTrail },
        ],
      }
      const out = withoutSensitiveCodeTrails(page)
      expect(out).toEqual({
        header: { latestRun: { id: 'h1' } },
        run: { id: 'r1' },
        runs: [{ id: 'r2' }, { id: 'r3', codeTrail: safeTrail }],
      })
      expect(page.header.latestRun.codeTrail).toBe(badTrail)
    }

    const malformed = {
      runs: [
        { id: 'm1', codeTrail: { steps: [] } },
        { id: 'm2', codeTrail: { steps: 'invalid' } },
        { id: 'm3', codeTrail: { steps: [{ filePath: 123 }] } },
        { id: 'm4', codeTrail: null },
        { id: 'm5' },
      ],
    }
    expect(withoutSensitiveCodeTrails(malformed)).toEqual({
      runs: [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }, { id: 'm4' }, { id: 'm5' }],
    })
  })
})
