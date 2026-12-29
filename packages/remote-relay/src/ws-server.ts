import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'

import { createHash } from 'node:crypto'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const SEC_WEBSOCKET_KEY_RE = /^[A-Za-z0-9+/]{22}==$/u
const PROTOCOL_TOKEN_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u
const MAX_CLOSE_REASON_BYTES = 123
const SLAB_COPY_THRESHOLD_BYTES = 16_384
const MAX_FRAGMENTS_PER_MESSAGE = 64
const FRAGMENT_ASSEMBLY_TIMEOUT_MS = 10_000
const SOCKET_CLOSE_GRACE_MS = 2_000

const OP_CONT = 0x0
const OP_TEXT = 0x1
const OP_BINARY = 0x2
const OP_CLOSE = 0x8
const OP_PING = 0x9
const OP_PONG = 0xa

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true })

export interface MinimalWebSocketOptions {
  readonly maxMessageBytes: number
  readonly maxBackpressureBytes: number
  readonly selectedProtocol?: string | undefined
  readonly allowPingPong?: boolean | undefined
  readonly onEnqueueBytes?: ((wireBytes: number) => boolean) | undefined
}

export interface MinimalWebSocketHandlers {
  onBinary?: ((payload: Buffer, rawBytes: number) => void) | undefined
  onText?: ((text: string, rawBytes: number) => void) | undefined
  onPong?: (() => void) | undefined
  onClose?: ((code: number, reason: string) => void) | undefined
  onSocketClosed?: (() => void) | undefined
}

function isValidWireCloseCode(code: number): boolean {
  if (!Number.isInteger(code)) return false
  if (code >= 1000 && code <= 1014) {
    return code !== 1004 && code !== 1005 && code !== 1006
  }
  return code >= 3000 && code <= 4999
}

export function truncateUtf8Bytes(text: string, maxBytes: number): Buffer {
  const raw = Buffer.from(text, 'utf8')
  if (raw.length <= maxBytes) return raw
  let end = maxBytes
  // Back off UTF-8 continuation bytes (10xxxxxx) so `end` lands on the leading byte of the split code point
  while (end > 0 && (raw[end]! & 0xc0) === 0x80) {
    end -= 1
  }
  return raw.subarray(0, end)
}

/**
 * Minimal, zero-dependency RFC 6455 WebSocket connection over Node's HTTP upgrade socket.
 * Enforces masked client frames, minimal length encoding, fatal UTF-8 validation, bounded
 * single/fragmented payloads (<= 64 chunks, 10s assembly deadline), bounded control frames
 * (<= 125B), slab release, unified outbound backpressure/billing, and bounded half-open teardown.
 */
export class MinimalWebSocket {
  private readonly socket: Duplex
  private maxMessageBytes: number
  private allowPingPong: boolean
  private readonly maxBackpressureBytes: number
  private readonly onEnqueueBytes: ((wireBytes: number) => boolean) | undefined
  private readonly handlers: MinimalWebSocketHandlers = {}
  private handlersReady = false
  private buffer: Buffer = Buffer.alloc(0)
  private fragOpcode: number | undefined
  private fragChunks: Buffer[] = []
  private fragBytes = 0
  private fragWireBytes = 0
  private fragTimer: ReturnType<typeof setTimeout> | undefined
  private closeGraceTimer: ReturnType<typeof setTimeout> | undefined
  private closed = false
  private closeSent = false
  private physicalReleased = false

  constructor(socket: Duplex, initialHead: Buffer, options: MinimalWebSocketOptions) {
    this.socket = socket
    this.maxMessageBytes = options.maxMessageBytes
    this.allowPingPong = options.allowPingPong ?? true
    this.maxBackpressureBytes = options.maxBackpressureBytes
    this.onEnqueueBytes = options.onEnqueueBytes
    if (initialHead.length > 0) this.buffer = initialHead
    socket.on('data', (chunk: Buffer) => {
      if (this.closed) return
      if (this.buffer.length + chunk.length > this.maxReceiveBufferBytes) {
        this.close(1009, 'Frame exceeds limit')
        return
      }
      this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
      if (this.handlersReady) this.drainFrames()
    })
    socket.on('error', () => {
      this.finishClose(1006, 'Socket error')
    })
    socket.on('close', () => {
      this.clearCloseGraceTimer()
      this.finishClose(1006, 'Socket closed')
      this.releasePhysical()
    })
  }

  get isOpen(): boolean {
    return !this.closed && !this.socket.destroyed
  }

  get bufferedAmount(): number {
    return this.socket.writableLength
  }

  private get maxReceiveBufferBytes(): number {
    return this.maxMessageBytes * 2 + Math.min(this.maxMessageBytes, 16_384)
  }

  setAllowPingPong(allow: boolean): void {
    this.allowPingPong = allow
  }

  setMaxMessageBytes(nextMaxBytes: number): void {
    if (!Number.isSafeInteger(nextMaxBytes) || nextMaxBytes <= 0) {
      throw new RangeError('Invalid WebSocket message limit')
    }
    const reducing = nextMaxBytes < this.maxMessageBytes
    this.maxMessageBytes = nextMaxBytes
    if (reducing && this.handlersReady) this.drainFrames()
  }

  setHandlers(handlers: MinimalWebSocketHandlers): void {
    this.handlers.onBinary = handlers.onBinary
    this.handlers.onText = handlers.onText
    this.handlers.onPong = handlers.onPong
    this.handlers.onClose = handlers.onClose
    this.handlers.onSocketClosed = handlers.onSocketClosed
    this.handlersReady = true
    if (this.socket.destroyed) {
      this.finishClose(1006, 'Socket closed')
      this.releasePhysical()
      return
    }
    this.drainFrames()
  }

  sendBinaryParts(parts: readonly Buffer[]): { readonly ok: boolean; readonly wireBytes: number } {
    const length = parts.reduce((total, part) => total + part.length, 0)
    if (length > this.maxMessageBytes) return { ok: false, wireBytes: 0 }
    return this.enqueueServerFrameParts(OP_BINARY, parts, length, true)
  }

  sendText(text: string): { readonly ok: boolean; readonly wireBytes: number } {
    const payload = Buffer.from(text, 'utf8')
    if (payload.length > this.maxMessageBytes) {
      return { ok: false, wireBytes: 0 }
    }
    return this.enqueueServerFrameParts(OP_TEXT, [payload], payload.length, true)
  }

  /** One-shot unbilled notification for terminal authentication or breaker errors. */
  sendUnbilledControlText(text: string): boolean {
    const payload = Buffer.from(text, 'utf8')
    if (payload.length > 1024) return false
    return this.enqueueServerFrameParts(OP_TEXT, [payload], payload.length, false).ok
  }

  ping(): { readonly ok: boolean; readonly wireBytes: number } {
    return this.enqueueServerFrameParts(OP_PING, [], 0, true)
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) return
    const safeCode = isValidWireCloseCode(code) ? code : 1000
    if (!this.closeSent && !this.socket.destroyed) {
      this.closeSent = true
      const reasonBuf = truncateUtf8Bytes(reason, MAX_CLOSE_REASON_BYTES)
      const payload = Buffer.allocUnsafe(2 + reasonBuf.length)
      payload.writeUInt16BE(safeCode, 0)
      reasonBuf.copy(payload, 2)
      try {
        this.socket.write(encodeServerHeader(OP_CLOSE, payload.length))
        this.socket.end(payload)
        this.armCloseGraceTimer()
      } catch {
        this.socket.destroy()
      }
    }
    this.finishClose(safeCode, reason)
  }

  terminate(): void {
    this.clearCloseGraceTimer()
    this.socket.destroy()
    this.finishClose(1006, 'Terminated')
  }

  private enqueueServerFrameParts(
    opcode: number,
    parts: readonly Buffer[],
    totalPayloadLen: number,
    billBytes: boolean,
  ): { readonly ok: boolean; readonly wireBytes: number } {
    if (!this.isOpen) return { ok: false, wireBytes: 0 }
    const header = encodeServerHeader(opcode, totalPayloadLen)
    const wireBytes = header.length + totalPayloadLen
    if (
      this.socket.writableLength + wireBytes > this.maxBackpressureBytes ||
      (billBytes && this.onEnqueueBytes && !this.onEnqueueBytes(wireBytes))
    )
      return { ok: false, wireBytes: 0 }
    try {
      this.socket.cork()
      try {
        this.socket.write(header)
        for (const part of parts) if (part.length) this.socket.write(part)
      } finally {
        this.socket.uncork()
      }
      return { ok: true, wireBytes }
    } catch {
      // A partial frame cannot be retried on this stream.
      this.terminate()
      return { ok: false, wireBytes: 0 }
    }
  }

  private armCloseGraceTimer(): void {
    if (this.closeGraceTimer || this.socket.destroyed) return
    this.closeGraceTimer = setTimeout(() => {
      this.closeGraceTimer = undefined
      if (!this.socket.destroyed) this.socket.destroy()
    }, SOCKET_CLOSE_GRACE_MS)
    this.closeGraceTimer.unref()
  }

  private clearCloseGraceTimer(): void {
    if (this.closeGraceTimer) {
      clearTimeout(this.closeGraceTimer)
      this.closeGraceTimer = undefined
    }
  }

  private clearFragState(): void {
    if (this.fragTimer) {
      clearTimeout(this.fragTimer)
      this.fragTimer = undefined
    }
    this.fragOpcode = undefined
    this.fragChunks = []
    this.fragBytes = 0
    this.fragWireBytes = 0
  }

  private armFragTimer(): void {
    if (this.fragTimer) clearTimeout(this.fragTimer)
    this.fragTimer = setTimeout(() => {
      this.fragTimer = undefined
      if (!this.closed && this.fragOpcode !== undefined) {
        this.close(1008, 'Fragmented message timed out')
      }
    }, FRAGMENT_ASSEMBLY_TIMEOUT_MS)
    this.fragTimer.unref()
  }

  private finishClose(code: number, reason: string): void {
    if (this.closed) return
    this.closed = true
    this.buffer = Buffer.alloc(0)
    this.clearFragState()
    this.handlers.onClose?.(code, reason)
  }

  private releasePhysical(): void {
    if (this.physicalReleased) return
    this.physicalReleased = true
    this.handlers.onSocketClosed?.()
  }

  private advanceBuffer(consumedBytes: number): void {
    if (consumedBytes >= this.buffer.length) {
      this.buffer = Buffer.alloc(0)
      return
    }
    const remaining = this.buffer.subarray(consumedBytes)
    // Detach small trailing slice from oversized slabs (e.g. 520 KiB) to avoid memory pinning
    this.buffer =
      this.buffer.buffer.byteLength > SLAB_COPY_THRESHOLD_BYTES &&
      remaining.length <= SLAB_COPY_THRESHOLD_BYTES
        ? Buffer.from(remaining)
        : remaining
  }

  private decodeUtf8Fatal(bytes: Buffer): string | undefined {
    try {
      return utf8FatalDecoder.decode(bytes)
    } catch {
      this.close(1007, 'Invalid UTF-8 payload')
      return undefined
    }
  }

  private deliver(opcode: number, payload: Buffer, wireBytes: number): void {
    if (opcode === OP_BINARY) {
      if (!this.handlers.onBinary) this.close(1003, 'Binary data is not supported')
      else this.handlers.onBinary(payload, wireBytes)
      return
    }
    const text = this.decodeUtf8Fatal(payload)
    if (text !== undefined) this.handlers.onText?.(text, wireBytes)
  }

  private drainFrames(): void {
    if (
      this.buffer.length > this.maxReceiveBufferBytes ||
      this.fragBytes > this.maxMessageBytes ||
      this.fragWireBytes > this.maxMessageBytes * 2
    ) {
      this.close(1009, 'Frame exceeds limit')
      return
    }
    while (!this.closed && this.buffer.length >= 2) {
      const b0 = this.buffer[0]!
      const b1 = this.buffer[1]!
      const fin = (b0 & 0x80) !== 0
      const rsv = b0 & 0x70
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      const rawLen = b1 & 0x7f
      let payloadLen = rawLen
      let offset = 2

      if (rsv !== 0) {
        this.close(1002, 'Non-zero RSV bits')
        return
      }
      // RFC 6455 §5.1: every client->server frame MUST be masked
      if (!masked) {
        this.close(1002, 'Unmasked client frame')
        return
      }

      if (rawLen === 126) {
        if (this.buffer.length < 4) return
        payloadLen = this.buffer.readUInt16BE(2)
        if (payloadLen < 126) {
          this.close(1002, 'Non-minimal 16-bit frame length')
          return
        }
        offset = 4
      } else if (rawLen === 127) {
        if (this.buffer.length < 10) return
        const bigLen = this.buffer.readBigUInt64BE(2)
        if (bigLen < 65536n) {
          this.close(1002, 'Non-minimal 64-bit frame length')
          return
        }
        if (bigLen > BigInt(this.maxMessageBytes)) {
          this.close(1009, 'Frame exceeds max size')
          return
        }
        payloadLen = Number(bigLen)
        offset = 10
      }

      if (payloadLen > this.maxMessageBytes) {
        this.close(1009, 'Frame exceeds max size')
        return
      }
      const isControl = (opcode & 0x08) !== 0
      if (isControl && (!fin || payloadLen > 125)) {
        this.close(1002, 'Invalid control frame')
        return
      }

      const frameTotal = offset + 4 + payloadLen
      if (
        opcode === OP_CONT &&
        this.fragOpcode !== undefined &&
        (this.fragChunks.length >= MAX_FRAGMENTS_PER_MESSAGE ||
          this.fragBytes + payloadLen > this.maxMessageBytes ||
          this.fragWireBytes + frameTotal > this.maxMessageBytes * 2)
      ) {
        this.close(1009, 'Fragmented message exceeds max size or fragment limit')
        return
      }
      if (this.buffer.length < frameTotal) return

      const maskKey = this.buffer.subarray(offset, offset + 4)
      const maskedData = this.buffer.subarray(offset + 4, frameTotal)
      const payload = Buffer.allocUnsafe(payloadLen)
      const mask = maskKey.readUInt32LE(0)
      let i = 0
      for (; i + 4 <= payloadLen; i += 4)
        payload.writeUInt32LE((maskedData.readUInt32LE(i) ^ mask) >>> 0, i)
      for (; i < payloadLen; i++) payload[i] = maskedData[i]! ^ maskKey[i & 3]!
      this.advanceBuffer(frameTotal)

      if (opcode === OP_CLOSE) {
        if (payload.length === 1) {
          this.close(1002, 'Invalid close payload length')
          return
        }
        if (payload.length === 0) {
          this.close(1000, '')
          return
        }
        const closeCode = payload.readUInt16BE(0)
        if (!isValidWireCloseCode(closeCode)) {
          this.close(1002, 'Invalid close code')
          return
        }
        const closeReason = payload.length > 2 ? this.decodeUtf8Fatal(payload.subarray(2)) : ''
        if (closeReason === undefined) return
        this.close(closeCode, closeReason)
        return
      }
      if (opcode === OP_PING) {
        if (!this.allowPingPong) {
          this.close(1008, 'Ping not allowed before authentication')
          return
        }
        this.enqueueServerFrameParts(OP_PONG, [payload], payload.length, true)
        continue
      }
      if (opcode === OP_PONG) {
        this.handlers.onPong?.()
        continue
      }

      if (opcode === OP_TEXT || opcode === OP_BINARY) {
        if (this.fragOpcode !== undefined) {
          this.close(1002, 'Unexpected new data frame mid-fragment')
          return
        }
        if (opcode === OP_BINARY && !this.handlers.onBinary) {
          this.close(1003, 'Binary data is not supported')
          return
        }
        if (fin) {
          this.deliver(opcode, payload, frameTotal)
        } else {
          this.fragOpcode = opcode
          this.fragChunks = [payload]
          this.fragBytes = payload.length
          this.fragWireBytes = frameTotal
          this.armFragTimer()
        }
        continue
      }

      if (opcode === OP_CONT) {
        if (this.fragOpcode === undefined) {
          this.close(1002, 'Unexpected continuation frame')
          return
        }
        this.fragChunks.push(payload)
        this.fragBytes += payload.length
        this.fragWireBytes += frameTotal
        if (fin) {
          const assembled = Buffer.concat(this.fragChunks, this.fragBytes)
          const totalWireBytes = this.fragWireBytes
          const op = this.fragOpcode
          this.clearFragState()
          this.deliver(op, assembled, totalWireBytes)
        }
        continue
      }

      this.close(1002, 'Unsupported WebSocket opcode')
      return
    }
  }
}

function encodeServerHeader(opcode: number, len: number): Buffer {
  let header: Buffer
  if (len < 126) {
    header = Buffer.allocUnsafe(2)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = len
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.allocUnsafe(10)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return header
}

export function rejectHttpUpgrade(socket: Duplex, statusCode: number, statusText: string): void {
  try {
    socket.end(
      `HTTP/1.1 ${String(statusCode)} ${statusText}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    )
    const timer = setTimeout(() => {
      if (!socket.destroyed) socket.destroy()
    }, SOCKET_CLOSE_GRACE_MS)
    timer.unref()
    socket.once('close', () => clearTimeout(timer))
  } catch {
    socket.destroy()
  }
}

export function acceptWebSocketUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  options: MinimalWebSocketOptions,
): MinimalWebSocket | undefined {
  if (req.method !== 'GET') {
    rejectHttpUpgrade(socket, 405, 'Method Not Allowed')
    return undefined
  }
  const upgrade = req.headers.upgrade?.toLowerCase()
  const version = req.headers['sec-websocket-version']
  const key = req.headers['sec-websocket-key']
  const trimmedKey = typeof key === 'string' ? key.trim() : ''
  const { selectedProtocol } = options
  if (
    upgrade !== 'websocket' ||
    version !== '13' ||
    !SEC_WEBSOCKET_KEY_RE.test(trimmedKey) ||
    (selectedProtocol !== undefined && !PROTOCOL_TOKEN_RE.test(selectedProtocol))
  ) {
    rejectHttpUpgrade(socket, 400, 'Bad Request')
    return undefined
  }
  const acceptKey = createHash('sha1').update(`${trimmedKey}${WS_GUID}`).digest('base64')
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey}`,
      ...(selectedProtocol === undefined ? [] : [`Sec-WebSocket-Protocol: ${selectedProtocol}`]),
      '\r\n',
    ].join('\r\n'),
  )
  return new MinimalWebSocket(socket, head, options)
}
