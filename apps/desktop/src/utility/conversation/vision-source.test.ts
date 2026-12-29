import { eq } from 'drizzle-orm'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Worker } from 'node:worker_threads'
import sharp from 'sharp'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'

import { serializeAgentPromptEnvelope } from '@pact/agent-runtime'
import {
  COLLABORATION_PAGE_BYTES,
  PACT_MCP_SERVER_NAMES,
  defaultBuiltInAdvisorRole,
  collaborationSourceWireResultSchema,
  diagnosticEventSchema,
  type CodexCollaborationSourceWireRead,
} from '@pact/contracts'
import { VISION_IMAGE_BYTES, VISION_RESPONSE_BYTES, visionRegion } from '@pact/contracts/images'
import { PactDatabase } from '@pact/persistence'
import {
  agentRuns,
  conversationMessages,
  conversationImageAssets,
  conversationMessageImages,
  collaborationTasks,
  workflowTurns,
} from '@pact/persistence/schema'

import * as log from '../../diagnostics/utility-log'
import { AgentExecutionError } from './agent-execution-error'
import { AgyRunMcpServer } from './agy/peer-mcp-server'
import { createClaudeTurnMcpServer } from './claude/turn-mcp-server'
import { planRunInput } from './collaboration-fixture.test-support'
import { ConversationImages } from './conversation-images'
import { CrossAgentContextBroker } from './cross-agent-context-broker'
import {
  FrozenSourceReader,
  readFrozenSourceTool,
  sourceFailureFacts,
} from './frozen-source-reader'
import {
  nativeImagePreparationBytes,
  claudePromptContent,
  agyPromptInput,
} from './native-image-content'
import { NativePermissionWait } from './native-permission-wait'
import { nativeWorkerFixture } from './native-workers-fixture.test-support'
import { NativeWorkingMemory } from './native-working-memory'
import { PactPeerToolServer } from './pact-peer-tool-server'
import { resolveSourceToolResult, SourceResponseDrains } from './source-tool-result'

let workers: Awaited<ReturnType<typeof nativeWorkerFixture>>
beforeAll(async () => {
  workers = await nativeWorkerFixture(['image-codec-worker'])
}, 20000)
afterAll(async () => workers?.dispose())
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const dispose of cleanup.splice(0).toReversed()) {
    // oxlint-disable-next-line no-await-in-loop -- Release grants before their backing store.
    await dispose()
  }
})
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')

async function fixture(bytes: Buffer, count = 1) {
  const root = await mkdtemp(join(tmpdir(), 'pact-vision-'))
  const db = await PactDatabase.open({
    filePath: ':memory:',
    migrationsFolder: resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle'),
  })
  const repo = db.conversationRepository
  const images = new ConversationImages(repo, root, undefined, workers.paths['image-codec-worker'])
  cleanup.push(async () => {
    await images.dispose()
    db.close()
    await rm(root, { recursive: true, force: true })
  })
  await images.initialize()
  const createdAt = new Date().toISOString(),
    sessionId = randomUUID(),
    projectId = randomUUID()
  db.projectCatalogRepository.add({
    id: projectId,
    directoryPath: root,
    name: 'Vision',
    kind: 'directory',
    createdAt,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Vision', createdAt },
    {
      lead: { agentId: 'codex', model: null, effort: null },
      roles: [defaultBuiltInAdvisorRole('claude')],
    },
  )
  const run = repo.beginRun({
    sessionId,
    clientMessageId: randomUUID(),
    agentId: 'codex',
    content: 'Read the screenshot',
    commentIds: [],
    expectedCommentsRevision: 0,
    settingsRevision: 1,
    model: null,
    effort: null,
  }).run
  repo.applyEvent(sessionId, run.id, { agentId: 'codex', type: 'turn.started', turnId: run.id })
  const messageId = run.userMessageId
  const meta = await sharp(bytes).metadata()
  const mediaType = meta.format === 'jpeg' ? ('image/jpeg' as const) : ('image/png' as const)
  const storageObjectId = randomUUID()
  const path = join(root, 'images', storageObjectId + (mediaType === 'image/png' ? '.png' : '.jpg'))
  await writeFile(path, bytes)
  const ids = Array.from({ length: count }, () => randomUUID())
  const digest = sha(bytes)
  for (const [ordinal, id] of ids.entries()) {
    db.drizzle
      .insert(conversationImageAssets)
      .values({
        id,
        storageObjectId,
        ownerKey: sessionId,
        ownerSessionId: sessionId,
        name: '截图'.repeat(100) + '.png',
        committed: true,
        ready: true,
        bytes: bytes.length,
        mediaType,
        width: meta.autoOrient.width,
        height: meta.autoOrient.height,
        sha256: digest,
        createdAt,
        updatedAt: createdAt,
      })
      .run()
    db.drizzle.insert(conversationMessageImages).values({ messageId, ordinal, imageId: id }).run()
  }
  const identity = { runId: run.id, grant: randomUUID() }
  const reader = new FrozenSourceReader(
    identity,
    sessionId,
    repo,
    () => true,
    () => undefined,
    { images, history: { throughSequence: 0 }, allowSessionSearch: true, agentId: 'codex' },
  )
  cleanup.push(async () => reader.retire())
  const target = {
    source: 'session_history' as const,
    part: 'image' as const,
    messageId,
    imageId: ids[0]!,
  }
  const args = { ...identity, ...target, offset: 0 }
  const read = (input: unknown = args, started = Date.now(), signal?: AbortSignal) =>
    resolveSourceToolResult(readFrozenSourceTool(identity, input, reader), {
      started,
      signal,
      agentId: 'codex',
      current: () => true,
      facts: sourceFailureFacts(input),
    })
  return {
    db,
    sessionId,
    run,
    repo,
    images,
    identity,
    reader,
    read,
    args,
    path,
    ids,
    target,
    storageObjectId,
    projectId,
    createdAt,
  }
}
const png = () =>
  sharp({
    create: {
      width: 60,
      height: 80,
      channels: 4,
      background: { r: 240, g: 90, b: 10, alpha: 0.4 },
    },
  })
    .png()
    .toBuffer()

function decoded(reply: {
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>
}) {
  expect(reply).not.toHaveProperty('structuredContent')
  expect(reply.content.map((block) => block.type)).toEqual(['text', 'image'])
  const page = collaborationSourceWireResultSchema.parse(JSON.parse(reply.content[0]!.text!))
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(COLLABORATION_PAGE_BYTES)
  const data = Buffer.from(reply.content[1]!.data!, 'base64')
  expect(reply.content[1]!.mimeType).toBe('image/webp')
  expect(data.length).toBeLessThanOrEqual(VISION_IMAGE_BYTES)
  const info: {
    detailCount: number
    view: string
    region: { x: number; y: number; width: number; height: number }
    read: CodexCollaborationSourceWireRead
  } = JSON.parse(page.text)
  expect(info).toMatchObject({
    state: 'ready',
    bytes: data.length,
    sha256: sha(data),
    mimeType: 'image/webp',
  })
  return { data, info, page }
}

it('omits only folded history images and keeps direct user images with catalog navigation', async () => {
  const f = await fixture(await png(), 2)
  const { repo, sessionId, run } = f
  repo.applyEvent(sessionId, run.id, {
    type: 'turn.completed',
    turnId: run.id,
    agentId: 'codex',
    outcome: 'completed',
  })
  for (let n = 0; n < 7; n++) {
    const turn = repo.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Follow-up ' + n,
      agentId: 'codex',
      settingsRevision: 1,
      expectedCommentsRevision: repo.read(sessionId).commentsRevision,
      model: null,
      effort: null,
      commentIds: [],
    }).run
    repo.applyEvent(sessionId, turn.id, { type: 'turn.started', turnId: turn.id, agentId: 'codex' })
    repo.applyEvent(sessionId, turn.id, {
      type: 'turn.completed',
      turnId: turn.id,
      agentId: 'codex',
      outcome: 'completed',
    })
  }
  const broker = new CrossAgentContextBroker({ conversations: repo, images: f.images })
  const handoff = await broker.collectHandoff({
    sessionId,
    targetAgentId: 'claude',
    targetRoleId: 'builtin:advisor',
    targetRolePersistence: 'ephemeral_cold',
    omitFoldedImages: true,
    signal: new AbortController().signal,
  })
  expect(handoff.foldedImageGroups).toEqual([])
  expect(handoff.foldedImageOmittedCount).toBe(2)
  const env = broker.buildPromptEnvelope({
    sessionId,
    message: { id: randomUUID(), content: 'inspect' },
    comments: [],
    pendingImages: repo.imagesForMessage(run.userMessageId, sessionId),
    handoff,
  })
  expect(env.message.images).toHaveLength(2)
  expect(env.handoffImages).toBeUndefined()
  expect(serializeAgentPromptEnvelope(env)).toContain('2 earlier images were omitted')
})

it('pages 128 linked images without expanding the history catalog or leaking paths', async () => {
  const f = await fixture(await png(), 128)
  const request = f.reader.navigation(
    { source: 'session_history', part: 'catalog' },
    'sourceReference',
  )
  const catalog = f.reader.read(request).page
  expect(catalog.text).toContain('"imageCount":128')
  expect(catalog.text).not.toContain('截图')
  let next: unknown = catalog.items![0]!.imagesRead
  let first: unknown
  const ids: string[] = []
  while (next) {
    const page = f.reader.read(next).page
    expect(
      Buffer.byteLength(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: { content: [{ type: 'text', text: JSON.stringify(page) }] },
        }),
      ),
    ).toBeLessThanOrEqual(COLLABORATION_PAGE_BYTES)
    const index: { items: Array<{ imageId: string; ordinal: number; imageRead: unknown }> } =
      JSON.parse(page.text)
    expect(index.items.length).toBeLessThanOrEqual(24)
    for (const item of index.items) {
      expect(item.ordinal).toBe(ids.length)
      ids.push(item.imageId)
      first ??= item.imageRead
    }
    next = page.nextRead
  }
  expect(ids).toEqual(f.ids)
  const reply = await f.read(first)
  expect(JSON.stringify(reply)).not.toContain(f.storageObjectId)
  const { data } = decoded(reply)
  const raw = await sharp(data).raw().toBuffer({ resolveWithObject: true })
  expect(raw.info).toMatchObject({ width: 60, height: 80, channels: 4 })
  expect(raw.data[3]).toBe(102)
})

it.each([true, false])(
  'keeps 10% overlap and direct detail addressing for tall=%s',
  async (tall) => {
    const width = tall ? 1200 : 18000,
      height = tall ? 18000 : 1200
    const raw = Buffer.alloc(width * height * 3)
    for (let i = 0; i < raw.length; i += 3)
      raw[i] = Math.floor((tall ? Math.floor(i / 3 / width) : (i / 3) % width) / 80)
    const f = await fixture(
      await sharp(raw, { raw: { width, height, channels: 3 } })
        .png()
        .toBuffer(),
    )
    const overview = decoded(await f.read(f.reader.navigation(f.target, 'sourceReference')))
    expect(overview.info).toMatchObject({
      view: 'overview',
      originalWidth: width,
      originalHeight: height,
      detailCount: 10,
    })
    expect(overview.page.nextOffset).toBe(1)
    expect(overview.info.read).toHaveProperty('sourceReference')
    for (const offset of [10, 1, 5]) {
      // oxlint-disable-next-line no-await-in-loop -- Deliberately jump between nonadjacent detail windows.
      const { info, data, page } = decoded(await f.read({ ...overview.info.read, offset }))
      const { region } = visionRegion(width, height, offset)
      expect(info.region).toEqual(region)
      expect(info.view).toBe('detail')
      expect(page.nextOffset).toBe(offset === 10 ? null : offset + 1)
      // oxlint-disable-next-line no-await-in-loop -- Decode the selected window, not just its metadata.
      const pixel = await sharp(data)
        .extract({ left: 0, top: 0, width: 1, height: 1 })
        .raw()
        .toBuffer()
      expect(Math.abs(pixel[0]! - Math.floor(((offset - 1) * 1843) / 80))).toBeLessThanOrEqual(4)
    }
    expect(() => f.read({ ...f.args, offset: 11 })).toThrow(/invalid_offset/u)
  },
  20000,
)

it('reads a near-limit 64 MiB RGBA source without retaining the raw bytes in the response', async () => {
  const bytes = await sharp({
    create: {
      width: 4096,
      height: 4080,
      channels: 4,
      background: { r: 10, g: 100, b: 120, alpha: 0.6 },
    },
  })
    .png({ compressionLevel: 0 })
    .toBuffer()
  expect(bytes.length).toBeGreaterThan(63 * 1024 * 1024)
  expect(bytes.length).toBeLessThanOrEqual(64 * 1024 * 1024)
  const f = await fixture(bytes)
  const { data } = decoded(await f.read())
  expect(await sharp(data).metadata()).toMatchObject({ width: 1600, hasAlpha: true })
}, 20000)

it('keeps the original byte ceiling and rejects unmatched asset metadata', async () => {
  const f = await fixture(await png())
  f.db.drizzle
    .update(conversationImageAssets)
    .set({ bytes: 64 * 1024 * 1024 + 1 })
    .run()
  await expect(f.read()).rejects.toThrow(/too_large/u)
  f.db.drizzle
    .update(conversationImageAssets)
    .set({ bytes: (await png()).length, width: 1 })
    .run()
  await expect(f.read()).rejects.toThrow(/file_changed/u)
})

it('converts 16-bit samples and selects details in auto-oriented coordinates', async () => {
  const rgb16 = await sharp(await png())
    .toColourspace('rgb16')
    .png()
    .toBuffer()
  expect((await sharp(rgb16).metadata()).depth).toBe('ushort')
  const f = await fixture(rgb16)
  expect((await sharp(decoded(await f.read()).data).metadata()).depth).toBe('uchar')
  const rotated = await fixture(
    await sharp({ create: { width: 4096, height: 256, channels: 3, background: 'blue' } })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer(),
  )
  const detail = decoded(await rotated.read({ ...rotated.args, offset: 2 }))
  expect(detail.info.region).toEqual({ x: 0, y: 1843, width: 256, height: 2048 })
  expect(await sharp(detail.data).metadata()).toMatchObject({ width: 256, height: 2048 })
})

it('honors EXIF orientation and strips private metadata', async () => {
  const f = await fixture(
    await sharp(await png())
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer(),
  )
  const { data, info } = decoded(await f.read())
  expect(info).toMatchObject({ originalWidth: 80, originalHeight: 60 })
  const meta = await sharp(data).metadata()
  expect(meta).toMatchObject({ width: 80, height: 60 })
  expect(meta.exif).toBeUndefined()
  expect(meta.orientation).toBeUndefined()
})

it('accounts for Agy queued UTF-16 bytes below the raw 12 MiB threshold', async () => {
  const bytes = await sharp({
    create: { width: 2048, height: 2043, channels: 3, background: 'blue' },
  })
    .png({ compressionLevel: 0 })
    .toBuffer()
  expect(bytes.length).toBeLessThan(12 * 1024 * 1024)
  expect(bytes.length).toBeGreaterThan(11.9 * 1024 * 1024)
  const f = await fixture(bytes)
  const broker = new CrossAgentContextBroker({ conversations: f.repo, images: f.images })
  const prompt = broker.buildPromptEnvelope({
    sessionId: f.sessionId,
    message: { id: f.args.messageId, content: 'inspect' },
    comments: [],
  })
  broker.assertPromptFitsBudget(prompt, 'agy')
  expect((await agyPromptInput(prompt))[2]).toMatchObject({ type: 'image', mimeType: 'image/webp' })
})

it('prepares high entropy >15 MiB direct Claude and Agy input without replacing the original', async () => {
  const bytes = await sharp(randomBytes(2400 * 2400 * 3), {
    raw: { width: 2400, height: 2400, channels: 3 },
  })
    .png({ compressionLevel: 0 })
    .toBuffer()
  expect(bytes.length).toBeGreaterThan(15 * 1024 * 1024)
  const f = await fixture(bytes)
  const broker = new CrossAgentContextBroker({ conversations: f.repo, images: f.images })
  const envelope = broker.buildPromptEnvelope({
    sessionId: f.sessionId,
    message: { id: f.args.messageId, content: 'inspect' },
    comments: [],
  })
  expect(nativeImagePreparationBytes(envelope.message.images!)).toBeLessThan(6 * 1024 * 1024)
  broker.assertPromptFitsBudget(envelope, 'claude')
  broker.assertPromptFitsBudget(envelope, 'agy')
  const claude = await claudePromptContent(envelope)
  const agy = await agyPromptInput(envelope)
  if (typeof claude === 'string' || claude[2]?.type !== 'image' || agy[2]?.type !== 'image')
    throw Error('Missing visual delivery')
  expect(claude[2].source.media_type).toBe('image/webp')
  expect(agy[2].data).toBe(claude[2].source.data)
  const delivered = Buffer.from(agy[2].data, 'base64')
  expect(delivered.length).toBeLessThanOrEqual(VISION_IMAGE_BYTES)
  expect((await sharp(delivered).metadata()).width).toBeGreaterThan(0)
  expect(await readFile(f.path).then(sha)).toBe(sha(bytes))
  expect(envelope.message.images![0]!.bytes).toBe(bytes.length)
}, 20000)

it('admits multiple originals that exceed the working budget only in aggregate', async () => {
  const bytes = await sharp({
    create: { width: 1600, height: 1600, channels: 3, background: 'blue' },
  })
    .png({ compressionLevel: 0 })
    .toBuffer()
  expect(bytes.length).toBeLessThan(12 * 1024 * 1024)
  expect(bytes.length * 2).toBeGreaterThan(15_000_000)
  const f = await fixture(bytes, 2)
  const broker = new CrossAgentContextBroker({ conversations: f.repo, images: f.images })
  const prompt = broker.buildPromptEnvelope({
    sessionId: f.sessionId,
    message: { id: f.args.messageId, content: 'inspect' },
    comments: [],
  })
  broker.assertPromptFitsBudget(prompt, 'agy')
  const blocks = await agyPromptInput(prompt)
  expect(blocks.filter((b) => b.type === 'image' && b.mimeType === 'image/webp')).toHaveLength(2)
})

it('rechecks linkage, ask-only scope, storage integrity and revocation on warm reads', async () => {
  const original = await png()
  const f = await fixture(original, 2)
  const { db, run, args, sessionId, createdAt } = f
  const diagnostics = vi.spyOn(log, 'recordDiagnostic')
  decoded(await f.read())
  decoded(await f.read())
  const events = diagnostics.mock.calls
    .map(([event]) => event)
    .filter((event) => event.sourceRead?.part === 'image')
  expect(events.map((e) => e.sourceRead?.cache)).toEqual(['miss', 'hit'])
  for (const event of events) {
    expect(diagnosticEventSchema.safeParse(event).success).toBe(true)
    expect(JSON.stringify(event)).not.toMatch(/截图|base64|pact-vision-/u)
    expect(JSON.stringify(event)).not.toContain(f.identity.grant)
  }
  expect(() => f.read({ ...args, messageId: randomUUID() })).toThrow(/unauthorized/u)
  const other = new FrozenSourceReader(
    f.identity,
    randomUUID(),
    f.repo,
    () => true,
    () => undefined,
    { images: f.images, history: { throughSequence: 0 } },
  )
  expect(() => other.read(args)).toThrow(/unauthorized/u)
  other.retire()
  for (const history of [
    { throughSequence: 0, afterSequence: 0 },
    { throughSequence: 0, workflowScope: { taskId: randomUUID(), inputSequence: 1 } },
  ]) {
    const restricted = new FrozenSourceReader(
      f.identity,
      sessionId,
      f.repo,
      () => true,
      () => undefined,
      { images: f.images, history },
    )
    expect(() => restricted.read(args)).toThrow(/unauthorized/u)
    expect(() => restricted.read({ ...args, part: 'images', imageId: undefined })).toThrow(
      /unauthorized/u,
    )
    restricted.retire()
  }
  const taskId = randomUUID()
  db.drizzle
    .insert(collaborationTasks)
    .values({ id: taskId, sessionId, stateJson: '{}', active: false, updatedAt: createdAt })
    .run()
  db.drizzle
    .insert(workflowTurns)
    .values({
      runId: run.id,
      taskId,
      stage: 'reply',
      actor: 'codex',
      inputSequence: 1,
      authorizationJson: JSON.stringify({ replyIntentBasis: { kind: 'ask_only' } }),
      stateJson: '{}',
      createdAt,
    })
    .run()
  expect(() => f.read()).toThrow(/unauthorized/u)
  db.drizzle.delete(workflowTurns).where(eq(workflowTurns.runId, run.id)).run()
  db.drizzle
    .update(conversationImageAssets)
    .set({ committed: false })
    .where(eq(conversationImageAssets.id, args.imageId))
    .run()
  expect(() => f.read()).toThrow(/unauthorized/u)
  db.drizzle
    .update(conversationImageAssets)
    .set({ committed: true })
    .where(eq(conversationImageAssets.id, args.imageId))
    .run()
  db.drizzle
    .delete(conversationMessageImages)
    .where(eq(conversationMessageImages.imageId, args.imageId))
    .run()
  expect(() => f.read()).toThrow(/unauthorized/u)
  // A different logical asset still owns the shared storage object.
  const second = { ...args, imageId: f.ids[1]! }
  decoded(await f.read(second))
  const beforeOverwrite = await stat(f.path)
  await writeFile(f.path, Buffer.alloc(original.length))
  await utimes(f.path, beforeOverwrite.atime, beforeOverwrite.mtime)
  await expect(f.read(second)).rejects.toThrow(/file_changed/u)
  await rm(f.path)
  await expect(f.read(second)).rejects.toThrow(/file_changed/u)
  f.reader.retire()
  expect(() => f.read(second)).toThrow(/retired/u)
})

it('checks the Fork message link independently even when both sessions use the same asset', async () => {
  const f = await fixture(await png())
  const { db, createdAt, projectId } = f
  const sessionId = randomUUID(),
    messageId = randomUUID()
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Fork', createdAt },
    {
      lead: { agentId: 'codex', model: null, effort: null },
      roles: [defaultBuiltInAdvisorRole('claude')],
    },
  )
  const forkRunId = randomUUID()
  db.drizzle
    .insert(conversationMessages)
    .values({
      id: messageId,
      sessionId,
      runId: forkRunId,
      role: 'user',
      state: 'complete',
      content: 'Fork',
      sequence: 0,
      createdAt,
      updatedAt: createdAt,
    })
    .run()
  db.drizzle
    .insert(agentRuns)
    .values({
      id: forkRunId,
      sessionId,
      userMessageId: messageId,
      agentId: 'codex',
      roleId: 'lead',
      roleSlug: 'lead',
      roleDisplayName: 'Lead',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      contextMode: 'incremental_handoff',
      turnWriteAccess: 'write',
      status: 'completed',
      attemptCount: 1,
      nativeSessionId: 'fork-native-1',
      nativeTurnId: 'fork-turn-1',
      bindingGeneration: 1,
      settingsRevision: 1,
      permissionMode: 'ask',
      handoffSourceIds: '[]',
      handoffMessageCount: 0,
      createdAt,
      updatedAt: createdAt,
    })
    .run()
  db.drizzle
    .insert(conversationMessageImages)
    .values({ messageId, imageId: f.args.imageId, ordinal: 0 })
    .run()
  const owner = { runId: randomUUID(), grant: randomUUID() }
  const reader = new FrozenSourceReader(
    owner,
    sessionId,
    f.repo,
    () => true,
    () => undefined,
    { images: f.images, history: { throughSequence: 0 } },
  )
  cleanup.push(async () => reader.retire())
  const args = { ...f.args, ...owner, messageId }
  const read = () =>
    resolveSourceToolResult(readFrozenSourceTool(owner, args, reader), {
      started: Date.now(),
      agentId: 'codex',
      current: () => true,
    })
  expect(() => f.read({ ...f.args, messageId })).toThrow(/unauthorized/u)
  expect(() => reader.read({ ...args, messageId: f.args.messageId })).toThrow(/unauthorized/u)
  decoded(await read())
  db.drizzle
    .delete(conversationMessageImages)
    .where(eq(conversationMessageImages.messageId, messageId))
    .run()
  expect(read).toThrow(/unauthorized/u)
  decoded(await f.read())
})

it('counts joiners across distinct image jobs against one four-call limit', async () => {
  const f = await fixture(await png(), 2)
  const calls = [
    f.read(),
    f.read(),
    f.read({ ...f.args, imageId: f.ids[1] }),
    f.read({ ...f.args, imageId: f.ids[1] }),
  ]
  await expect(f.read()).rejects.toThrow(/busy/u)
  await Promise.all(calls)
  decoded(await f.read())
})

it('coalesces requests, returns preparing without dropping the job, and caps successful deliveries', async () => {
  const f = await fixture(await png(), 5)
  const terminated = vi.spyOn(Worker.prototype, 'terminate')
  const early = await f.read(f.args, Date.now() - 8100)
  if (early.content[0]?.type !== 'text') throw Error('Expected preparation status')
  const preparing = JSON.parse(early.content[0].text)
  expect(JSON.parse(preparing.text)).toMatchObject({
    state: 'preparing',
    retryAfterMs: 1000,
    read: { offset: 0 },
  })
  const [one, two] = await Promise.all([f.read(), f.read()])
  expect(decoded(one).data.equals(decoded(two).data)).toBe(true)
  expect(terminated).toHaveBeenCalledOnce()
  for (let index = 0; index < 10; index++) {
    // oxlint-disable-next-line no-await-in-loop -- Consume the Run delivery allowance in order.
    await f.read()
  }
  expect(terminated).toHaveBeenCalledOnce()
  await expect(f.read()).rejects.toThrow(/cap_exceeded/u)
})

it('queues native Vision FIFO behind both terminating codecs and removes expired or stopped callers', async () => {
  const bytes = await sharp({
    create: { width: 2100, height: 2100, channels: 3, background: 'blue' },
  })
    .png({ compressionLevel: 0 })
    .toBuffer()
  expect(bytes.length).toBeGreaterThan(12 * 1024 * 1024)
  const f = await fixture(bytes)
  const broker = new CrossAgentContextBroker({ conversations: f.repo, images: f.images })
  const prompt = broker.buildPromptEnvelope({
    sessionId: f.sessionId,
    message: { id: f.args.messageId, content: 'inspect' },
    comments: [],
  })
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const
  // oxlint-disable-next-line typescript/unbound-method -- Invoke the real Worker with its original receiver after the gate.
  const terminate = Worker.prototype.terminate
  const terminations = vi.spyOn(Worker.prototype, 'terminate')
  for (const gate of gates)
    terminations.mockImplementationOnce(async function (this: Worker) {
      await gate.promise
      return terminate.call(this)
    })
  const occupied = Promise.all([claudePromptContent(prompt), agyPromptInput(prompt)])
  try {
    await vi.waitFor(() => expect(terminations).toHaveBeenCalledTimes(2), { timeout: 5000 })
    const deadline = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementationOnce(() => deadline.signal)
    const expired = claudePromptContent(prompt)
    expect(timeout).toHaveBeenCalledWith(10000)
    deadline.abort(new DOMException('Deadline', 'TimeoutError'))
    await expect(expired).rejects.toBeInstanceOf(AgentExecutionError)
    await expect(expired).rejects.toMatchObject({ kind: 'transient_transport', retryable: true })
    const stop = new AbortController()
    const waiting = Array.from({ length: 8 }, () => agyPromptInput(prompt, stop.signal))
    const stopped = Promise.allSettled(waiting)
    await expect(claudePromptContent(prompt)).rejects.toMatchObject({
      name: 'AgentExecutionError',
      retryable: true,
    })
    stop.abort()
    for (const result of await stopped)
      expect(result).toMatchObject({ status: 'rejected', reason: stop.signal.reason })

    const order: string[] = []
    const first = claudePromptContent(prompt).then((result) => {
      order.push('claude')
      return result
    })
    const second = agyPromptInput(prompt).then((result) => {
      order.push('agy')
      return result
    })
    gates[0].resolve()
    const [claude, agy] = await Promise.all([first, second])
    expect(order).toEqual(['claude', 'agy'])
    expect(claude[2]).toMatchObject({ type: 'image', source: { media_type: 'image/webp' } })
    expect(agy[2]).toMatchObject({ type: 'image', mimeType: 'image/webp' })
    expect(terminations).toHaveBeenCalledTimes(4)
  } finally {
    for (const gate of gates) gate.resolve()
    await occupied
  }
  // Four async reads acquire the I/O slots synchronously before opening their files.
  const reads = Array.from({ length: 4 }, () =>
    f.images.read(
      { sessionId: f.sessionId, imageId: f.args.imageId, offset: 0, variant: 'original' },
      f.sessionId,
    ),
  )
  const [blocks] = await Promise.all([agyPromptInput(prompt), ...reads])
  expect(blocks[2]).toMatchObject({ type: 'image', mimeType: 'image/webp' })
}, 20000)

it('keeps the physical slot and hold until a cancelled Worker actually terminates', async () => {
  const f = await fixture(await png(), 5)
  const prepares = vi.spyOn(f.images, 'prepareVision')
  const controller = new AbortController()
  const gate = Promise.withResolvers<void>(),
    entered = Promise.withResolvers<void>()
  // oxlint-disable-next-line typescript/unbound-method -- Call the exact Worker instance below.
  const terminate = Worker.prototype.terminate
  vi.spyOn(Worker.prototype, 'terminate').mockImplementationOnce(async function (this: Worker) {
    entered.resolve()
    await gate.promise
    return terminate.call(this)
  })
  try {
    const pending = f.read(f.args, Date.now(), controller.signal)
    await entered.promise
    controller.abort()
    await expect(pending).rejects.toThrow(/cancelled/u)
    expect(f.images.heldImageIds().has(f.storageObjectId)).toBe(true)
    const newOwner = () =>
      f.images.prepareVision({
        ...prepares.mock.calls[0]![0],
        signal: undefined,
        owner: new AbortController().signal,
      })
    const other = newOwner()
    await expect(newOwner()).rejects.toThrow(/busy/u)
    expect((await other).value?.width).toBe(60)
    const waiting = f.ids.slice(1, 4).map((imageId) => f.read({ ...f.args, imageId }))
    await expect(f.read({ ...f.args, imageId: f.ids[4] })).rejects.toThrow(/busy/u)
    const retirements = Promise.allSettled(waiting)
    f.reader.retire()
    let drained = false
    const drain = f.images.cancelSessionVision(f.sessionId).then(() => {
      drained = true
      return true
    })
    await Promise.resolve()
    expect(drained).toBe(false)
    gate.resolve()
    await drain
    expect(f.images.heldImageIds().size).toBe(0)
    expect((await retirements).every((r) => r.status === 'rejected')).toBe(true)
  } finally {
    gate.resolve()
  }
  await vi.waitFor(() => expect(f.images.heldImageIds().size).toBe(0))
})

it('evicts the oldest of four encoded entries and cancels all physical work on session deletion', async () => {
  const f = await fixture(await png(), 5)
  const terminated = vi.spyOn(Worker.prototype, 'terminate')
  for (const imageId of f.ids) {
    // oxlint-disable-next-line no-await-in-loop -- Fill the single-owner cache in a known order.
    await f.read({ ...f.args, imageId })
  }
  await f.read()
  expect(terminated).toHaveBeenCalledTimes(6)
  const pending = f.read({ ...f.args, imageId: f.ids[1] })
  await Promise.resolve()
  const cancelled = f.images.cancelSessionVision(f.sessionId)
  await Promise.all([cancelled, expect(pending).rejects.toThrow(/cancelled/u)])
  await vi.waitFor(() => expect(f.images.heldImageIds().size).toBe(0))
})

it('removes a deleted Session asset and both files after its final hold, never on rollback', async () => {
  const f = await fixture(await png())
  const { repo, db, sessionId, projectId, images, run } = f
  const thumb = f.path.replace(/\.png$/u, '.thumb.webp')
  await writeFile(thumb, await png())
  repo.applyEvent(sessionId, run.id, {
    type: 'turn.completed',
    agentId: 'codex',
    turnId: run.id,
    outcome: 'completed',
  })
  repo.recordNativeEffects(run.id, 'settled')
  const release = images.hold([f.args.imageId, f.storageObjectId])
  await images.cancelSessionVision(sessionId)
  const operationId = randomUUID()
  repo.archives.prepare(
    {
      operationId,
      scope: { kind: 'session', sessionId },
      title: 'Vision',
      projectId,
      tasks: [],
      expiresAt: '2099-01-01T00:00:00.000Z',
    },
    'owner',
  )
  repo.archives.claim(operationId, 'owner', [], [], () => undefined)
  const remove = () =>
    db.sessionRepository.deletePermanently({
      sessionId,
      operationId,
      removeWorktree: false,
      heldImageIds: images.heldImageIds(),
    })
  expect(() =>
    db.drizzle.transaction(() => {
      remove()
      throw Error('rollback')
    }),
  ).toThrow('rollback')
  expect(repo.pruneDeletedImage(f.args.imageId)).toBeUndefined()
  expect(await readFile(f.path)).toBeTruthy()
  remove()
  expect(repo.imageStorageObjectReferenced(f.storageObjectId)).toBe(true)
  release()
  expect(repo.imageStorageObjectReferenced(f.storageObjectId)).toBe(false)
  await vi.waitFor(async () => {
    await expect(readFile(f.path)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(thumb)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

it('cancels a physical decode at the 10s deadline and releases the hold before retry', async () => {
  const f = await fixture(await png())
  const deadline = new AbortController()
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementationOnce(() => deadline.signal)
  const terminate = vi.spyOn(Worker.prototype, 'terminate')
  const pending = f.read()
  expect(timeout).toHaveBeenCalledWith(10_000)
  await Promise.resolve()
  expect(f.images.heldImageIds().has(f.storageObjectId)).toBe(true)
  deadline.abort()
  await expect(pending).rejects.toThrow(/timeout/u)
  expect(terminate).toHaveBeenCalledOnce()
  expect(f.images.heldImageIds().size).toBe(0)
  decoded(await f.read())
})

it('bounds a stalled response and releases its charge exactly once', () => {
  const drains = new SourceResponseDrains()
  const socket = new Socket()
  const response = new ServerResponse(new IncomingMessage(socket))
  const release = vi.fn<() => void>()
  try {
    vi.useFakeTimers()
    drains.hold(release, response)
    vi.advanceTimersByTime(10_001)
    expect(response.destroyed).toBe(true)
    expect(release).toHaveBeenCalledOnce()
    response.emit('close')
    drains.close()
    expect(release).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
    socket.destroy()
  }
})
it.each(['close', 'finish', 'dispose'])('retains HTTP image memory until %s', async (event) => {
  const f = await fixture(await png())
  const drains = new SourceResponseDrains()
  const socket = new Socket()
  const response = new ServerResponse(new IncomingMessage(socket))
  const reserve = vi.spyOn(NativeWorkingMemory.prototype, 'reserve')
  try {
    decoded(
      await resolveSourceToolResult(readFrozenSourceTool(f.identity, f.args, f.reader), {
        started: Date.now(),
        response,
        drains,
        agentId: 'codex',
        current: () => true,
      }),
    )
    const reservation = reserve.mock.results.at(-1)?.value
    expect(reservation.bytes).toBeGreaterThan(0)
    if (event === 'dispose') drains.close()
    else response.emit(event)
    expect(reservation.bytes).toBe(0)
  } finally {
    socket.destroy()
  }
})

async function httpSource(url: string, args: unknown, meta: unknown, id: string = randomUUID()) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: 'read_collaboration_source', arguments: args, _meta: meta },
    }),
  })
  const body = await response.text()
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(VISION_RESPONSE_BYTES)
  const result: {
    error?: { message: string }
    result: Awaited<ReturnType<typeof resolveSourceToolResult>> & {
      isError?: boolean
      _meta?: { pactSourceRoot: { pageSha256: string } }
    }
  } = JSON.parse(body)
  if (result.error) throw Error(result.error.message)
  return result.result
}

it('routes HTTP cancellation while four image calls are waiting', async () => {
  const f = await fixture(await png())
  const gate = Promise.withResolvers<void>()
  const signals: AbortSignal[] = []
  const prepare = f.images.prepareVision.bind(f.images)
  vi.spyOn(f.images, 'prepareVision').mockImplementation(async (input) => {
    signals.push(input.signal!)
    await gate.promise
    return prepare(input)
  })
  const server = new PactPeerToolServer()
  server.beginTurn('codex', false, undefined, false, f.identity, f.reader)
  const url = await server.start()
  const reads = Promise.allSettled(
    [0, 1, 2, 3].map((i) => httpSource(url, f.args, undefined, String(i))),
  )
  try {
    await vi.waitFor(() => expect(signals).toHaveLength(4))
    expect(
      (
        await fetch(url, {
          method: 'POST',
          body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: 7 }),
        })
      ).status,
    ).toBe(429)
    expect(
      (
        await fetch(url, {
          method: 'POST',
          body: JSON.stringify({
            jsonrpc: '2.0',
            method: 'notifications/cancelled',
            params: { requestId: '0' },
          }),
        })
      ).status,
    ).toBe(202)
    expect(signals.filter((signal) => signal.aborted)).toHaveLength(1)
    gate.resolve()
    expect((await reads).filter((result) => result.status === 'fulfilled')).toHaveLength(3)
  } finally {
    gate.resolve()
    await reads
    await server.dispose()
  }
})

it('serves the Codex native proof for the actual image and lets text through during codec work', async () => {
  const bytes = await sharp(randomBytes(2400 * 2400 * 3), {
    raw: { width: 2400, height: 2400, channels: 3 },
  })
    .png({ compressionLevel: 0 })
    .toBuffer()
  const f = await fixture(bytes, 3)
  const server = new PactPeerToolServer()
  const root = { threadId: randomUUID(), turnId: randomUUID(), executorId: randomUUID() }
  const meta = {
    threadId: root.threadId,
    'x-codex-turn-metadata': { thread_id: root.threadId, turn_id: root.turnId },
  }
  try {
    server.beginTurn('codex', false, undefined, false, f.identity, f.reader)
    let current = true
    server.bindNativeSourceRoot(f.identity, root, () => current)
    const url = await server.start()
    expect((await httpSource(url, f.args, undefined)).isError).toBe(true)
    expect((await httpSource(url, f.args, { ...meta, threadId: randomUUID() })).isError).toBe(true)
    const signed = f.reader.navigation(f.target, 'sourceReference')
    expect((await httpSource(url, signed, undefined)).isError).toBe(true)
    expect(decoded(await httpSource(url, signed, meta)).page.binding.submitted).toBe(
      'sourceReference',
    )
    const explicit = await httpSource(url, f.args, meta)
    expect(decoded(explicit).page.binding.submitted).toBe('explicitGrant')
    const answers = Promise.all(
      f.ids.map((imageId) =>
        httpSource(url, f.reader.navigation({ ...f.target, imageId }, 'nativeRoot'), meta),
      ),
    )
    await vi.waitFor(() => expect(f.images.heldImageIds().has(f.storageObjectId)).toBe(true))
    const text = await httpSource(
      url,
      f.reader.navigation({ source: 'session_history', part: 'catalog' }, 'nativeRoot'),
      meta,
    )
    expect(text.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('imagesRead'),
    })
    expect(f.images.heldImageIds().has(f.storageObjectId)).toBe(true)
    for (const reply of await answers) {
      const { page } = decoded(reply)
      expect(reply).toMatchObject({
        _meta: { pactSourceRoot: { pageSha256: sha(JSON.stringify(page)) } },
      })
      expect(JSON.stringify(reply)).not.toContain(f.path)
      expect(JSON.stringify(reply)).not.toContain(f.identity.grant)
    }
    const prepare = f.images.prepareVision.bind(f.images)
    vi.spyOn(f.images, 'prepareVision').mockImplementationOnce(async (input) => {
      const ready = await prepare(input)
      current = false
      return ready
    })
    await expect(httpSource(url, f.args, meta)).rejects.toThrow(/expired_grant/u)
  } finally {
    await server.dispose()
  }
}, 20000)

it.each(['revoke', 'tighten'])(
  'revalidates live ACP claims for a signed Agy image call on %s',
  async (change) => {
    let boundary = 0
    const f = await fixture(await png())
    const session = randomUUID(),
      executor = randomUUID(),
      trajectory = randomUUID()
    const server = new AgyRunMcpServer({
      runId: f.run.id,
      roleId: 'builtin:advisor',
      getNativeSessionId: () => session,
      getExecutorId: () => executor,
      getRootStepIdx: () => boundary,
      hasZeroTurnStepBoundary: () => true,
      bindingGeneration: 1,
      isRootCurrent: () => true,
      isSourceCurrent: () => true,
      workflow: undefined,
      authorization: undefined,
      requestSessionTitle: false,
      sourceGrant: f.identity,
      sourceReader: f.reader,
      isPlanRetentionCurrent: () => false,
    })
    try {
      const endpoint = await server.start()
      server.pinRootTrajectoryId(trajectory)
      const args = f.reader.navigation(f.target, 'sourceReference')
      const meta = {
        'antigravity.google/root_conversation_id': session,
        'antigravity.google/conversation_id': session,
        progressToken: trajectory + ':1',
      }
      server.observeAcpToolCall({
        toolCallId: 'call-1',
        rawToolName: 'mcp_' + endpoint.name + '_read_collaboration_source',
        status: 'in_progress',
        args,
        progressToken: meta.progressToken,
        trajectoryId: trajectory,
        stepIdx: 1,
      })
      const result = await httpSource(endpoint.url, args, meta)
      expect(result.isError).not.toBe(true)
      expect(decoded(result).page.binding.submitted).toBe('sourceReference')
      const second = f.reader.navigation(f.target, 'sourceReference')
      const nextMeta = { ...meta, progressToken: trajectory + ':2' }
      server.observeAcpToolCall({
        toolCallId: 'call-2',
        rawToolName: 'mcp_' + endpoint.name + '_read_collaboration_source',
        status: 'in_progress',
        args: second,
        progressToken: nextMeta.progressToken,
        trajectoryId: trajectory,
        stepIdx: 2,
      })
      const real = f.images.prepareVision.bind(f.images)
      vi.spyOn(f.images, 'prepareVision').mockImplementationOnce(async (input) => {
        const prepared = await real(input)
        if (change === 'tighten') boundary = 3
        else server.revokeAcpToolCall('call-2', nextMeta.progressToken)
        return prepared
      })
      const refused = await httpSource(endpoint.url, second, nextMeta)
      expect(refused.isError).toBe(true)
      expect(JSON.stringify(refused)).not.toContain('image/webp')
    } finally {
      await server.close()
    }
  },
)

it('delivers Claude SDK ImageContent and drops a result after grant replacement', async () => {
  const f = await fixture(await png())
  let grant = { ...f.identity, active: true }
  const owner = new AbortController()
  const input = { ...planRunInput('claude'), runId: f.run.id, sessionId: f.sessionId }
  const { instance } = createClaudeTurnMcpServer({
    serverName: PACT_MCP_SERVER_NAMES.specialistDirect,
    input,
    workflow: undefined,
    authorization: undefined,
    hasSourceReader: true,
    sourceReader: f.reader,
    sourceGrant: grant,
    getSourceGrant: () => grant,
    sessionControlSignal: owner.signal,
    nativeInputResult: false,
    nativeReview: false,
    nativeOpenPlanPublish: false,
    nativeRetention: false,
    delegateRoleAllowed: false,
    openPlanPublish: { chunks: [], byteLength: 0 },
    permissionWait: new NativePermissionWait(),
    isRetired: () => false,
    canRetainPlan: () => false,
  })
  const replies: object[] = []
  const transport: Parameters<typeof instance.connect>[0] = {
    start: async () => undefined,
    close: async () => undefined,
    send: async (message) => {
      replies.push(message)
    },
  }
  try {
    await instance.connect(transport)
    const call = async (id: number) => {
      transport.onmessage?.({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'read_collaboration_source', arguments: f.args },
      })
      await vi.waitFor(() => expect(replies.some((r) => Reflect.get(r, 'id') === id)).toBe(true))
      const value = replies.find((r) => Reflect.get(r, 'id') === id)!
      expect(Buffer.byteLength(JSON.stringify(value))).toBeLessThanOrEqual(VISION_RESPONSE_BYTES)
      const reply: {
        result: Awaited<ReturnType<typeof resolveSourceToolResult>> & { isError?: boolean }
      } = JSON.parse(JSON.stringify(value))
      return reply.result
    }
    const reserve = vi.spyOn(NativeWorkingMemory.prototype, 'reserve')
    const prep = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(prep.signal)
    const result = await call(1)
    expect(timeout).toHaveBeenCalledWith(10_000)
    timeout.mockRestore()
    prep.abort()
    const reservation = reserve.mock.results.at(-1)?.value
    expect(reservation.bytes).toBeGreaterThan(0)
    expect(decoded(result).page.binding.submitted).toBe('explicitGrant')
    vi.spyOn(f.reader, 'read').mockImplementationOnce(() => {
      throw Error('private path /secret/mock')
    })
    const failed = await call(3)
    expect(failed.isError).toBe(true)
    expect(JSON.stringify(failed)).not.toContain('/secret/mock')
    const real = f.images.prepareVision.bind(f.images)
    vi.spyOn(f.images, 'prepareVision').mockImplementationOnce(async (args) => {
      const prepared = await real(args)
      grant = { ...grant, grant: randomUUID() }
      return prepared
    })
    const refused = await call(2)
    owner.abort()
    expect(reservation.bytes).toBe(0)
    expect(refused.isError).toBe(true)
    expect(JSON.stringify(refused)).not.toContain('image/webp')
  } finally {
    await instance.close()
  }
})
