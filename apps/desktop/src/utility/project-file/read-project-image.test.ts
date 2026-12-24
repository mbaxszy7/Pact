import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  defaultBuiltInAdvisorRole,
  MAX_PROJECT_IMAGE_BYTES,
  type DirectoryFileOperationInput,
  type DirectoryFileOperationResult,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import { runDirectoryWorker } from '../workspace-changes/directory-worker.test-support'
import { parseRasterImageHeader, withinRasterDecodeBudget } from './raster-image-header'
import { detectRasterImageMime, ProjectImageReader } from './read-project-image'

const execFileAsync = promisify(execFile)

// Authentic decodable 1x1 raster images for PNG, JPEG, lossless WebP, and GIF89a
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64',
)
const TINY_JPEG = Buffer.from(
  '/9j/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABQb/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCKALXj/9k=',
  'base64',
)
const TINY_WEBP = Buffer.from('UklGRhwAAABXRUJQVlA4TA8AAAAvAAAAAAcQ/Y/+ByKi/wEA', 'base64')
const TINY_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')

// Truncated header-only WebP (16 bytes) and JPEG (8 bytes) must be rejected
const TRUNCATED_WEBP = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
])
const TRUNCATED_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46])

/** Clones TINY_PNG with an oversized 10000x10000 IHDR (100MP > 48MP decode budget) while staying < 100 bytes on disk. */
function makePixelBombPng(width: number, height: number): Buffer {
  const bomb = Buffer.from(TINY_PNG)
  bomb.writeUInt32BE(width, 16)
  bomb.writeUInt32BE(height, 20)
  return bomb
}

let directory: string
let project: string
let externalDir: string
let sessionId: string
let database: PactDatabase
let reader: ProjectImageReader

beforeEach(async () => {
  directory = await fs.mkdtemp(join(tmpdir(), 'pact-project-image-reader-'))
  project = join(directory, 'project')
  externalDir = join(directory, 'outside')
  await fs.mkdir(join(project, 'assets'), { recursive: true })
  await fs.mkdir(externalDir, { recursive: true })
  // Match SessionWorkspaceRootResolver contract: registered roots are canonicalized realpaths.
  project = await fs.realpath(project)
  externalDir = await fs.realpath(externalDir)

  database = await PactDatabase.open({
    filePath: ':memory:',
    migrationsFolder: resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle'),
  })
  const projectId = randomUUID()
  sessionId = randomUUID()
  const createdAt = new Date().toISOString()
  database.projectCatalogRepository.add({
    id: projectId,
    name: 'Image reader fixture',
    directoryPath: project,
    kind: 'directory',
    createdAt,
  })
  database.sessionRepository.create(
    { id: sessionId, projectId, title: 'Image reader session', createdAt },
    {
      lead: { agentId: 'codex', model: null, effort: null },
      roles: [defaultBuiltInAdvisorRole('claude')],
    },
  )
  reader = new ProjectImageReader(
    database.sessionRepository,
    database.projectCatalogRepository,
    runDirectoryWorker,
  )
})

afterEach(async () => {
  await reader?.dispose()
  database?.close()
  if (directory) await fs.rm(directory, { recursive: true, force: true })
})

describe('ProjectImageReader containment, decode budget, and worker isolation', () => {
  it('reads valid PNG, JPEG, WEBP, and GIF raster images strictly inside effectiveCwd', async () => {
    await fs.writeFile(join(project, 'assets', 'shot.png'), TINY_PNG)
    await fs.writeFile(join(project, 'assets', 'photo.jpg'), TINY_JPEG)
    await fs.writeFile(join(project, 'assets', 'banner.webp'), TINY_WEBP)
    await fs.writeFile(join(project, 'assets', 'anim.gif'), TINY_GIF)

    const pngResult = await reader.read({ sessionId, path: 'assets/shot.png' })
    expect(pngResult.ok).toBe(true)
    if (!pngResult.ok) return
    expect(pngResult.value.relativePath).toBe('assets/shot.png')
    expect(pngResult.value.mimeType).toBe('image/png')
    expect(pngResult.value.byteLength).toBe(TINY_PNG.length)
    expect(pngResult.value.dataUrl).toBe(`data:image/png;base64,${TINY_PNG.toString('base64')}`)

    expect(await reader.read({ sessionId, path: 'assets/photo.jpg' })).toMatchObject({
      ok: true,
      value: { relativePath: 'assets/photo.jpg', mimeType: 'image/jpeg' },
    })
    expect(await reader.read({ sessionId, path: './assets/banner.webp' })).toMatchObject({
      ok: true,
      value: { relativePath: 'assets/banner.webp', mimeType: 'image/webp' },
    })
    expect(await reader.read({ sessionId, path: 'assets/anim.gif' })).toMatchObject({
      ok: true,
      value: { relativePath: 'assets/anim.gif', mimeType: 'image/gif' },
    })

    // Workspace-contained absolute paths and workspace-contained symlinks remain allowed.
    const aliasLink = join(project, 'assets', 'alias.png')
    await fs.symlink('./shot.png', aliasLink, 'file')
    expect(await reader.read({ sessionId, path: 'assets/alias.png' })).toMatchObject({
      ok: true,
      value: { relativePath: 'assets/shot.png', mimeType: 'image/png' },
    })
    expect(
      await reader.read({ sessionId, path: join(project, 'assets', 'shot.png') }),
    ).toMatchObject({
      ok: true,
      value: { relativePath: 'assets/shot.png', mimeType: 'image/png' },
    })
  })

  it('rejects traversal, escaping symlinks, and UNC symlink targets, while gating external absolute images to local-only reads', async () => {
    const outsidePng = join(externalDir, 'secret.png')
    await fs.writeFile(outsidePng, TINY_PNG)
    await fs.symlink(outsidePng, join(project, 'assets', 'escape.png'), 'file')
    await fs.symlink('//evil.example/share/a.png', join(project, 'assets', 'unc-link.png'), 'file')

    for (const badPath of ['../outside/secret.png', 'assets/escape.png', 'assets/unc-link.png']) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Check each containment attack sequentially.
      const res = await reader.read({ sessionId, path: badPath })
      expect(res).toMatchObject({
        ok: false,
        error: { code: 'VALIDATION' },
      })
    }

    // Local read-only preview permits verified external raster images with explicit external metadata
    const localExternal = await reader.read({ sessionId, path: outsidePng })
    expect(localExternal).toMatchObject({
      ok: true,
      value: {
        mimeType: 'image/png',
        isExternal: true,
        sourceKind: 'external',
      },
    })

    // Remote reads MUST reject unmatched external absolute images fail-closed
    const remoteExternal = await reader.read(
      { sessionId, path: outsidePng },
      { remoteRestricted: true },
    )
    expect(remoteExternal).toMatchObject({
      ok: false,
      error: { code: 'PERMISSION_DENIED' },
    })
  })

  it('rejects non-raster formats, fake magic bytes, truncated headers, extension mismatches, and pixel bombs', async () => {
    await fs.writeFile(join(project, 'assets', 'vector.svg'), '<svg></svg>')
    await fs.writeFile(join(project, 'assets', 'note.txt'), 'hello')
    await fs.writeFile(join(project, 'assets', 'fake.png'), 'not a real png')
    await fs.writeFile(join(project, 'assets', 'wrong-ext.png'), TINY_JPEG)
    await fs.writeFile(join(project, 'assets', 'truncated.webp'), TRUNCATED_WEBP)
    await fs.writeFile(join(project, 'assets', 'truncated.jpg'), TRUNCATED_JPEG)
    await fs.writeFile(join(project, 'assets', 'bomb.png'), makePixelBombPng(10_000, 10_000))

    for (const badFile of [
      'assets/vector.svg',
      'assets/note.txt',
      'assets/fake.png',
      'assets/wrong-ext.png',
      'assets/truncated.webp',
      'assets/truncated.jpg',
      'assets/bomb.png',
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Verify each rejected image fixture sequentially.
      expect(await reader.read({ sessionId, path: badFile })).toMatchObject({
        ok: false,
        error: { code: 'VALIDATION' },
      })
    }
  }, 15_000)

  it('rejects empty files, images exceeding 4 MiB, and unavailable sessions', async () => {
    await fs.writeFile(join(project, 'assets', 'empty.png'), Buffer.alloc(0))
    const oversized = Buffer.concat([TINY_PNG, Buffer.alloc(MAX_PROJECT_IMAGE_BYTES + 16)])
    await fs.writeFile(join(project, 'assets', 'huge.png'), oversized)

    expect(await reader.read({ sessionId, path: 'assets/empty.png' })).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION' },
    })
    expect(await reader.read({ sessionId, path: 'assets/huge.png' })).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION' },
    })
    expect(await reader.read({ sessionId: randomUUID(), path: 'assets/shot.png' })).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION' },
    })
  })

  it('parses structural raster headers and enforces pixel/work-byte decode budgets', () => {
    expect(detectRasterImageMime(TINY_PNG)).toBe('image/png')
    expect(detectRasterImageMime(TINY_JPEG)).toBe('image/jpeg')
    expect(detectRasterImageMime(TINY_WEBP)).toBe('image/webp')
    expect(detectRasterImageMime(TINY_GIF)).toBe('image/gif')
    expect(detectRasterImageMime(TRUNCATED_WEBP)).toBeUndefined()
    expect(detectRasterImageMime(TRUNCATED_JPEG)).toBeUndefined()
    expect(detectRasterImageMime(Buffer.from('<svg></svg>'))).toBeUndefined()

    const validHeader = parseRasterImageHeader(TINY_PNG)!
    expect(validHeader).toMatchObject({ mimeType: 'image/png', width: 1, height: 1 })
    expect(withinRasterDecodeBudget(TINY_PNG.length, validHeader)).toBe(true)

    const bombHeader = parseRasterImageHeader(makePixelBombPng(10_000, 10_000))!
    expect(bombHeader).toMatchObject({ mimeType: 'image/png', width: 10_000, height: 10_000 })
    expect(withinRasterDecodeBudget(TINY_PNG.length, bombHeader)).toBe(false)

    // Reject conflicting duplicate WebP primary chunks (e.g. huge first chunk + tiny second chunk)
    const dupWebpBody = Buffer.concat([TINY_WEBP.subarray(12), TINY_WEBP.subarray(12)])
    const dupWebp = Buffer.alloc(12 + dupWebpBody.length)
    dupWebp.write('RIFF', 0, 'ascii')
    dupWebp.writeUInt32LE(4 + dupWebpBody.length, 4)
    dupWebp.write('WEBP', 8, 'ascii')
    dupWebpBody.copy(dupWebp, 12)
    expect(parseRasterImageHeader(dupWebp)).toBeUndefined()

    // Reject animated VP8X WebP with bitstream-less ANMF chunk
    const emptyAnmf = Buffer.alloc(46)
    emptyAnmf.write('RIFF', 0, 'ascii')
    emptyAnmf.writeUInt32LE(38, 4)
    emptyAnmf.write('WEBP', 8, 'ascii')
    emptyAnmf.write('VP8X', 12, 'ascii')
    emptyAnmf.writeUInt32LE(10, 16)
    emptyAnmf[20] = 0x02 // animation flag
    emptyAnmf.write('ANMF', 30, 'ascii')
    emptyAnmf.writeUInt32LE(16, 34)
    expect(parseRasterImageHeader(emptyAnmf)).toBeUndefined()

    // Reject GIF whose frame rectangle exceeds its logical screen canvas
    const oobGif = Buffer.from(TINY_GIF)
    const imgDescOffset = oobGif.indexOf(0x2c)
    oobGif.writeUInt16LE(50, imgDescOffset + 5) // frameW=50 > canvasW=1
    expect(parseRasterImageHeader(oobGif)).toBeUndefined()

    // Reject JPEG with conflicting SOF dimensions
    const badJpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x10, 0x00, 0x10, 0x01, 0x01, 0x11, 0x00]),
      Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00]),
      Buffer.from([0xff, 0xda, 0x00, 0x02, 0xff, 0xd9]),
    ])
    expect(parseRasterImageHeader(badJpeg)).toBeUndefined()
  })

  it('fails closed when registered workspace root is swapped to a symlink, resolves symlinked .. dynamically, and blocks late success after cancellation', async () => {
    // 1. Dynamic `..` after symlinked directory follows the real traversed directory stack
    await fs.mkdir(join(project, 'assets', 'real', 'nested'), { recursive: true })
    await fs.writeFile(join(project, 'assets', 'real', 'target.png'), TINY_PNG)
    await fs.symlink('./real/nested', join(project, 'assets', 'dir-link'), 'dir')
    await fs.symlink('dir-link/../target.png', join(project, 'assets', 'go.png'), 'file')
    expect(await reader.read({ sessionId, path: 'assets/go.png' })).toMatchObject({
      ok: true,
      value: { relativePath: 'assets/real/target.png', mimeType: 'image/png' },
    })

    // 2. Late success after cancellation must never publish image bytes
    const cancelReader = new ProjectImageReader(
      database.sessionRepository,
      database.projectCatalogRepository,
      (_input, signal) =>
        new Promise((resolveOp) => {
          signal.addEventListener(
            'abort',
            () =>
              resolveOp({
                ok: true,
                existed: true,
                hash: 'a'.repeat(64),
                bytes: TINY_PNG.length,
                mode: 0o644,
                imagePreview: {
                  relativePath: 'assets/real/target.png',
                  mimeType: 'image/png',
                  width: 1,
                  height: 1,
                  dataBase64: TINY_PNG.toString('base64'),
                },
              }),
            { once: true },
          )
        }),
    )
    const lateReadPromise = cancelReader.read({ sessionId, path: 'assets/real/target.png' })
    await new Promise((r) => setTimeout(r, 15))
    await cancelReader.dispose()
    expect(await lateReadPromise).toMatchObject({
      ok: false,
      error: { code: 'RUNTIME_UNAVAILABLE' },
    })

    // 3. Replacing the registered workspace root directory with a symlink fails closed
    await fs.mkdir(join(externalDir, 'assets'), { recursive: true })
    await fs.writeFile(join(externalDir, 'assets', 'shot.png'), TINY_PNG)
    await fs.rm(project, { recursive: true, force: true })
    await fs.symlink(externalDir, project, 'dir')
    expect(await reader.read({ sessionId, path: 'assets/shot.png' })).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION' },
    })
  })

  it('rejects UNC shares and remote file:// hosts before worker dispatch and decodes Markdown URI paths', async () => {
    let workerCalls = 0
    const spyReader = new ProjectImageReader(
      database.sessionRepository,
      database.projectCatalogRepository,
      (input, signal) => {
        workerCalls += 1
        return runDirectoryWorker(input, signal)
      },
    )
    try {
      for (const remotePath of [
        '//evil.example/share/a.png',
        '\\\\evil.example\\share\\a.png',
        'file://evil.example/share/a.png',
      ]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Check each network-share vector sequentially.
        const res = await spyReader.read({ sessionId, path: remotePath })
        expect(res).toMatchObject({ ok: false, error: { code: 'VALIDATION' } })
      }
      expect(workerCalls).toBe(0)

      await fs.writeFile(join(project, 'assets', 'my shot.png'), TINY_PNG)
      const encoded = await spyReader.read({ sessionId, path: 'assets/my%20shot.png?v=1#top' })
      expect(encoded).toMatchObject({
        ok: true,
        value: { relativePath: 'assets/my shot.png', mimeType: 'image/png' },
      })
      expect(workerCalls).toBe(1)
    } finally {
      await spyReader.dispose()
    }
  })

  it('returns zero image bytes when ancestor directory, leaf symlink, or file size changes during read', async () => {
    const swapDir = join(project, 'swapdir')
    await fs.mkdir(swapDir, { recursive: true })
    await fs.writeFile(join(swapDir, 'shot.png'), TINY_PNG)
    await fs.writeFile(join(externalDir, 'shot.png'), TINY_PNG)

    const ancestorEvidence = join(directory, 'ancestor.log')
    const ancestorReader = new ProjectImageReader(
      database.sessionRepository,
      database.projectCatalogRepository,
      (input, signal) =>
        runDirectoryWorker(input, signal, {
          kind: 'preview-ancestor-swap',
          evidence: ancestorEvidence,
          target: externalDir,
        }),
    )
    const ancestorResult = await ancestorReader.read({ sessionId, path: 'swapdir/shot.png' })
    await ancestorReader.dispose()
    expect(ancestorResult.ok).toBe(false)
    expect(await fs.readFile(ancestorEvidence, 'utf8')).toContain('swapped')

    await fs.writeFile(join(project, 'assets', 'leaf.png'), TINY_PNG)
    const leafEvidence = join(directory, 'leaf.log')
    const leafReader = new ProjectImageReader(
      database.sessionRepository,
      database.projectCatalogRepository,
      (input, signal) =>
        runDirectoryWorker(input, signal, {
          kind: 'preview-leaf-swap',
          evidence: leafEvidence,
          target: join(externalDir, 'shot.png'),
        }),
    )
    const leafResult = await leafReader.read({ sessionId, path: 'assets/leaf.png' })
    await leafReader.dispose()
    expect(leafResult.ok).toBe(false)
    expect(await fs.readFile(leafEvidence, 'utf8')).toContain('swapped')

    await fs.writeFile(join(project, 'assets', 'grow.png'), TINY_PNG)
    const growEvidence = join(directory, 'grow.log')
    const growReader = new ProjectImageReader(
      database.sessionRepository,
      database.projectCatalogRepository,
      (input, signal) =>
        runDirectoryWorker(input, signal, {
          kind: 'preview-grow',
          evidence: growEvidence,
        }),
    )
    const growResult = await growReader.read({ sessionId, path: 'assets/grow.png' })
    await growReader.dispose()
    expect(growResult.ok).toBe(false)
    expect(await fs.readFile(growEvidence, 'utf8')).toContain('closed')
  })

  it.skipIf(process.platform === 'win32')(
    'rejects FIFO special files without blocking',
    async () => {
      const fifoPath = join(project, 'assets', 'pipe.png')
      await execFileAsync('mkfifo', [fifoPath])
      const fifoResult = await reader.read({ sessionId, path: 'assets/pipe.png' })
      expect(fifoResult).toMatchObject({ ok: false, error: { code: 'VALIDATION' } })
    },
  )

  it('retains active slots until physical settlement on dispose', async () => {
    await fs.writeFile(join(project, 'assets', 'slow.png'), TINY_PNG)
    const settledSignals: boolean[] = []
    const resolvers: Array<() => void> = []
    const stalledReader = new ProjectImageReader(
      database.sessionRepository,
      database.projectCatalogRepository,
      (_input: DirectoryFileOperationInput, signal: AbortSignal) =>
        new Promise<DirectoryFileOperationResult>((resolveOp) => {
          const finish = (): void => {
            settledSignals.push(signal.aborted)
            resolveOp({ ok: false, code: 'CANCELLED', message: 'Cancelled' })
          }
          resolvers.push(finish)
        }),
    )

    const inFlight = Array.from({ length: 4 }, () =>
      stalledReader.read({ sessionId, path: 'assets/slow.png' }),
    )
    await new Promise((r) => setTimeout(r, 20))
    // 5th concurrent request is rejected while all 4 physical workers remain active
    expect(await stalledReader.read({ sessionId, path: 'assets/slow.png' })).toMatchObject({
      ok: false,
      error: { code: 'RUNTIME_UNAVAILABLE' },
    })

    // dispose() aborts every active worker and waits until physical exit settles
    let disposed = false
    const disposePromise = stalledReader.dispose().then(() => {
      disposed = true
      return undefined
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(disposed).toBe(false)
    for (const finish of resolvers) finish()
    await disposePromise
    expect(disposed).toBe(true)
    expect(settledSignals).toEqual([true, true, true, true])
    const results = await Promise.all(inFlight)
    for (const res of results) {
      expect(res).toMatchObject({ ok: false, error: { code: 'RUNTIME_UNAVAILABLE' } })
    }
  })
})
