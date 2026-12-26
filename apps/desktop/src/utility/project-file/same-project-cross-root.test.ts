import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { defaultBuiltInAdvisorRole, type DirectoryFileOperationInput } from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import { runDirectoryWorker } from '../workspace-changes/directory-worker.test-support.js'
import { ProjectFileReader } from './project-file-reader'
import { ProjectImageReader } from './read-project-image'

vi.mock('node:fs/promises', { spy: true })

function makeBmpWithPixelColor(r: number, g: number, b: number): Buffer {
  // 2x2 24bpp BMP (row stride = 8 bytes, 16 bytes pixel data, total 70 bytes)
  const buf = Buffer.alloc(70)
  buf.write('BM', 0, 'ascii')
  buf.writeUInt32LE(70, 2)
  buf.writeUInt32LE(54, 10)
  buf.writeUInt32LE(40, 14)
  buf.writeInt32LE(2, 18)
  buf.writeInt32LE(2, 22)
  buf.writeUInt16LE(1, 26)
  buf.writeUInt16LE(24, 28)
  buf.writeUInt32LE(0, 30)
  buf.writeUInt32LE(16, 34)
  buf[54] = b
  buf[55] = g
  buf[56] = r
  return buf
}

let tempRoot: string
let mainDir: string
let wtADir: string
let wtBDir: string
let externalDir: string
let database: PactDatabase
let projectId: string
let sessionId: string
let wtAId: string
let wtBId: string
let fileReader: ProjectFileReader
let imageReader: ProjectImageReader

beforeEach(async () => {
  tempRoot = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'pact-cross-root-')))
  mainDir = join(tempRoot, 'main-repo')
  wtADir = join(tempRoot, 'wt-active')
  wtBDir = join(tempRoot, 'wt-sibling')
  externalDir = join(tempRoot, 'outside-secret')
  await Promise.all([
    fs.mkdir(join(mainDir, 'docs'), { recursive: true }),
    fs.mkdir(join(wtADir, 'docs'), { recursive: true }),
    fs.mkdir(join(wtBDir, 'docs'), { recursive: true }),
    fs.mkdir(externalDir, { recursive: true }),
  ])

  database = await PactDatabase.open({
    filePath: ':memory:',
    migrationsFolder: resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle'),
  })
  projectId = randomUUID()
  sessionId = randomUUID()
  wtAId = randomUUID()
  wtBId = randomUUID()
  const now = new Date().toISOString()

  database.projectCatalogRepository.add({
    id: projectId,
    name: 'Cross-root project',
    directoryPath: mainDir,
    kind: 'directory',
    createdAt: now,
  })
  database.sessionRepository.create(
    { id: sessionId, projectId, title: 'Active WT Session', createdAt: now },
    {
      lead: { agentId: 'codex', model: null, effort: null },
      roles: [defaultBuiltInAdvisorRole('claude')],
    },
  )

  const sharedOptions = {
    listProjectWorktrees: (pid: string) =>
      pid === projectId
        ? [
            { id: wtAId, branchName: 'feat/active', canonicalPath: wtADir },
            { id: wtBId, branchName: 'feat/sibling', canonicalPath: wtBDir },
          ]
        : [],
  }
  const resolveSessionRoot = () => ({
    projectId,
    projectRoot: mainDir,
    effectiveCwd: wtADir,
    worktreeId: wtAId,
    worktreeBranch: 'feat/active',
    isIsolatedWorktree: true,
  })

  fileReader = new ProjectFileReader(
    database.sessionRepository,
    database.projectCatalogRepository,
    runDirectoryWorker,
    resolveSessionRoot,
    sharedOptions,
  )
  imageReader = new ProjectImageReader(
    database.sessionRepository,
    database.projectCatalogRepository,
    runDirectoryWorker,
    resolveSessionRoot,
    sharedOptions,
  )
})

afterEach(async () => {
  await fileReader.dispose()
  await imageReader.dispose()
  vi.restoreAllMocks()
  database.close()
  await fs.rm(tempRoot, { recursive: true, force: true })
})

describe('Same-Project cross-worktree & main-repo preview (Phase 1A & 1B)', () => {
  it('reads [main] and sibling [wt-...] files and images over Remote Control with zero disk probes on unmatched external paths', async () => {
    const mainDoc = join(mainDir, 'docs', 'guide.md')
    const siblingDoc = join(wtBDir, 'docs', 'spec.md')
    const siblingBmp = join(wtBDir, 'docs', 'preview.bmp')
    const outsideFile = join(externalDir, 'private.txt')
    const outsideBmp = join(externalDir, 'private.bmp')
    await fs.writeFile(mainDoc, '# Main guide\n')
    await fs.writeFile(siblingDoc, '# Sibling spec\n')
    await fs.writeFile(siblingBmp, makeBmpWithPixelColor(255, 0, 0))
    await fs.writeFile(outsideFile, 'top secret')
    await fs.writeFile(outsideBmp, makeBmpWithPixelColor(0, 0, 255))

    // 1. Remote file read targeting [main] via file:/// URL
    const mainRes = await fileReader.read({
      sessionId,
      path: pathToFileURL(mainDoc).href,
      workspaceOnly: true,
    })
    expect(mainRes.ok).toBe(true)
    if (!mainRes.ok) throw new Error(mainRes.error.message)
    expect(mainRes.value.relativePath).toBe('[main] docs/guide.md')
    expect(mainRes.value.sourceKind).toBe('main')
    expect(mainRes.value.sourceRelativePath).toBe('docs/guide.md')
    expect(mainRes.value.content).toBe('# Main guide\n')

    // 2. Remote file read targeting sibling worktree via absolute path
    const siblingRes = await fileReader.read({
      sessionId,
      path: siblingDoc,
      workspaceOnly: true,
    })
    expect(siblingRes.ok).toBe(true)
    if (!siblingRes.ok) throw new Error(siblingRes.error.message)
    expect(siblingRes.value.relativePath).toBe('[wt-feat/sibling] docs/spec.md')
    expect(siblingRes.value.sourceKind).toBe('worktree')
    expect(siblingRes.value.sourceWorktreeId).toBe(wtBId)
    expect(siblingRes.value.sourceRelativePath).toBe('docs/spec.md')

    // 3. Remote image read targeting sibling worktree + same-length BMP pixel mutation changes SHA-256 revision
    const img1 = await imageReader.read({ sessionId, path: siblingBmp }, { remoteRestricted: true })
    expect(img1.ok).toBe(true)
    if (!img1.ok) throw new Error(img1.error.message)
    expect(img1.value.relativePath).toBe('[wt-feat/sibling] docs/preview.bmp')
    expect(img1.value.sourceKind).toBe('worktree')
    expect(img1.value.sourceWorktreeId).toBe(wtBId)
    expect(img1.value.revision).toMatch(/^sha256:/u)

    // Overwrite BMP with identical 70-byte length but different RGB pixel
    await fs.writeFile(siblingBmp, makeBmpWithPixelColor(0, 255, 0))
    const img2 = await imageReader.read({ sessionId, path: siblingBmp }, { remoteRestricted: true })
    expect(img2.ok).toBe(true)
    if (!img2.ok) throw new Error(img2.error.message)
    expect(img2.value.byteLength).toBe(img1.value.byteLength)
    expect(img2.value.revision).not.toBe(img1.value.revision)

    // 4. Remote unmatched external paths fail with PERMISSION_DENIED and ZERO realpath/lstat probes on external path
    const realpathSpy = vi.spyOn(fs, 'realpath')
    const lstatSpy = vi.spyOn(fs, 'lstat')
    realpathSpy.mockClear()
    lstatSpy.mockClear()

    const blockedFile = await fileReader.read({
      sessionId,
      path: outsideFile,
      workspaceOnly: true,
    })
    expect(blockedFile).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

    const blockedImg = await imageReader.read(
      { sessionId, path: outsideBmp },
      { remoteRestricted: true },
    )
    expect(blockedImg).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

    const probedPaths = [
      ...realpathSpy.mock.calls.map((c) => String(c[0])),
      ...lstatSpy.mock.calls.map((c) => String(c[0])),
    ]
    expect(probedPaths.some((p) => p.includes('outside-secret'))).toBe(false)
  })

  it('resolves rootScope strictly inside the requested root, rejects foreign worktree IDs, and blocks escaping symlinks or .env remotely', async () => {
    await fs.writeFile(join(mainDir, 'docs', 'shared.md'), 'from main')
    await fs.writeFile(join(wtADir, 'docs', 'shared.md'), 'from active')
    await fs.writeFile(join(wtBDir, 'docs', 'shared.md'), 'from sibling')
    await fs.writeFile(join(wtBDir, '.env'), 'SECRET=123')
    await fs.writeFile(join(externalDir, 'escape.txt'), 'escaped!')

    const mainScoped = await fileReader.read({
      sessionId,
      path: 'docs/shared.md',
      rootScope: { kind: 'main' },
      workspaceOnly: true,
    })
    expect(mainScoped).toMatchObject({
      ok: true,
      value: { content: 'from main', sourceKind: 'main', relativePath: '[main] docs/shared.md' },
    })

    const siblingScoped = await fileReader.read({
      sessionId,
      path: 'docs/shared.md',
      rootScope: { kind: 'worktree', worktreeId: wtBId },
      workspaceOnly: true,
    })
    expect(siblingScoped).toMatchObject({
      ok: true,
      value: {
        content: 'from sibling',
        sourceKind: 'worktree',
        sourceWorktreeId: wtBId,
      },
    })

    // Foreign worktree UUID is rejected fail-closed
    const foreignScope = await fileReader.read({
      sessionId,
      path: 'docs/shared.md',
      rootScope: { kind: 'worktree', worktreeId: randomUUID() },
      workspaceOnly: true,
    })
    expect(foreignScope).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

    // Sensitive .env inside sibling worktree is blocked remotely
    const envBlocked = await fileReader.read({
      sessionId,
      path: '.env',
      rootScope: { kind: 'worktree', worktreeId: wtBId },
      workspaceOnly: true,
    })
    expect(envBlocked.ok).toBe(false)

    // Escaping symlink inside sibling worktree is blocked remotely
    let symlinkCreated = false
    const linkPath = join(wtBDir, 'docs', 'escape-link.md')
    try {
      await fs.symlink(join(externalDir, 'escape.txt'), linkPath, 'file')
      symlinkCreated = true
    } catch {
      /* Unprivileged Windows environment */
    }
    const escapedBlocked = symlinkCreated
      ? !(
          await fileReader.read({
            sessionId,
            path: 'docs/escape-link.md',
            rootScope: { kind: 'worktree', worktreeId: wtBId },
            workspaceOnly: true,
          })
        ).ok
      : true
    expect(escapedBlocked).toBe(true)
  })

  it('returns O(1) structured binaryFallback for >1 MiB PDF and NUL-byte binaries while preserving non-fallback errors', async () => {
    const bigPdf = join(wtADir, 'docs', 'manual.pdf')
    const binFile = join(wtADir, 'docs', 'blob.bin')
    await fs.writeFile(
      bigPdf,
      Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(1_200_000, 0x20)]),
    )
    await fs.writeFile(binFile, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01, 0x02, 0x03]))

    const pdfFallback = await fileReader.read({
      sessionId,
      path: 'docs/manual.pdf',
      allowBinaryFallback: true,
    })
    expect(pdfFallback.ok).toBe(true)
    if (!pdfFallback.ok) throw new Error(pdfFallback.error.message)
    expect(pdfFallback.value.binaryFallback).toMatchObject({
      extension: '.pdf',
    })
    expect(pdfFallback.value.binaryFallback?.byteLength).toBeGreaterThan(1_024 * 1_024)
    expect(pdfFallback.value.content).toBe('')

    const binFallback = await fileReader.read({
      sessionId,
      path: 'docs/blob.bin',
      allowBinaryFallback: true,
    })
    expect(binFallback.ok).toBe(true)
    if (!binFallback.ok) throw new Error(binFallback.error.message)
    expect(binFallback.value.binaryFallback).toMatchObject({
      extension: '.bin',
      byteLength: 8,
    })

    // Without allowBinaryFallback, binary files preserve the legacy VALIDATION error contract
    const strictBin = await fileReader.read({
      sessionId,
      path: 'docs/blob.bin',
    })
    expect(strictBin).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION', message: 'Binary files cannot be previewed.' },
    })
  })

  it('preempts an in-flight background freshness check when a foreground read arrives and aborts cleanly on dispose()', async () => {
    await fs.writeFile(join(wtADir, 'docs', 'a.md'), 'file A')
    await fs.writeFile(join(wtADir, 'docs', 'b.md'), 'file B')

    let bgAborted = false
    let callIndex = 0
    let resolveWorkerEntered!: () => void
    const workerEntered = new Promise<void>((resolveEnter) => {
      resolveWorkerEntered = resolveEnter
    })
    const customWorker = async (input: DirectoryFileOperationInput, signal: AbortSignal) => {
      callIndex += 1
      if (callIndex === 1) {
        resolveWorkerEntered()
        await new Promise<void>((resolveDelay, rejectDelay) => {
          const timer = setTimeout(resolveDelay, 2000)
          signal.addEventListener(
            'abort',
            () => {
              bgAborted = true
              clearTimeout(timer)
              rejectDelay(new Error('Aborted background probe'))
            },
            { once: true },
          )
        })
      }
      return runDirectoryWorker(input, signal)
    }

    const customReader = new ProjectFileReader(
      database.sessionRepository,
      database.projectCatalogRepository,
      customWorker,
      () => ({
        projectId,
        projectRoot: mainDir,
        effectiveCwd: wtADir,
        worktreeId: wtAId,
        worktreeBranch: 'feat/active',
        isIsolatedWorktree: true,
      }),
    )

    try {
      const bgPromise = customReader.read({
        sessionId,
        path: 'docs/a.md',
        backgroundCheck: true,
      })
      // Wait deterministically until the background probe has entered the worker
      await workerEntered

      // Foreground read preempts the background probe and completes cleanly
      const fgResult = await customReader.read({
        sessionId,
        path: 'docs/b.md',
      })
      const bgResult = await bgPromise
      expect(bgAborted).toBe(true)
      expect(bgResult.ok).toBe(false)
      expect(fgResult).toMatchObject({ ok: true, value: { content: 'file B' } })

      // After dispose(), further reads immediately fail closed with RUNTIME_UNAVAILABLE
      await customReader.dispose()
      const afterDispose = await customReader.read({ sessionId, path: 'docs/a.md' })
      expect(afterDispose).toMatchObject({
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE' },
      })
    } finally {
      await customReader.dispose()
    }
  })
})
