import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { defaultBuiltInAdvisorRole, MAX_PROJECT_IMAGE_BYTES } from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import { detectRasterImageMime, ProjectImageReader } from './read-project-image'

// Minimal valid 1x1 PNG header + bytes
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
// Minimal RIFF....WEBP magic header
const TINY_WEBP = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
])
// Minimal JPEG magic bytes
const TINY_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46])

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
  reader = new ProjectImageReader(database.sessionRepository, database.projectCatalogRepository)
})

afterEach(async () => {
  reader?.dispose()
  database?.close()
  if (directory) await fs.rm(directory, { recursive: true, force: true })
})

describe('ProjectImageReader containment and validation', () => {
  it('reads valid PNG and WEBP raster images strictly inside effectiveCwd', async () => {
    await fs.writeFile(join(project, 'assets', 'shot.png'), TINY_PNG)
    await fs.writeFile(join(project, 'assets', 'banner.webp'), TINY_WEBP)

    const pngResult = await reader.read({ sessionId, path: 'assets/shot.png' })
    expect(pngResult.ok).toBe(true)
    if (!pngResult.ok) return
    expect(pngResult.value.relativePath).toBe('assets/shot.png')
    expect(pngResult.value.mimeType).toBe('image/png')
    expect(pngResult.value.byteLength).toBe(TINY_PNG.length)
    expect(pngResult.value.dataUrl).toBe(`data:image/png;base64,${TINY_PNG.toString('base64')}`)

    const webpResult = await reader.read({ sessionId, path: './assets/banner.webp' })
    expect(webpResult).toMatchObject({
      ok: true,
      value: { relativePath: 'assets/banner.webp', mimeType: 'image/webp' },
    })
  })

  it('rejects directory traversal, escaping symlinks, and external absolute paths', async () => {
    const outsidePng = join(externalDir, 'secret.png')
    await fs.writeFile(outsidePng, TINY_PNG)
    const escapingLink = join(project, 'assets', 'escape.png')
    await fs.symlink(outsidePng, escapingLink, 'file')

    for (const badPath of ['../outside/secret.png', 'assets/escape.png', outsidePng]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Check each containment attack sequentially.
      const res = await reader.read({ sessionId, path: badPath })
      expect(res).toMatchObject({
        ok: false,
        error: { code: 'VALIDATION' },
      })
    }
  })

  it('rejects non-raster formats (.svg, .txt), fake PNG magic bytes, and extension mismatches', async () => {
    await fs.writeFile(join(project, 'assets', 'vector.svg'), '<svg></svg>')
    await fs.writeFile(join(project, 'assets', 'note.txt'), 'hello')
    await fs.writeFile(join(project, 'assets', 'fake.png'), 'not a real png')
    await fs.writeFile(join(project, 'assets', 'wrong-ext.png'), TINY_JPEG)

    expect(await reader.read({ sessionId, path: 'assets/vector.svg' })).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION' },
    })
    expect(await reader.read({ sessionId, path: 'assets/note.txt' })).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION' },
    })
    expect(await reader.read({ sessionId, path: 'assets/fake.png' })).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION' },
    })
    expect(await reader.read({ sessionId, path: 'assets/wrong-ext.png' })).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION' },
    })
  })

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

  it('detects PNG, JPEG, GIF, and WEBP signatures accurately', () => {
    expect(detectRasterImageMime(TINY_PNG)).toBe('image/png')
    expect(detectRasterImageMime(TINY_JPEG)).toBe('image/jpeg')
    expect(detectRasterImageMime(TINY_WEBP)).toBe('image/webp')
    expect(detectRasterImageMime(Buffer.from('GIF89a'))).toBe('image/gif')
    expect(detectRasterImageMime(Buffer.from('<svg></svg>'))).toBeUndefined()
  })

  it('rejects UNC network shares and remote file:// hosts before any filesystem probe and decodes Markdown URI paths', async () => {
    for (const remotePath of [
      '//evil.example/share/a.png',
      '\\\\evil.example\\share\\a.png',
      'file://evil.example/share/a.png',
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Check each network-share vector sequentially.
      const res = await reader.read({ sessionId, path: remotePath })
      expect(res).toMatchObject({ ok: false, error: { code: 'VALIDATION' } })
    }

    await fs.writeFile(join(project, 'assets', 'my shot.png'), TINY_PNG)
    const encoded = await reader.read({ sessionId, path: 'assets/my%20shot.png?v=1#top' })
    expect(encoded).toMatchObject({
      ok: true,
      value: { relativePath: 'assets/my shot.png', mimeType: 'image/png' },
    })
  })
})
