import { sql } from 'drizzle-orm'
import { createHash, randomUUID } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  collaborationSourceReadResultSchema,
  collaborationSourceWireResultSchema,
  collaborationSourceNativeReadSchema,
  collaborationSourceNativeProofSchema,
  type CollaborationSourceWireRead,
  type CollaborationSourceReadResult,
  diagnosticEventSchema,
  sourceReadCallIdentity,
  sourceReadDiagnosticSchema,
  COLLABORATION_PAGE_BYTES,
  FROZEN_SOURCE_DOCUMENT_SLICE_BYTES,
  defaultBuiltInAdvisorRole,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'
import {
  agentRuns,
  conversationMessages,
  conversationCutoffs,
  collaborationTasks,
  workflowTurns,
} from '@pact/persistence/schema'

import { assembleFrozenBatch } from '../../../../../tests/e2e/frozen-batch-evidence.js'
import * as sourceLog from '../../diagnostics/utility-log'
import { AgyRunMcpServer } from './agy/peer-mcp-server'
import { FrozenSourceReader, readFrozenSourceTool } from './frozen-source-reader'
import { PactPeerToolServer } from './pact-peer-tool-server'
import { SessionControlToolBroker } from './session-control-tools'

const databases: PactDatabase[] = []
const readers: FrozenSourceReader[] = []
afterEach(() => {
  for (const reader of readers.splice(0)) reader.retire()
  for (const db of databases.splice(0)) db.close()
})

async function sessionFixture(measurePerformance = false) {
  const db = await PactDatabase.open({
    filePath: ':memory:',
    measurePerformance,
    migrationsFolder: resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle'),
  })
  databases.push(db)
  const projectId = randomUUID(),
    sessionId = randomUUID(),
    createdAt = new Date().toISOString()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Source reader',
    directoryPath: '/source-reader-fixture',
    kind: 'directory',
    createdAt,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Source reader', createdAt },
    {
      lead: { agentId: 'codex', model: null, effort: null },
      roles: [defaultBuiltInAdvisorRole('claude')],
    },
  )
  return { db, sessionId, repo: db.conversationRepository }
}

async function fixture(
  originalBatch = false,
  userInformation?: import('@pact/contracts').UserInformationDeclaration,
) {
  const { db, sessionId, repo } = await sessionFixture()
  const content = 'Complete immutable user text αβ🤝\n'.repeat(900)
  const started = repo.beginRun({
    sessionId,
    clientMessageId: randomUUID(),
    content,
    ...(userInformation ? { userInformation } : {}),
    expectedCommentsRevision: 0,
    commentIds: [],
    agentId: 'codex',
    settingsRevision: 1,
    model: null,
    effort: null,
  })
  const batch = repo.inputBatchForRun(started.run.id)!
  const body = repo.readFrozenInputBatch(started.run.id, batch.id).body!
  let active = true
  const signal = new AbortController()
  const reader = new FrozenSourceReader(
    { runId: started.run.id, grant: randomUUID() },
    sessionId,
    repo,
    () => active,
    () => batch.id,
    { signal: signal.signal, originalBatchId: originalBatch ? batch.id : undefined },
  )
  readers.push(reader)
  return {
    db,
    repo,
    started,
    batch,
    body,
    reader,
    signal,
    content,
    sessionId,
    retireOwner: () => {
      active = false
    },
  }
}

describe('FrozenSourceReader', () => {
  it('keeps every frozen Comment across bounded transport pages with readable body navigation', async () => {
    const f = await fixture()
    f.repo.applyEvent(f.sessionId, f.started.run.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: 'first-turn',
      outcome: 'completed',
    })
    f.reader.retire()
    const commentIds: string[] = []
    for (let index = 0; index < 100; index++) {
      const commentId = randomUUID()
      commentIds.push(commentId)
      const drafts = f.repo.readPage({ scope: 'drafts', sessionId: f.sessionId })
      if (drafts.scope !== 'drafts') throw Error('Missing draft metadata')
      f.repo.saveCommentDraft({
        mode: 'create',
        sessionId: f.sessionId,
        commentId,
        expectedCommentsRevision: drafts.commentsRevision,
        body: `Comment ${index} αβ🤝`,
        anchor: {
          type: 'message',
          messageId: f.started.run.userMessageId,
          contentHash: createHash('sha256').update(f.content).digest('hex'),
          textBasis: 'markdown-visible-v2',
          startOffset: 0,
          endOffset: 8,
          quote: 'Complete',
        },
      })
    }
    const drafts = f.repo.readPage({ scope: 'drafts', sessionId: f.sessionId })
    if (drafts.scope !== 'drafts') throw Error('Missing draft metadata')
    const next = f.repo.beginRun({
      sessionId: f.sessionId,
      clientMessageId: randomUUID(),
      content: 'Read every Comment.',
      expectedCommentsRevision: drafts.commentsRevision,
      commentIds,
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    f.repo.applyEvent(f.sessionId, next.run.id, {
      agentId: 'codex',
      type: 'turn.started',
      turnId: 'second-turn',
    })
    const batch = f.repo.inputBatchForRun(next.run.id)!
    const history = new FrozenSourceReader(
      f.reader.identity,
      f.sessionId,
      f.repo,
      () => true,
      () => undefined,
      { agentId: 'codex', history: { throughSequence: 100 } },
    )
    readers.push(history)
    const target = {
      ...history.identity,
      source: 'session_history',
      messageId: next.run.userMessageId,
      offset: 0,
    }
    let commentPage = history.read({ ...target, part: 'comments' }).page
    const frozenIds: string[] = []
    for (;;) {
      for (const item of commentPage.items ?? []) {
        const comment: { commentId: string; body: string } = JSON.parse(
          history.read(item.commentRead).page.text,
        )
        expect(comment.body).toBe(`Comment ${frozenIds.length} αβ🤝`)
        frozenIds.push(comment.commentId)
      }
      if (!commentPage.nextRead) break
      commentPage = history.read(commentPage.nextRead).page
    }
    expect(frozenIds).toEqual(commentIds)
    expect(() =>
      history.read({
        ...target,
        part: 'comment',
        messageId: f.started.run.userMessageId,
        commentId: commentIds[0],
      }),
    ).toThrow(/unauthorized/u)

    const reader = new FrozenSourceReader(
      { runId: next.run.id, grant: randomUUID() },
      f.sessionId,
      f.repo,
      () => true,
      () => batch.id,
    )
    readers.push(reader)
    const captured: Record<'sourceReference' | 'legacy', CollaborationSourceReadResult[]> = {
      sourceReference: [],
      legacy: [],
    }
    for (const form of ['sourceReference', 'legacy'] as const) {
      let request = reader.navigation({ source: 'batch', batchId: batch.id }, form),
        pages = 0
      const seen: string[] = []
      for (;;) {
        const page = reader.read(request).page
        captured[form].push(page)
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(48 * 1024)
        const index: {
          members: Array<{ commentId: string; bodyRead: CollaborationSourceWireRead }>
        } = JSON.parse(page.text)
        expect(index.members.length).toBeLessThanOrEqual(24)
        for (const member of index.members) {
          seen.push(member.commentId)
          expect(reader.read(member.bodyRead).page.text).toBe(`Comment ${seen.length - 1} αβ🤝`)
        }
        pages++
        if (page.nextOffset === null) break
        if (!page.nextRead) throw Error('Missing index continuation')
        request = page.nextRead
      }
      expect(pages).toBeGreaterThan(1)
      expect(seen).toEqual(commentIds)
    }
    const nativeReader = new FrozenSourceReader(
        reader.identity,
        f.sessionId,
        f.repo,
        () => true,
        () => batch.id,
        { originalBatchId: batch.id },
      ),
      root = { threadId: randomUUID(), turnId: randomUUID() }
    readers.push(nativeReader)
    let nativeRequest: unknown = { context: 'native-root-v1', source: 'root_batch', offset: 0 }
    const nativeComments: string[] = []
    while (nativeRequest) {
      const page = nativeReader.readNativeRoot(nativeRequest, root).page,
        index = JSON.parse(page.text)
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(COLLABORATION_PAGE_BYTES)
      for (const member of index.members) {
        expect(member.bodyRead).toEqual({
          context: 'native-root-v1',
          source: 'root_document',
          part: 'comment',
          ordinal: nativeComments.length,
          offset: 0,
        })
        const comment = nativeReader.readNativeRoot(member.bodyRead, root).page
        expect(comment.text).toBe(`Comment ${nativeComments.length} αβ🤝`)
        nativeComments.push(member.commentId)
      }
      nativeRequest = page.nextRead
    }
    expect(nativeComments).toEqual(commentIds)
    // Fork materializes a new client nonce while retaining the message binding.
    f.db.drizzle.run(
      sql`UPDATE conversation_input_batches SET client_message_id=${randomUUID()} WHERE id=${batch.id}`,
    )
    f.db.drizzle.run(
      sql`UPDATE conversation_input_batch_members SET comment_revision=comment_revision+1 WHERE comment_id=${commentIds[0]}`,
    )
    expect(() => history.read({ ...target, part: 'comment', commentId: commentIds[0] })).toThrow(
      /revision_changed/u,
    )
    f.db.drizzle.run(
      sql`UPDATE conversation_input_batch_members SET comment_revision=comment_revision-1 WHERE comment_id=${commentIds[0]}`,
    )
    f.db.drizzle.run(
      sql`UPDATE conversation_input_batch_members SET anchor_json='{' WHERE comment_id=${commentIds[0]}`,
    )
    expect(() => history.read({ ...target, part: 'comment', commentId: commentIds[0] })).toThrow(
      /source_corrupt/u,
    )
    const alternating = captured.sourceReference.map(
      (_page, index) => captured[index % 2 ? 'legacy' : 'sourceReference'][index]!,
    )
    expect(
      assembleFrozenBatch(
        { id: batch.id, revision: batch.revision, memberCount: batch.memberCount },
        alternating,
      ).pages,
    ).toHaveLength(captured.sourceReference.length)
  })
  it('borrows the same reader through actual MCP HTTP and retires only its matching root', async () => {
    const f = await fixture(),
      server = new PactPeerToolServer()
    const url = await server.start()
    server.beginTurn('claude', false, undefined, false, f.reader.identity, f.reader)
    const reference = f.reader.navigation(
      { source: 'document', document: f.body },
      'sourceReference',
    )
    const call = async () => {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'read_collaboration_source', arguments: reference },
        }),
        signal: AbortSignal.timeout(2000),
      })
      const value: unknown = await response.json()
      return value
    }
    try {
      expect(await call()).toMatchObject({ result: { content: [{ type: 'text' }] } })
      server.retireSourceReader({ ...f.reader.identity, grant: randomUUID() })
      expect(await call()).toMatchObject({ result: { content: [{ type: 'text' }] } })
      server.retireSourceReader(f.reader.identity)
      expect(await call()).toMatchObject({ result: { isError: true } })
      expect(() => f.reader.read(reference)).toThrow(/retired/u)
    } finally {
      await server.dispose()
    }
  })
  it('uses the primary Repository authorization and preserves complete Unicode with both forms', async () => {
    const f = await fixture()
    const index = f.reader.read(
      f.reader.navigation({ source: 'batch', batchId: f.batch.id }, 'sourceReference'),
    )
    const parsed: { bodyRead: CollaborationSourceWireRead } = JSON.parse(index.page.text)
    expect(index.submitted).toBe('sourceReference')
    expect(Object.keys(parsed.bodyRead).toSorted()).toEqual(['offset', 'sourceReference'])
    for (const form of ['legacy', 'sourceReference'] as const) {
      let request = f.reader.navigation({ source: 'document', document: f.body }, form),
        text = '',
        pages = 0
      for (;;) {
        const result = readFrozenSourceTool(f.reader.identity, request, f.reader).page
        expect(result).toHaveProperty('binding.submitted', form)
        expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(48 * 1024)
        expect(result.offset).toBe(text.length)
        text += result.text
        pages++
        if (result.nextOffset === null) break
        if (!('nextRead' in result) || !result.nextRead) throw Error('Missing continuation')
        request = result.nextRead
      }
      expect(pages).toBeGreaterThan(1)
      expect(text).toBe(f.content)
      expect(createHash('sha256').update(text).digest('hex')).toBe(f.body.sha256)
    }
    const legacy = f.reader.read({ ...f.reader.identity, source: 'batch', offset: 0 })
    expect(legacy.submitted).toBe('legacy')
    expect(
      collaborationSourceReadResultSchema.parse({
        source: legacy.page.source,
        offset: legacy.page.offset,
        text: legacy.page.text,
        nextOffset: legacy.page.nextOffset,
      }).source,
    ).toBe('batch')
  })

  it('rejects changed fields, mixed forms, wrong roots and all retired callbacks without normalizing requests', async () => {
    const f = await fixture()
    const reference = f.reader.navigation(
      { source: 'document', document: f.body },
      'sourceReference',
    )
    for (const raw of [
      { ...reference, runId: f.reader.identity.runId },
      { ...reference, unexpected: true },
      { ...reference, offset: -1 },
      { sourceReference: reference.sourceReference },
      { ...reference, sourceReference: `${reference.sourceReference}x` },
      { ...f.reader.identity, runId: randomUUID(), document: f.body, offset: 0 },
      { ...f.reader.identity, grant: randomUUID(), document: f.body, offset: 0 },
      { ...f.reader.identity, document: { ...f.body, bytes: f.body.bytes + 1 }, offset: 0 },
      { ...f.reader.identity, document: { ...f.body, chars: f.body.chars + 1 }, offset: 0 },
      { ...f.reader.identity, document: { ...f.body, id: randomUUID() }, offset: 0 },
      { ...f.reader.identity, document: f.body, offset: 0, unexpected: true },
    ])
      expect(() => f.reader.read(raw)).toThrow(/.+/u)
    expect(() => f.reader.navigation({ source: 'batch' }, 'sourceReference')).toThrow(/.+/u)
    expect(() => f.reader.navigation({ source: 'document' }, 'sourceReference')).toThrow(/.+/u)
    const other = await fixture()
    expect(() => other.reader.read(reference)).toThrow(/.+/u)
    f.signal.abort()
    expect(() => f.reader.read(reference)).toThrow(/retired/u)
    expect(() => f.reader.read({ ...f.reader.identity, document: f.body, offset: 0 })).toThrow(
      /retired/u,
    )
    expect(
      other.reader.read(
        other.reader.navigation({ source: 'document', document: other.body }, 'sourceReference'),
      ).page.offset,
    ).toBe(0)
    f.reader.retire()
    other.retireOwner()
    expect(() =>
      other.reader.read(
        other.reader.navigation({ source: 'document', document: other.body }, 'legacy'),
      ),
    ).toThrow(/retired/u)
  })
})

function isTestObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function testObject(value: unknown): Record<string, unknown> {
  if (!isTestObject(value)) throw Error('Expected object')
  return value
}

async function nativeSourceCall(url: string, args: unknown, meta: unknown) {
  const reply = await fetch(url, {
    method: 'POST',
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'read_collaboration_source', arguments: args, _meta: meta },
    }),
  })
  return testObject(testObject(await reply.json())['result'])
}

function nativeSourceMeta(root: { threadId: string; turnId: string }) {
  return {
    threadId: root.threadId,
    sessionId: 'fork-original-session',
    'x-codex-turn-metadata': {
      thread_id: root.threadId,
      session_id: 'fork-original-session',
      turn_id: root.turnId,
    },
  }
}

it('authenticated native entry keeps complete navigation, pagination and a bound private proof', async () => {
  const f = await fixture(),
    server = new PactPeerToolServer(),
    root = { threadId: randomUUID(), turnId: randomUUID() }
  try {
    server.beginTurn('claude', false, undefined, false, f.reader.identity, f.reader)
    server.bindNativeSourceRoot(
      f.reader.identity,
      { ...root, executorId: randomUUID() },
      () => true,
    )
    const url = await server.start(),
      args = f.reader.navigation({ source: 'batch', batchId: f.batch.id }, 'nativeRoot')
    expect(() => f.reader.read(args)).toThrow(/Unrecognized key/u)
    expect(() => readFrozenSourceTool(f.reader.identity, args, f.reader)).toThrow(
      /Unrecognized key/u,
    )
    const reply = await nativeSourceCall(url, args, nativeSourceMeta(root)),
      content = reply['content']
    expect(reply['isError']).not.toBe(true)
    if (!Array.isArray(content)) throw Error('Missing native source content')
    const page = collaborationSourceWireResultSchema.parse(
        JSON.parse(String(testObject(content[0])['text'])),
      ),
      proof = collaborationSourceNativeProofSchema.parse(
        testObject(reply['_meta'])['pactSourceRoot'],
      )
    expect(proof).toMatchObject({
      root,
      callerRunId: f.reader.identity.runId,
      requestSha256: createHash('sha256')
        .update(JSON.stringify(collaborationSourceNativeReadSchema.parse(args)))
        .digest('hex'),
      pageSha256: createHash('sha256').update(JSON.stringify(page)).digest('hex'),
    })
    expect(Buffer.byteLength(JSON.stringify({ page, proof }))).toBeLessThanOrEqual(48 * 1024)
    let request: unknown = testObject(JSON.parse(page.text))['bodyRead'],
      text = '',
      pages = 0
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- Each page supplies the next authenticated cursor.
      const next = await nativeSourceCall(url, request, nativeSourceMeta(root)),
        parts = next['content']
      if (!Array.isArray(parts)) throw Error('Missing native body content')
      const value = collaborationSourceWireResultSchema.parse(
        JSON.parse(String(testObject(parts[0])['text'])),
      )
      expect(value.binding).toMatchObject({ submitted: 'nativeRoot', nativeRoot: root })
      expect(value.offset).toBe(text.length)
      text += value.text
      pages++
      if (value.nextOffset === null) break
      expect(value.nextRead).toMatchObject({ context: 'native-root-v1', offset: text.length })
      request = value.nextRead
    }
    expect(pages).toBeGreaterThan(1)
    expect(text).toBe(f.content)
    expect(createHash('sha256').update(text).digest('hex')).toBe(f.body.sha256)
    expect(() =>
      server.bindNativeSourceRoot(
        f.reader.identity,
        { ...root, executorId: randomUUID() },
        () => true,
      ),
    ).toThrow(/cannot be bound/u)
  } finally {
    await server.dispose()
  }
})

it.each([
  'missing-meta',
  'wrong-outer',
  'wrong-inner',
  'old-turn',
  'child-thread',
  'string-inner',
  'oversized-id',
  'argument-meta',
  'mixed-grant',
  'mixed-run',
  'mixed-reference',
  'before-ack',
  'cancelled',
  'disconnected',
  'disposed',
] as const)('native source refuses %s before invoking its reader', async (kind) => {
  const f = await fixture(),
    server = new PactPeerToolServer(),
    root = { threadId: randomUUID(), turnId: randomUUID() },
    read = vi.spyOn(f.reader, 'readNativeRoot'),
    meta: Record<string, unknown> = nativeSourceMeta(root),
    args: Record<string, unknown> = {
      context: 'native-root-v1',
      source: 'batch',
      batchId: f.batch.id,
      offset: 0,
    }
  let current = true
  try {
    server.beginTurn('claude', false, undefined, false, f.reader.identity, f.reader)
    if (kind !== 'before-ack')
      server.bindNativeSourceRoot(
        f.reader.identity,
        { ...root, executorId: randomUUID() },
        () => current,
      )
    const url = await server.start()
    if (kind === 'wrong-outer') meta['threadId'] = randomUUID()
    if (kind === 'wrong-inner')
      testObject(meta['x-codex-turn-metadata'])['thread_id'] = randomUUID()
    if (kind === 'old-turn') testObject(meta['x-codex-turn-metadata'])['turn_id'] = randomUUID()
    if (kind === 'child-thread') {
      meta['threadId'] = randomUUID()
      testObject(meta['x-codex-turn-metadata'])['thread_id'] = meta['threadId']
    }
    if (kind === 'string-inner')
      meta['x-codex-turn-metadata'] = JSON.stringify(meta['x-codex-turn-metadata'])
    if (kind === 'oversized-id') {
      meta['threadId'] = 'x'.repeat(1025)
      testObject(meta['x-codex-turn-metadata'])['thread_id'] = meta['threadId']
    }
    if (kind === 'argument-meta') args['_meta'] = nativeSourceMeta(root)
    if (kind === 'mixed-grant') args['grant'] = f.reader.identity.grant
    if (kind === 'mixed-run') args['runId'] = f.reader.identity.runId
    if (kind === 'mixed-reference')
      args['sourceReference'] = f.reader.navigation(
        { source: 'batch', batchId: f.batch.id },
        'sourceReference',
      ).sourceReference
    if (kind === 'cancelled' || kind === 'disconnected') current = false
    if (kind === 'disposed') server.retireSourceReader(f.reader.identity)
    const reply = await nativeSourceCall(
      url,
      args,
      kind === 'missing-meta' || kind === 'argument-meta' ? undefined : meta,
    )
    expect(reply['isError']).toBe(true)
    expect(read).not.toHaveBeenCalled()
    let lateAckRefused = false
    if (kind === 'before-ack') {
      server.retireSourceReader(f.reader.identity)
      try {
        server.bindNativeSourceRoot(
          f.reader.identity,
          { ...root, executorId: randomUUID() },
          () => true,
        )
      } catch {
        lateAckRefused = true
      }
    }
    expect(lateAckRefused).toBe(kind === 'before-ack')
  } finally {
    await server.dispose()
  }
})

it('native Root retirement cannot adopt or revoke a replacement owner', async () => {
  const old = await fixture(),
    next = await fixture(),
    server = new PactPeerToolServer(),
    root = { threadId: randomUUID(), turnId: randomUUID() }
  const oldRead = vi.spyOn(old.reader, 'readNativeRoot'),
    nextRead = vi.spyOn(next.reader, 'readNativeRoot')
  try {
    server.beginTurn('claude', false, undefined, false, old.reader.identity, old.reader)
    server.bindNativeSourceRoot(
      old.reader.identity,
      { ...root, executorId: randomUUID() },
      () => true,
    )
    const url = await server.start(),
      oldArgs = old.reader.navigation({ source: 'batch', batchId: old.batch.id }, 'nativeRoot')
    server.retireSourceReader(old.reader.identity)
    const nextRoot = { threadId: root.threadId, turnId: randomUUID() }
    server.beginTurn('claude', false, undefined, false, next.reader.identity, next.reader)
    server.bindNativeSourceRoot(
      next.reader.identity,
      { ...nextRoot, executorId: randomUUID() },
      () => true,
    )
    server.retireSourceReader(old.reader.identity)
    expect(() =>
      server.bindNativeSourceRoot(
        old.reader.identity,
        { ...root, executorId: randomUUID() },
        () => true,
      ),
    ).toThrow(/cannot be bound/u)
    expect((await nativeSourceCall(url, oldArgs, nativeSourceMeta(root)))['isError']).toBe(true)
    expect(oldRead).not.toHaveBeenCalled()
    expect(nextRead).not.toHaveBeenCalled()
    const args = next.reader.navigation({ source: 'batch', batchId: next.batch.id }, 'nativeRoot')
    expect((await nativeSourceCall(url, args, nativeSourceMeta(nextRoot)))['isError']).not.toBe(
      true,
    )
    expect(nextRead).toHaveBeenCalledOnce()
  } finally {
    await server.dispose()
  }
})

it('native authentication preserves Repository document authorization and refuses old grant forms', async () => {
  const f = await fixture(),
    server = new PactPeerToolServer(),
    root = { threadId: randomUUID(), turnId: randomUUID() },
    bodyRead = vi.spyOn(f.repo, 'readPage')
  try {
    server.beginTurn('claude', false, undefined, false, f.reader.identity, f.reader)
    server.bindNativeSourceRoot(
      f.reader.identity,
      { ...root, executorId: randomUUID() },
      () => true,
    )
    const url = await server.start(),
      meta = nativeSourceMeta(root)
    const badDoc = { ...f.body, id: randomUUID() }
    const denied = await fetch(url, {
      method: 'POST',
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'read_collaboration_source',
          arguments: { context: 'native-root-v1', source: 'document', document: badDoc, offset: 0 },
          _meta: meta,
        },
      }),
    })
    expect(testObject(await denied.json())).toHaveProperty('error')
    expect(bodyRead).not.toHaveBeenCalled()
    const read = vi.spyOn(f.reader, 'readNativeRoot'),
      legacy = f.reader.navigation({ source: 'batch', batchId: f.batch.id }, 'legacy')
    const refused = await fetch(url, {
      method: 'POST',
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'read_collaboration_source',
          arguments: { ...legacy, grant: randomUUID() },
          _meta: meta,
        },
      }),
    })
    expect(testObject(await refused.json())).toHaveProperty('error')
    expect(read).not.toHaveBeenCalled()
  } finally {
    await server.dispose()
  }
})

it.each(['replacement', 'dispose'] as const)(
  'an HTTP request admitted before %s cannot borrow its successor source reader',
  async (action) => {
    const old = await fixture(),
      next = await fixture(),
      server = new PactPeerToolServer(),
      root = { threadId: randomUUID(), turnId: randomUUID() },
      nextRoot = { threadId: randomUUID(), turnId: randomUUID() },
      oldRead = vi.spyOn(old.reader, 'readNativeRoot'),
      nextRead = vi.spyOn(next.reader, 'readNativeRoot')
    let closing: Promise<void> | undefined
    try {
      server.beginTurn('claude', false, undefined, false, old.reader.identity, old.reader)
      server.bindNativeSourceRoot(
        old.reader.identity,
        { ...root, executorId: randomUUID() },
        () => true,
      )
      const url = await server.start(),
        body = JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'read_collaboration_source',
            arguments: {
              context: 'native-root-v1',
              source: 'batch',
              batchId: next.batch.id,
              offset: 0,
            },
            _meta: nativeSourceMeta(nextRoot),
          },
        })
      const { promise: response, resolve: finish, reject: fail } = Promise.withResolvers<unknown>()
      const request = httpRequest(
        url,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
          },
        },
        (reply) => {
          const chunks: Buffer[] = []
          reply.on('data', (chunk: Buffer) => chunks.push(chunk))
          reply.once('end', () => {
            try {
              finish(JSON.parse(Buffer.concat(chunks).toString()))
            } catch (error) {
              fail(error instanceof Error ? error : Error('Invalid response'))
            }
          })
        },
      )
      request.once('error', fail)
      request.write(body.slice(0, 10))
      await vi.waitFor(() => expect(Reflect.get(server, 'activeRequests')).toBe(1))
      if (action === 'dispose') closing = server.dispose()
      else {
        server.retireSourceReader(old.reader.identity)
        server.beginTurn('claude', false, undefined, false, next.reader.identity, next.reader)
        server.bindNativeSourceRoot(
          next.reader.identity,
          { ...nextRoot, executorId: randomUUID() },
          () => true,
        )
      }
      request.end(body.slice(10))
      expect(testObject(testObject(await response)['result'])['isError']).toBe(true)
      expect(oldRead).not.toHaveBeenCalled()
      expect(nextRead).not.toHaveBeenCalled()
      await closing
    } finally {
      await server.dispose()
    }
  },
  15_000,
)

it('root_batch freezes the original selection independently from the legacy default', async () => {
  const f = await fixture(),
    root = { threadId: randomUUID(), turnId: randomUUID() },
    later = randomUUID(),
    reader = new FrozenSourceReader(
      f.reader.identity,
      f.sessionId,
      f.repo,
      () => true,
      () => later,
      { originalBatchId: f.batch.id },
    )
  readers.push(reader)
  const request = { context: 'native-root-v1', source: 'root_batch', offset: 0 }
  expect(reader.navigation({ source: 'batch', batchId: f.batch.id }, 'nativeRoot')).toEqual(request)
  expect(JSON.parse(reader.readNativeRoot(request, root).page.text).batch.id).toBe(f.batch.id)
  expect(
    reader.readNativeRoot(
      { context: 'native-root-v1', source: 'root_document', part: 'body', offset: 0 },
      root,
    ).page.document,
  ).toEqual(f.body)
  expect(() => reader.read({ ...reader.identity, source: 'batch', offset: 0 })).toThrow(
    /Batch|Run|Unrecognized|Supply only|Invalid/u,
  )
  expect(() =>
    reader.readNativeRoot({ ...request, source: 'batch', batchId: later }, root),
  ).toThrow(/Batch|Run|Unrecognized|Supply only|Invalid/u)
  expect(() => reader.read(request)).toThrow(/Batch|Run|Unrecognized|Supply only|Invalid/u)
  const read = vi.spyOn(f.repo, 'readFrozenInputBatch')
  read.mockClear()
  for (const extra of [
    { batchId: f.batch.id },
    { document: f.body },
    { runId: f.started.run.id },
    { grant: f.reader.identity.grant },
    { sourceReference: 'p1.invalid' },
  ])
    expect(() => reader.readNativeRoot({ ...request, ...extra }, root)).toThrow(
      /Batch|Run|Unrecognized|Supply only|Invalid/u,
    )
  expect(read).not.toHaveBeenCalled()
})

it('missing original capture refuses root_batch despite a valid mutable default', async () => {
  const f = await fixture(),
    root = { threadId: randomUUID(), turnId: randomUUID() }
  expect(() =>
    f.reader.readNativeRoot({ context: 'native-root-v1', source: 'root_batch', offset: 0 }, root),
  ).toThrow(/original Run input Batch/u)
  expect(() =>
    f.reader.readNativeRoot(
      { context: 'native-root-v1', source: 'root_document', part: 'body', offset: 0 },
      root,
    ),
  ).toThrow(/original Run input Batch/u)
  expect(f.reader.navigation({ source: 'batch', batchId: f.batch.id }, 'nativeRoot')).toEqual({
    context: 'native-root-v1',
    source: 'batch',
    batchId: f.batch.id,
    offset: 0,
  })
})

it.each(['valid', 'before-ack', 'wrong-root', 'mixed-correct-batch', 'retired'])(
  'root_batch uses the existing exact Native caller boundary: %s',
  async (mode) => {
    const f = await fixture(true),
      server = new PactPeerToolServer(),
      root = { threadId: randomUUID(), turnId: randomUUID() },
      read = vi.spyOn(f.reader, 'readNativeRoot'),
      args: Record<string, unknown> = { context: 'native-root-v1', source: 'root_batch', offset: 0 }
    try {
      server.beginTurn('claude', false, undefined, false, f.reader.identity, f.reader)
      if (mode !== 'before-ack')
        server.bindNativeSourceRoot(
          f.reader.identity,
          { ...root, executorId: randomUUID() },
          () => true,
        )
      if (mode === 'mixed-correct-batch') args['batchId'] = f.batch.id
      if (mode === 'retired') server.retireSourceReader(f.reader.identity)
      const url = await server.start(),
        meta = nativeSourceMeta(mode === 'wrong-root' ? { ...root, turnId: randomUUID() } : root),
        reply = await nativeSourceCall(url, args, meta)
      expect(reply['isError'] === true).toBe(mode !== 'valid')
      expect(read.mock.calls.length).toBe(mode === 'valid' ? 1 : 0)
      let checked: { batchId: string; requestSha256: string } | undefined
      if (mode === 'valid') {
        const content = reply['content']
        if (!Array.isArray(content)) throw Error('Missing page')
        const page = collaborationSourceWireResultSchema.parse(
            JSON.parse(String(testObject(content[0])['text'])),
          ),
          proof = collaborationSourceNativeProofSchema.parse(
            testObject(reply['_meta'])['pactSourceRoot'],
          )
        checked = { batchId: JSON.parse(page.text).batch.id, requestSha256: proof.requestSha256 }
      }
      expect(checked).toEqual(
        mode === 'valid'
          ? {
              batchId: f.batch.id,
              requestSha256: createHash('sha256')
                .update(JSON.stringify(collaborationSourceNativeReadSchema.parse(args)))
                .digest('hex'),
            }
          : undefined,
      )
    } finally {
      await server.dispose()
    }
  },
)

it.each([
  ['inputs', 'repository_scope', true],
  ['missing_capture', 'original_capture', true],
  ['wrong_batch', 'repository_scope', true],
  ['wrong_root', 'native_root', false],
  ['native_current', 'native_current', false],
  ['expires_before_read', 'native_current', false],
  ['reader_retired', 'reader_current', true],
  ['page_error', 'page_read', true],
  ['navigation_scope', 'repository_scope', true],
  ['cursor', 'cursor', true],
  ['page_validation', 'page_validation', true],
  ['page_budget', 'page_budget', true],
  ['no_owner', 'entry_owner', false],
  ['schema', 'request_parse', false],
] as const)(
  'native failure facts follow the actual %s boundary without exposing private data',
  async (mode, stage, entered) => {
    const f = await fixture(mode !== 'missing_capture'),
      server = new PactPeerToolServer()
    const root = { threadId: randomUUID(), turnId: randomUUID() },
      callId = randomUUID()
    const privateError = 'PRIVATE_SOURCE_ERROR_CREDENTIAL_' + randomUUID()
    const events: unknown[] = []
    const log = vi.spyOn(sourceLog, 'recordDiagnostic').mockImplementation((event) => {
      events.push(structuredClone(event))
    })
    let current = true,
      currentChecks = 0
    const args: Record<string, unknown> = {
      context: 'native-root-v1',
      source: 'root_batch',
      offset: 0,
    }
    const meta = { ...nativeSourceMeta(root), callId }
    try {
      if (mode === 'inputs') args['source'] = 'inputs'
      if (mode === 'wrong_batch') {
        args['source'] = 'batch'
        args['batchId'] = randomUUID()
      }
      if (mode === 'schema') {
        args['source'] = privateError
        args['offset'] = null
      }
      if (mode === 'wrong_root') meta.threadId = randomUUID()
      if (mode === 'reader_retired') f.retireOwner()
      if (mode === 'page_error' || mode === 'page_validation') {
        args['source'] = 'document'
        args['document'] = f.body
        const original = f.repo.readPage.bind(f.repo)
        vi.spyOn(f.repo, 'readPage').mockImplementation((input) => {
          if (mode === 'page_error') throw Error(privateError)
          const page = original(input)
          return page.scope === 'collaboration-text' ? { ...page, offset: page.offset + 1 } : page
        })
      }
      if (mode === 'navigation_scope')
        vi.spyOn(f.repo, 'sourceDocumentAuthorized').mockReturnValue(false)
      if (mode === 'cursor') {
        const original = f.repo.readFrozenInputBatch.bind(f.repo)
        vi.spyOn(f.repo, 'readFrozenInputBatch').mockImplementation((...input) => {
          const index = original(...input)
          return input[3] ? { ...index, hasMore: true, nextOrdinal: -1 } : index
        })
      }
      if (mode === 'page_budget') {
        const value = f.reader.readNativeRoot(args, root)
        const index = testObject(JSON.parse(value.page.text))
        index['budgetPadding'] = ''
        value.page.text = JSON.stringify(index)
        index['budgetPadding'] = 'x'.repeat(
          COLLABORATION_PAGE_BYTES - Buffer.byteLength(JSON.stringify(value.page)) - 1,
        )
        value.page.text = JSON.stringify(index)
        vi.spyOn(f.reader, 'readNativeRoot').mockReturnValue(value)
      }
      if (mode === 'no_owner') server.beginTurn('claude', false)
      else {
        server.beginTurn('claude', false, undefined, false, f.reader.identity, f.reader)
        server.bindNativeSourceRoot(
          f.reader.identity,
          { ...root, executorId: randomUUID() },
          () => {
            currentChecks += 1
            return mode === 'expires_before_read' ? currentChecks < 3 : current
          },
        )
      }
      if (mode === 'native_current') current = false
      const target = await server.start()
      const response = await fetch(target, {
        method: 'POST',
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'read_collaboration_source', arguments: args, _meta: meta },
        }),
      })
      const wire: unknown = await response.json()
      const error = testObject(wire)['error'],
        result = testObject(wire)['result']
      expect(error ? testObject(error)['code'] : testObject(result)['isError']).toBe(
        error ? -32603 : true,
      )
      const failures = events.flatMap((event) =>
        isTestObject(event) && event['sourceRead']
          ? [sourceReadDiagnosticSchema.parse(event['sourceRead'])]
          : [],
      )
      expect(failures).toHaveLength(1)
      const failure = failures[0]!
      expect(failure).toMatchObject({ stage, readerEntered: entered, form: 'nativeRoot' })
      expect(failure.requestSha256).toBe(
        mode === 'schema'
          ? null
          : createHash('sha256')
              .update(JSON.stringify(collaborationSourceNativeReadSchema.parse(args)))
              .digest('hex'),
      )
      expect(failure.nativeCallSha256).toBe(
        createHash('sha256')
          .update(sourceReadCallIdentity(meta.threadId, root.turnId, callId)!)
          .digest('hex'),
      )
      const encoded = JSON.stringify({ failures, wire })
      for (const value of [
        privateError,
        f.reader.identity.grant,
        root.threadId,
        root.turnId,
        callId,
      ])
        expect(encoded).not.toContain(value)
      expect(currentChecks).toBe(
        mode === 'no_owner'
          ? 0
          : mode === 'wrong_root'
            ? 1
            : mode === 'schema' || mode === 'native_current'
              ? 2
              : 3,
      )
    } finally {
      log.mockRestore()
      vi.restoreAllMocks()
      await server.dispose()
    }
  },
)

it('a failing diagnostic writer cannot change the source refusal response', async () => {
  const f = await fixture(true),
    server = new PactPeerToolServer(),
    root = { threadId: randomUUID(), turnId: randomUUID() }
  const log = vi.spyOn(sourceLog, 'recordDiagnostic').mockImplementation(() => {
    throw Error('PRIVATE_WRITER_FAILURE')
  })
  try {
    server.beginTurn('claude', false, undefined, false, f.reader.identity, f.reader)
    server.bindNativeSourceRoot(
      f.reader.identity,
      { ...root, executorId: randomUUID() },
      () => true,
    )
    const target = await server.start(),
      response = await fetch(target, {
        method: 'POST',
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'read_collaboration_source',
            arguments: { context: 'native-root-v1', source: 'inputs', offset: 0 },
            _meta: nativeSourceMeta(root),
          },
        }),
      })
    expect(await response.json()).toEqual({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32603, message: 'The peer Tool request failed.' },
    })
  } finally {
    log.mockRestore()
    await server.dispose()
  }
})

it('Native closed failures do not alter legacy and P1 exception identity', async () => {
  const f = await fixture(true),
    root = { threadId: randomUUID(), turnId: randomUUID() }
  const legacy = { ...f.reader.identity, source: 'batch', batchId: f.batch.id, offset: 0 }
  const reference = f.reader.navigation({ source: 'batch', batchId: f.batch.id }, 'sourceReference')
  const original = Error('PRIVATE_REPOSITORY_ERROR')
  const read = vi.spyOn(f.repo, 'readFrozenInputBatch').mockImplementation(() => {
    throw original
  })
  try {
    for (const args of [legacy, reference]) {
      let caught: unknown
      try {
        f.reader.read(args)
      } catch (error) {
        caught = error
      }
      expect(caught).toBe(original)
    }
    let caught: unknown
    try {
      f.reader.readNativeRoot({ context: 'native-root-v1', source: 'root_batch', offset: 0 }, root)
    } catch (error) {
      caught = error
    }
    expect(caught).not.toBe(original)
    expect(String(caught)).not.toContain(original.message)
    expect(caught).toMatchObject({ stage: 'repository_scope', readerEntered: true })
  } finally {
    read.mockRestore()
  }
})

it('current document selectors retain complete Unicode pages, canonical authorization and selector continuations', async () => {
  const f = await fixture(true),
    root = { threadId: randomUUID(), turnId: randomUUID() },
    server = new PactPeerToolServer(),
    authorized = vi.spyOn(f.repo, 'sourceDocumentAuthorized')
  try {
    server.beginTurn('codex', false, undefined, false, f.reader.identity, f.reader)
    server.bindNativeSourceRoot(
      f.reader.identity,
      { ...root, executorId: randomUUID() },
      () => true,
    )
    const url = await server.start(),
      index = f.reader.readNativeRoot(
        { context: 'native-root-v1', source: 'root_batch', offset: 0 },
        root,
      ).page
    let request: unknown = index.bodyRead,
      text = ''
    expect(request).toEqual({
      context: 'native-root-v1',
      source: 'root_document',
      part: 'body',
      offset: 0,
    })
    while (request) {
      // oxlint-disable-next-line no-await-in-loop -- Each nextRead is issued by the preceding authenticated page.
      const reply = await nativeSourceCall(url, request, nativeSourceMeta(root)),
        content = reply['content']
      if (!Array.isArray(content)) throw Error('Missing document page')
      const page = collaborationSourceWireResultSchema.parse(
          JSON.parse(String(testObject(content[0])['text'])),
        ),
        proof = collaborationSourceNativeProofSchema.parse(
          testObject(reply['_meta'])['pactSourceRoot'],
        )
      expect(page.document).toEqual(f.body)
      expect(Buffer.byteLength(page.text, 'utf8')).toBeLessThanOrEqual(
        FROZEN_SOURCE_DOCUMENT_SLICE_BYTES,
      )
      expect(Buffer.byteLength(JSON.stringify({ page, proof }))).toBeLessThanOrEqual(
        COLLABORATION_PAGE_BYTES,
      )
      expect(proof.requestSha256).toBe(
        createHash('sha256')
          .update(JSON.stringify(collaborationSourceNativeReadSchema.parse(request)))
          .digest('hex'),
      )
      expect(page.nextRead).toEqual(
        page.nextOffset === null
          ? undefined
          : {
              context: 'native-root-v1',
              source: 'root_document',
              part: 'body',
              offset: page.nextOffset,
            },
      )
      text += page.text
      request = page.nextRead
    }
    expect(text).toBe(f.content)
    expect(createHash('sha256').update(text).digest('hex')).toBe(f.body.sha256)
    expect(authorized).toHaveBeenCalledWith(f.started.run.id, f.body)
    const denied = async (extra: Record<string, unknown>) => {
      const response = await fetch(url, {
        method: 'POST',
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'read_collaboration_source',
            arguments: { context: 'native-root-v1', source: 'root_document', offset: 0, ...extra },
            _meta: nativeSourceMeta(root),
          },
        }),
      })
      const reply = testObject(await response.json())
      expect(
        reply['error'] !== undefined ||
          (isTestObject(reply['result']) && reply['result']['isError'] === true),
      ).toBe(true)
    }
    for (const extra of [
      { part: undefined },
      { part: 'user_information' },
      { part: 'clarification_answer' },
      { part: 'comment', ordinal: 0 },
      { part: 'comment', ordinal: 1000 },
      { part: 'body', document: f.body },
      { part: 'body', ordinal: 0 },
    ]) {
      expect(() =>
        f.reader.readNativeRoot(
          { context: 'native-root-v1', source: 'root_document', offset: 0, ...extra },
          root,
        ),
      ).toThrow(/Invalid/u)
      // oxlint-disable-next-line no-await-in-loop -- Each denial settles before the next bounded HTTP request.
      await denied(extra)
    }
    const read = vi.spyOn(f.reader, 'readNativeRoot'),
      wrong = await nativeSourceCall(
        url,
        { context: 'native-root-v1', source: 'root_document', part: 'body', offset: 0 },
        nativeSourceMeta({ ...root, turnId: randomUUID() }),
      )
    expect(wrong['isError']).toBe(true)
    expect(read).not.toHaveBeenCalled()
  } finally {
    await server.dispose()
  }
})

it('current declaration selector derives its immutable metadata from the original Repository Batch', async () => {
  const declaration = {
      version: 'user-information-v1' as const,
      id: randomUUID(),
      kind: 'user_supplied_value' as const,
      question: 'What launch date should be used? αβ🤝',
      input: 'text' as const,
      options: [],
      state: { status: 'unanswered' as const },
    },
    f = await fixture(true, declaration),
    root = { threadId: randomUUID(), turnId: randomUUID() },
    index = f.reader.readNativeRoot(
      { context: 'native-root-v1', source: 'root_batch', offset: 0 },
      root,
    ).page,
    request = index.userInformationRead
  expect(request).toEqual({
    context: 'native-root-v1',
    source: 'root_document',
    part: 'user_information',
    offset: 0,
  })
  const page = f.reader.readNativeRoot(request, root).page
  expect(page.document).toEqual(
    f.repo.readFrozenInputBatch(f.started.run.id, f.batch.id).userInformation,
  )
  expect(createHash('sha256').update(page.text).digest('hex')).toBe(page.document!.sha256)
  expect(page.text).toContain(declaration.question)
  expect(page.nextOffset).toBeNull()
  const authorized = vi.spyOn(f.repo, 'sourceDocumentAuthorized').mockReturnValue(false)
  expect(() => f.reader.readNativeRoot(request, root)).toThrow(/repository_scope/u)
  expect(authorized).toHaveBeenCalledWith(f.started.run.id, page.document)
})

it('navigates and reads all 4 cutoff parts (catalog, message, comments, comment) only when authorized for the root', async () => {
  const f = await fixture(true)
  const cutoffId = randomUUID()
  const cutoffMsgId = randomUUID()
  const cutoffCommentId = randomUUID()
  const root = { threadId: randomUUID(), turnId: randomUUID() }

  vi.spyOn(f.repo, 'readCutoffSource').mockImplementation((target) => {
    const base = {
      source: 'cutoff' as const,
      cutoffId,
      part: target.part,
      sourceSessionId: f.sessionId,
      maxMessageSequence: 3,
      offset: 0,
      nextOffset: null,
    }
    if (target.part === 'catalog') {
      return {
        ...base,
        text: JSON.stringify({
          cutoffId,
          sourceSessionId: f.sessionId,
          maxMessageSequence: 3,
        }),
        items: [
          {
            sequence: 1,
            messageId: cutoffMsgId,
            role: 'assistant' as const,
            agentId: 'agy' as const,
            state: 'complete' as const,
            contentBytes: 28,
            preview: 'Antigravity cutoff body text',
            hasComments: true,
          },
        ],
      }
    }
    if (target.part === 'comments') {
      return {
        ...base,
        text: JSON.stringify({
          cutoffId,
          messageId: cutoffMsgId,
          items: [
            {
              commentId: cutoffCommentId,
              createdAt: '2026-11-19T10:01:00.000Z',
              bytes: 12,
              chars: 12,
            },
          ],
        }),
      }
    }
    return {
      ...base,
      text: target.part === 'message' ? 'Antigravity cutoff body text' : 'Comment body',
    }
  })

  // Unauthorized cutoffId MUST be rejected before reading!
  expect(() =>
    f.reader.navigation({ source: 'cutoff', cutoffId, part: 'catalog' }, 'nativeRoot'),
  ).toThrow(/navigation|repository_scope|cutoff/iu)

  // Authorize cutoffId for this root and verify all 4 parts!
  expect(f.reader.authorizeCutoffs([cutoffId])).toEqual([cutoffId])
  const catalogNav = f.reader.navigation(
    { source: 'cutoff', cutoffId, part: 'catalog' },
    'nativeRoot',
  )
  const catalogPage = f.reader.readNativeRoot(catalogNav, root).page
  const catalogParsed: unknown = JSON.parse(catalogPage.text)
  const catalogItems = isTestObject(catalogParsed) ? catalogParsed['items'] : undefined
  expect(Array.isArray(catalogItems) ? catalogItems : []).toHaveLength(1)
  const firstCatalogItem = Array.isArray(catalogItems) ? testObject(catalogItems[0]) : {}

  const msgPage = f.reader.readNativeRoot(firstCatalogItem['messageRead'], root).page
  expect(msgPage.text).toBe('Antigravity cutoff body text')

  const commentsPage = f.reader.readNativeRoot(firstCatalogItem['commentsRead'], root).page
  const commentsParsed: unknown = JSON.parse(commentsPage.text)
  const commentItems = isTestObject(commentsParsed) ? commentsParsed['items'] : undefined
  const firstCommentItem = Array.isArray(commentItems) ? testObject(commentItems[0]) : {}
  const commentPage = f.reader.readNativeRoot(firstCommentItem['commentRead'], root).page
  expect(commentPage.text).toBe('Comment body')

  // Revoking cutoff immediately blocks further reads!
  f.reader.revokeCutoffs([cutoffId])
  expect(() => f.reader.readNativeRoot(catalogNav, root)).toThrow(/repository_scope|cutoff/iu)
})

describe('session_history', () => {
  it('walks 500 turns newest first within the actual wire budget and binds each message revision', async () => {
    const { db, sessionId, repo } = await sessionFixture(true)
    const earlierId = randomUUID()
    db.drizzle
      .insert(conversationMessages)
      .values({
        id: earlierId,
        sessionId,
        role: 'user',
        state: 'complete',
        sequence: 0,
        content: 'excluded',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })
      .run()
    const createdAt = new Date().toISOString()
    const large = '😀\\\"\n'.repeat(6000) + 'end'
    const messages = Array.from({ length: 1000 }, (_, index) => ({
      id: randomUUID(),
      sessionId,
      runId: null as string | null,
      sequence: index + 1,
      createdAt,
      updatedAt: createdAt,
      role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
      state: 'complete' as const,
      content:
        index === 999
          ? large + '\n<pact_outcome status="done"/>'
          : '😀'.repeat(120) +
            'x'.repeat(8500) +
            'visible ' +
            index +
            '\n<pact_outcome status="done"/>',
    }))
    const runs = Array.from({ length: 500 }, (_, turn) => {
      const userMsg = messages[turn * 2]!
      const assistantMsg = messages[turn * 2 + 1]!
      const runId = randomUUID()
      userMsg.runId = runId
      assistantMsg.runId = runId
      return {
        id: runId,
        sessionId,
        userMessageId: userMsg.id,
        agentId: 'codex' as const,
        roleId: 'lead',
        roleSlug: 'lead',
        roleDisplayName: 'Lead',
        roleCapability: 'write' as const,
        rolePersistence: 'persistent' as const,
        contextMode: 'incremental_handoff' as const,
        turnWriteAccess: 'write' as const,
        status: 'completed' as const,
        attemptCount: 1,
        nativeSessionId: 'native-500-turns',
        nativeTurnId: `turn-${turn}`,
        bindingGeneration: 1,
        settingsRevision: 1,
        permissionMode: 'ask' as const,
        handoffSourceIds: '[]',
        handoffMessageCount: 0,
        createdAt,
        updatedAt: createdAt,
      }
    })
    for (let i = 0; i < messages.length; i += 50)
      db.drizzle
        .insert(conversationMessages)
        .values(messages.slice(i, i + 50))
        .run()
    for (let i = 0; i < runs.length; i += 50)
      db.drizzle
        .insert(agentRuns)
        .values(runs.slice(i, i + 50))
        .run()
    const current = vi.fn<() => boolean>(() => true)
    const reader = new FrozenSourceReader(
      { runId: randomUUID(), grant: randomUUID() },
      sessionId,
      repo,
      current,
      () => undefined,
      { agentId: 'codex', history: { throughSequence: 1000, afterSequence: 0 } },
    )
    readers.push(reader)
    const request = { source: 'session_history', part: 'catalog' } as const
    const before = db.performanceDiagnostics()!.sqlite.queryPlans.length
    const sequences: number[] = []
    let next: unknown = reader.navigation(request, 'sourceReference')
    let firstRead: unknown
    while (next) {
      current.mockClear()
      const { page } = reader.read(next)
      expect(current.mock.calls.length).toBeLessThanOrEqual(5)
      const rows: { items: Array<{ sequence: number; messageRead: unknown; preview: string }> } =
        JSON.parse(page.text)
      expect(rows.items.length).toBeLessThanOrEqual(24)
      expect(
        Buffer.byteLength(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: { content: [{ type: 'text', text: JSON.stringify(page) }] },
          }),
        ),
      ).toBeLessThanOrEqual(COLLABORATION_PAGE_BYTES)
      firstRead ??= rows.items[0]?.messageRead
      for (const row of rows.items) {
        expect(row.preview.length).toBeLessThanOrEqual(160)
        sequences.push(row.sequence)
      }
      if (sequences.length > 1000 || !rows.items.length) throw Error('Catalog did not advance')
      next = page.nextRead
    }
    expect(sequences).toEqual(messages.map((m) => m.sequence).toReversed())
    const perf = db.performanceDiagnostics()!.sqlite
    const plans = perf.queryPlans
      .slice(before)
      .flatMap((plan) => plan.details)
      .join('\n')
    expect(perf.firstPlanFailure).toBeUndefined()
    expect(plans).toContain('conversation_messages_session_visible_sequence_idx')
    expect(plans).not.toMatch(/SCAN (?:m|conversation_messages|b)\b|TEMP B-TREE/u)
    let restored = ''
    next = firstRead
    while (next) {
      const { page } = reader.read(next)
      restored += page.text
      expect(page.nextOffset).toBe(restored === large ? null : Buffer.byteLength(restored))
      next = page.nextRead
    }
    expect(restored).toBe(large)
    const messageId = messages.at(-1)!.id
    const direct = {
      ...reader.identity,
      source: 'session_history',
      part: 'message',
      messageId,
      offset: 0,
    }
    const continuation = reader.read(direct).page.nextRead
    expect(continuation?.revision).toBe(0)
    expect(() => reader.read({ ...direct, offset: 1 })).toThrow(/invalid_offset/u)
    db.drizzle.run(
      sql`UPDATE conversation_messages SET content_revision=content_revision+1 WHERE id=${messageId}`,
    )
    expect(() => reader.read(firstRead)).toThrow(/revision_changed/u)
    expect(() => reader.read(continuation)).toThrow(/revision_changed/u)
    expect(() =>
      reader.read({
        ...reader.identity,
        source: 'session_history',
        part: 'message',
        messageId: earlierId,
        offset: 0,
      }),
    ).toThrow(/unauthorized/u)
    expect(() =>
      reader.read({ ...reader.identity, ...request, throughSequence: 1002, offset: 0 }),
    ).toThrow(/Unrecognized/u)
  })

  it('denies implicit grants, adds signed search navigation only with history and rejects corrupt terminals', async () => {
    const f = await fixture()
    f.repo.applyEvent(f.sessionId, f.started.run.id, {
      agentId: 'codex',
      type: 'turn.started',
      turnId: 'history-turn-1',
    })
    const identity = f.reader.identity
    const messageId = f.started.run.userMessageId
    const query = { ...identity, source: 'search', query: 'immutable', offset: 0 }
    const catalog = { ...identity, source: 'session_history', part: 'catalog', offset: 0 }
    expect(() => f.reader.read(query)).toThrow(/authorized/u)
    expect(() => f.reader.read(catalog)).toThrow(/authorized/u)
    const snapshot = {
      terminalId: randomUUID(),
      title: 'build',
      state: 'exited',
      exitCode: 1,
      excerpt: 'failure\n' + '🤝'.repeat(1900),
      truncated: false,
      capturedAt: new Date().toISOString(),
      cwd: '/workspace',
    }
    const json = JSON.stringify([
      snapshot,
      { ...snapshot, terminalId: randomUUID(), excerpt: 'second' },
    ])
    f.db.drizzle.run(
      sql`UPDATE conversation_messages SET terminal_attachments_json=${json} WHERE id=${messageId}`,
    )
    const searchOnly = new FrozenSourceReader(
      identity,
      f.sessionId,
      f.repo,
      () => true,
      () => undefined,
      { agentId: 'codex', allowSessionSearch: true, maxSearchSequence: 0 },
    )
    readers.push(searchOnly)
    expect(searchOnly.read(query).page.text).not.toContain('messageRead')
    expect(() => searchOnly.read(catalog)).toThrow(/authorized/u)
    const reader = new FrozenSourceReader(
      identity,
      f.sessionId,
      f.repo,
      () => true,
      () => undefined,
      { agentId: 'codex', allowSessionSearch: true, history: { throughSequence: 0 } },
    )
    readers.push(reader)
    const root = { threadId: randomUUID(), turnId: randomUUID() }
    for (const form of ['legacy', 'sourceReference', 'nativeRoot'] as const) {
      const read = (args: unknown) =>
        form === 'nativeRoot' ? reader.readNativeRoot(args, root).page : reader.read(args).page
      const result = read(reader.navigation({ source: 'search', query: 'immutable' }, form))
      const search: { hits: Array<{ messageRead: unknown; terminalRead: unknown }> } = JSON.parse(
        result.text,
      )
      const hit = search.hits[0]!
      expect(read(hit.messageRead).text).toContain('immutable')
      expect(read(hit.terminalRead).text).toBe(json)
      const one = read(
        reader.navigation(
          { source: 'session_history', part: 'terminal', messageId, ordinal: 1 },
          form,
        ),
      )
      expect(JSON.parse(one.text)).toMatchObject({ excerpt: 'second' })
    }
    f.db.drizzle.run(
      sql`UPDATE conversation_messages SET terminal_attachments_json=NULL WHERE id=${messageId}`,
    )
    expect(() => reader.read({ ...catalog, part: 'terminal', messageId })).toThrow(
      /source_missing/u,
    )
    for (const broken of ['{', '[{"title":"bad"}]']) {
      f.db.drizzle.run(
        sql`UPDATE conversation_messages SET terminal_attachments_json=${broken} WHERE id=${messageId}`,
      )
      expect(() => reader.read({ ...catalog, part: 'terminal', messageId })).toThrow(
        /source_corrupt/u,
      )
    }
  })

  it('checks the originating message on every cutoff page without granting the cutoff globally', async () => {
    const f = await fixture()
    f.repo.applyEvent(f.sessionId, f.started.run.id, {
      agentId: 'codex',
      type: 'turn.started',
      turnId: 'cutoff-turn-1',
    })
    const sideChatId = f.repo.createSideChat({
      origin: 'btw',
      operationId: randomUUID(),
      parentSessionId: f.sessionId,
    }).sideChat.id
    const cutoffId = randomUUID()
    const createdAt = new Date().toISOString()
    f.db.drizzle
      .insert(conversationMessages)
      .values({
        id: randomUUID(),
        sessionId: sideChatId,
        role: 'user',
        content: 'side evidence',
        state: 'complete',
        sequence: 0,
        createdAt,
        updatedAt: createdAt,
      })
      .run()
    f.db.drizzle
      .insert(conversationCutoffs)
      .values({
        id: cutoffId,
        sourceSessionId: sideChatId,
        ownerKind: 'sync_main',
        ownerOperationId: randomUUID(),
        maxMessageSequence: 0,
        sessionMutationSeq: 1,
        createdAt,
      })
      .run()
    const messageId = f.started.run.userMessageId
    f.db.drizzle.run(
      sql`UPDATE conversation_messages SET origin_side_chat_json=${JSON.stringify({ sideChatId, cutoffId, sideChatTitle: 'Side' })} WHERE id=${messageId}`,
    )
    const reader = new FrozenSourceReader(
      f.reader.identity,
      f.sessionId,
      f.repo,
      () => true,
      () => undefined,
      { agentId: 'codex', history: { throughSequence: 0 } },
    )
    readers.push(reader)
    const catalog = reader.read(
      reader.navigation({ source: 'session_history', part: 'catalog' }, 'sourceReference'),
    ).page
    const cutoffRead = catalog.items![0]!.cutoffRead!
    const child = reader.read(cutoffRead).page.items![0]!.messageRead!
    expect(reader.read(child).page.text).toBe('side evidence')
    expect(() =>
      reader.read({ ...reader.identity, source: 'cutoff', part: 'catalog', offset: 0, cutoffId }),
    ).toThrow(/outside this Run/u)
    f.db.drizzle.run(sql`UPDATE conversation_messages SET is_visible=0 WHERE id=${messageId}`)
    expect(() => reader.read(cutoffRead)).toThrow(/unauthorized/u)
    expect(() => reader.read(child)).toThrow(/unauthorized/u)
  })
})

it('rechecks ask_only for every session_history target, all search paths, handoff and same-session reads', async () => {
  const f = await fixture()
  const { db, sessionId, repo, started } = f
  const runId = started.run.id
  const sideChatSessionId = repo.createSideChat({
    origin: 'btw',
    operationId: randomUUID(),
    parentSessionId: sessionId,
  }).sideChat.id
  repo.applyEvent(sessionId, runId, { type: 'turn.started', agentId: 'codex', turnId: 'question' })
  repo.applyEvent(sessionId, runId, {
    type: 'text.completed',
    agentId: 'codex',
    turnId: 'question',
    outputId: 'answer',
    text: 'immutable private reply',
  })
  repo.applyEvent(sessionId, runId, {
    type: 'turn.completed',
    agentId: 'codex',
    turnId: 'question',
    outcome: 'completed',
  })
  const throughSequence = repo.handoffRange(sessionId, 'claude').throughSequence
  const reader = new FrozenSourceReader(
    f.reader.identity,
    sessionId,
    repo,
    () => true,
    () => undefined,
    { agentId: 'codex', allowSessionSearch: true, history: { throughSequence } },
  )
  readers.push(reader)
  const request = { ...reader.identity, source: 'session_history', part: 'catalog', offset: 0 }
  const initial = reader.read(request).page
  expect(initial.items).toHaveLength(2)
  const lookup = (query: string) =>
    repo.searchSessionMessages(sessionId, query, { maxSequence: throughSequence }).hits
  expect(lookup('immutable')).toHaveLength(2)
  expect(lookup('im')).toHaveLength(2)
  const taskId = randomUUID()
  const now = new Date().toISOString()
  db.drizzle
    .insert(collaborationTasks)
    .values({ id: taskId, sessionId, stateJson: '{}', active: false, updatedAt: now })
    .run()
  db.drizzle
    .insert(workflowTurns)
    .values({
      runId,
      taskId,
      stage: 'reply',
      actor: 'codex',
      inputSequence: 1,
      authorizationJson: JSON.stringify({ replyIntentBasis: { kind: 'ask_only' } }),
      stateJson: '{}',
      createdAt: now,
    })
    .run()
  db.drizzle
    .run(sql`INSERT INTO agent_run_activities(id,session_id,run_id,agent_id,native_id,kind,title,status,sequence,created_at,updated_at)
    VALUES (${randomUUID()},${sessionId},${runId},'codex','t','tool','secret-error','failed',1,${now},${now})`)
  db.drizzle
    .insert(conversationMessages)
    .values({
      id: randomUUID(),
      sessionId,
      role: 'assistant',
      state: 'complete',
      sequence: throughSequence + 2,
      content: 'immutable detached',
      sourceMessageId: started.run.userMessageId,
      createdAt: now,
      updatedAt: now,
    })
    .run()
  const checkIsolation = () => {
    expect(JSON.stringify(db.sessionRepository.readForSessionControl({ sessionId }))).not.toContain(
      'immutable',
    )
    expect(
      JSON.stringify(
        db.sessionRepository.readParentForSideChat({ sideChatSessionId, afterSequence: -1 }),
      ),
    ).not.toContain('immutable')
    expect(repo.readRecentActivityErrorSummary(sessionId)).toEqual([])
  }
  checkIsolation()
  for (const item of initial.items!)
    expect(() => reader.read(item.messageRead)).toThrow(/unauthorized/u)
  expect(reader.read(request).page.items).toEqual([])
  for (const part of ['comments', 'comment', 'terminal']) {
    expect(() =>
      reader.read({
        ...request,
        part,
        messageId: started.run.userMessageId,
        ...(part === 'comment' ? { commentId: randomUUID() } : {}),
      }),
    ).toThrow(/unauthorized/u)
  }
  expect(lookup('immutable')).toEqual([])
  expect(lookup('im')).toEqual([])
  db.drizzle.run(
    sql`DELETE FROM search_documents WHERE session_id=${sessionId} AND entity_kind='message'`,
  )
  expect(lookup('immutable')).toEqual([])
  expect(lookup('im')).toEqual([])
  expect(repo.readHandoffPage(sessionId, 'claude', -1, throughSequence).messages).toEqual([])
  expect(repo.selectBoundedEphemeralColdHandoffRows(sessionId, -1, throughSequence).rows).toEqual(
    [],
  )
  const port = new SessionControlToolBroker({
    sessions: db.sessionRepository,
    conversations: repo,
  }).createPortForRun({
    sessionId,
    runId,
    roleId: 'builtin:advisor',
    subagentDepth: 0,
    isSideChat: false,
    hasReviewTool: false,
    sameSessionThroughSequence: throughSequence,
    isTurnActive: () => true,
  })!
  db.drizzle
    .insert(conversationMessages)
    .values({
      id: randomUUID(),
      sessionId,
      role: 'assistant',
      state: 'complete',
      content: 'future sibling',
      sequence: throughSequence + 1,
      createdAt: now,
      updatedAt: now,
    })
    .run()
  expect(await port.readSession({ sessionId })).toMatchObject({
    ok: true,
    messages: [],
    latestPlan: null,
  })
  expect(reader.read(request).page.items).toEqual([])
  db.drizzle.run(
    sql`UPDATE workflow_turns SET authorization_json='{"historicalInputKind":"ask_only"}' WHERE run_id=${runId}`,
  )
  expect(reader.read(request).page.items).toEqual([])
  checkIsolation()
  db.drizzle.run(sql`UPDATE workflow_turns SET authorization_json='{}' WHERE run_id=${runId}`)
  expect(repo.readRecentActivityErrorSummary(sessionId)).toHaveLength(1)
  expect(JSON.stringify(db.sessionRepository.readForSessionControl({ sessionId }))).toContain(
    'immutable',
  )
  expect(
    JSON.stringify(
      db.sessionRepository.readParentForSideChat({ sideChatSessionId, afterSequence: -1 }),
    ),
  ).toContain('immutable')
  const scope = { sessionId, throughSequence, workflowScope: { taskId, inputSequence: 0 } }
  const selected = {
    ...request,
    source: 'session_history' as const,
    part: 'message' as const,
    messageId: started.run.userMessageId,
  }
  expect(() => repo.readSessionHistory(scope, selected)).toThrow(/unauthorized/u)
  scope.workflowScope.inputSequence = 1
  expect(repo.readSessionHistory(scope, selected).kind).toBe('text')
  expect(() => repo.readSessionHistory({ ...scope, sessionId: randomUUID() }, selected)).toThrow(
    /unauthorized/u,
  )
  db.drizzle.run(
    sql`UPDATE conversation_input_batches SET body_state='withdrawn' WHERE message_id=${selected.messageId}`,
  )
  expect(() => reader.read(selected)).toThrow(/unauthorized/u)
  checkIsolation()
})

it('reports one source_read refusal and one aggregate on retirement without query, digest or grant', async () => {
  const f = await fixture()
  const identity = f.reader.identity
  const root = { threadId: randomUUID(), turnId: randomUUID() }
  const query = 'very-private-needle'
  const args = { context: 'native-root-v1', source: 'search', query, offset: 0 }
  const log = vi.spyOn(sourceLog, 'recordDiagnostic')
  const server = new PactPeerToolServer()
  try {
    server.beginTurn('codex', false, undefined, false, identity, f.reader)
    server.bindNativeSourceRoot(identity, { ...root, executorId: randomUUID() }, () => true)
    const url = await server.start()
    const response = await fetch(url, {
      method: 'POST',
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'read_collaboration_source',
          arguments: args,
          _meta: nativeSourceMeta(root),
        },
      }),
    })
    expect(await response.json()).toHaveProperty('error')
    f.reader.read({ ...identity, source: 'batch', batchId: f.batch.id, offset: 0 })
    f.reader.retire()
    f.reader.retire()
    const events = log.mock.calls
      .map(([event]) => event)
      .filter((e) => e.operation === 'source_read')
    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({
      phase: 'failed',
      sourceRead: {
        form: 'nativeRoot',
        source: 'search',
        requestSha256: null,
        reason: 'unauthorized',
      },
    })
    expect(events[1]).toMatchObject({
      phase: 'completed',
      level: 'info',
      sourceReadSummary: { reads: 2, failures: 1 },
    })
    expect(events[1]!.sourceReadSummary!.pageBytes).toBeGreaterThan(0)
    const encoded = JSON.stringify(events)
    for (const text of [
      query,
      identity.grant,
      createHash('sha256').update(JSON.stringify(args)).digest('hex'),
    ])
      expect(encoded).not.toContain(text)
    for (const event of events) expect(diagnosticEventSchema.safeParse(event).success).toBe(true)
  } finally {
    log.mockRestore()
    await server.dispose()
  }
})

it('serves signed session_history through Antigravity only after a matching live ACP claim', async () => {
  const f = await fixture()
  f.repo.applyEvent(f.sessionId, f.started.run.id, {
    agentId: 'codex',
    type: 'turn.started',
    turnId: 'agy-claim-turn-1',
  })
  const reader = new FrozenSourceReader(
    f.reader.identity,
    f.sessionId,
    f.repo,
    () => true,
    () => undefined,
    { agentId: 'agy', history: { throughSequence: 0 } },
  )
  readers.push(reader)
  const session = randomUUID(),
    trajectory = randomUUID(),
    executor = randomUUID()
  const server = new AgyRunMcpServer({
    runId: reader.identity.runId,
    roleId: 'builtin:advisor',
    getNativeSessionId: () => session,
    getExecutorId: () => executor,
    getRootStepIdx: () => 0,
    hasZeroTurnStepBoundary: () => true,
    bindingGeneration: 1,
    isRootCurrent: () => true,
    isSourceCurrent: () => true,
    workflow: undefined,
    authorization: undefined,
    requestSessionTitle: false,
    sourceGrant: reader.identity,
    sourceReader: reader,
    isPlanRetentionCurrent: () => false,
  })
  try {
    const endpoint = await server.start()
    server.pinRootTrajectoryId(trajectory)
    const args = reader.navigation(
      { source: 'session_history', part: 'catalog' },
      'sourceReference',
    )
    const meta = {
      'antigravity.google/root_conversation_id': session,
      'antigravity.google/conversation_id': session,
      progressToken: trajectory + ':1',
    }
    const denied = await nativeSourceCall(endpoint.url, args, {
      ...meta,
      'antigravity.google/conversation_id': randomUUID(),
    })
    expect(denied.isError).toBe(true)
    server.observeAcpToolCall({
      toolCallId: 'call-1',
      rawToolName: 'mcp_' + endpoint.name + '_read_collaboration_source',
      status: 'in_progress',
      args,
      progressToken: meta.progressToken,
      trajectoryId: trajectory,
      stepIdx: 1,
    })
    const result = await nativeSourceCall(endpoint.url, args, meta)
    expect(result.isError).not.toBe(true)
    expect(JSON.stringify(result)).toContain('messageRead')
  } finally {
    await server.close()
  }
})
