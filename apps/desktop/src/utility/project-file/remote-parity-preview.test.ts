import { sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { defaultBuiltInAdvisorRole, type DirectoryFileOperationInput } from '@pact/contracts'
import {
  PactDatabase,
  readSessionAssistantBatchedHeads,
  readSessionAssistantCitationSignature,
  readSessionAssistantCitationSnapshot,
  readSessionAssistantFullMessageText,
  readSessionAssistantGiantMessageHeadAndTail,
  readSessionAssistantGiantMessageSlice,
  readSessionAssistantMessageHeaderPage,
  resolveSessionCitationScopes,
  scanSessionAssistantCitationSlices,
} from '@pact/persistence'

import { runDirectoryWorker } from '../workspace-changes/directory-worker.test-support.js'
import { ProjectFileReader } from './project-file-reader'
import { ProjectImageReader } from './read-project-image'
import { SessionCitedExternalPathIndex } from './session-cited-external-paths'

vi.mock('node:fs/promises', { spy: true })

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

function buildLargePng(extraBytes: number): Buffer {
  const head = ONE_PIXEL_PNG.subarray(0, 33)
  const tail = ONE_PIXEL_PNG.subarray(33)
  const chunkLen = Buffer.alloc(4)
  chunkLen.writeUInt32BE(extraBytes, 0)
  const chunkType = Buffer.from('tEXt', 'ascii')
  const payload = Buffer.alloc(extraBytes, 0x41)
  const crc = Buffer.alloc(4)
  return Buffer.concat([head, chunkLen, chunkType, payload, crc, tail])
}

let tempRoot: string
let workspaceDir: string
let externalDir: string
let internalPactDir: string
let database: PactDatabase
let projectId: string
let sessionId: string
let sideChatId: string
let citedIndex: SessionCitedExternalPathIndex
let fileReader: ProjectFileReader
let imageReader: ProjectImageReader

function insertMessage(params: {
  sessionId: string
  role: 'user' | 'assistant' | 'system'
  content: string
  sequence: number
  isVisible?: boolean
  state?: 'complete' | 'streaming' | 'incomplete'
  contentRevision?: number
}): string {
  const id = randomUUID()
  const now = new Date().toISOString()
  database.drizzle.run(
    sql`INSERT INTO conversation_messages
      (id, session_id, is_visible, role, content, content_revision, state, sequence, created_at, updated_at)
     VALUES (${id}, ${params.sessionId}, ${params.isVisible === false ? 0 : 1}, ${params.role}, ${params.content}, ${params.contentRevision ?? 1}, ${params.state ?? 'complete'}, ${params.sequence}, ${now}, ${now})`,
  )
  return id
}

function createSideChatSession(parentId: string): string {
  const id = randomUUID()
  const now = new Date().toISOString()
  database.drizzle.run(
    sql`INSERT INTO sessions
      (id, project_id, title, title_source, status, settings_revision, parent_session_id, side_chat_origin, anchor_cutoff_id, created_at, updated_at)
     VALUES (${id}, ${projectId}, 'Side Chat', 'user', 'draft', 1, ${parentId}, 'btw', ${randomUUID()}, ${now}, ${now})`,
  )
  return id
}

beforeEach(async () => {
  tempRoot = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'pact-remote-parity-')))
  workspaceDir = join(tempRoot, 'workspace')
  externalDir = join(tempRoot, 'external-docs')
  internalPactDir = join(tempRoot, 'pact-internal-store')
  await Promise.all([
    fs.mkdir(workspaceDir, { recursive: true }),
    fs.mkdir(externalDir, { recursive: true }),
    fs.mkdir(internalPactDir, { recursive: true }),
  ])

  database = await PactDatabase.open({
    filePath: ':memory:',
    migrationsFolder: resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle'),
  })
  projectId = randomUUID()
  sessionId = randomUUID()
  const now = new Date().toISOString()

  database.projectCatalogRepository.add({
    id: projectId,
    name: 'Remote Parity Project',
    directoryPath: workspaceDir,
    kind: 'directory',
    createdAt: now,
  })
  database.sessionRepository.create(
    { id: sessionId, projectId, title: 'Main Session', createdAt: now },
    {
      lead: { agentId: 'codex', model: null, effort: null },
      roles: [defaultBuiltInAdvisorRole('claude')],
    },
  )
  sideChatId = createSideChatSession(sessionId)

  citedIndex = new SessionCitedExternalPathIndex({
    resolveScopes: (sid) => resolveSessionCitationScopes(database.drizzle, sid),
    readSignature: (sid) => readSessionAssistantCitationSignature(database.drizzle, sid),
    readSnapshot: (sid) => readSessionAssistantCitationSnapshot(database.drizzle, sid),
    readHeaderPage: (scopeSessionId, beforeSequence, limit) =>
      readSessionAssistantMessageHeaderPage(
        database.drizzle,
        scopeSessionId,
        beforeSequence,
        limit,
      ),
    readBatchedHeads: (ids) => readSessionAssistantBatchedHeads(database.drizzle, ids),
    readFullMessage: (id) => readSessionAssistantFullMessageText(database.drizzle, id),
    readGiantHeadAndTail: (id) => readSessionAssistantGiantMessageHeadAndTail(database.drizzle, id),
    readGiantSlice: (id, byteOffset, sliceBytes) =>
      readSessionAssistantGiantMessageSlice(database.drizzle, id, byteOffset, sliceBytes),
  })

  const resolveRoot = () => ({
    projectId,
    projectRoot: workspaceDir,
    effectiveCwd: workspaceDir,
    worktreeId: null,
    worktreeBranch: null,
    isIsolatedWorktree: false,
  })
  const sharedOptions = {
    internalBlockedRoots: [internalPactDir],
    isSessionCitedExternalPath: (
      sid: string,
      localPath: string,
      checkOptions?: {
        readonly literalPath?: boolean | undefined
        readonly signal?: AbortSignal | undefined
        readonly deadlineAt?: number | undefined
      },
    ) => citedIndex.isCitedExternalPath(sid, localPath, checkOptions),
    clearCitationCache: () => citedIndex.clear(),
  }

  fileReader = new ProjectFileReader(
    database.sessionRepository,
    database.projectCatalogRepository,
    runDirectoryWorker,
    resolveRoot,
    sharedOptions,
  )
  imageReader = new ProjectImageReader(
    database.sessionRepository,
    database.projectCatalogRepository,
    runDirectoryWorker,
    resolveRoot,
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

describe('Host-authoritative session-cited external preview & remote parity (Wave 3)', () => {
  it('allows assistant-cited external files & images (including forward-slash Windows paths) while blocking user-only, uncited, sensitive, Pact-internal, and symlink-escaped paths with zero disk probes on uncited paths', async () => {
    const citedDoc = join(externalDir, 'report.md')
    const citedForwardSlashDoc = join(externalDir, 'forward-slash.txt')
    const citedPng = join(externalDir, 'diagram.png')
    const userOnlyDoc = join(externalDir, 'user-injected.txt')
    const uncitedDoc = join(externalDir, 'uncited.txt')
    const sensitiveEnv = join(externalDir, '.env')
    const internalSqlite = join(internalPactDir, 'notes.txt')
    await Promise.all([
      fs.writeFile(citedDoc, '# Cited external report\n'),
      fs.writeFile(citedForwardSlashDoc, 'forward slash ok'),
      fs.writeFile(citedPng, ONE_PIXEL_PNG),
      fs.writeFile(userOnlyDoc, 'prompt injection payload'),
      fs.writeFile(uncitedDoc, 'never mentioned'),
      fs.writeFile(sensitiveEnv, 'API_KEY=secret'),
      fs.writeFile(internalSqlite, 'pact internal data'),
    ])

    // User message attempts self-authorization -> MUST BE IGNORED
    insertMessage({
      sessionId,
      role: 'user',
      sequence: 1,
      content: `Please open \`${userOnlyDoc}\` and ${sensitiveEnv}`,
    })
    // Assistant message cites external files (Markdown link, bare forward-slash path, file:/// URL) AND sensitive paths
    insertMessage({
      sessionId,
      role: 'assistant',
      sequence: 2,
      content: [
        `See [report](${pathToFileURL(citedDoc).href})`,
        `Also check ${citedForwardSlashDoc.replaceAll('\\', '/')}`,
        `Screenshot: \`${citedPng}\``,
        `Sensitive attempt: ${sensitiveEnv} and ${internalSqlite}`,
      ].join('\n'),
    })

    // 1. Assistant-cited external file -> allowed remotely, NO absolutePath leaked
    const okDoc = await fileReader.read({
      sessionId,
      path: citedDoc,
      workspaceOnly: true,
    })
    expect(okDoc.ok).toBe(true)
    if (!okDoc.ok) throw new Error(okDoc.error.message)
    expect(okDoc.value.content).toBe('# Cited external report\n')
    expect(okDoc.value.isExternal).toBe(true)
    expect(okDoc.value.sourceKind).toBe('external')
    expect(okDoc.value.absolutePath).toBeUndefined()

    // 2. Bare forward-slash Windows/POSIX external path cited in assistant message -> allowed remotely
    const okForward = await fileReader.read({
      sessionId,
      path: citedForwardSlashDoc.replaceAll('\\', '/'),
      workspaceOnly: true,
    })
    expect(okForward.ok).toBe(true)
    if (!okForward.ok) throw new Error(okForward.error.message)
    expect(okForward.value.content).toBe('forward slash ok')

    // 3. Assistant-cited external image -> allowed remotely, NO absolutePath leaked
    const okImg = await imageReader.read({ sessionId, path: citedPng }, { remoteRestricted: true })
    expect(okImg.ok).toBe(true)
    if (!okImg.ok) throw new Error(okImg.error.message)
    expect(okImg.value.isExternal).toBe(true)
    expect(okImg.value.sourceKind).toBe('external')
    expect(okImg.value.absolutePath).toBeUndefined()
    expect(okImg.value.dataUrl).toMatch(/^data:image\/png;base64,/u)

    // 4. User-only, uncited, sensitive (.env), and Pact-internal paths -> PERMISSION_DENIED with 0 disk probes
    const realpathSpy = vi.spyOn(fs, 'realpath')
    const lstatSpy = vi.spyOn(fs, 'lstat')
    realpathSpy.mockClear()
    lstatSpy.mockClear()

    for (const blocked of [userOnlyDoc, uncitedDoc, sensitiveEnv, internalSqlite]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential assertions with clean spy audit.
      const res = await fileReader.read({ sessionId, path: blocked, workspaceOnly: true })
      expect(res).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
    }
    const probed = [
      ...realpathSpy.mock.calls.map((c) => String(c[0])),
      ...lstatSpy.mock.calls.map((c) => String(c[0])),
    ]
    expect(probed.some((p) => p.includes('user-injected') || p.includes('uncited'))).toBe(false)

    // 5. Cited benign-looking symlink pointing to .env -> blocked after realpath()
    let symlinkCreated = false
    const benignLink = join(externalDir, 'innocent.txt')
    try {
      await fs.symlink(sensitiveEnv, benignLink, 'file')
      symlinkCreated = true
    } catch {
      /* Unprivileged Windows environment */
    }
    let symBlocked = true
    if (symlinkCreated) {
      insertMessage({
        sessionId,
        role: 'assistant',
        sequence: 3,
        content: `Check \`${benignLink}\``,
      })
      const symRes = await fileReader.read({
        sessionId,
        path: benignLink,
        workspaceOnly: true,
      })
      symBlocked = !symRes.ok && symRes.error.code === 'PERMISSION_DENIED'
    }
    expect(symBlocked).toBe(true)
  })

  it('paginates cleanly across 2065 messages, resumes huge 1.2 MiB messages by byte cursor, inherits Side Chat parent citations, and validates SQLite index-only query plans', async () => {
    const oldestExternal = join(externalDir, 'oldest-msg-1.txt')
    const hugeTailExternal = join(externalDir, 'huge-tail.txt')
    const parentExternal = join(externalDir, 'parent-cited.txt')
    await Promise.all([
      fs.writeFile(oldestExternal, 'from message 1'),
      fs.writeFile(hugeTailExternal, 'from tail of 1.2MiB message'),
      fs.writeFile(parentExternal, 'from parent session'),
    ])

    // 1. Insert 2,065 short assistant messages where ONLY sequence 1 cites oldestExternal
    database.drizzle.transaction(() => {
      insertMessage({
        sessionId,
        role: 'assistant',
        sequence: 1,
        content: `Earliest artifact: \`${oldestExternal}\``,
      })
      for (let seq = 2; seq <= 2065; seq += 1) {
        insertMessage({
          sessionId,
          role: 'assistant',
          sequence: seq,
          content: `Short assistant turn #${seq} with no paths.`,
        })
      }
    })

    // First query (paginates past 64 hot cache + >2000 messages) AND repeat query both succeed
    expect(await citedIndex.isCitedExternalPath(sessionId, oldestExternal)).toBe('cited')
    expect(await citedIndex.isCitedExternalPath(sessionId, oldestExternal)).toBe('cited')
    const remoteOldest = await fileReader.read({
      sessionId,
      path: oldestExternal,
      workspaceOnly: true,
    })
    expect(remoteOldest).toMatchObject({ ok: true, value: { content: 'from message 1' } })

    // 2. Huge single message (>1.2 MiB) with citation past the 512 KiB hot cache window
    const hugeSessionId = randomUUID()
    const now = new Date().toISOString()
    database.sessionRepository.create(
      { id: hugeSessionId, projectId, title: 'Huge Message Session', createdAt: now },
      {
        lead: { agentId: 'codex', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('claude')],
      },
    )
    const padding = 'A'.repeat(1_200_000)
    insertMessage({
      sessionId: hugeSessionId,
      role: 'assistant',
      sequence: 1,
      content: `${padding}\nTail link: \`${hugeTailExternal}\`\n`,
    })
    expect(await citedIndex.isCitedExternalPath(hugeSessionId, hugeTailExternal)).toBe('cited')

    // 3. Side Chat with >64 own assistant messages STILL sees immediate parent session citation
    insertMessage({
      sessionId,
      role: 'assistant',
      sequence: 2066,
      content: `Parent shared: \`${parentExternal}\``,
    })
    database.drizzle.transaction(() => {
      for (let seq = 1; seq <= 70; seq += 1) {
        insertMessage({
          sessionId: sideChatId,
          role: 'assistant',
          sequence: seq,
          content: `Side chat message #${seq}`,
        })
      }
    })
    expect(await citedIndex.isCitedExternalPath(sideChatId, parentExternal)).toBe('cited')

    // 4. Verify SQLite query plans for O(1) signature queries use indexes (no SCAN table)
    const latestPlan = database.drizzle.all<{ detail: string }>(sql`
      EXPLAIN QUERY PLAN
      SELECT id, sequence, content_revision, state, updated_at
      FROM conversation_messages
      WHERE session_id = ${sessionId} AND is_visible = 1 AND role = 'assistant'
      ORDER BY sequence DESC LIMIT 1
    `)
    expect(
      latestPlan.some((row) =>
        /USING INDEX conversation_messages_session_visible_sequence_idx/u.test(row.detail),
      ),
    ).toBe(true)

    const streamingPlan = database.drizzle.all<{ detail: string }>(sql`
      EXPLAIN QUERY PLAN
      SELECT id, sequence, content_revision, state, updated_at
      FROM conversation_messages
      WHERE session_id = ${sessionId} AND role = 'assistant' AND state = 'streaming'
      ORDER BY sequence DESC LIMIT 4
    `)
    expect(
      streamingPlan.some((row) =>
        /USING INDEX conversation_messages_session_role_state_sequence_idx/u.test(row.detail),
      ),
    ).toBe(true)

    // Verify signature updates when a streaming assistant message increments contentRevision
    const sigBefore = readSessionAssistantCitationSignature(database.drizzle, hugeSessionId)
    const streamingId = insertMessage({
      sessionId: hugeSessionId,
      role: 'assistant',
      sequence: 2,
      state: 'streaming',
      contentRevision: 1,
      content: 'streaming...',
    })
    const sigStreaming1 = readSessionAssistantCitationSignature(database.drizzle, hugeSessionId)
    expect(sigStreaming1).not.toBe(sigBefore)
    database.drizzle.run(
      sql`UPDATE conversation_messages SET content_revision = 2 WHERE id = ${streamingId}`,
    )
    const sigStreaming2 = readSessionAssistantCitationSignature(database.drizzle, hugeSessionId)
    expect(sigStreaming2).not.toBe(sigStreaming1)
  })

  it('enforces exact UTF-8 byte bounds per slice with ASCII, Chinese, and non-BMP emoji without splitting cross-boundary citations', () => {
    const unicodePath = join(externalDir, '图表-🚀-report.png')
    const unicodePathBytes = Buffer.byteLength(unicodePath, 'utf8')
    // Size slices relative to the OS temp path length so the citation always crosses slice
    // boundaries while remaining capturable within the overlap window on both Windows and macOS.
    const overlapBytes = Math.max(64, unicodePathBytes + 16)
    const sliceBytes = overlapBytes * 2
    const maxBytes = sliceBytes * 2
    const chinesePrefix = '中文内容测试'.repeat(40) // 240 chars = 720 UTF-8 bytes
    const emojiMiddle = '🚀🎉✨'.repeat(20) // 60 codepoints = 240 UTF-8 bytes
    const payload = `${chinesePrefix}${emojiMiddle}\`${unicodePath}\`${chinesePrefix}`
    insertMessage({
      sessionId,
      role: 'assistant',
      sequence: 1,
      content: payload,
    })

    const observedSliceBytes: number[] = []
    const slices: string[] = []
    let cursor = undefined
    while (true) {
      const scan = scanSessionAssistantCitationSlices(
        database.drizzle,
        sessionId,
        {
          cursor,
          maxMessages: 4,
          maxBytes,
          sliceBytes,
          overlapBytes,
        },
        (slice, sliceBytesObserved) => {
          observedSliceBytes.push(sliceBytesObserved)
          slices.push(slice)
          return 'continue'
        },
      )
      expect(scan.bytesScanned).toBeLessThanOrEqual(maxBytes)
      if (scan.exhausted || !scan.nextCursor) break
      cursor = scan.nextCursor
    }

    expect(observedSliceBytes.length).toBeGreaterThan(2)
    expect(Math.max(...observedSliceBytes)).toBeLessThanOrEqual(sliceBytes)
    // Zero U+FFFD replacement characters across all decoded UTF-8 slices
    expect(slices.every((s) => !s.includes('\uFFFD'))).toBe(true)
    // Citation path was captured completely despite crossing slice boundaries
    expect(slices.some((s) => s.includes(unicodePath))).toBe(true)
  })

  it('returns TIMEOUT (never PERMISSION_DENIED) when deadlineAt expires synchronously before AbortController fires', async () => {
    const extFile = join(externalDir, 'slow-check.txt')
    const extPng = join(externalDir, 'slow-check.png')
    await fs.writeFile(extFile, 'hello')
    await fs.writeFile(extPng, ONE_PIXEL_PNG)

    const timeoutReader = new ProjectFileReader(
      database.sessionRepository,
      database.projectCatalogRepository,
      runDirectoryWorker,
      () => ({
        projectId,
        projectRoot: workspaceDir,
        effectiveCwd: workspaceDir,
        worktreeId: null,
        worktreeBranch: null,
        isIsolatedWorktree: false,
      }),
      {
        isSessionCitedExternalPath: () => 'timed_out',
      },
    )
    const timeoutImageReader = new ProjectImageReader(
      database.sessionRepository,
      database.projectCatalogRepository,
      runDirectoryWorker,
      () => ({
        projectId,
        projectRoot: workspaceDir,
        effectiveCwd: workspaceDir,
        worktreeId: null,
        worktreeBranch: null,
        isIsolatedWorktree: false,
      }),
      {
        isSessionCitedExternalPath: () => 'timed_out',
      },
    )
    try {
      const fileRes = await timeoutReader.read({
        sessionId,
        path: extFile,
        workspaceOnly: true,
      })
      expect(fileRes).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } })

      const imgRes = await timeoutImageReader.read(
        { sessionId, path: extPng },
        { remoteRestricted: true },
      )
      expect(imgRes).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } })
    } finally {
      await timeoutReader.dispose()
      await timeoutImageReader.dispose()
    }
  })

  it('prevents background-B from stealing a foreground preemption slot and falls back to imageInspect with ctimeNs revision for >4 MiB remote images', async () => {
    await fs.writeFile(join(workspaceDir, 'a.txt'), 'A')
    await fs.writeFile(join(workspaceDir, 'b.txt'), 'B')
    await fs.writeFile(join(workspaceDir, 'c.txt'), 'C')

    let releaseBgA!: () => void
    let bgAEntered!: () => void
    const bgAStarted = new Promise<void>((r) => {
      bgAEntered = r
    })
    let callCount = 0
    const racingWorker = async (input: DirectoryFileOperationInput, signal: AbortSignal) => {
      callCount += 1
      if (callCount === 1) {
        bgAEntered()
        // Wait until test explicitly releases bgA (simulating slow abort cleanup)
        await new Promise<void>((r) => {
          releaseBgA = r
        })
        return { ok: false as const, code: 'CANCELLED' as const, message: 'cancelled' }
      }
      return runDirectoryWorker(input, signal)
    }

    const raceReader = new ProjectFileReader(
      database.sessionRepository,
      database.projectCatalogRepository,
      racingWorker,
      () => ({
        projectId,
        projectRoot: workspaceDir,
        effectiveCwd: workspaceDir,
        worktreeId: null,
        worktreeBranch: null,
        isIsolatedWorktree: false,
      }),
    )

    try {
      const bgA = raceReader.read({ sessionId, path: 'a.txt', backgroundCheck: true })
      await bgAStarted
      // Foreground F enters and waits for bgA to drain
      const fgF = raceReader.read({ sessionId, path: 'b.txt' })
      // Background B arrives while F is waiting -> MUST be rejected immediately, never stealing slot
      const bgB = await raceReader.read({ sessionId, path: 'c.txt', backgroundCheck: true })
      expect(bgB).toMatchObject({ ok: false, error: { code: 'RUNTIME_UNAVAILABLE' } })

      releaseBgA()
      const [bgARes, fgFRes] = await Promise.all([bgA, fgF])
      expect(bgARes.ok).toBe(false)
      expect(fgFRes).toMatchObject({ ok: true, value: { content: 'B' } })
    } finally {
      await raceReader.dispose()
    }

    // Remote 4-32 MiB image falls back from TOO_LARGE imagePreview to imageInspect with ctimeNs in revision
    const bigPngPath = join(workspaceDir, 'big-5mb.png')
    await fs.writeFile(bigPngPath, buildLargePng(4 * 1024 * 1024 + 64 * 1024))
    const remoteBig = await imageReader.read(
      { sessionId, path: 'big-5mb.png' },
      { remoteRestricted: true, streamGrant: true },
    )
    expect(remoteBig.ok).toBe(true)
    if (!remoteBig.ok) throw new Error(remoteBig.error.message)
    expect(remoteBig.value.streamGrantMeta).toBeDefined()
    expect(remoteBig.value.streamGrantMeta?.ctimeNs).toBeTruthy()
    expect(remoteBig.value.revision).toContain(remoteBig.value.streamGrantMeta!.ctimeNs)
    expect(remoteBig.value.dataUrl).toBeUndefined()

    // Rejected imageInspect promise is caught cleanly into RpcResult failure (no unhandled rejection)
    const throwingImgReader = new ProjectImageReader(
      database.sessionRepository,
      database.projectCatalogRepository,
      async (input) => {
        if (input.operation === 'imagePreview') {
          return { ok: false as const, code: 'TOO_LARGE' as const, message: 'Too large' }
        }
        throw new Error('simulated inspect worker crash')
      },
      () => ({
        projectId,
        projectRoot: workspaceDir,
        effectiveCwd: workspaceDir,
        worktreeId: null,
        worktreeBranch: null,
        isIsolatedWorktree: false,
      }),
    )
    try {
      const crashed = await throwingImgReader.read(
        { sessionId, path: 'big-5mb.png' },
        { remoteRestricted: true, streamGrant: true },
      )
      expect(crashed.ok).toBe(false)
    } finally {
      await throwingImgReader.dispose()
    }
  })
})

describe('Wave 4 performance & lifecycle invariants (Shard 1)', () => {
  it('caches positive & negative deep queries after 512-entry cap, skips deferredLargeHeaders double-scan on pathCapHit, and reuses stableHistoryCache across streaming revisions', async () => {
    const deepPath = join(externalDir, 'deep-513.txt')
    const missingPath = join(externalDir, 'never-cited-999.txt')

    // Insert 1 oldest message with deepPath, 65 recent messages (520 unique paths -> hits 512 cap),
    // and 1 large (>32 KiB) message INSIDE the hot-cache window (seq 68) so it lands in deferredLargeHeaders.
    database.drizzle.transaction(() => {
      insertMessage({
        sessionId,
        role: 'assistant',
        sequence: 1,
        content: `Deep citation: \`${deepPath}\``,
      })
      for (let i = 0; i < 65; i += 1) {
        const lines: string[] = []
        for (let j = 0; j < 8; j += 1) {
          lines.push(`\`${join(externalDir, `recent-${i}-${j}.txt`)}\``)
        }
        insertMessage({
          sessionId,
          role: 'assistant',
          sequence: 2 + i,
          content: lines.join('\n'),
        })
      }
      insertMessage({
        sessionId,
        role: 'assistant',
        sequence: 68,
        content: `${'X'.repeat(40_000)}\nlarge filler inside hot window`,
      })
    })

    let headerPageCalls = 0
    let batchedHeadCalls = 0
    let fullMessageCalls = 0
    const spiedIndex = new SessionCitedExternalPathIndex({
      resolveScopes: (sid) => resolveSessionCitationScopes(database.drizzle, sid),
      readSignature: (sid) => readSessionAssistantCitationSignature(database.drizzle, sid),
      readSnapshot: (sid) => readSessionAssistantCitationSnapshot(database.drizzle, sid),
      readHeaderPage: (scopeSessionId, beforeSequence, limit) => {
        headerPageCalls += 1
        return readSessionAssistantMessageHeaderPage(
          database.drizzle,
          scopeSessionId,
          beforeSequence,
          limit,
        )
      },
      readBatchedHeads: (ids) => {
        batchedHeadCalls += 1
        return readSessionAssistantBatchedHeads(database.drizzle, ids)
      },
      readFullMessage: (id) => {
        fullMessageCalls += 1
        return readSessionAssistantFullMessageText(database.drizzle, id)
      },
      readGiantHeadAndTail: (id) =>
        readSessionAssistantGiantMessageHeadAndTail(database.drizzle, id),
    })

    // First query for deepPath builds hot cache (hitting 512 cap -> pathCapHit=true), then falls back
    expect(await spiedIndex.isCitedExternalPath(sessionId, deepPath)).toBe('cited')
    // Large message #2 was scanned at most ONCE (not twice via deferredLargeHeaders + re-walk)
    expect(fullMessageCalls).toBe(1)

    const headersAfterFirst = headerPageCalls
    const headsAfterFirst = batchedHeadCalls
    const fullAfterFirst = fullMessageCalls

    // Repeat lookup for deepPath hits unified queryCache with ZERO SQL content reads
    expect(await spiedIndex.isCitedExternalPath(sessionId, deepPath)).toBe('cited')
    expect(headerPageCalls).toBe(headersAfterFirst)
    expect(batchedHeadCalls).toBe(headsAfterFirst)
    expect(fullMessageCalls).toBe(fullAfterFirst)

    // Missing path populates negative queryCache; 2nd lookup runs ZERO SQL reads
    expect(await spiedIndex.isCitedExternalPath(sessionId, missingPath)).toBe('not_cited')
    const headersAfterMiss = headerPageCalls
    const headsAfterMiss = batchedHeadCalls
    expect(await spiedIndex.isCitedExternalPath(sessionId, missingPath)).toBe('not_cited')
    expect(headerPageCalls).toBe(headersAfterMiss)
    expect(batchedHeadCalls).toBe(headsAfterMiss)

    // Streaming-only updates reuse stableHistoryCache AND single-flight concurrent large streaming reads
    const streamMsgId = insertMessage({
      sessionId,
      role: 'assistant',
      sequence: 500,
      state: 'streaming',
      contentRevision: 1,
      content: `${'S'.repeat(40_000)}\nstreaming rev 1`,
    })
    // Warm stable history bucket once
    expect(await spiedIndex.isCitedExternalPath(sessionId, deepPath)).toBe('cited')
    const stableHeaders = headerPageCalls
    const stableHeads = batchedHeadCalls

    // Bump streaming content_revision -> 5 concurrent lookups share ONE large-message read and 0 stable history reads
    database.drizzle.run(
      sql`UPDATE conversation_messages SET content_revision = 2, content = ${`${'S'.repeat(40_000)}\nstreaming rev 2`} WHERE id = ${streamMsgId}`,
    )
    const fullBeforeConcurrent = fullMessageCalls
    const concurrentOutcomes = await Promise.all([
      spiedIndex.isCitedExternalPath(sessionId, deepPath),
      spiedIndex.isCitedExternalPath(sessionId, deepPath),
      spiedIndex.isCitedExternalPath(sessionId, deepPath),
      spiedIndex.isCitedExternalPath(sessionId, deepPath),
      spiedIndex.isCitedExternalPath(sessionId, deepPath),
    ])
    expect(concurrentOutcomes).toEqual(['cited', 'cited', 'cited', 'cited', 'cited'])
    expect(fullMessageCalls - fullBeforeConcurrent).toBe(1)
    expect(headerPageCalls).toBe(stableHeaders)
    expect(batchedHeadCalls).toBe(stableHeads)
  })

  it('decouples shared-scan deadlines, evicts aborted tasks synchronously, bounds messageCache to 4 MiB, and uses 1x head/tail read for >32 MiB rows', async () => {
    const tailPath = join(externalDir, 'giant-tail-target.png')
    const deepTarget = join(externalDir, 'shared-deep.txt')
    let giantHeadTailCalls = 0
    let giantSliceCalls = 0

    // Synthetic store simulating slow multi-page fallback + a >32 MiB message
    let pageCalls = 0
    const syntheticIndex = new SessionCitedExternalPathIndex({
      resolveScopes: () => ['s-synth'],
      readSignature: () => 'sig-v1',
      readHeaderPage: (_scope, beforeSeq) => {
        pageCalls += 1
        const start = beforeSeq === undefined ? 200 : beforeSeq - 1
        if (start <= 0) return []
        const rows = []
        for (let seq = start; seq > Math.max(0, start - 16); seq -= 1) {
          rows.push({
            id: `msg-${seq}`,
            sequence: seq,
            contentRevision: 1,
            byteLength: seq === 1 ? 40 * 1024 * 1024 : 32,
          })
        }
        return rows
      },
      readBatchedHeads: (ids) => {
        const map = new Map()
        for (const id of ids) {
          map.set(id, {
            id,
            byteLength: 32,
            text: id === 'msg-2' ? `Found \`${deepTarget}\`` : 'plain text',
            complete: true,
          })
        }
        return map
      },
      readFullMessage: () => '',
      readGiantHeadAndTail: () => {
        giantHeadTailCalls += 1
        return { head: 'start of giant row', tail: `end cites \`${tailPath}\`` }
      },
      readGiantSlice: () => {
        giantSliceCalls += 1
        return { text: '', fetchedBytes: 0, hitEof: true }
      },
    })

    // 1. Waiter A has an already-expiring short deadline while Waiter B has a generous deadline -> B still succeeds
    const abortA = new AbortController()
    const waiterA = syntheticIndex.isCitedExternalPath('s-synth', deepTarget, {
      signal: abortA.signal,
    })
    const waiterB = syntheticIndex.isCitedExternalPath('s-synth', deepTarget, {
      deadlineAt: Date.now() + 5_000,
    })
    abortA.abort()
    expect(await waiterA).toBe('aborted')
    expect(await waiterB).toBe('cited')

    // 2. Sole waiter aborts -> map entry evicted synchronously so immediate newcomer succeeds cleanly
    const soleAbort = new AbortController()
    const abortedCall = syntheticIndex.isCitedExternalPath('s-synth', tailPath, {
      signal: soleAbort.signal,
    })
    soleAbort.abort()
    const freshCall = syntheticIndex.isCitedExternalPath('s-synth', tailPath)
    expect(await abortedCall).toBe('aborted')
    expect(await freshCall).toBe('cited')
    // >32 MiB row used 1x readGiantHeadAndTail and ZERO looping readGiantSlice calls
    expect(giantHeadTailCalls).toBeGreaterThanOrEqual(1)
    expect(giantSliceCalls).toBe(0)
    expect(pageCalls).toBeGreaterThan(0)
    expect(syntheticIndex.getCacheStatsForTests().messageBytes).toBeLessThanOrEqual(4 * 1024 * 1024)
  })

  it('uses single-Worker fallbackToInspect for 4-32 MiB remote images, supports metadataOnly inspect, and physically cancels in-flight reads', async () => {
    const bigPngPath = join(workspaceDir, 'single-worker-5mb.png')
    await fs.writeFile(bigPngPath, buildLargePng(4 * 1024 * 1024 + 32 * 1024))
    await fs.writeFile(join(workspaceDir, 'cancel-me.txt'), 'slow payload')

    const workerOps: string[] = []
    const countedImgReader = new ProjectImageReader(
      database.sessionRepository,
      database.projectCatalogRepository,
      async (input, signal) => {
        workerOps.push(input.operation)
        return runDirectoryWorker(input, signal)
      },
      () => ({
        projectId,
        projectRoot: workspaceDir,
        effectiveCwd: workspaceDir,
        worktreeId: null,
        worktreeBranch: null,
        isIsolatedWorktree: false,
      }),
    )

    try {
      // 1. Remote 4-32 MiB image completes in ONE worker round-trip (fallbackToInspect), never 2
      const bigRes = await countedImgReader.read(
        { sessionId, path: 'single-worker-5mb.png' },
        { remoteRestricted: true, streamGrant: true },
      )
      expect(bigRes.ok).toBe(true)
      expect(workerOps).toEqual(['imagePreview'])

      // 2. metadataOnly freshness check returns statVersion without dataUrl or streamGrantMeta
      workerOps.length = 0
      const metaRes = await countedImgReader.read(
        { sessionId, path: 'single-worker-5mb.png', metadataOnly: true },
        { remoteRestricted: true, streamGrant: true },
      )
      expect(metaRes.ok).toBe(true)
      if (!metaRes.ok) throw new Error(metaRes.error.message)
      expect(workerOps).toEqual(['imageInspect'])
      expect(metaRes.value.statVersion).toBeTruthy()
      expect(metaRes.value.dataUrl).toBeUndefined()
      expect(metaRes.value.streamGrantMeta).toBeUndefined()
    } finally {
      await countedImgReader.dispose()
    }

    // 3. ProjectFileReader.cancel(requestId) physically aborts the worker AbortSignal
    let observedAbort = false
    let workerStarted!: () => void
    const started = new Promise<void>((r) => {
      workerStarted = r
    })
    const cancelReader = new ProjectFileReader(
      database.sessionRepository,
      database.projectCatalogRepository,
      (_input, signal) =>
        new Promise((resolveOp) => {
          workerStarted()
          signal.addEventListener(
            'abort',
            () => {
              observedAbort = true
              resolveOp({ ok: false, code: 'CANCELLED', message: 'cancelled' })
            },
            { once: true },
          )
        }),
      () => ({
        projectId,
        projectRoot: workspaceDir,
        effectiveCwd: workspaceDir,
        worktreeId: null,
        worktreeBranch: null,
        isIsolatedWorktree: false,
      }),
    )
    try {
      const reqId = randomUUID()
      const pending = cancelReader.read({ sessionId, path: 'cancel-me.txt', requestId: reqId })
      await started
      expect(cancelReader.cancel(reqId)).toBe(true)
      const outcome = await pending
      expect(observedAbort).toBe(true)
      expect(outcome.ok).toBe(false)
    } finally {
      await cancelReader.dispose()
    }

    // 4. backgroundCheck returns metadata + contentHash without echoing large file bodies
    const bgTargetPath = join(workspaceDir, 'large-check.html')
    const htmlBody = `<html><body>${'A'.repeat(2048)}</body></html>`
    await fs.writeFile(bgTargetPath, htmlBody)
    const fgHtml = await fileReader.read({
      sessionId,
      path: 'large-check.html',
      workspaceOnly: true,
    })
    const bgHtml = await fileReader.read({
      sessionId,
      path: 'large-check.html',
      workspaceOnly: true,
      backgroundCheck: true,
    })
    expect(fgHtml.ok).toBe(true)
    expect(bgHtml.ok).toBe(true)
    if (!fgHtml.ok) throw new Error(fgHtml.error.message)
    if (!bgHtml.ok) throw new Error(bgHtml.error.message)
    expect(bgHtml.value.contentHash).toBe(fgHtml.value.contentHash)
    expect(bgHtml.value.content).toBe('')
    expect(bgHtml.value.lineCount).toBe(0)

    // 5. Remote images > 256 KiB stream via fallbackToInspect instead of large inline base64 dataUrl
    const mediumPngPath = join(workspaceDir, 'medium-320kb.png')
    await fs.writeFile(mediumPngPath, buildLargePng(320 * 1024))
    const remoteMedium = await imageReader.read(
      { sessionId, path: 'medium-320kb.png' },
      { remoteRestricted: true, streamGrant: true },
    )
    expect(remoteMedium.ok).toBe(true)
    if (!remoteMedium.ok) throw new Error(remoteMedium.error.message)
    expect(remoteMedium.value.streamGrantMeta).toBeDefined()
    expect(remoteMedium.value.dataUrl).toBeUndefined()

    // 6. Non-file:/// Markdown external links with %20 match decoded citations while %2f stays blocked
    const spacedPath = join(externalDir, 'my report.html')
    await fs.writeFile(spacedPath, '<html>ok</html>')
    const encodedSpaced = spacedPath.replaceAll('\\', '/').replaceAll(' ', '%20')
    insertMessage({
      sessionId,
      role: 'assistant',
      sequence: 99,
      content: `[Open report](${encodedSpaced}) and [Bad](${encodedSpaced.replace('my%20report.html', '..%2fsecret.txt')})`,
    })
    expect(await citedIndex.isCitedExternalPath(sessionId, spacedPath)).toBe('cited')
    expect(
      await citedIndex.isCitedExternalPath(sessionId, join(externalDir, '..', 'secret.txt')),
    ).toBe('not_cited')

    // 7. Cancelling a foreground read while it is awaiting background drain aborts it before readFile starts
    await fs.writeFile(join(workspaceDir, 'bg-slow.txt'), 'bg')
    await fs.writeFile(join(workspaceDir, 'fg-cancel-drain.txt'), 'fg')
    let releaseBgWorker!: () => void
    let bgWorkerEntered!: () => void
    const bgEnteredPromise = new Promise<void>((r) => {
      bgWorkerEntered = r
    })
    const workerPaths: string[] = []
    const drainCancelReader = new ProjectFileReader(
      database.sessionRepository,
      database.projectCatalogRepository,
      (input) => {
        workerPaths.push(input.name ?? '')
        if (input.name === 'bg-slow.txt') {
          bgWorkerEntered()
          return new Promise((resolveOp) => {
            releaseBgWorker = () => resolveOp({ ok: false, code: 'CANCELLED', message: 'aborted' })
          })
        }
        return Promise.resolve({
          ok: true,
          existed: true,
          hash: 'a'.repeat(64),
          bytes: 2,
          mode: 0o644,
          device: '1',
          inode: '1',
          preview: { content: 'fg', updatedAt: new Date().toISOString() },
        })
      },
      () => ({
        projectId,
        projectRoot: workspaceDir,
        effectiveCwd: workspaceDir,
        worktreeId: null,
        worktreeBranch: null,
        isIsolatedWorktree: false,
      }),
    )
    try {
      const bgPending = drainCancelReader.read({
        sessionId,
        path: 'bg-slow.txt',
        backgroundCheck: true,
      })
      await bgEnteredPromise
      const fgCancelId = randomUUID()
      const fgPending = drainCancelReader.read({
        sessionId,
        path: 'fg-cancel-drain.txt',
        requestId: fgCancelId,
      })
      expect(drainCancelReader.cancel(fgCancelId)).toBe(true)
      expect(await fgPending).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } })
      releaseBgWorker()
      await bgPending
      expect(workerPaths).toEqual(['bg-slow.txt'])
    } finally {
      await drainCancelReader.dispose()
    }
  })

  it('blocks external preview of unregistered worktree files under an external short worktreesRoot while allowing same-project registered worktrees', async () => {
    const shortWorktreesRoot = join(tempRoot, 'pact-wt-short')
    const ownWorktreeDir = join(shortWorktreesRoot, 'proj-a', 'wt-own')
    const otherProjectWorktreeDir = join(shortWorktreesRoot, 'proj-b', 'wt-other')
    await fs.mkdir(ownWorktreeDir, { recursive: true })
    await fs.mkdir(otherProjectWorktreeDir, { recursive: true })

    const ownFile = join(ownWorktreeDir, 'allowed.ts')
    const otherFile = join(otherProjectWorktreeDir, 'secret-other-project.ts')
    await fs.writeFile(ownFile, 'export const own = true\n', 'utf8')
    await fs.writeFile(otherFile, 'export const secret = true\n', 'utf8')
    insertMessage({
      sessionId,
      role: 'assistant',
      content: `See ${ownFile} and ${otherFile}`,
      sequence: 1,
    })

    const canonicalShortRoot = await fs.realpath(shortWorktreesRoot)
    const canonicalOwnWorktreeDir = await fs.realpath(ownWorktreeDir)
    const scopedReader = new ProjectFileReader(
      database.sessionRepository,
      database.projectCatalogRepository,
      runDirectoryWorker,
      () => ({
        projectId,
        projectRoot: workspaceDir,
        effectiveCwd: workspaceDir,
        worktreeId: null,
        worktreeBranch: null,
        isIsolatedWorktree: false,
      }),
      {
        listProjectWorktreePaths: () => [canonicalOwnWorktreeDir],
        listProjectWorktrees: () => [
          { id: 'wt-own-id', canonicalPath: canonicalOwnWorktreeDir, branchName: 'feat/own' },
        ],
        internalBlockedRoots: [internalPactDir, shortWorktreesRoot, canonicalShortRoot],
        isSessionCitedExternalPath: (sid, localPath, checkOptions) =>
          citedIndex.isCitedExternalPath(sid, localPath, checkOptions),
        clearCitationCache: () => citedIndex.clear(),
      },
    )
    try {
      const allowed = await scopedReader.read({ sessionId, path: ownFile })
      expect(allowed.ok).toBe(true)

      const blocked = await scopedReader.read({ sessionId, path: otherFile })
      expect(blocked).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
    } finally {
      await scopedReader.dispose()
    }
  })

  it('denies ancestor-Project relative preview of another project managed worktree for both files and images', async () => {
    // Simulate a Project opened at an ancestor directory (e.g. %USERPROFILE%) containing pact-wt/p/w<8hex>
    const managedRoot = join(workspaceDir, 'pact-wt', 'p')
    const ownWtDir = join(managedRoot, 'waaaa1111')
    const otherWtDir = join(managedRoot, 'wbbbb2222')
    await fs.mkdir(ownWtDir, { recursive: true })
    await fs.mkdir(otherWtDir, { recursive: true })

    await fs.writeFile(join(workspaceDir, 'normal.txt'), 'home readme\n')
    await fs.writeFile(join(ownWtDir, 'own.ts'), 'export const own = 1\n')
    await fs.writeFile(join(otherWtDir, 'other-secret.ts'), 'export const secret = 2\n')
    await fs.writeFile(join(otherWtDir, 'other-secret.png'), ONE_PIXEL_PNG)
    await fs.writeFile(join(ownWtDir, 'own.png'), ONE_PIXEL_PNG)

    const canonicalManagedRoot = await fs.realpath(managedRoot)
    const canonicalOwnWtDir = await fs.realpath(ownWtDir)
    const resolveRoot = () => ({
      projectId,
      projectRoot: workspaceDir,
      effectiveCwd: workspaceDir,
      worktreeId: null,
      worktreeBranch: null,
      isIsolatedWorktree: false,
    })
    const opts = {
      listProjectWorktreePaths: () => [canonicalOwnWtDir],
      listProjectWorktrees: () => [
        { id: 'wt-own', canonicalPath: canonicalOwnWtDir, branchName: 'feat/own' },
      ],
      internalBlockedRoots: [internalPactDir, canonicalManagedRoot],
      isManagedWorktreePath: (candidate: string) =>
        resolve(candidate) === canonicalManagedRoot ||
        resolve(candidate).startsWith(`${canonicalManagedRoot}/`) ||
        resolve(candidate).startsWith(`${canonicalManagedRoot}\\`),
    }
    const ancestorFileReader = new ProjectFileReader(
      database.sessionRepository,
      database.projectCatalogRepository,
      runDirectoryWorker,
      resolveRoot,
      opts,
    )
    const ancestorImageReader = new ProjectImageReader(
      database.sessionRepository,
      database.projectCatalogRepository,
      runDirectoryWorker,
      resolveRoot,
      opts,
    )
    try {
      // Normal ancestor file -> allowed
      const normal = await ancestorFileReader.read({ sessionId, path: 'normal.txt' })
      expect(normal.ok).toBe(true)

      // Another project's managed worktree reached via relative path -> DENIED (both file & image)
      const blockedFile = await ancestorFileReader.read({
        sessionId,
        path: 'pact-wt/p/wbbbb2222/other-secret.ts',
      })
      expect(blockedFile).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

      const blockedImg = await ancestorImageReader.read({
        sessionId,
        path: 'pact-wt/p/wbbbb2222/other-secret.png',
      })
      expect(blockedImg).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

      // Same-project registered worktree -> allowed (both file & image)
      const ownFile = await ancestorFileReader.read({
        sessionId,
        path: 'pact-wt/p/waaaa1111/own.ts',
      })
      expect(ownFile.ok).toBe(true)

      const ownImg = await ancestorImageReader.read({
        sessionId,
        path: 'pact-wt/p/waaaa1111/own.png',
      })
      expect(ownImg.ok).toBe(true)

      // Ancestor Project with BOTH isManagedWorktreePath AND internalBlockedRoots wired MUST still deny
      // Pact internal storage (workspace-versions, backups, pact.sqlite) locally & remotely (text + image)
      const internalStorageDir = join(workspaceDir, 'AppData', 'Roaming', 'Pact')
      const internalImagesDir = join(internalStorageDir, 'workspace-versions', 'images')
      const internalBackupsDir = join(internalStorageDir, 'backups')
      await fs.mkdir(internalImagesDir, { recursive: true })
      await fs.mkdir(internalBackupsDir, { recursive: true })
      await fs.writeFile(join(internalStorageDir, 'pact.sqlite'), 'sqlite-bytes')
      await fs.writeFile(join(internalBackupsDir, 'backup.json'), '{"secret":true}')
      await fs.writeFile(join(internalImagesDir, 'conv.png'), ONE_PIXEL_PNG)
      const symlinkToInternal = join(workspaceDir, 'sneaky-link.json')
      await fs.symlink(join(internalBackupsDir, 'backup.json'), symlinkToInternal)

      const fullOpts = {
        ...opts,
        internalBlockedRoots: [
          internalPactDir,
          join(internalStorageDir, 'workspace-versions'),
          internalBackupsDir,
          canonicalManagedRoot,
        ],
      }
      const fullFileReader = new ProjectFileReader(
        database.sessionRepository,
        database.projectCatalogRepository,
        runDirectoryWorker,
        resolveRoot,
        fullOpts,
      )
      const fullImageReader = new ProjectImageReader(
        database.sessionRepository,
        database.projectCatalogRepository,
        runDirectoryWorker,
        resolveRoot,
        fullOpts,
      )
      try {
        expect(
          await fullFileReader.read({
            sessionId,
            path: 'AppData/Roaming/Pact/pact.sqlite',
          }),
        ).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
        expect(
          await fullFileReader.read({
            sessionId,
            path: 'AppData/Roaming/Pact/backups/backup.json',
            workspaceOnly: true,
          }),
        ).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
        expect(
          await fullFileReader.read({
            sessionId,
            path: symlinkToInternal,
            workspaceOnly: false,
          }),
        ).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
        expect(
          await fullImageReader.read(
            { sessionId, path: 'AppData/Roaming/Pact/workspace-versions/images/conv.png' },
            { remoteRestricted: true },
          ),
        ).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
      } finally {
        await fullFileReader.dispose()
        await fullImageReader.dispose()
      }
    } finally {
      await ancestorFileReader.dispose()
      await ancestorImageReader.dispose()
    }
  })
})
