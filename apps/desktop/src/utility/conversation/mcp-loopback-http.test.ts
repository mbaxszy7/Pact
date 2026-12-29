import {
  createServer,
  request as httpRequest,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http'
import { connect } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'

import { endEmptyResponse, McpLoopbackHttp, type JsonRpcRequest } from './mcp-loopback-http'
import { PactPeerToolServer } from './pact-peer-tool-server'

const servers: HttpServer[] = []

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!
    srv.closeAllConnections()
    // oxlint-disable-next-line no-await-in-loop -- Sequential cleanup of ephemeral loopback servers.
    await new Promise<void>((resolve) => srv.close(() => resolve()))
  }
})

async function startServer(
  handler: (rpc: JsonRpcRequest, settle: () => void, res: ServerResponse) => void,
  maxRequests = 2,
): Promise<{ url: string; port: number }> {
  const transport = new McpLoopbackHttp({
    requestBytes: 1024,
    maxRequests,
    timeoutMs: 2_000,
    unrefTimeout: true,
    decode: (body) => new TextDecoder('utf-8', { fatal: true }).decode(body),
    reply: (response, body) => {
      if (response.destroyed || response.writableEnded || response.headersSent) return
      const payload = Buffer.from(JSON.stringify(body), 'utf8')
      response.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': String(payload.length),
      })
      response.end(payload)
    },
  })
  const server = createServer((req, res) => {
    transport.handle(req, res, (rpc, settle) => handler(rpc, settle, res))
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected TCP port')
  return { url: `http://127.0.0.1:${address.port}/token`, port: address.port }
}

describe('W7 McpLoopbackHttp admission & slot reclamation', () => {
  it('reclaims slots on synchronous dispatch throws and returns HTTP 500 without leaking capacity', async () => {
    let callCount = 0
    const { url } = await startServer((rpc, settle) => {
      callCount += 1
      if (rpc.method === 'boom') {
        throw new Error('sync dispatch failure')
      }
      settle()
    }, 2)

    // 4 consecutive sync throws exceed maxRequests=2 -> would deadlock on 3rd request if slots leaked.
    for (let i = 0; i < 4; i += 1) {
      // oxlint-disable-next-line no-await-in-loop -- Sequential verification of slot reclamation.
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'boom' }),
      })
      expect(res.status).toBe(500)
    }
    expect(callCount).toBe(4)

    // Subsequent normal request succeeds cleanly (proving activeRequests returned to 0).
    let okSettled = false
    const { url: url2 } = await startServer((_rpc, settle) => {
      okSettled = true
      settle()
    }, 1)
    const abortRes = await fetch(url2, { method: 'GET' })
    expect(abortRes.status).toBe(405)
    expect(okSettled).toBe(false)
  })

  it('reclaims slots after early client disconnect, oversized body, and control-slot rejections while admitting notifications/cancelled', async () => {
    const pendingSettles: Array<{ settle: () => void; res: ServerResponse }> = []
    let cancelReceived = false
    const { url, port } = await startServer((rpc, settle, res) => {
      if (rpc.method === 'notifications/cancelled') {
        cancelReceived = true
        endEmptyResponse(res, 202)
        settle()
        return
      }
      pendingSettles.push({ settle, res })
    }, 1)

    // 1. Early disconnect before body finishes must reclaim the single normal slot.
    await new Promise<void>((resolve) => {
      const sock = connect(port, '127.0.0.1', () => {
        sock.write(
          'POST /token HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 50\r\n\r\n{"jsonrpc":"2.0"',
        )
        setTimeout(() => {
          sock.destroy()
          resolve()
        }, 30)
      })
    })
    await new Promise((r) => setTimeout(r, 40))

    // 2. Oversized declared body rejected with 413 without leaking slot.
    const bigRes = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'x'.repeat(2048),
    })
    expect(bigRes.status).toBe(413)

    // 3. Occupy the single normal slot with a hanging request (we keep response open until settled).
    const hangingController = new AbortController()
    const hangingPromise = fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call' }),
      signal: hangingController.signal,
    }).catch(() => undefined)
    await new Promise((r) => setTimeout(r, 50))
    expect(pendingSettles).toHaveLength(1)

    // 4. While normal slot is saturated, non-cancel & invalid JSON hit control slot -> 429 & reclaim control slots.
    for (let i = 0; i < 4; i += 1) {
      // oxlint-disable-next-line no-await-in-loop -- Verifies 2 control slots are reclaimed every time.
      const nonCancel = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body:
          i % 2 === 0
            ? JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call' })
            : '{invalid json',
      })
      expect(nonCancel.status).toBe(429)
    }

    // 5. Genuine notifications/cancelled notification IS admitted via control slot.
    const cancelRes = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 1 },
      }),
    })
    expect(cancelRes.status).toBe(202)
    expect(cancelReceived).toBe(true)

    // Clean up hanging request.
    const pending = pendingSettles.pop()!
    endEmptyResponse(pending.res, 202)
    pending.settle()
    hangingController.abort()
    await hangingPromise
  })

  it('Shard C-A2: reclaims slot cleanly when parse-error reply callback throws synchronously', async () => {
    let throwOnReply = true
    const transport = new McpLoopbackHttp({
      requestBytes: 1024,
      maxRequests: 1,
      timeoutMs: 2_000,
      unrefTimeout: true,
      decode: (body) => new TextDecoder('utf-8', { fatal: true }).decode(body),
      reply: (response, body) => {
        if (throwOnReply) {
          response.destroy()
          throw new Error('sync reply failure')
        }
        const payload = Buffer.from(JSON.stringify(body), 'utf8')
        response.writeHead(200, { 'Content-Type': 'application/json' }).end(payload)
      },
    })
    const server = createServer((req, res) => {
      transport.handle(req, res, (_rpc, settle) => {
        res.writeHead(200).end('ok')
        settle()
      })
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('Expected port')
    const url = `http://127.0.0.1:${addr.port}/token`

    await fetch(url, { method: 'POST', body: '{bad-json' }).catch(() => undefined)
    expect(transport.activeRequestCount).toBe(0)

    throwOnReply = false
    const okRes = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    })
    expect(okRes.status).toBe(200)
    expect(transport.activeRequestCount).toBe(0)
  })

  it('Shard C3: delayed Turn A notifications/cancelled cannot abort Turn B request reusing the same JSON-RPC ID', async () => {
    const server = new PactPeerToolServer()
    try {
      const url = await server.start()
      const receiptA = server.beginTurn('claude', false, undefined, false, undefined, undefined)
      const cancelBody = JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 42 },
      })

      // 1. Begin sending Turn A's notifications/cancelled and pause mid-body after HTTP admission.
      let cancelStatusA: number | undefined
      let finishTurnACancel!: () => void
      const turnACancelDone = new Promise<void>((resolve, reject) => {
        const req = httpRequest(
          url,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(cancelBody),
            },
          },
          (res) => {
            cancelStatusA = res.statusCode
            res.resume()
            res.once('end', resolve)
          },
        )
        req.once('error', reject)
        req.write(cancelBody.slice(0, 12))
        finishTurnACancel = () => req.end(cancelBody.slice(12))
      })
      while (Reflect.get(server, 'activeRequests') === 0) {
        // oxlint-disable-next-line no-await-in-loop -- Brief poll waiting for loopback HTTP admission.
        await new Promise((r) => setTimeout(r, 10))
      }

      // 2. End Turn A and start Turn B with a REAL hanging tool call using JSON-RPC id=42!
      server.endTurn(receiptA)
      let turnBSignal: AbortSignal | undefined
      let resolveTurnBTool!: () => void
      const turnBToolStarted = new Promise<void>((resolve) => {
        const receiptB = server.beginTurn(
          'codex',
          false,
          undefined,
          false,
          undefined,
          undefined,
          undefined,
          undefined,
          {
            requireNativeTurnRoot: true,
            sessionControl: {
              listSessions: async (_input, signal) => {
                turnBSignal = signal
                resolve()
                await new Promise<void>((done) => {
                  resolveTurnBTool = done
                  signal?.addEventListener('abort', () => done(), { once: true })
                })
                return { ok: false as const, code: 'unavailable' as const, message: 'cancelled' }
              },
              readSession: async () => ({
                ok: false as const,
                code: 'unavailable' as const,
                message: 'unused',
              }),
              listTerminals: async () => ({
                ok: false as const,
                code: 'unavailable' as const,
                message: 'unused',
              }),
              readTerminal: async () => ({
                ok: false as const,
                code: 'unavailable' as const,
                message: 'unused',
              }),
              readPactLogs: async () => ({
                ok: false as const,
                code: 'unavailable' as const,
                message: 'unused',
              }),
            },
          },
        )
        server.bindNativeTurnRoot(
          receiptB,
          { executorId: 'exec-b', threadId: 'thr-b', turnId: 'turn-b' },
          () => true,
        )
      })
      const turnBToolPromise = fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 42,
          method: 'tools/call',
          params: {
            name: 'list_sessions',
            arguments: {},
            _meta: {
              threadId: 'thr-b',
              'x-codex-turn-metadata': { thread_id: 'thr-b', turn_id: 'turn-b' },
            },
          },
        }),
      })
      await turnBToolStarted
      expect(turnBSignal).toBeDefined()
      expect(turnBSignal?.aborted).toBe(false)

      // 3. Complete Turn A's stale cancellation notification: Turn B's real tool request MUST NOT abort!
      finishTurnACancel()
      await turnACancelDone
      expect(cancelStatusA).toBe(202)
      expect(turnBSignal?.aborted).toBe(false)

      // 4. Send Turn B's own cancellation notification: Turn B's real tool request MUST abort!
      const cancelBRes = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: cancelBody,
      })
      expect(cancelBRes.status).toBe(202)
      expect(turnBSignal?.aborted).toBe(true)

      resolveTurnBTool()
      await turnBToolPromise
    } finally {
      await server.dispose()
    }
  })
})
