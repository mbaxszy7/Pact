import { Agent as HttpAgent, request as httpRequest, type ClientRequest } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'

import { PactPeerToolServer } from './pact-peer-tool-server.js'

const REQUEST_BYTES = 64 * 1024
const requests = new Set<ClientRequest>()

function trackRequest(request: ClientRequest): ClientRequest {
  requests.add(request)
  request.once('close', () => requests.delete(request))
  return request
}

interface RpcReply {
  status: number
  body: Record<string, unknown> | undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function postJson(url: string, message: unknown): Promise<RpcReply> {
  return postPayload(url, JSON.stringify(message))
}

function postPayload(url: string, payload: string, chunked = false): Promise<RpcReply> {
  return new Promise((resolveReply, reject) => {
    let settled = false
    const finish = (error?: Error, reply?: RpcReply): void => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      if (error) reject(error)
      else resolveReply(reply!)
    }
    const request = trackRequest(
      httpRequest(
        url,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(chunked ? {} : { 'content-length': Buffer.byteLength(payload) }),
          },
        },
        (response) => {
          const chunks: Buffer[] = []
          response.on('data', (chunk: Buffer) => chunks.push(chunk))
          response.on('error', (error) => finish(error))
          response.on('aborted', () => finish(new Error('The HTTP response was aborted.')))
          response.on('end', () => {
            let body: Record<string, unknown> | undefined
            try {
              const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
              body = isRecord(parsed) ? parsed : undefined
            } catch {
              body = undefined
            }
            finish(undefined, { status: response.statusCode ?? 0, body })
          })
        },
      ),
    )
    // A client deadline fails the probe; it must never masquerade as server rejection.
    const deadline = setTimeout(
      () => request.destroy(new Error('HTTP probe deadline exceeded.')),
      5_000,
    )
    request.on('error', (error) => finish(error))
    if (chunked) request.write(payload.slice(0, Math.floor(payload.length / 2)))
    const remaining = chunked ? payload.slice(Math.floor(payload.length / 2)) : payload
    request.end(remaining)
  })
}

let callId = 0

function callTool(url: string, args: unknown, name = 'publish_session_title'): Promise<RpcReply> {
  callId += 1
  return postJson(url, {
    jsonrpc: '2.0',
    id: `call-${callId}`,
    method: 'tools/call',
    params: { name, arguments: args },
  })
}

function resultOf(reply: RpcReply): Record<string, unknown> {
  const result = reply.body?.result
  return isRecord(result) ? result : {}
}

function resultText(reply: RpcReply): string | undefined {
  const content = resultOf(reply).content
  if (!Array.isArray(content)) return undefined
  const first: unknown = content[0]
  if (!first || typeof first !== 'object') return undefined
  const text = Reflect.get(first, 'text')
  return typeof text === 'string' ? text : undefined
}

function titleReceipt(reply: RpcReply): { accepted?: boolean; receipt?: string } | undefined {
  const structured = resultOf(reply).structuredContent
  if (!structured || typeof structured !== 'object') return undefined
  const title = Reflect.get(structured, 'pactSessionTitle')
  if (!isRecord(title)) return undefined
  const { accepted, receipt } = title
  if (typeof accepted !== 'boolean' || typeof receipt !== 'string') return undefined
  return { accepted, receipt }
}

const started: PactPeerToolServer[] = []

async function startServer(
  requestTitle = true,
): Promise<{ server: PactPeerToolServer; url: string; receipt: string }> {
  const server = new PactPeerToolServer()
  started.push(server)
  const url = await server.start()
  const receipt = server.beginTurn('claude', false, undefined, requestTitle)
  return { server, url, receipt }
}

function holdConnection(url: string): ClientRequest {
  const request = trackRequest(
    httpRequest(url, { method: 'POST', headers: { 'content-length': '1000' } }),
  )
  request.on('error', () => undefined)
  request.write('{"jsonrpc":"2.0"')
  return request
}

function paddedListRequest(bytes: number): string {
  const empty = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', padding: '' })
  const payload = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/list',
    padding: 'x'.repeat(bytes - Buffer.byteLength(empty)),
  })
  expect(Buffer.byteLength(payload)).toBe(bytes)
  return payload
}

async function expectHttpStatus(url: string, status: number): Promise<void> {
  await expect
    .poll(
      async () => {
        const reply = await postJson(url, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
        return reply.status
      },
      { interval: 20, timeout: 2_000 },
    )
    .toBe(status)
}

afterEach(async () => {
  for (const request of requests) request.destroy()
  await Promise.all(started.splice(0).map((server) => server.dispose()))
})

describe('PactPeerToolServer transport and admission', () => {
  it('exposes the tool and validates arguments without consuming root Turn admission', async () => {
    const { server, url, receipt } = await startServer()
    const listed = await postJson(url, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    const tools = resultOf(listed).tools
    expect(Array.isArray(tools)).toBe(true)
    if (!Array.isArray(tools)) throw new Error('Expected a tools array.')
    const tool: unknown = tools.find(
      (entry: unknown) => isRecord(entry) && entry.name === 'publish_session_title',
    )
    if (!isRecord(tool)) throw new Error('Session title Tool was not listed.')
    expect(tool.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    })

    const accepted = await callTool(url, { title: 'Audit transport safety' })
    expect(accepted.status).toBe(200)
    expect(resultOf(accepted).isError).toBe(false)
    expect(resultText(accepted)).toContain('Title validated')
    expect(titleReceipt(accepted)).toEqual({ accepted: true, receipt: server.capabilityReceipt })
    expect(server.acceptSessionTitle({ title: 'Audit transport safety' }, receipt)).toBe(
      'Audit transport safety',
    )
  })

  it('rejects duplicate root completion, not validated HTTP requests', async () => {
    const { server, url, receipt } = await startServer()
    const first = await callTool(url, { title: 'First title' })
    expect(titleReceipt(first)).toEqual({ accepted: true, receipt: server.capabilityReceipt })
    const second = await callTool(url, { title: 'Second title' })
    expect(resultOf(second).isError).toBe(false)
    expect(server.acceptSessionTitle({ title: 'First title' }, receipt)).toBe('First title')
    expect(server.acceptSessionTitle({ title: 'First title' }, receipt)).toBeUndefined()
  })

  it('mints a fresh receipt for each new Turn', async () => {
    const { server, url, receipt: first } = await startServer()
    await callTool(url, { title: 'Initial title' })
    const second = server.beginTurn('claude', false, undefined, true)
    expect(second).not.toBe(first)
    const call = await callTool(url, { title: 'Next title' })
    expect(titleReceipt(call)).toEqual({ accepted: true, receipt: server.capabilityReceipt })
    expect(server.acceptSessionTitle({ title: 'Next title' }, first)).toBeUndefined()
    expect(server.acceptSessionTitle({ title: 'Next title' }, second)).toBe('Next title')
  })

  it('rejects disallowed Turns, unknown tools and missing Turns', async () => {
    const { server, url } = await startServer()
    server.beginTurn('claude', false, undefined, false)
    const disallowed = await callTool(url, { title: 'Not allowed' })
    expect(resultText(disallowed)).toContain('Invalid or unavailable Session title')
    const unknown = await callTool(url, { title: 'Not allowed' }, 'other_tool')
    expect(resultText(unknown)).toContain('Unsupported Pact Tool')
    const bare = new PactPeerToolServer()
    started.push(bare)
    const bareUrl = await bare.start()
    const none = await callTool(bareUrl, { title: 'Missing turn' })
    expect(resultText(none)).toContain('Invalid or unavailable Session title')
  })

  it('recovers concurrency slots when held connections close', async () => {
    const { url } = await startServer()
    const held = [
      holdConnection(url),
      holdConnection(url),
      holdConnection(url),
      holdConnection(url),
    ]
    await expectHttpStatus(url, 429)
    for (const request of held) request.destroy()
    await expectHttpStatus(url, 200)
    const accepted = await callTool(url, { title: 'Recovered slot' })
    expect(accepted.status).toBe(200)
    expect(titleReceipt(accepted)?.accepted).toBe(true)
  })

  it('accepts exactly 64 KiB and refuses a declared body one byte larger', async () => {
    const { url } = await startServer()
    for (const chunked of [false, true]) {
      // oxlint-disable-next-line no-await-in-loop -- Verify each encoding independently against the same byte budget.
      const accepted = await postPayload(url, paddedListRequest(REQUEST_BYTES), chunked)
      expect(accepted.status).toBe(200)
      expect(Array.isArray(resultOf(accepted).tools)).toBe(true)
    }
    const refused = await postPayload(url, paddedListRequest(REQUEST_BYTES + 1))
    expect(refused.status).toBe(413)
  })

  it('rejects chunked bodies one byte over 64 KiB without leaking slots', async () => {
    const { url } = await startServer()
    for (let index = 0; index < 5; index += 1)
      // oxlint-disable-next-line no-await-in-loop -- Sequential refusals expose leaked slots after more than four requests.
      await expect(
        postPayload(url, paddedListRequest(REQUEST_BYTES + 1), true),
      ).rejects.toMatchObject({ code: 'ECONNRESET' })
    await expectHttpStatus(url, 200)
    const accepted = await callTool(url, { title: 'Post chunked rejection' })
    expect(accepted.status).toBe(200)
    expect(titleReceipt(accepted)?.accepted).toBe(true)
  })

  it('reclaims all four slots after the real server timeout', async () => {
    const { url } = await startServer()
    const began = Date.now()
    const held = Array.from({ length: 4 }, () => holdConnection(url))
    const closed = held.map(
      (request) =>
        new Promise<void>((resolveClosed) => {
          request.once('close', resolveClosed)
        }),
    )
    await expectHttpStatus(url, 429)
    // No client destroy or fake clock: closure must come from the server's 10s deadline.
    await Promise.all(closed)
    expect(Date.now() - began).toBeGreaterThanOrEqual(9_500)
    await expectHttpStatus(url, 200)
    const accepted = await callTool(url, { title: 'Reclaimed slot' })
    expect(titleReceipt(accepted)?.accepted).toBe(true)
  }, 15_000)

  it('closes the endpoint promptly on dispose even with an idle HTTP keep-alive socket', async () => {
    const server = new PactPeerToolServer()
    started.push(server)
    const url = await server.start()
    expect(server.beginTurn('claude', false, undefined, true)).toBeTruthy()
    const agent = new HttpAgent({ keepAlive: true, keepAliveMsecs: 30_000 })
    try {
      await new Promise<void>((resolveReq, rejectReq) => {
        const req = httpRequest(
          url,
          {
            method: 'POST',
            agent,
            headers: { 'content-type': 'application/json', connection: 'keep-alive' },
          },
          (res) => {
            res.resume()
            res.once('end', resolveReq)
          },
        )
        req.once('error', rejectReq)
        req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))
      })
      const startedDisposeAt = Date.now()
      await server.dispose()
      expect(Date.now() - startedDisposeAt).toBeLessThan(2_000)
    } finally {
      agent.destroy()
    }
    await expect(callTool(url, { title: 'Closed endpoint' })).rejects.toThrow(/ECONNREFUSED/u)
  })
})
