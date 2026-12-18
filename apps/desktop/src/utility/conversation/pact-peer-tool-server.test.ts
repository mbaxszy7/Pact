import { createHash, randomUUID } from 'node:crypto'
import { request as httpRequest, type ClientRequest } from 'node:http'
import { setImmediate as immediate } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  LEAD_ROLE_ID,
  PACT_MCP_SERVER_NAMES,
  collaborationSourceAnyReadSchema,
  type CollaborationSourceReadResult,
  type CollaborationTask,
} from '@pact/contracts'

import { applyCodexWorkflowMcpToolCall } from './codex/types.js'
import { fixtureSourceReader, planRunInput } from './collaboration-fixture.test-support.js'
import { PactPeerToolServer } from './pact-peer-tool-server.js'

const servers: PactPeerToolServer[] = []
const jsonRpcResult = (
  value: unknown,
): { result: { isError: boolean; structuredContent?: unknown } } => {
  if (!value || typeof value !== 'object') throw new Error('Invalid JSON-RPC result.')
  const result = Reflect.get(value, 'result')
  if (!result || typeof result !== 'object') throw new Error('Invalid JSON-RPC result body.')
  const isError = Reflect.get(result, 'isError')
  if (typeof isError !== 'boolean') throw new Error('Invalid JSON-RPC error flag.')
  return { result: { isError, structuredContent: Reflect.get(result, 'structuredContent') } }
}

async function callSource(target: string, args: unknown) {
  const response = await fetch(target, {
      method: 'POST',
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'read_collaboration_source', arguments: args },
      }),
    }),
    value: unknown = response.status === 200 ? await response.json() : undefined
  return { status: response.status, value }
}
function sourcePage(value: unknown): { text: string; nextOffset: number | null; sha256: string } {
  if (!value || typeof value !== 'object') throw Error('Invalid source response')
  const result: unknown = Reflect.get(value, 'result')
  if (!result || typeof result !== 'object') throw Error('Invalid source result')
  const content: unknown = Reflect.get(result, 'content')
  if (!Array.isArray(content) || !content[0] || typeof content[0] !== 'object')
    throw Error('Invalid source content')
  const text: unknown = Reflect.get(content[0], 'text')
  if (typeof text !== 'string') throw Error('Invalid source content')
  const page: unknown = JSON.parse(text)
  if (!page || typeof page !== 'object') throw Error('Invalid source page')
  const body: unknown = Reflect.get(page, 'text'),
    nextOffset: unknown = Reflect.get(page, 'nextOffset'),
    document: unknown = Reflect.get(page, 'document'),
    sha256: unknown =
      document && typeof document === 'object' ? Reflect.get(document, 'sha256') : undefined
  if (
    typeof body !== 'string' ||
    typeof sha256 !== 'string' ||
    !(nextOffset === null || typeof nextOffset === 'number')
  )
    throw Error('Invalid source page')
  return { text: body, nextOffset, sha256 }
}

afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(servers.splice(0).map((server) => server.dispose()))
})

describe('PactPeerToolServer', () => {
  it.each(['codex', 'claude'] as const)(
    'validates an empty retention intent for a frozen %s owner without settling it',
    async (owner) => {
      const server = new PactPeerToolServer()
      servers.push(server)
      const current = planRunInput(owner).promptEnvelope.collaboration!
      current.planReference = {
        version: 2,
        sourceRunId: randomUUID(),
        sourceMessageId: randomUUID(),
        document: { id: randomUUID(), sha256: 'a'.repeat(64), bytes: 4, chars: 4 },
      }
      current.authorization = { ...current.authorization!, planReference: current.planReference }
      let unchanged = true
      const receipt = server.beginTurn(
        'claude',
        false,
        current,
        false,
        undefined,
        undefined,
        current.authorization,
        () => unchanged,
      )
      const target = await server.start()
      const call = async (args: unknown) =>
        jsonRpcResult(
          await fetch(target, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: { name: 'retain_current_plan', arguments: args },
            }),
          }).then((response) => response.json()),
        )
      const accepted = await call({})
      expect(accepted.result.isError).toBe(false)
      expect(accepted.result.structuredContent).toEqual({
        pactPlanRetention: { accepted: true, receipt: server.capabilityReceipt },
      })
      expect((await call({ planId: current.planReference.document.id })).result.isError).toBe(true)
      expect(server.acceptPlanRetention({}, randomUUID())).toBe(false)
      unchanged = false
      expect((await call({})).result.isError).toBe(true)
      server.endTurn(receipt)
      expect(server.acceptPlanRetention({}, receipt)).toBe(false)
      expect((await call({})).result.isError).toBe(true)
    },
  )
  it('advertises flat source arguments and refuses a nested capability envelope before reading', async () => {
    const server = new PactPeerToolServer()
    servers.push(server)
    const target = await server.start(),
      owner = { runId: randomUUID(), grant: randomUUID() },
      batchId = randomUUID(),
      reader = vi.fn<(raw: unknown) => CollaborationSourceReadResult>((raw) => {
        const request = collaborationSourceAnyReadSchema.parse(raw)
        return { source: request.source, offset: request.offset, nextOffset: null, text: '{}' }
      })
    server.beginTurn('claude', false, undefined, false, owner, fixtureSourceReader(owner, reader))
    const response = await fetch(target, {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    const listing: unknown = await response.json()
    if (!listing || typeof listing !== 'object') throw new Error('Missing native tool metadata')
    const result: unknown = Reflect.get(listing, 'result')
    const tools: unknown =
      result && typeof result === 'object' ? Reflect.get(result, 'tools') : null
    if (!Array.isArray(tools)) throw new Error('Missing native tools')
    const tool: unknown = tools.find(
      (value: unknown) =>
        value &&
        typeof value === 'object' &&
        Reflect.get(value, 'name') === 'read_collaboration_source',
    )
    if (!tool || typeof tool !== 'object') throw new Error('Missing native source tool')
    const description: unknown = Reflect.get(tool, 'description')
    const schema: unknown = Reflect.get(tool, 'inputSchema')
    const properties: unknown =
      schema && typeof schema === 'object' ? Reflect.get(schema, 'properties') : null
    if (typeof description !== 'string' || !properties || typeof properties !== 'object')
      throw new Error('Incomplete native source argument metadata')
    for (const name of ['runId', 'grant', 'batchId', 'document', 'offset']) {
      expect(Object.hasOwn(properties, name)).toBe(true)
      expect(description).toContain(name)
    }
    expect(reader).not.toHaveBeenCalled()
    const refused = await callSource(target, {
      source: 'batch',
      id: batchId,
      sourceGrant: owner,
      offset: 0,
    })
    expect(refused.value).toMatchObject({ result: { isError: true } })
    expect(reader).not.toHaveBeenCalled()
    const accepted = await callSource(target, { ...owner, source: 'batch', batchId, offset: 0 })
    expect(accepted.value).toMatchObject({ result: { content: [{ type: 'text' }] } })
    expect(reader).toHaveBeenCalledTimes(1)
  })

  it.each(['inputs', 'handoff_sources', 'batch'] as const)(
    'reads the frozen %s index when its request also carries a contextual document reference',
    async (source) => {
      const server = new PactPeerToolServer()
      servers.push(server)
      const url = await server.start()
      const owner = { runId: randomUUID(), grant: randomUUID() }
      const document = { id: randomUUID(), sha256: 'a'.repeat(64), bytes: 1, chars: 1 }
      server.beginTurn(
        'claude',
        false,
        undefined,
        false,
        owner,
        fixtureSourceReader(owner, (raw) => {
          const request = collaborationSourceAnyReadSchema.parse(raw)
          return {
            source: request.source,
            offset: request.offset,
            nextOffset: null,
            text: '{"items":[]}',
          }
        }),
      )
      const response = await callSource(url, { ...owner, source, document, offset: 0 })
      expect(response.value).toMatchObject({ result: { content: [{ type: 'text' }] } })
      expect(response.value).not.toHaveProperty('error')
    },
  )
  it('reads a complete frozen source in readonly ordered segments until its exact native root retires', async () => {
    const server = new PactPeerToolServer()
    servers.push(server)
    const url = await server.start(),
      text = 'Immutable source 😀\n'.repeat(5000),
      document = {
        id: randomUUID(),
        sha256: createHash('sha256').update(text).digest('hex'),
        chars: text.length,
        bytes: Buffer.byteLength(text),
      },
      owner = { runId: randomUUID(), grant: randomUUID() },
      reader = vi.fn<(input: unknown) => CollaborationSourceReadResult>((raw) => {
        const input = collaborationSourceAnyReadSchema.parse(raw),
          offset = input.offset
        if (input.document?.id !== document.id) throw Error('Foreign source')
        let end = Math.min(text.length, offset + 4096)
        if (/[\uD800-\uDBFF]/u.test(text.at(end - 1)!)) end--
        return {
          text: text.slice(offset, end),
          source: 'document',
          offset,
          nextOffset: end < text.length ? end : null,
          document,
        }
      }),
      receipt = server.beginTurn(
        'claude',
        false,
        planRunInput('codex').promptEnvelope.collaboration,
        false,
        owner,
        fixtureSourceReader(owner, reader),
      )
    const target = `${url}/${receipt}`,
      toolsReply: unknown = await fetch(target, {
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }).then((response) => response.json())
    expect(toolsReply).toMatchObject({
      result: {
        tools: expect.arrayContaining([
          expect.objectContaining({
            name: 'read_collaboration_source',
            annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
          }),
        ]),
      },
    })
    expect(JSON.stringify(toolsReply)).not.toContain('publish_collaboration_result')
    let restored = '',
      offset = 0
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- Follow the source's authoritative next offset until its true EOF.
      const response = await callSource(target, { ...owner, document, offset }),
        page = sourcePage(response.value)
      expect(Buffer.byteLength(JSON.stringify(response.value))).toBeLessThan(48 * 1024)
      expect(page.sha256).toBe(document.sha256)
      restored += page.text
      if (page.nextOffset === null) break
      expect(page.nextOffset).toBeGreaterThan(offset)
      offset = page.nextOffset
    }
    expect(restored).toBe(text)
    expect(createHash('sha256').update(restored).digest('hex')).toBe(document.sha256)
    const before = reader.mock.calls.length
    const foreign = await callSource(target, {
      ...owner,
      document: { ...document, id: randomUUID() },
      offset: 0,
    })
    expect(foreign.value).toMatchObject({ error: { code: -32603 } })
    expect(reader).toHaveBeenCalledTimes(before + 1)
    expect(
      (await callSource(target, { ...owner, grant: randomUUID(), document, offset: 0 })).value,
    ).toMatchObject({ result: { isError: true } })
    expect(reader).toHaveBeenCalledTimes(before + 1)
    server.endTurn(receipt)
    expect((await callSource(target, { ...owner, document, offset: 0 })).status).toBe(404)
    expect(sourcePage((await callSource(url, { ...owner, document, offset: 0 })).value).text).toBe(
      text.slice(0, 4096),
    )
    expect(() => server.beginTurn('claude', false)).toThrow(/still owns its source grant/u)
    server.retireSourceReader({ ...owner, grant: randomUUID() })
    expect(server.hasSourceGrant()).toBe(true)
    server.retireSourceReader(owner)
    expect(server.hasSourceGrant()).toBe(false)
    server.beginTurn('claude', false)
    expect((await callSource(url, { ...owner, document, offset: 0 })).value).toMatchObject({
      result: { isError: true },
    })
    expect(reader).toHaveBeenCalledTimes(before + 2)
  })
  it('validates optional title metadata without adopting it until the owning root completion', async () => {
    const server = new PactPeerToolServer()
    servers.push(server)
    const url = await server.start()
    const call = async (args: unknown) =>
      jsonRpcResult(
        await fetch(url, {
          method: 'POST',
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'publish_session_title', arguments: args },
          }),
        }).then((response) => response.json()),
      )
    const args = { title: 'Session metadata' }
    const disabled = server.beginTurn('claude', true)
    expect((await call(args)).result.isError).toBe(true)
    expect(server.acceptSessionTitle(args, disabled)).toBeUndefined()
    const receipt = server.beginTurn('claude', false, undefined, true)
    expect((await call({ ...args, sessionId: 'foreign' })).result.isError).toBe(true)
    expect((await call(args)).result.structuredContent).toEqual({
      pactSessionTitle: { accepted: true, receipt: server.capabilityReceipt },
    })
    expect(server.acceptSessionTitle(args, disabled)).toBeUndefined()
    expect(server.acceptSessionTitle(args, receipt)).toBe('Session metadata')
    expect(server.acceptSessionTitle(args, receipt)).toBeUndefined()
    server.endTurn(receipt)
    expect(server.acceptSessionTitle(args, receipt)).toBeUndefined()
    expect((await call(args)).result.isError).toBe(true)
  })
  it('rejects delayed HTTP calls captured in an earlier Turn without consuming a replacement Turn', async () => {
    const server = new PactPeerToolServer()
    servers.push(server)
    const url = await server.start()
    server.beginTurn('claude', false, undefined, true)
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'publish_session_title', arguments: { title: 'Earlier title' } },
    })
    const requests: ClientRequest[] = []
    const replies = Array.from(
      { length: 4 },
      () =>
        new Promise<unknown>((resolve, reject) => {
          const request = httpRequest(
            url,
            { method: 'POST', headers: { 'content-length': Buffer.byteLength(body) } },
            (response) => {
              let text = ''
              response.on('data', (chunk: Buffer) => {
                text += chunk.toString('utf8')
              })
              response.on('end', () => resolve(JSON.parse(text)))
            },
          )
          request.on('error', reject)
          request.write(body.slice(0, 8))
          requests.push(request)
        }),
    )
    await immediate()
    await immediate()
    const saturated = await fetch(url, { method: 'POST', body })
    expect(saturated.status).toBe(429)
    const current = server.beginTurn('claude', false, undefined, true)
    for (const request of requests) request.end(body.slice(8))
    const results = await Promise.all(replies)
    expect(results.map((value) => jsonRpcResult(value).result.isError)).toEqual([
      true,
      true,
      true,
      true,
    ])
    expect(server.acceptSessionTitle({ title: 'Current title' }, current)).toBe('Current title')
  })

  it.each(['abort', 'timeout'])(
    'settles saturated incomplete requests once after %s',
    async (path) => {
      if (path === 'timeout') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const server = new PactPeerToolServer()
      servers.push(server)
      const url = await server.start()
      server.beginTurn('claude', true)
      const requests: ClientRequest[] = []
      const closed = Array.from(
        { length: 4 },
        () =>
          new Promise<void>((resolve) => {
            const request = httpRequest(url, {
              method: 'POST',
              headers: { 'content-length': '100' },
            })
            request.on('error', () => undefined)
            request.on('close', resolve)
            request.write('{')
            requests.push(request)
          }),
      )
      await immediate()
      await immediate()
      expect((await fetch(url, { method: 'POST', body: '{}' })).status).toBe(429)
      expect(
        (
          await fetch(url, {
            method: 'POST',
            body: JSON.stringify({
              jsonrpc: '2.0',
              method: 'notifications/cancelled',
              params: { requestId: 'pending' },
            }),
          })
        ).status,
      ).toBe(202)
      if (path === 'abort') for (const request of requests) request.destroy()
      else await vi.advanceTimersByTimeAsync(10_001)
      await Promise.all(closed)
      await immediate()
      vi.useRealTimers()
      const healthy = await fetch(url, {
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      })
      expect(healthy.status).toBe(200)
    },
  )

  it('returns the structured receipt and settles requests for later calls', async () => {
    const server = new PactPeerToolServer()
    servers.push(server)
    const url = await server.start()
    const receipt = server.beginTurn('claude', false, undefined, true)
    const request = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'publish_session_title',
        arguments: { title: 'Check the design' },
      },
    }
    const first = jsonRpcResult(
      await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(request),
      }).then((response) => response.json()),
    )
    expect(first.result.isError).toBe(false)
    expect(first.result.structuredContent).toEqual({
      pactSessionTitle: { accepted: true, receipt: server.capabilityReceipt },
    })
    expect(server.acceptSessionTitle(request.params.arguments, receipt)).toBe('Check the design')
    expect(server.acceptSessionTitle(request.params.arguments, receipt)).toBeUndefined()

    server.beginTurn('claude', false, undefined, true)
    for (let id = 3; id < 8; id += 1) {
      // oxlint-disable-next-line no-await-in-loop -- Sequential requests verify that a settled slot is reusable.
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...request, id }),
      })
      expect(response.status).toBe(200)
    }
  })

  it('keeps the capability stable and rejects an expired completion without consuming the new Turn', async () => {
    const server = new PactPeerToolServer()
    servers.push(server)
    const url = await server.start()
    const first = server.beginTurn('claude', false, undefined, true)
    const second = server.beginTurn('claude', false, undefined, true)
    const payload = { title: 'Stable title' }
    expect(await server.start()).toBe(url)
    expect(server.acceptSessionTitle(payload, first)).toBeUndefined()
    expect(server.acceptSessionTitle(payload, second)).toBe('Stable title')
    expect(server.acceptSessionTitle(payload, second)).toBeUndefined()
    server.endTurn(second)
    expect(server.acceptSessionTitle(payload, second)).toBeUndefined()
  })

  it('rejects retired request_peer_assistance tool calls', async () => {
    const server = new PactPeerToolServer()
    servers.push(server)
    const url = await server.start()
    server.beginTurn('claude', false)
    const response = jsonRpcResult(
      await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'request_peer_assistance',
            arguments: { target: 'claude', kind: 'review' },
          },
        }),
      }).then((result) => result.json()),
    )
    expect(response.result.isError).toBe(true)
    expect(response.result.structuredContent).toBeUndefined()
  })
})

function workflowTask(fields: Partial<CollaborationTask> = {}): CollaborationTask {
  return { ...planRunInput('codex').promptEnvelope.collaboration!, ...fields }
}
async function workflowCall(url: string, name: string, args: unknown) {
  return jsonRpcResult(
    await fetch(url, {
      method: 'POST',
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    }).then((response) => response.json()),
  ).result
}
const workflowQuestions = [
  {
    prompt: 'Which scope?',
    selection: 'single' as const,
    options: [{ label: 'Current' }, { label: 'All' }],
  },
]

describe('workflow tool root capabilities', () => {
  it.each([
    { primary: 'codex', stage: 'plan_review', reviewer: 'claude' },
    { primary: 'codex', stage: 'code_review', reviewer: 'codex' },
    { primary: 'claude', stage: 'plan_review', reviewer: 'codex' },
    { primary: 'claude', stage: 'code_review', reviewer: 'claude' },
  ] as const)(
    'authenticates split $stage by $reviewer for Primary $primary',
    async ({ primary, stage, reviewer }) => {
      const server = new PactPeerToolServer()
      servers.push(server)
      const url = await server.start()
      const task = workflowTask({
        rolePolicy: 'split-stages-v1',
        owner: primary,
        reviewer: primary === 'codex' ? 'claude' : 'codex',
        stage,
        actor: reviewer,
      })
      const receipt = server.beginTurn(reviewer === 'codex' ? 'claude' : 'codex', true, task)
      expect(server.acceptReview({ verdict: 'accepted' }, receipt)).toEqual({ verdict: 'accepted' })
      expect(
        await workflowCall(`${url}/${receipt}`, 'submit_review', { verdict: 'accepted' }),
      ).toMatchObject({ isError: false })
      const foreign = server.beginTurn(reviewer, true, {
        ...task,
        actor: reviewer === 'codex' ? 'claude' : 'codex',
      })
      expect(server.acceptReview({ verdict: 'accepted' }, foreign)).toBeUndefined()
      expect(
        await workflowCall(`${url}/${foreign}`, 'submit_review', { verdict: 'accepted' }),
      ).toMatchObject({ isError: true })
    },
  )

  it.each(['plan_review', 'code_review'] as const)(
    'authenticates %s against the host reviewer and rejects model-supplied authority',
    async (stage) => {
      const server = new PactPeerToolServer()
      servers.push(server)
      const url = await server.start(),
        task = workflowTask({ stage, actor: 'claude' }),
        receipt = server.beginTurn('codex', true, task)
      const valid = { verdict: 'accepted' }
      expect(await workflowCall(`${url}/${receipt}`, 'submit_review', valid)).toEqual({
        isError: false,
        structuredContent: {
          pactReview: { verdict: 'accepted', receipt: server.capabilityReceipt },
        },
      })
      for (const authority of [
        { actor: 'claude' },
        { stage },
        { runId: task.runId },
        { taskId: task.id },
        { inputSequence: 0 },
        { receipt },
      ]) {
        expect(server.acceptReview({ ...valid, ...authority }, receipt)).toBeUndefined()
      }
      expect(await workflowCall(url, 'submit_review', { ...valid, actor: 'claude' })).toEqual({
        isError: true,
        structuredContent: undefined,
      })
      expect(server.acceptReview(valid, randomUUID())).toBeUndefined()
      const wrongActor = server.beginTurn('codex', false, { ...task, actor: 'codex' })
      expect(server.acceptReview(valid, wrongActor)).toBeUndefined()
      expect((await workflowCall(url, 'submit_review', valid)).isError).toBe(true)
    },
  )

  it.each(['plan', 'implement', 'respond', 'repair', 'reply'] as const)(
    'does not admit a review verdict from %s',
    async (stage) => {
      const server = new PactPeerToolServer()
      servers.push(server)
      const url = await server.start(),
        receipt = server.beginTurn('codex', false, workflowTask({ stage, actor: 'claude' }))
      expect(server.acceptReview({ verdict: 'accepted' }, receipt)).toBeUndefined()
      expect((await workflowCall(url, 'submit_review', { verdict: 'accepted' })).isError).toBe(true)
    },
  )

  it('validates bounded question content and requires questions exactly for needs_user', async () => {
    const server = new PactPeerToolServer()
    servers.push(server)
    const url = await server.start(),
      receipt = server.beginTurn(
        'codex',
        false,
        workflowTask({ stage: 'plan_review', actor: 'claude' }),
      )
    expect(
      await workflowCall(url, 'submit_review', {
        verdict: 'needs_user',
        questions: workflowQuestions,
      }),
    ).toEqual({
      isError: false,
      structuredContent: {
        pactReview: {
          verdict: 'needs_user',
          questions: workflowQuestions,
          receipt: server.capabilityReceipt,
        },
      },
    })
    for (const invalid of [
      { verdict: 'needs_user' },
      { verdict: 'accepted', questions: workflowQuestions },
      { verdict: 'needs_user', questions: [] },
      {
        verdict: 'needs_user',
        questions: Array.from({ length: 4 }, () => ({ ...workflowQuestions[0] })),
      },
      { verdict: 'needs_user', questions: [{ ...workflowQuestions[0], prompt: 'x'.repeat(2049) }] },
      {
        verdict: 'needs_user',
        questions: [{ ...workflowQuestions[0], options: [{ label: 'Only option' }] }],
      },
      { verdict: 'needs_user', questions: [{ ...workflowQuestions[0], id: 'q1' }] },
    ])
      expect(server.acceptReview(invalid, receipt)).toBeUndefined()
  })

  it('permits planner questions but never a planner claim that input was processed', async () => {
    const server = new PactPeerToolServer()
    servers.push(server)
    const url = await server.start(),
      receipt = server.beginTurn('claude', false, workflowTask())
    expect(server.acceptInputResult({ outcome: 'processed' }, receipt)).toBeUndefined()
    expect((await workflowCall(url, 'submit_input_result', { outcome: 'processed' })).isError).toBe(
      true,
    )
    expect(
      await workflowCall(url, 'submit_input_result', {
        outcome: 'needs_user',
        questions: workflowQuestions,
      }),
    ).toEqual({
      isError: false,
      structuredContent: {
        pactInputResult: {
          outcome: 'needs_user',
          questions: workflowQuestions,
          receipt: server.capabilityReceipt,
        },
      },
    })
    expect(server.acceptInputResult({ outcome: 'needs_user' }, receipt)).toBeUndefined()
    expect(
      server.acceptInputResult(
        { outcome: 'needs_user', questions: workflowQuestions, actor: 'codex' },
        receipt,
      ),
    ).toBeUndefined()
  })

  it('requires host pending input and a reply stage for processed observations', async () => {
    const server = new PactPeerToolServer()
    servers.push(server)
    const url = await server.start(),
      inputProcessing = { pending: { inputId: randomUUID(), inputSequence: 1 } },
      task = workflowTask({
        kind: 'plan',
        stage: 'reply',
        inputSequence: 1,
        inputProcessing,
      }),
      replyAuth = {
        ...task.authorization!,
        stage: 'reply' as const,
        replyMode: 'read_only' as const,
        inputSequence: 1,
        inputProcessing,
      }
    const receipt = server.beginTurn('claude', false, task, false, undefined, undefined, replyAuth)
    expect(await workflowCall(url, 'submit_input_result', { outcome: 'processed' })).toEqual({
      isError: false,
      structuredContent: {
        pactInputResult: { outcome: 'processed', receipt: server.capabilityReceipt },
      },
    })
    for (const invalid of [
      { outcome: 'processed', questions: workflowQuestions },
      { outcome: 'incomplete' },
      { outcome: 'processed', runId: task.runId },
    ])
      expect(server.acceptInputResult(invalid, receipt)).toBeUndefined()
    const noPending = server.beginTurn(
      'claude',
      false,
      { ...task, inputProcessing: {} },
      false,
      undefined,
      undefined,
      { ...replyAuth, inputProcessing: {} },
    )
    expect(server.acceptInputResult({ outcome: 'processed' }, noPending)).toBeUndefined()
    const notReply = server.beginTurn('claude', false, { ...task, stage: 'implement' })
    expect(server.acceptInputResult({ outcome: 'processed' }, notReply)).toBeUndefined()
    expect((await workflowCall(url, 'submit_input_result', { outcome: 'processed' })).isError).toBe(
      true,
    )
  })

  it('accepts explanation_only on a frozen Phase 1 reply and rejects Open Mode or retired outcomes', async () => {
    const server = new PactPeerToolServer()
    servers.push(server)
    const url = await server.start()
    const inputId = randomUUID()
    const inputProcessing = { pending: { inputId, inputSequence: 1 } }
    const task = workflowTask({
      kind: 'plan',
      stage: 'reply',
      inputSequence: 1,
      inputProcessing,
    })
    const bare = server.beginTurn('claude', false, task)
    expect(
      await workflowCall(`${url}/${bare}`, 'submit_input_result', { outcome: 'explanation_only' }),
    ).toMatchObject({
      isError: true,
    })
    const receipt = server.beginTurn('claude', false, task, false, undefined, undefined, {
      ...task.authorization!,
      stage: 'reply',
      replyMode: 'read_only',
      inputSequence: 1,
      inputProcessing,
      replyIntentBasis: {
        kind: 'explanation_only',
        inputId,
        inputDigest: 'a'.repeat(64),
        priorInputSequence: 0,
        taskRevision: 0,
        askCheckpoint: {
          stage: 'plan',
          actor: 'codex',
          status: 'waiting',
          automation: 'paused',
          pauseReason: 'user',
          inputBasis: {
            inputSequence: 0,
          },
        },
      },
    })
    expect(
      await workflowCall(`${url}/${receipt}`, 'submit_input_result', {
        outcome: 'explanation_only',
      }),
    ).toEqual({
      isError: false,
      structuredContent: {
        pactInputResult: { outcome: 'explanation_only', receipt: server.capabilityReceipt },
      },
    })
    expect(
      await workflowCall(`${url}/${receipt}`, 'submit_input_result', {
        outcome: 'repair_role_request',
      }),
    ).toMatchObject({ isError: true })
    expect(
      await workflowCall(`${url}/${receipt}`, 'submit_input_result', {
        outcome: 'plan_revision_required',
      }),
    ).toMatchObject({ isError: true })
    const openTask = workflowTask({
      kind: 'build',
      openMode: true,
      stage: 'collaborate',
      inputSequence: 1,
      inputProcessing,
    })
    const openReceipt = server.beginTurn('claude', false, openTask)
    expect(
      server.acceptInputResult(
        { outcome: 'needs_user', questions: workflowQuestions },
        openReceipt,
      ),
    ).toBeUndefined()
    expect(
      await workflowCall(`${url}/${openReceipt}`, 'submit_input_result', { outcome: 'processed' }),
    ).toMatchObject({ isError: true })
  })

  it('preserves repeated and conflicting observations for the durable settlement owner instead of consuming a one-shot quota', async () => {
    const server = new PactPeerToolServer()
    servers.push(server)
    const url = await server.start()
    const receipt = server.beginTurn(
      'codex',
      false,
      workflowTask({ stage: 'plan_review', actor: 'claude' }),
    )
    const first = { verdict: 'accepted' },
      conflict = { verdict: 'changes_requested' }
    expect(server.acceptReview(first, receipt)).toEqual(first)
    expect(server.acceptReview(first, receipt)).toEqual(first)
    expect(server.acceptReview(conflict, receipt)).toEqual(conflict)
    expect((await workflowCall(url, 'submit_review', conflict)).structuredContent).toEqual({
      pactReview: { ...conflict, receipt: server.capabilityReceipt },
    })
    const replyProcessing = { pending: { inputId: randomUUID(), inputSequence: 1 } }
    const replyTask = workflowTask({
      kind: 'plan',
      stage: 'reply',
      inputSequence: 1,
      inputProcessing: replyProcessing,
    })
    const reply = server.beginTurn('claude', false, replyTask, false, undefined, undefined, {
      ...replyTask.authorization!,
      stage: 'reply',
      replyMode: 'read_only',
      inputSequence: 1,
      inputProcessing: replyProcessing,
    })
    expect(server.acceptInputResult({ outcome: 'processed' }, reply)).toEqual({
      outcome: 'processed',
    })
    expect(server.acceptInputResult({ outcome: 'processed' }, reply)).toEqual({
      outcome: 'processed',
    })
    expect(
      server.acceptInputResult({ outcome: 'needs_user', questions: workflowQuestions }, reply),
    ).toEqual({ outcome: 'needs_user', questions: workflowQuestions })
  })

  it('revokes review and input receipts at cancellation, retaining no authority in cached tool names', async () => {
    const server = new PactPeerToolServer()
    servers.push(server)
    const url = await server.start(),
      first = server.beginTurn(
        'codex',
        false,
        workflowTask({ stage: 'plan_review', actor: 'claude' }),
      )
    server.endTurn(first)
    expect(server.acceptReview({ verdict: 'accepted' }, first)).toBeUndefined()
    expect((await workflowCall(url, 'submit_review', { verdict: 'accepted' })).isError).toBe(true)
    expect((await fetch(`${url}/${first}`, { method: 'POST', body: '{}' })).status).toBe(404)
    const next = server.beginTurn('claude', false, workflowTask())
    server.endTurn(first)
    expect(
      server.acceptInputResult({ outcome: 'needs_user', questions: workflowQuestions }, next),
    ).toBeDefined()
    server.endTurn(next)
    expect(
      server.acceptInputResult({ outcome: 'needs_user', questions: workflowQuestions }, next),
    ).toBeUndefined()
    expect(
      (
        await workflowCall(url, 'submit_input_result', {
          outcome: 'needs_user',
          questions: workflowQuestions,
        })
      ).isError,
    ).toBe(true)
  })

  it.each(['submit_review', 'submit_input_result'] as const)(
    'rejects delayed %s requests after root replacement',
    async (name) => {
      const server = new PactPeerToolServer()
      servers.push(server)
      const url = await server.start()
      const task =
        name === 'submit_review'
          ? workflowTask({ stage: 'plan_review', actor: 'claude' })
          : workflowTask()
      const args =
        name === 'submit_review'
          ? { verdict: 'accepted' }
          : { outcome: 'needs_user', questions: workflowQuestions }
      server.beginTurn('claude', false, task)
      const body = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      })
      const requests: ClientRequest[] = []
      const replies = Array.from(
        { length: 4 },
        () =>
          new Promise<unknown>((resolve, reject) => {
            const request = httpRequest(
              url,
              { method: 'POST', headers: { 'content-length': Buffer.byteLength(body) } },
              (response) => {
                let text = ''
                response.on('data', (chunk: Buffer) => {
                  text += chunk.toString('utf8')
                })
                response.on('end', () => resolve(JSON.parse(text)))
              },
            )
            request.on('error', reject)
            request.write(body.slice(0, 8))
            requests.push(request)
          }),
      )
      await immediate()
      await immediate()
      expect((await fetch(url, { method: 'POST', body })).status).toBe(429)
      const current = server.beginTurn('claude', false, task)
      for (const request of requests) request.end(body.slice(8))
      expect(
        (await Promise.all(replies)).map((value) => jsonRpcResult(value).result.isError),
      ).toEqual([true, true, true, true])
      expect((await workflowCall(`${url}/${current}`, name, args)).isError).toBe(false)
    },
  )

  it('supports all 4 cutoff source parts (catalog, message, comments, comment) over read_collaboration_source', async () => {
    const server = new PactPeerToolServer()
    servers.push(server)
    const url = await server.start()
    const owner = { runId: randomUUID(), grant: randomUUID() }
    const cutoffId = randomUUID()
    const messageId = randomUUID()
    const commentId = randomUUID()
    server.beginTurn(
      'agy',
      false,
      undefined,
      false,
      owner,
      fixtureSourceReader(owner, (raw) => {
        const parsed = collaborationSourceAnyReadSchema.parse(raw)
        if (parsed.source !== 'cutoff') throw new Error('Expected cutoff source')
        return {
          source: 'cutoff',
          offset: parsed.offset,
          nextOffset: null,
          text: JSON.stringify({ part: parsed.part }),
        }
      }),
    )

    const requests = [
      { ...owner, source: 'cutoff', cutoffId, part: 'catalog', offset: 0 },
      { ...owner, source: 'cutoff', cutoffId, part: 'message', messageId, offset: 0 },
      { ...owner, source: 'cutoff', cutoffId, part: 'comments', messageId, offset: 0 },
      { ...owner, source: 'cutoff', cutoffId, part: 'comment', commentId, offset: 0 },
    ]
    for (const req of requests) {
      // oxlint-disable-next-line no-await-in-loop -- Verify each cutoff part sequentially.
      const res = await callSource(url, req)
      expect(res.value).toMatchObject({
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                source: 'cutoff',
                text: JSON.stringify({ part: req.part }),
                offset: 0,
                nextOffset: null,
                binding: {
                  submitted: 'legacy',
                  callerRunId: owner.runId,
                  grantSha256: createHash('sha256').update(owner.grant).digest('hex'),
                  referenceSha256: null,
                },
              }),
            },
          ],
        },
      })
    }
  })

  it('enforces 4-way Antigravity root authentication, stage-filtered tools/list, exact progressToken confirmation, and immediate endTurn sourceGrant revocation', async () => {
    const server = new PactPeerToolServer()
    servers.push(server)
    const url = await server.start()
    const owner = { runId: randomUUID(), grant: randomUUID() }
    const planTask = workflowTask({ stage: 'plan', owner: 'agy', reviewer: 'codex', actor: 'agy' })
    let current = true
    const receipt = server.beginTurn(
      'codex',
      false,
      planTask,
      true,
      owner,
      fixtureSourceReader(owner, (raw) => {
        const parsed = collaborationSourceAnyReadSchema.parse(raw)
        return { source: parsed.source, offset: parsed.offset, nextOffset: null, text: '[]' }
      }),
      planTask.authorization,
    )
    server.bindAgyNativeRoot(
      owner,
      {
        executorId: 'agy-exec-1',
        bindingGeneration: 1,
        nativeSessionId: 'sid-agy-root',
        trajectoryId: 'traj-root-1',
      },
      () => current,
    )

    // Stage-filtered tools/list in Phase-1 plan mode: exposes read_collaboration_source & publish_session_title, NEVER publish_plan or swap_code_roles!
    const listRes: unknown = await fetch(`${url}/${receipt}`, {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    }).then((r) => r.json())
    const listResult =
      typeof listRes === 'object' && listRes !== null ? Reflect.get(listRes, 'result') : undefined
    const rawListTools =
      typeof listResult === 'object' && listResult !== null
        ? Reflect.get(listResult, 'tools')
        : undefined
    const toolNames = (Array.isArray(rawListTools) ? rawListTools : []).flatMap((t) =>
      typeof t === 'object' && t !== null && typeof Reflect.get(t, 'name') === 'string'
        ? [String(Reflect.get(t, 'name'))]
        : [],
    )
    expect(toolNames).toEqual(['read_collaboration_source', 'publish_session_title'])
    expect(toolNames).not.toContain('publish_plan')
    expect(toolNames).not.toContain('swap_code_roles')

    const callAgy = async (name: string, args: unknown, meta?: unknown) =>
      jsonRpcResult(
        await fetch(`${url}/${receipt}`, {
          method: 'POST',
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name, arguments: args, ...(meta !== undefined ? { _meta: meta } : {}) },
          }),
        }).then((r) => r.json()),
      )

    // 1. Subagent sharing root_conversation_id MUST be rejected!
    expect(
      (
        await callAgy(
          'publish_session_title',
          { title: 'Subagent spoof' },
          {
            'antigravity.google/root_conversation_id': 'sid-agy-root',
            'antigravity.google/conversation_id': 'subagent-child-1',
            progressToken: 'traj-root-1:0',
          },
        )
      ).result.isError,
    ).toBe(true)

    // 2. Missing conversation_id MUST be rejected!
    expect(
      (
        await callAgy(
          'publish_session_title',
          { title: 'Missing conv' },
          {
            'antigravity.google/root_conversation_id': 'sid-agy-root',
            progressToken: 'traj-root-1:1',
          },
        )
      ).result.isError,
    ).toBe(true)

    // 3. Wrong trajectoryId in progressToken MUST be rejected!
    expect(
      (
        await callAgy(
          'publish_session_title',
          { title: 'Wrong trajectory' },
          {
            'antigravity.google/root_conversation_id': 'sid-agy-root',
            'antigravity.google/conversation_id': 'sid-agy-root',
            progressToken: 'foreign-traj:2',
          },
        )
      ).result.isError,
    ).toBe(true)

    // 4. Valid 4-tuple stages outcome, refuses mismatched progressToken fallback, and admits ONLY after exact confirmAgyToolCallCompleted!
    const validTitleCall = await callAgy(
      'publish_session_title',
      { title: 'Verified Agy Title' },
      {
        'antigravity.google/root_conversation_id': 'sid-agy-root',
        'antigravity.google/conversation_id': 'sid-agy-root',
        progressToken: 'traj-root-1:3',
      },
    )
    expect(validTitleCall.result.isError).toBe(false)
    expect(server.acceptSessionTitle({ title: 'Verified Agy Title' }, receipt)).toBeUndefined()
    expect(server.confirmAgyToolCallCompleted('traj-root-1:999', receipt)).toBe(false)
    expect(server.acceptSessionTitle({ title: 'Verified Agy Title' }, receipt)).toBeUndefined()
    expect(server.confirmAgyToolCallCompleted('traj-root-1:3', receipt)).toBe(true)
    expect(server.acceptSessionTitle({ title: 'Verified Agy Title' }, receipt)).toBe(
      'Verified Agy Title',
    )

    // 5. Valid source read succeeds during active Turn, and endTurn immediately revokes sourceGrant!
    const validRead: unknown = await fetch(`${url}/${receipt}`, {
      method: 'POST',
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'read_collaboration_source',
          arguments: { ...owner, source: 'inputs', offset: 0 },
          _meta: {
            'antigravity.google/root_conversation_id': 'sid-agy-root',
            'antigravity.google/conversation_id': 'sid-agy-root',
            progressToken: 'traj-root-1:4',
          },
        },
      }),
    }).then((r) => r.json())
    const validReadResult =
      typeof validRead === 'object' && validRead !== null
        ? Reflect.get(validRead, 'result')
        : undefined
    expect(
      typeof validReadResult === 'object' && validReadResult !== null
        ? Reflect.get(validReadResult, 'isError')
        : undefined,
    ).toBeUndefined()

    server.endTurn(receipt)
    expect(server.hasSourceGrant()).toBe(false)
    current = false
  })

  it('rejects stale roots, legacy-only conversation_id, unformatted progressTokens, and unconfirmed peer proposals on Antigravity turns', async () => {
    const server = new PactPeerToolServer()
    servers.push(server)
    server.setExpectedTarget('codex')
    const url = await server.start()
    const owner = { runId: randomUUID(), grant: randomUUID() }
    let current = true
    const receipt = server.beginTurn('codex', true, undefined, true, owner)
    server.bindAgyNativeRoot(
      owner,
      {
        executorId: 'agy-exec-2',
        bindingGeneration: 2,
        nativeSessionId: 'sid-agy-current',
        trajectoryId: 'traj-current-2',
      },
      () => current,
    )

    const callTool = async (name: string, args: unknown, meta?: unknown) =>
      jsonRpcResult(
        await fetch(`${url}/${receipt}`, {
          method: 'POST',
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 10,
            method: 'tools/call',
            params: { name, arguments: args, ...(meta !== undefined ? { _meta: meta } : {}) },
          }),
        }).then((r) => r.json()),
      )

    // 1. Stale root_conversation_id rejected
    expect(
      (
        await callTool(
          'publish_session_title',
          { title: 'Stale root' },
          {
            'antigravity.google/root_conversation_id': 'sid-agy-stale',
            'antigravity.google/conversation_id': 'sid-agy-stale',
            progressToken: 'traj-current-2:0',
          },
        )
      ).result.isError,
    ).toBe(true)

    // 2. Legacy conversation_id without antigravity.google/conversation_id rejected
    expect(
      (
        await callTool(
          'publish_session_title',
          { title: 'Legacy meta only' },
          {
            'antigravity.google/root_conversation_id': 'sid-agy-current',
            conversation_id: 'sid-agy-current',
            progressToken: 'traj-current-2:1',
          },
        )
      ).result.isError,
    ).toBe(true)

    // 3. Unformatted progressToken (missing :<stepIndex>) rejected
    expect(
      (
        await callTool(
          'publish_session_title',
          { title: 'Unformatted token' },
          {
            'antigravity.google/root_conversation_id': 'sid-agy-current',
            'antigravity.google/conversation_id': 'sid-agy-current',
            progressToken: 'traj-current-2',
          },
        )
      ).result.isError,
    ).toBe(true)

    // 4. Valid 4-tuple stages session title, but missing completion token withholds acceptance
    const stagedTitle = await callTool(
      'publish_session_title',
      { title: 'Check concurrency invariants' },
      {
        'antigravity.google/root_conversation_id': 'sid-agy-current',
        'antigravity.google/conversation_id': 'sid-agy-current',
        progressToken: 'traj-current-2:5',
      },
    )
    expect(stagedTitle.result.isError).toBe(false)
    expect(
      server.acceptSessionTitle({ title: 'Check concurrency invariants' }, receipt),
    ).toBeUndefined()
    expect(server.confirmAgyToolCallCompleted('traj-current-2:5', receipt)).toBe(true)
    expect(server.acceptSessionTitle({ title: 'Check concurrency invariants' }, receipt)).toBe(
      'Check concurrency invariants',
    )

    // 5. Once root current() flips false, subsequent calls are rejected immediately
    current = false
    expect(
      (
        await callTool(
          'publish_session_title',
          { title: 'Late title' },
          {
            'antigravity.google/root_conversation_id': 'sid-agy-current',
            'antigravity.google/conversation_id': 'sid-agy-current',
            progressToken: 'traj-current-2:6',
          },
        )
      ).result.isError,
    ).toBe(true)
    server.endTurn(receipt)
  })

  it('sanitizes submit_review findings deterministically and enforces Codex pactReview findings equality', async () => {
    const server = new PactPeerToolServer()
    servers.push(server)
    const url = await server.start()
    const receipt = server.beginTurn(
      'codex',
      false,
      workflowTask({ stage: 'code_review', actor: 'codex', reviewer: 'codex', owner: 'claude' }),
    )

    const rawArgs = {
      verdict: 'changes_requested',
      findings: [
        {
          severity: 'low',
          blocking: false,
          title: 'Minor note',
          body: 'Non-blocking suggestion.',
        },
        {
          severity: 'critical',
          blocking: true,
          title: 'Root escape',
          body: 'Symlink escapes effectiveCwd.',
          confidence: 0.91234,
          location: { file: './src/reader.ts', startLine: 10 },
          extraModelKey: 'ignored',
        },
        {
          severity: 'high',
          blocking: true,
          title: 'Missing body dropped',
        },
      ],
    }

    const callResult = await workflowCall(url, 'submit_review', rawArgs)
    expect(callResult.isError).toBe(false)
    expect(callResult.structuredContent && typeof callResult.structuredContent === 'object').toBe(
      true,
    )
    const pactReview: unknown =
      callResult.structuredContent && typeof callResult.structuredContent === 'object'
        ? Reflect.get(callResult.structuredContent, 'pactReview')
        : undefined
    expect(pactReview && typeof pactReview === 'object').toBe(true)
    if (!pactReview || typeof pactReview !== 'object') return
    expect(pactReview).toMatchObject({
      verdict: 'changes_requested',
      receipt: server.capabilityReceipt,
      findingsMeta: { truncated: false, droppedCount: 1 },
      findings: [
        {
          id: 'f1',
          severity: 'critical',
          blocking: true,
          title: 'Root escape',
          confidence: 0.912,
          location: { file: 'src/reader.ts', startLine: 10, endLine: 10 },
        },
        {
          id: 'f2',
          severity: 'low',
          blocking: false,
          title: 'Minor note',
        },
      ],
    })

    // Reordered nested object keys in pactReview MUST still be accepted (key order is non-semantic).
    const reorderedReceipt = {
      receipt: server.capabilityReceipt,
      findingsMeta: { droppedCount: 1, truncated: false },
      findings: [
        {
          location: { endLine: 10, startLine: 10, file: 'src/reader.ts' },
          confidence: 0.912,
          body: 'Symlink escapes effectiveCwd.',
          title: 'Root escape',
          blocking: true,
          severity: 'critical',
          id: 'f1',
        },
        {
          body: 'Non-blocking suggestion.',
          title: 'Minor note',
          blocking: false,
          severity: 'low',
          id: 'f2',
        },
      ],
      verdict: 'changes_requested',
    }
    const captured: unknown[] = []
    applyCodexWorkflowMcpToolCall({
      item: {
        type: 'mcpToolCall',
        server: 'pact_peer',
        tool: 'submit_review',
        status: 'completed',
        error: null,
        arguments: rawArgs,
        result: { isError: false, structuredContent: { pactReview: reorderedReceipt } },
      },
      peerServerName: 'pact_peer',
      peerToolServer: server,
      peerReceipt: receipt,
      runId: 'run-1',
      capturePlan: () => undefined,
      captureRetainedPlan: () => undefined,
      captureInputResult: () => undefined,
      captureReview: (verdict) => captured.push(verdict),
    })
    expect(captured).toHaveLength(1)

    // Tampered findings, swapped array order, altered droppedCount, or isError: true MUST be rejected!
    const tamperedCases: unknown[] = [
      { isError: false, structuredContent: { pactReview: { ...pactReview, findings: undefined } } },
      {
        isError: false,
        structuredContent: {
          pactReview: {
            ...reorderedReceipt,
            findings: [...reorderedReceipt.findings].toReversed(),
          },
        },
      },
      {
        isError: false,
        structuredContent: {
          pactReview: {
            ...reorderedReceipt,
            findingsMeta: { droppedCount: 2, truncated: false },
          },
        },
      },
      {
        isError: false,
        structuredContent: {
          pactReview: {
            ...reorderedReceipt,
            spoofedExtraKey: true,
          },
        },
      },
      { isError: true, structuredContent: { pactReview: reorderedReceipt } },
    ]
    for (const badResult of tamperedCases) {
      const tamperedCaptured: unknown[] = []
      applyCodexWorkflowMcpToolCall({
        item: {
          type: 'mcpToolCall',
          server: 'pact_peer',
          tool: 'submit_review',
          status: 'completed',
          error: null,
          arguments: rawArgs,
          result: badResult,
        },
        peerServerName: 'pact_peer',
        peerToolServer: server,
        peerReceipt: receipt,
        runId: 'run-1',
        capturePlan: () => undefined,
        captureRetainedPlan: () => undefined,
        captureInputResult: () => undefined,
        captureReview: (verdict) => tamperedCaptured.push(verdict),
      })
      expect(tamperedCaptured).toHaveLength(0)
    }

    // Unknown top-level keys remain strictly rejected.
    expect(
      (await workflowCall(url, 'submit_review', { ...rawArgs, actor: 'claude' })).isError,
    ).toBe(true)

    server.endTurn(receipt)
  })

  it('S3-F4 / S4-F4: isolates 4 independent endpoint tokens, hides Lead workflow/delegation tools on Side Chat, authenticates publish_plan native root, and accepts 3rd-CLI Open Mode code_review', async () => {
    const server = new PactPeerToolServer()
    servers.push(server)
    const leadUrl = await server.start(PACT_MCP_SERVER_NAMES.lead)
    const sideChatUrl = await server.start(PACT_MCP_SERVER_NAMES.lead, { sideChat: true })
    const reviewUrl = await server.start(PACT_MCP_SERVER_NAMES.specialistReview)
    const sourceUrl = await server.start(PACT_MCP_SERVER_NAMES.specialistSource)

    // 1. All 4 endpoints must have distinct random tokens; swapping path suffix across tokens MUST return 404!
    const leadToken = new URL(leadUrl).pathname.split('/')[1]!
    const sideChatToken = new URL(sideChatUrl).pathname.split('/')[1]!
    const reviewToken = new URL(reviewUrl).pathname.split('/')[1]!
    const sourceToken = new URL(sourceUrl).pathname.split('/')[1]!
    const origin = new URL(leadUrl).origin
    expect(new Set([leadToken, sideChatToken, reviewToken, sourceToken]).size).toBe(4)

    for (const crossUrl of [
      `${origin}/${sourceToken}/${PACT_MCP_SERVER_NAMES.lead}`,
      `${origin}/${reviewToken}/${PACT_MCP_SERVER_NAMES.lead}`,
      `${origin}/${sideChatToken}/${PACT_MCP_SERVER_NAMES.specialistReview}`,
      `${origin}/${leadToken}/${PACT_MCP_SERVER_NAMES.specialistSource}`,
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- Verify each forged cross-tier URL sequentially.
      const res = await fetch(crossUrl, {
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })
      expect(res.status).toBe(404)
    }

    // 2. Side Chat endpoint physically omits delegate_role & Lead workflow tools from tools/list,
    //    while keeping read_collaboration_source and publish_session_title.
    const sideReceipt = server.beginTurn(
      'claude',
      false,
      undefined,
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        serverTier: PACT_MCP_SERVER_NAMES.lead,
        sideChat: true,
        roleId: LEAD_ROLE_ID,
        subagentDepth: 0,
        enqueueDelegation: () => ({
          ok: true,
          delegationId: randomUUID(),
          targetRoleSlug: 'advisor',
          status: 'queued_on_turn',
          idempotentReplay: false,
        }),
      },
    )
    const sideListRaw: unknown = await fetch(sideChatUrl, {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    }).then((r) => r.json())
    const sideResult =
      typeof sideListRaw === 'object' && sideListRaw !== null
        ? Reflect.get(sideListRaw, 'result')
        : undefined
    const sideTools =
      typeof sideResult === 'object' && sideResult !== null
        ? Reflect.get(sideResult, 'tools')
        : undefined
    const sideToolNames = (Array.isArray(sideTools) ? sideTools : []).flatMap((t) =>
      typeof t === 'object' && t !== null && typeof Reflect.get(t, 'name') === 'string'
        ? [String(Reflect.get(t, 'name'))]
        : [],
    )
    expect(sideToolNames).toEqual(['read_collaboration_source', 'publish_session_title'])
    expect(sideToolNames).not.toContain('delegate_role')
    expect(sideToolNames).not.toContain('publish_plan')
    server.endTurn(sideReceipt)

    // 3. publish_plan requires verified Codex native turn root when requireNativeTurnRoot=true
    const openTask = {
      ...workflowTask({ stage: 'collaborate', owner: 'codex', reviewer: 'claude', actor: 'codex' }),
      openMode: true as const,
      planVersion: 1,
    }
    const openAuth = {
      ...openTask.authorization!,
      stage: 'collaborate' as const,
      roleId: LEAD_ROLE_ID,
    }
    const planReceipt = server.beginTurn(
      'claude',
      false,
      openTask,
      false,
      undefined,
      undefined,
      openAuth,
      undefined,
      {
        serverTier: PACT_MCP_SERVER_NAMES.lead,
        sideChat: false,
        roleId: LEAD_ROLE_ID,
        subagentDepth: 0,
        requireNativeTurnRoot: true,
      },
    )
    server.bindNativeTurnRoot(
      planReceipt,
      { executorId: 'exec-1', threadId: 'th-lead-root', turnId: 'turn-root-1' },
      () => true,
    )
    // Spoofed/missing native root metadata MUST be rejected
    const spoofPlan = jsonRpcResult(
      await fetch(leadUrl, {
        method: 'POST',
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'publish_plan',
            arguments: { text: '# Spoofed Plan', offset: 0, complete: true },
            _meta: {
              threadId: 'th-foreign-child',
              'x-codex-turn-metadata': { thread_id: 'th-foreign-child', turn_id: 'turn-child' },
            },
          },
        }),
      }).then((r) => r.json()),
    )
    expect(spoofPlan.result.isError).toBe(true)
    expect(server.acceptPublishedPlan(planReceipt)).toBeUndefined()

    // Exact matching Codex root metadata succeeds
    const validPlan = jsonRpcResult(
      await fetch(leadUrl, {
        method: 'POST',
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'publish_plan',
            arguments: { text: '# Verified Open Plan', offset: 0, complete: true },
            _meta: {
              threadId: 'th-lead-root',
              'x-codex-turn-metadata': { thread_id: 'th-lead-root', turn_id: 'turn-root-1' },
            },
          },
        }),
      }).then((r) => r.json()),
    )
    expect(validPlan.result.isError).toBe(false)
    // R6-F4: HTTP publish_plan only validates/stages; commitPublishedPlanChunk commits on item/completed.
    expect(server.acceptPublishedPlan(planReceipt)).toBeUndefined()
    expect(
      server.commitPublishedPlanChunk(
        { text: '# Verified Open Plan', offset: 0, complete: true },
        planReceipt,
      ),
    ).toBe(true)
    expect(server.acceptPublishedPlan(planReceipt)).toBe('# Verified Open Plan')
    server.endTurn(planReceipt)

    // R6-F1: Specialist review endpoint supports submit_input_result when Phase 1 stage='reply' routes to specialist reviewer.
    const specialistReplyInputId = randomUUID()
    const specialistReplyTask = workflowTask({
      kind: 'plan',
      stage: 'reply',
      owner: 'codex',
      reviewer: 'claude',
      actor: 'claude',
      inputSequence: 1,
      inputProcessing: {
        pending: {
          inputId: specialistReplyInputId,
          inputSequence: 1,
        },
      },
    })
    const specialistReplyAuth = {
      runId: randomUUID(),
      taskId: specialistReplyTask.id,
      taskRevision: specialistReplyTask.revision,
      stage: 'reply' as const,
      actor: 'claude' as const,
      inputSequence: 1,
      inputProcessing: specialistReplyTask.inputProcessing,
    }
    const specialistReplyReceipt = server.beginTurn(
      'claude',
      false,
      specialistReplyTask,
      false,
      undefined,
      undefined,
      specialistReplyAuth,
      undefined,
      {
        serverTier: PACT_MCP_SERVER_NAMES.specialistReview,
        roleId: randomUUID(),
        subagentDepth: 0,
      },
    )
    const specialistInputListRaw: unknown = await fetch(reviewUrl, {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 41, method: 'tools/list' }),
    }).then((r) => r.json())
    const specialistListResult =
      specialistInputListRaw && typeof specialistInputListRaw === 'object'
        ? Reflect.get(specialistInputListRaw, 'result')
        : undefined
    const specialistTools =
      specialistListResult && typeof specialistListResult === 'object'
        ? Reflect.get(specialistListResult, 'tools')
        : undefined
    const specialistListedNames = Array.isArray(specialistTools)
      ? specialistTools.map((t) =>
          t && typeof t === 'object' ? Reflect.get(t, 'name') : undefined,
        )
      : []
    expect(specialistListedNames).toContain('submit_input_result')
    const specialistInputRes = jsonRpcResult(
      await fetch(reviewUrl, {
        method: 'POST',
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 42,
          method: 'tools/call',
          params: {
            name: 'submit_input_result',
            arguments: { outcome: 'processed' },
          },
        }),
      }).then((r) => r.json()),
    )
    expect(specialistInputRes.result.isError).toBe(false)
    expect(server.acceptInputResult({ outcome: 'processed' }, specialistReplyReceipt)).toEqual({
      outcome: 'processed',
    })
    server.endTurn(specialistReplyReceipt)

    // 4. S4-F4: Open Mode code_review by a 3rd-CLI custom role (actor='agy', reviewer='claude') accepts submit_review
    const thirdCliReviewBase = workflowTask({
      kind: 'review',
      stage: 'code_review',
      owner: 'codex',
      reviewer: 'claude',
      actor: 'agy',
    })
    const thirdCliReviewTask = {
      ...thirdCliReviewBase,
      openMode: true as const,
      reviewerRoleId: randomUUID(),
      reviewerRoleSlug: 'sec-rev',
      authorization: {
        ...thirdCliReviewBase.authorization!,
        stage: 'code_review' as const,
        actor: 'agy' as const,
      },
    }
    const reviewReceipt = server.beginTurn(
      'claude',
      false,
      thirdCliReviewTask,
      false,
      undefined,
      undefined,
      thirdCliReviewTask.authorization,
      undefined,
      {
        serverTier: PACT_MCP_SERVER_NAMES.specialistReview,
        roleId: thirdCliReviewTask.reviewerRoleId,
        subagentDepth: 0,
      },
    )
    const thirdCliVerdict = jsonRpcResult(
      await fetch(reviewUrl, {
        method: 'POST',
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: {
            name: 'submit_review',
            arguments: { verdict: 'accepted' },
          },
        }),
      }).then((r) => r.json()),
    )
    expect(thirdCliVerdict.result.isError).toBe(false)
    expect(server.acceptReview({ verdict: 'accepted' }, reviewReceipt)).toMatchObject({
      verdict: 'accepted',
    })
    server.endTurn(reviewReceipt)
  })
})
