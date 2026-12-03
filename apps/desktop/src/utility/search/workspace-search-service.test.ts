import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { WORKSPACE_SEARCH_WIRE_BUDGET_BYTES, workspaceSearchResultSchema } from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import { SearchBackfillCoordinator } from './search-backfill-coordinator'
import { WorkspaceFileSearch } from './workspace-file-search'
import { WorkspaceSearchService } from './workspace-search-service'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const createdAt = '2026-12-03T00:00:00.000Z'

const defaultSettings = {
  primaryAgentId: 'codex' as const,
  secondaryAgentId: 'claude' as const,
  agents: {
    claude: { model: null, effort: null, speed: 'native' as const },
    codex: { model: null, effort: null, speed: 'native' as const },
    agy: { model: null, effort: null, speed: 'native' as const },
  },
  maxDiscussionRounds: 3,
  maxReviewCycles: 3,
  maxRepairAttempts: 3,
}

const cleanupDirs: string[] = []

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!
    // oxlint-disable-next-line no-await-in-loop -- Remove temporary workspace folders sequentially.
    await rm(dir, { recursive: true, force: true })
  }
})

describe('WorkspaceSearchService & SearchBackfillCoordinator', () => {
  it('resolves active session worktree effectiveCwd for file search and merges SQLite + file hits within wire budget', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pact-search-service-'))
    cleanupDirs.push(dir)
    const mainDir = join(dir, 'main-checkout')
    const worktreeDir = join(dir, 'wt-feature')
    await mkdir(join(mainDir, 'src'), { recursive: true })
    await mkdir(join(worktreeDir, 'src'), { recursive: true })
    await writeFile(join(mainDir, 'src', 'main-only-target.ts'), 'export {}\n', 'utf8')
    await writeFile(join(worktreeDir, 'src', 'worktree-only-target.ts'), 'export {}\n', 'utf8')

    const db = await PactDatabase.open({
      filePath: join(dir, 'pact.sqlite'),
      migrationsFolder,
    })
    const fileSearch = new WorkspaceFileSearch()

    try {
      const projectId = randomUUID()
      const sessionId = randomUUID()
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'demo',
        directoryPath: mainDir,
        kind: 'directory',
        createdAt,
      })
      db.sessionRepository.create(
        { id: sessionId, projectId, title: 'Investigate target file handling', createdAt },
        defaultSettings,
      )

      let closing = false
      const backfill = new SearchBackfillCoordinator({
        searchRepository: db.searchRepository,
        isClosing: () => closing,
      })
      backfill.trigger()
      for (let i = 0; i < 40 && db.searchRepository.hasPendingBackfill(); i += 1) {
        // oxlint-disable-next-line no-await-in-loop -- Yield ticks so setImmediate backfill batches complete.
        await new Promise<void>((resolveTick) => setImmediate(resolveTick))
      }
      expect(db.searchRepository.hasPendingBackfill()).toBe(false)
      closing = true
      backfill.dispose()

      const service = new WorkspaceSearchService({
        projects: db.projectCatalogRepository,
        sessions: db.sessionRepository,
        searchRepository: db.searchRepository,
        fileSearch,
        resolveSessionWorkspaceRoot: (session, project) => ({
          projectId: project.id,
          projectRoot: project.directoryPath,
          effectiveCwd: session.id === sessionId ? worktreeDir : project.directoryPath,
          worktreeId: session.id === sessionId ? randomUUID() : null,
          worktreeBranch: session.id === sessionId ? 'feat/wt-target' : null,
          isIsolatedWorktree: session.id === sessionId,
        }),
      })

      const wtSearch = await service.search({
        projectId,
        activeSessionId: sessionId,
        query: 'target',
      })
      expect(wtSearch.ok).toBe(true)
      if (!wtSearch.ok) return
      expect(workspaceSearchResultSchema.safeParse(wtSearch.value).success).toBe(true)
      expect(
        wtSearch.value.hits.some((h) => h.kind === 'session' && h.sessionId === sessionId),
      ).toBe(true)
      expect(
        wtSearch.value.hits.some(
          (h) => h.kind === 'file' && h.filePath === 'src/worktree-only-target.ts',
        ),
      ).toBe(true)
      expect(
        wtSearch.value.hits.some(
          (h) => h.kind === 'file' && h.filePath === 'src/main-only-target.ts',
        ),
      ).toBe(false)
      expect(Buffer.byteLength(JSON.stringify(wtSearch.value), 'utf8')).toBeLessThanOrEqual(
        WORKSPACE_SEARCH_WIRE_BUDGET_BYTES,
      )

      const mainSearch = await service.search({
        projectId,
        query: 'main-only',
      })
      expect(mainSearch.ok).toBe(true)
      if (!mainSearch.ok) return
      expect(mainSearch.value.hits.map((h) => h.filePath)).toEqual(['src/main-only-target.ts'])
    } finally {
      fileSearch.dispose()
      db.close()
    }
  })

  it('gracefully returns SQLite hits with truncated=true when file search exceeds deadline', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pact-search-timeout-'))
    cleanupDirs.push(dir)
    const db = await PactDatabase.open({
      filePath: join(dir, 'pact.sqlite'),
      migrationsFolder,
    })
    const slowFileSearch = new WorkspaceFileSearch({
      enumerateRoot: async (_root, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        }),
    })

    try {
      const projectId = randomUUID()
      const sessionId = randomUUID()
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'slow-fs',
        directoryPath: dir,
        kind: 'directory',
        createdAt,
      })
      db.sessionRepository.create(
        { id: sessionId, projectId, title: 'Deadline resilience verification', createdAt },
        defaultSettings,
      )
      const service = new WorkspaceSearchService({
        projects: db.projectCatalogRepository,
        sessions: db.sessionRepository,
        searchRepository: db.searchRepository,
        fileSearch: slowFileSearch,
        resolveSessionWorkspaceRoot: (_session, project) => ({
          projectId: project.id,
          projectRoot: project.directoryPath,
          effectiveCwd: project.directoryPath,
          worktreeId: null,
          worktreeBranch: null,
          isIsolatedWorktree: false,
        }),
        timeoutMs: 60,
      })

      const result = await service.search({
        projectId,
        query: 'resilience',
      })
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.value.truncated).toBe(true)
      expect(result.value.hits.some((h) => h.sessionId === sessionId)).toBe(true)
    } finally {
      slowFileSearch.dispose()
      db.close()
    }
  })
})
