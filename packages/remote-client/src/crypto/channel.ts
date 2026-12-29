import { concat, hkdf } from './bytes.js'
// Shared protocol bounds (kept in parity with @pact/contracts/remote-control)
export const CRYPTO_PROTOCOL_VERSION = 6 as const
export const CRYPTO_MAX_FRAME_BYTES = 512 * 1024
export const CRYPTO_CHUNK_PAYLOAD_BYTES = 380 * 1024
export const CRYPTO_MAX_MESSAGE_BYTES = 8 * 1024 * 1024
export const CRYPTO_MAX_CONCURRENT_STREAMS = 2
export const CRYPTO_REASSEMBLY_IDLE_TIMEOUT_MS = 10_000
export const DIRECTION_HOST_TO_CLIENT = 1 as const
export const DIRECTION_CLIENT_TO_HOST = 2 as const
export type RemoteChannelDirection = 'host_to_client' | 'client_to_host'

export const FLAG_SINGLE = 0x00
export const FLAG_CHUNK = 0x01
export const AEAD_HEADER_BYTES = 11 // version(1) + direction(1) + seq64(8) + flags(1)
export const AEAD_TAG_BYTES = 16
export const CHUNK_META_BYTES = 16 // streamId(4) + chunkIndex(4) + totalChunks(4) + totalBytes(4)

export interface DerivedSessionKeys {
  readonly keyHostToClient: Uint8Array
  readonly keyClientToHost: Uint8Array
  readonly saltHostToClient: Uint8Array
  readonly saltClientToHost: Uint8Array
}

export async function deriveSessionKeys(
  sharedSecret: Uint8Array,
  transcriptHash: Uint8Array,
): Promise<DerivedSessionKeys> {
  const [h2c, c2h] = await Promise.all([
    hkdf(sharedSecret, transcriptHash, 'pact-e2ee-h2c-v1', 36),
    hkdf(sharedSecret, transcriptHash, 'pact-e2ee-c2h-v1', 36),
  ])
  return {
    keyHostToClient: h2c.subarray(0, 32),
    saltHostToClient: h2c.subarray(32),
    keyClientToHost: c2h.subarray(0, 32),
    saltClientToHost: c2h.subarray(32),
  }
}

function nonce(salt: Uint8Array, seq: bigint) {
  const bytes = new Uint8Array(12)
  bytes.set(salt)
  new DataView(bytes.buffer).setBigUint64(4, seq)
  return bytes
}

function aesKey(bytes: Uint8Array, usage: 'encrypt' | 'decrypt') {
  return globalThis.crypto.subtle.importKey('raw', new Uint8Array(bytes), 'AES-GCM', false, [usage])
}

interface DecryptedFrame {
  readonly plaintext: Uint8Array
  readonly flags: number
  readonly seq: bigint
}

export interface RemoteAeadChannelLike {
  encryptFrame(plaintext: Uint8Array, flags?: number): Uint8Array | Promise<Uint8Array>
  decryptFrame(frame: Uint8Array): DecryptedFrame | Promise<DecryptedFrame>
}

export const BINARY_RELAY_FRAME_TYPE = 0x01 as const

export function maskedWsHeaderBytes(payloadLen: number): number {
  return payloadLen < 126 ? 6 : payloadLen < 65536 ? 8 : 14
}

export function frameWireBytes(frameLen: number, peerIdBytes: number): number {
  const payloadLen = 2 + peerIdBytes + frameLen
  return payloadLen + maskedWsHeaderBytes(payloadLen)
}

export function encryptedChunkWireBytes(
  bytes: number,
  chunked: boolean,
  peerIdBytes: number,
): number {
  return frameWireBytes(
    bytes + AEAD_HEADER_BYTES + AEAD_TAG_BYTES + (chunked ? CHUNK_META_BYTES : 0),
    peerIdBytes,
  )
}

export function encodeBinaryRelayFrame(
  peerId: string,
  aeadFrame: Uint8Array,
): Uint8Array<ArrayBuffer> {
  if (
    !/^[\x20-\x7e]{1,64}$/u.test(peerId) ||
    !aeadFrame.length ||
    aeadFrame.length > CRYPTO_MAX_FRAME_BYTES
  )
    throw new RangeError('Invalid binary relay frame.')
  const bytes = new Uint8Array(2 + peerId.length + aeadFrame.length)
  bytes[0] = BINARY_RELAY_FRAME_TYPE
  bytes[1] = peerId.length
  for (let i = 0; i < peerId.length; i++) bytes[2 + i] = peerId.charCodeAt(i)
  bytes.set(aeadFrame, 2 + peerId.length)
  return bytes
}

export function decodeBinaryRelayFrame(
  bytes: Uint8Array,
): { readonly peerId: string; readonly payload: Uint8Array } | undefined {
  const length = bytes[1] ?? 0
  const start = length + 2
  if (
    bytes[0] !== BINARY_RELAY_FRAME_TYPE ||
    length < 1 ||
    length > 64 ||
    start >= bytes.length ||
    bytes.length - start > CRYPTO_MAX_FRAME_BYTES
  )
    return undefined
  let peerId = ''
  for (let i = 2; i < start; i++) {
    const b = bytes[i]!
    if (b < 32 || b > 126) return undefined
    peerId += String.fromCharCode(b)
  }
  return { peerId, payload: bytes.subarray(start) }
}

export class RemoteAeadChannel implements RemoteAeadChannelLike {
  private readonly sendKey: Promise<CryptoKey>
  private readonly recvKey: Promise<CryptoKey>
  private readonly sendSalt: Uint8Array
  private readonly recvSalt: Uint8Array
  private readonly sendDirection: number
  private readonly recvDirection: number
  private nextSendSeq = 1n
  private nextExpectedRecvSeq = 1n

  constructor(role: 'host' | 'client', keys: DerivedSessionKeys) {
    const {
      keyHostToClient: h,
      keyClientToHost: c,
      saltHostToClient: hs,
      saltClientToHost: cs,
    } = keys
    if (h.length !== 32 || c.length !== 32 || hs.length !== 4 || cs.length !== 4)
      throw new Error('Invalid session key material.')
    const host = role === 'host'
    this.sendDirection = host ? DIRECTION_HOST_TO_CLIENT : DIRECTION_CLIENT_TO_HOST
    this.recvDirection = host ? DIRECTION_CLIENT_TO_HOST : DIRECTION_HOST_TO_CLIENT
    this.sendSalt = new Uint8Array(host ? hs : cs)
    this.recvSalt = new Uint8Array(host ? cs : hs)
    this.sendKey = aesKey(host ? h : c, 'encrypt')
    this.recvKey = aesKey(host ? c : h, 'decrypt')
  }
  async encryptFrame(plaintext: Uint8Array, flags = FLAG_SINGLE) {
    const rawFrameBytes = plaintext.length + AEAD_HEADER_BYTES + AEAD_TAG_BYTES
    if (rawFrameBytes > CRYPTO_MAX_FRAME_BYTES) {
      throw new Error('Plaintext exceeds single encrypted frame wire budget.')
    }
    if (this.nextSendSeq > 0xffff_ffff_ffff_ffffn) {
      throw new Error('AEAD sequence number exhausted; reconnect to rotate session keys.')
    }
    const seq = this.nextSendSeq
    this.nextSendSeq += 1n

    const aad = new Uint8Array(AEAD_HEADER_BYTES)
    aad[0] = CRYPTO_PROTOCOL_VERSION
    aad[1] = this.sendDirection
    new DataView(aad.buffer).setBigUint64(2, seq)
    aad[10] = flags
    const input = new Uint8Array(plaintext)
    const encrypted = await globalThis.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce(this.sendSalt, seq), additionalData: aad },
      await this.sendKey,
      input,
    )
    return concat([aad, new Uint8Array(encrypted)])
  }
  async decryptFrame(frame: Uint8Array) {
    if (frame.length < AEAD_HEADER_BYTES + AEAD_TAG_BYTES || frame.length > CRYPTO_MAX_FRAME_BYTES)
      throw new Error('Encrypted frame size is out of bounds.')
    const bytes = new Uint8Array(frame)
    const version = bytes[0],
      dir = bytes[1],
      flags = bytes[10]!
    const seq = new DataView(bytes.buffer).getBigUint64(2)
    if (version !== CRYPTO_PROTOCOL_VERSION) {
      throw new Error('Unsupported encrypted frame protocol version.')
    }
    if (dir !== this.recvDirection) {
      throw new Error('Rejected reflected or wrong-direction encrypted frame.')
    }
    if (seq !== this.nextExpectedRecvSeq) {
      throw new Error('Rejected replayed, skipped, or out-of-order encrypted frame.')
    }

    const plain = await globalThis.crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: nonce(this.recvSalt, seq),
        additionalData: bytes.subarray(0, AEAD_HEADER_BYTES),
      },
      await this.recvKey,
      bytes.subarray(AEAD_HEADER_BYTES),
    )
    if (seq !== this.nextExpectedRecvSeq) throw new Error('Concurrent replayed encrypted frame.')
    this.nextExpectedRecvSeq = seq + 1n
    return { plaintext: new Uint8Array(plain), flags, seq }
  }
}

/** Splits a logical message into bounded encrypted frames (single frame if <= 380 KiB). */
export function* logicalMessageChunks(messageBytes: Uint8Array, streamId: number) {
  if (messageBytes.length > CRYPTO_MAX_MESSAGE_BYTES) {
    throw new Error(`Logical message exceeds ${String(CRYPTO_MAX_MESSAGE_BYTES)} bytes.`)
  }
  if (messageBytes.length <= CRYPTO_CHUNK_PAYLOAD_BYTES) {
    yield { plaintext: messageBytes, flags: FLAG_SINGLE }
    return
  }
  const totalChunks = Math.ceil(messageBytes.length / CRYPTO_CHUNK_PAYLOAD_BYTES)
  for (let index = 0; index < totalChunks; index += 1) {
    const start = index * CRYPTO_CHUNK_PAYLOAD_BYTES
    const slice = messageBytes.subarray(
      start,
      Math.min(messageBytes.length, start + CRYPTO_CHUNK_PAYLOAD_BYTES),
    )
    const chunkBuf = new Uint8Array(CHUNK_META_BYTES + slice.length)
    const view = new DataView(chunkBuf.buffer)
    view.setUint32(0, streamId >>> 0)
    view.setUint32(4, index)
    view.setUint32(8, totalChunks)
    view.setUint32(12, messageBytes.length)
    chunkBuf.set(slice, CHUNK_META_BYTES)
    yield { plaintext: chunkBuf, flags: FLAG_CHUNK }
  }
}

export async function encodeAndEncryptLogicalMessage(
  channel: RemoteAeadChannelLike,
  messageBytes: Uint8Array,
  streamId: number,
) {
  const frames: Uint8Array[] = []
  for (const chunk of logicalMessageChunks(messageBytes, streamId)) {
    // oxlint-disable-next-line no-await-in-loop -- Preserve the channel's sequence order.
    frames.push(await channel.encryptFrame(chunk.plaintext, chunk.flags))
  }
  return frames
}

// Browsers return a numeric handle. Node timers should not keep an idle client alive.
function unrefPruneTimer(timer: number | { unref?: () => void }): void {
  if (typeof timer !== 'number') timer.unref?.()
}

interface PendingReassemblyStream {
  readonly totalChunks: number
  readonly totalBytes: number
  readonly chunks: Array<Uint8Array | undefined>
  receivedChunks: number
  receivedBytes: number
  lastActivityAtMs: number
}

/**
 * Bounded per-connection application-layer reassembler:
 * <= 2 concurrent streams, <= 8 MiB per message, 10s idle TTL eviction.
 */
export class RemoteMessageReassembler {
  private readonly streams = new Map<number, PendingReassemblyStream>()
  private pruneTimer: ReturnType<typeof setTimeout> | undefined

  pruneExpired(nowMs: number = Date.now()): void {
    for (const [streamId, state] of this.streams) {
      if (nowMs - state.lastActivityAtMs >= CRYPTO_REASSEMBLY_IDLE_TIMEOUT_MS) {
        this.streams.delete(streamId)
      }
    }
    this.schedulePrune(nowMs)
  }

  get activeStreamCount(): number {
    return this.streams.size
  }

  clear(): void {
    if (this.pruneTimer) {
      clearTimeout(this.pruneTimer)
      this.pruneTimer = undefined
    }
    this.streams.clear()
  }

  private schedulePrune(nowMs: number): void {
    if (this.pruneTimer) {
      clearTimeout(this.pruneTimer)
      this.pruneTimer = undefined
    }
    if (this.streams.size === 0) return
    let earliestDeadline = Number.POSITIVE_INFINITY
    for (const state of this.streams.values()) {
      const deadline = state.lastActivityAtMs + CRYPTO_REASSEMBLY_IDLE_TIMEOUT_MS
      if (deadline < earliestDeadline) earliestDeadline = deadline
    }
    const delayMs = Math.max(1, earliestDeadline - nowMs)
    this.pruneTimer = setTimeout(() => {
      this.pruneTimer = undefined
      this.pruneExpired()
    }, delayMs)
    unrefPruneTimer(this.pruneTimer)
  }

  admit(
    decrypted: { readonly plaintext: Uint8Array; readonly flags: number },
    nowMs: number = Date.now(),
  ): Uint8Array | undefined {
    this.pruneExpired(nowMs)
    if (decrypted.flags === FLAG_SINGLE) {
      if (decrypted.plaintext.length > CRYPTO_MAX_MESSAGE_BYTES) {
        throw new Error('Message exceeds maximum allowed size.')
      }
      return decrypted.plaintext
    }
    if (decrypted.flags !== FLAG_CHUNK) {
      throw new Error('Unknown remote frame flags.')
    }
    if (decrypted.plaintext.length < CHUNK_META_BYTES) {
      throw new Error('Truncated remote chunk header.')
    }
    const view = new DataView(
      decrypted.plaintext.buffer,
      decrypted.plaintext.byteOffset,
      decrypted.plaintext.byteLength,
    )
    const streamId = view.getUint32(0)
    const chunkIndex = view.getUint32(4)
    const totalChunks = view.getUint32(8)
    const totalBytes = view.getUint32(12)
    const data = decrypted.plaintext.subarray(CHUNK_META_BYTES)

    if (
      totalChunks < 2 ||
      totalChunks > Math.ceil(CRYPTO_MAX_MESSAGE_BYTES / CRYPTO_CHUNK_PAYLOAD_BYTES) + 2 ||
      totalBytes === 0 ||
      totalBytes > CRYPTO_MAX_MESSAGE_BYTES ||
      chunkIndex >= totalChunks
    ) {
      throw new Error('Invalid remote chunk metadata or message size exceeds 8 MiB bound.')
    }

    let state = this.streams.get(streamId)
    if (!state) {
      if (chunkIndex !== 0) {
        throw new Error('Received non-initial chunk for expired or unknown stream.')
      }
      if (this.streams.size >= CRYPTO_MAX_CONCURRENT_STREAMS) {
        throw new Error('Exceeded maximum concurrent chunked reassembly streams.')
      }
      state = {
        totalChunks,
        totalBytes,
        chunks: Array.from<Uint8Array | undefined>({ length: totalChunks }),
        receivedChunks: 0,
        receivedBytes: 0,
        lastActivityAtMs: nowMs,
      }
      this.streams.set(streamId, state)
    } else if (state.totalChunks !== totalChunks || state.totalBytes !== totalBytes) {
      this.streams.delete(streamId)
      throw new Error('Conflicting chunk metadata for active stream.')
    }

    if (state.chunks[chunkIndex] !== undefined) {
      this.streams.delete(streamId)
      throw new Error('Duplicate chunk index in remote stream.')
    }
    if (state.receivedBytes + data.length > state.totalBytes) {
      this.streams.delete(streamId)
      throw new Error('Received chunk bytes exceed declared total message size.')
    }

    state.chunks[chunkIndex] = new Uint8Array(data)
    state.receivedChunks += 1
    state.receivedBytes += data.length
    state.lastActivityAtMs = nowMs

    if (state.receivedChunks < state.totalChunks) {
      this.schedulePrune(nowMs)
      return undefined
    }
    this.streams.delete(streamId)
    this.schedulePrune(nowMs)
    if (state.receivedBytes !== state.totalBytes) {
      throw new Error('Reassembled byte count mismatch.')
    }
    const orderedChunks: Uint8Array[] = []
    for (const chunk of state.chunks) {
      if (!chunk) {
        throw new Error('Missing chunk during remote stream reassembly.')
      }
      orderedChunks.push(chunk)
    }
    return concat(orderedChunks)
  }
}
