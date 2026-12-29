import type { IncomingMessage, ServerResponse } from 'node:http'

export interface JsonRpcRequest {
  jsonrpc: '2.0'
  id?: string | number | undefined
  method: string
  params?: unknown
}

interface LoopbackRequestOptions {
  readonly requestBytes: number
  readonly maxRequests: number
  readonly timeoutMs: number
  readonly unrefTimeout?: boolean
  readonly decode: (body: Buffer) => string
  readonly reply: (response: ServerResponse, body: object) => void
  readonly onRequestError?: (response: ServerResponse) => void
}

function parseRequest(body: string): JsonRpcRequest {
  const parsed: unknown = JSON.parse(body)
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    Reflect.get(parsed, 'jsonrpc') !== '2.0'
  )
    throw new Error('Invalid MCP request.')
  const method = Reflect.get(parsed, 'method')
  if (typeof method !== 'string') throw new Error('Invalid MCP method.')
  const rpc: JsonRpcRequest = { jsonrpc: '2.0', method }
  if (Reflect.has(parsed, 'id')) {
    const id = Reflect.get(parsed, 'id')
    if (typeof id !== 'string' && typeof id !== 'number') throw new Error('Invalid MCP request ID.')
    rpc.id = id
  }
  if (Reflect.has(parsed, 'params')) rpc.params = Reflect.get(parsed, 'params')
  return rpc
}

export function endEmptyResponse(response: ServerResponse, status: 202 | 429 | 500): void {
  if (response.destroyed || response.writableEnded) return
  if (!response.headersSent) response.writeHead(status)
  response.end()
}

const CONTROL_BYTES = 4096
const CONTROL_SLOTS = 2

// Each server has its own admission counters. A completed body still holds its
// slot until the tool settles, even if the response socket closes meanwhile.
export class McpLoopbackHttp {
  private activeRequests = 0
  private controls = 0

  constructor(private readonly options: LoopbackRequestOptions) {}

  get activeRequestCount(): number {
    return this.activeRequests
  }

  handle(
    request: IncomingMessage,
    response: ServerResponse,
    dispatch: (rpc: JsonRpcRequest, settle: () => void) => void,
  ): void {
    if (request.method !== 'POST') {
      response.writeHead(405, { Allow: 'POST' }).end()
      return
    }
    const declaredBytes = Number(request.headers['content-length'] ?? 0)
    if (!Number.isFinite(declaredBytes) || declaredBytes > this.options.requestBytes) {
      response.writeHead(413).end()
      return
    }
    const controlOnly = this.activeRequests >= this.options.maxRequests
    if (controlOnly && (this.controls >= CONTROL_SLOTS || declaredBytes > CONTROL_BYTES)) {
      endEmptyResponse(response, 429)
      return
    }
    if (controlOnly) this.controls++
    else this.activeRequests += 1
    const chunks: Buffer[] = []
    let bytes = 0
    let settled = false
    const settle = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      if (controlOnly) this.controls--
      else this.activeRequests--
    }
    const timeout = setTimeout(() => request.destroy(), this.options.timeoutMs)
    if (this.options.unrefTimeout) timeout.unref()
    let processing = false
    request.once('close', () => {
      if (!processing) settle()
    })
    request.on('data', (chunk: Buffer) => {
      if (settled) return
      bytes += chunk.length
      if (bytes > (controlOnly ? CONTROL_BYTES : this.options.requestBytes)) {
        try {
          if (controlOnly) endEmptyResponse(response, 429)
        } catch {
          endEmptyResponse(response, 500)
        } finally {
          settle()
          request.destroy()
        }
      } else chunks.push(chunk)
    })
    request.on('end', () => {
      if (settled) return
      processing = true

      let rpc: JsonRpcRequest
      try {
        rpc = parseRequest(this.options.decode(Buffer.concat(chunks)))
      } catch {
        try {
          if (controlOnly) endEmptyResponse(response, 429)
          else
            this.options.reply(response, {
              jsonrpc: '2.0',
              id: null,
              error: { code: -32_700, message: 'Invalid MCP request.' },
            })
        } catch {
          endEmptyResponse(response, 500)
        } finally {
          settle()
        }
        return
      }
      if (controlOnly && (rpc.id !== undefined || rpc.method !== 'notifications/cancelled')) {
        try {
          endEmptyResponse(response, 429)
        } catch {
          endEmptyResponse(response, 500)
        } finally {
          settle()
        }
        return
      }
      try {
        dispatch(rpc, settle)
      } catch {
        settle()
        endEmptyResponse(response, 500)
      }
    })
    request.on('error', () => {
      if (!processing) settle()
      this.options.onRequestError?.(response)
    })
  }
}
