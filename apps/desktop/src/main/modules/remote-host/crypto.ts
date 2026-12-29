import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  randomInt,
  sign as ed25519Sign,
  timingSafeEqual,
  verify as ed25519Verify,
} from 'node:crypto'

import {
  AEAD_HEADER_BYTES,
  AEAD_TAG_BYTES,
  FLAG_SINGLE,
  DIRECTION_HOST_TO_CLIENT,
  DIRECTION_CLIENT_TO_HOST,
  CRYPTO_PROTOCOL_VERSION,
  CRYPTO_MAX_FRAME_BYTES,
  logicalMessageChunks,
  reduceSpake2PasswordScalar,
  createSpake2ClientShareWithScalar,
  completeSpake2HostWithScalar,
  completeSpake2Client as completePortableClient,
  type RemoteChannelDirection,
  type RemoteAeadChannelLike,
  type DerivedSessionKeys,
} from '@pact/remote-client'
import { CRYPTO_HOST_AUTH_MAX_SKEW_MS, deriveDeviceId } from '@pact/remote-relay/crypto'

export {
  CRYPTO_HOST_AUTH_MAX_SKEW_MS,
  deriveDeviceId,
  verifyRelayHostAuth,
} from '@pact/remote-relay/crypto'
export {
  CRYPTO_PROTOCOL_VERSION,
  CRYPTO_MAX_FRAME_BYTES,
  CRYPTO_CHUNK_PAYLOAD_BYTES,
  CRYPTO_MAX_MESSAGE_BYTES,
  CRYPTO_MAX_CONCURRENT_STREAMS,
  CRYPTO_REASSEMBLY_IDLE_TIMEOUT_MS,
  RemoteMessageReassembler,
  encodeBinaryRelayFrame,
  decodeBinaryRelayFrame,
  type RemoteChannelDirection,
  type DerivedSessionKeys,
} from '@pact/remote-client'

export const CRYPTO_PAIR_ID_ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789'

// Fixed ASN.1 DER SPKI headers for raw 32-byte Ed25519 & X25519 public keys (RFC 8410)
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')

const DEVICE_ID_RE = /^[a-f0-9]{32}$/u
const BASE64URL_32_RE = /^[A-Za-z0-9_-]{43}$/u
const BASE64URL_64_RE = /^[A-Za-z0-9_-]{86}$/u

export interface RemoteDeviceIdentityMaterial {
  readonly deviceId: string
  readonly ed25519PublicKey: string
  readonly ed25519PrivateKeyDer: string
  readonly x25519PublicKey: string
  readonly x25519PrivateKeyDer: string
}

export interface EphemeralX25519KeyPair {
  readonly publicKey: string
  readonly privateKeyDer: string
}

export interface GeneratedPairingCode {
  readonly pairId: string
  readonly pairPin: string
  readonly code: string
  readonly pairingSlotId: string
}

function spkiToRaw32(spkiDer: Buffer, expectedPrefix: Buffer): Buffer {
  if (
    spkiDer.length !== expectedPrefix.length + 32 ||
    !spkiDer.subarray(0, expectedPrefix.length).equals(expectedPrefix)
  ) {
    throw new Error('Unexpected SPKI key encoding.')
  }
  return spkiDer.subarray(expectedPrefix.length)
}

function raw32ToPublicKey(rawBase64Url: string, prefix: Buffer) {
  const raw = Buffer.from(rawBase64Url, 'base64url')
  if (raw.length !== 32) {
    throw new Error('Expected 32-byte raw public key.')
  }
  return createPublicKey({
    key: Buffer.concat([prefix, raw]),
    format: 'der',
    type: 'spki',
  })
}

function privateKeyFromDer(derBase64: string) {
  return createPrivateKey({
    key: Buffer.from(derBase64, 'base64'),
    format: 'der',
    type: 'pkcs8',
  })
}

export function randomNonce32(): string {
  return randomBytes(32).toString('base64url')
}

export function generateDeviceIdentity(): RemoteDeviceIdentityMaterial {
  const ed = generateKeyPairSync('ed25519')
  const x = generateKeyPairSync('x25519')
  const edPubRaw = spkiToRaw32(
    ed.publicKey.export({ format: 'der', type: 'spki' }),
    ED25519_SPKI_PREFIX,
  )
  const xPubRaw = spkiToRaw32(
    x.publicKey.export({ format: 'der', type: 'spki' }),
    X25519_SPKI_PREFIX,
  )
  const ed25519PublicKey = edPubRaw.toString('base64url')
  return {
    deviceId: deriveDeviceId(ed25519PublicKey),
    ed25519PublicKey,
    ed25519PrivateKeyDer: ed.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
    x25519PublicKey: xPubRaw.toString('base64url'),
    x25519PrivateKeyDer: x.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
  }
}

export function createEphemeralX25519KeyPair(): EphemeralX25519KeyPair {
  const pair = generateKeyPairSync('x25519')
  const raw = spkiToRaw32(
    pair.publicKey.export({ format: 'der', type: 'spki' }),
    X25519_SPKI_PREFIX,
  )
  return {
    publicKey: raw.toString('base64url'),
    privateKeyDer: pair.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
  }
}

export function computeX25519SharedSecret(
  privateKeyDerBase64: string,
  peerPublicKeyBase64Url: string,
): Buffer {
  const secret = diffieHellman({
    privateKey: privateKeyFromDer(privateKeyDerBase64),
    publicKey: raw32ToPublicKey(peerPublicKeyBase64Url, X25519_SPKI_PREFIX),
  })
  // Reject all-zero low-order X25519 shared secrets (RFC 7748 §6.1)
  let nonZero = 0
  for (const byte of secret) nonZero |= byte
  if (nonZero === 0) {
    throw new Error('Rejected low-order X25519 shared secret.')
  }
  return secret
}

export function derivePairingSlotId(pairId: string): string {
  return createHash('sha256')
    .update('pact-pairing-slot-v1\0')
    .update(pairId.toUpperCase())
    .digest()
    .subarray(0, 16)
    .toString('base64url')
}

export function generatePairingCode(): GeneratedPairingCode {
  let pairId = ''
  for (let i = 0; i < 4; i += 1) {
    pairId += CRYPTO_PAIR_ID_ALPHABET[randomInt(0, CRYPTO_PAIR_ID_ALPHABET.length)]!
  }
  const pairPin = String(randomInt(0, 1_000_000)).padStart(6, '0')
  return {
    pairId,
    pairPin,
    code: `${pairId}-${pairPin}`,
    pairingSlotId: derivePairingSlotId(pairId),
  }
}

export interface Spake2ClientSession {
  readonly scalarX: bigint
  readonly passwordScalarW: bigint
  readonly shareBase64Url: string
  readonly shareBytes: Buffer
}

export interface Spake2HostResult {
  readonly shareBase64Url: string
  readonly shareBytes: Buffer
  readonly sharedPointBytes: Buffer
  readonly passwordScalarBytes: Buffer
}

export interface Spake2DerivedKeys {
  readonly confirmKeyHost: Buffer
  readonly confirmKeyClient: Buffer
  readonly decisionKey: Buffer
  readonly sasKey: Buffer
}

export function deriveSpake2PasswordScalar(
  pairPin: string,
  relayOrigin: string,
  pairingSlotId: string,
): bigint {
  const expanded = Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(pairPin, 'utf8'),
      Buffer.from(`${relayOrigin}\0${pairingSlotId}`, 'utf8'),
      'pact-spake2-p256-w-v1',
      48,
    ),
  )
  return reduceSpake2PasswordScalar(expanded)
}

export function createSpake2ClientShare(
  pairPin: string,
  relayOrigin: string,
  pairingSlotId: string,
): Spake2ClientSession {
  const passwordScalarW = deriveSpake2PasswordScalar(pairPin, relayOrigin, pairingSlotId)
  const share = createSpake2ClientShareWithScalar(passwordScalarW)
  return { ...share, shareBytes: Buffer.from(share.shareBytes) }
}

export function completeSpake2Host(input: {
  readonly pairPin: string
  readonly relayOrigin: string
  readonly pairingSlotId: string
  readonly clientShareBase64Url: string
}): Spake2HostResult {
  const w = deriveSpake2PasswordScalar(input.pairPin, input.relayOrigin, input.pairingSlotId)
  const result = completeSpake2HostWithScalar(w, input.clientShareBase64Url)
  return {
    shareBase64Url: result.shareBase64Url,
    shareBytes: Buffer.from(result.shareBytes),
    sharedPointBytes: Buffer.from(result.sharedPointBytes),
    passwordScalarBytes: Buffer.from(result.passwordScalarBytes),
  }
}

export function completeSpake2Client(
  session: Spake2ClientSession,
  hostShareBase64Url: string,
): {
  readonly sharedPointBytes: Buffer
  readonly passwordScalarBytes: Buffer
} {
  const result = completePortableClient(session, hostShareBase64Url)
  return {
    sharedPointBytes: Buffer.from(result.sharedPointBytes),
    passwordScalarBytes: Buffer.from(result.passwordScalarBytes),
  }
}

export function deriveSpake2Keys(
  transcriptHash: Buffer,
  sharedPointBytes: Buffer,
): Spake2DerivedKeys {
  const kA = Buffer.from(
    hkdfSync('sha256', transcriptHash, sharedPointBytes, 'pact-spake2-ka-v1', 32),
  )
  return {
    confirmKeyHost: Buffer.from(
      hkdfSync('sha256', kA, transcriptHash, 'pact-spake2-confirm-host-v1', 32),
    ),
    confirmKeyClient: Buffer.from(
      hkdfSync('sha256', kA, transcriptHash, 'pact-spake2-confirm-client-v1', 32),
    ),
    decisionKey: Buffer.from(hkdfSync('sha256', kA, transcriptHash, 'pact-spake2-decision-v1', 32)),
    sasKey: Buffer.from(hkdfSync('sha256', kA, transcriptHash, 'pact-spake2-sas-v1', 32)),
  }
}

export function computeSpake2Confirmation(confirmKey: Buffer, transcriptHash: Buffer): string {
  return createHmac('sha256', confirmKey)
    .update('pact-spake2-confirm-v1\0')
    .update(transcriptHash)
    .digest('base64url')
}

export function verifySpake2Confirmation(
  confirmKey: Buffer,
  transcriptHash: Buffer,
  proofBase64Url: string,
): boolean {
  const expected = Buffer.from(computeSpake2Confirmation(confirmKey, transcriptHash), 'base64url')
  const actual = Buffer.from(proofBase64Url, 'base64url')
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

export function computePairDecisionMac(
  decisionKey: Buffer,
  transcriptHash: Buffer,
  approved: boolean,
): string {
  return createHmac('sha256', decisionKey)
    .update('pact-pair-decision-mac-v1\0')
    .update(transcriptHash)
    .update(Buffer.from([approved ? 1 : 0]))
    .digest('base64url')
}

export function verifyPairDecisionMac(
  decisionKey: Buffer,
  transcriptHash: Buffer,
  approved: boolean,
  macBase64Url: string,
): boolean {
  const expected = Buffer.from(
    computePairDecisionMac(decisionKey, transcriptHash, approved),
    'base64url',
  )
  const actual = Buffer.from(macBase64Url, 'base64url')
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

export function deriveBoundSasCode(sasKey: Buffer, transcriptHash: Buffer): string {
  const digest = createHmac('sha256', sasKey)
    .update('pact-pair-sas-v1\0')
    .update(transcriptHash)
    .digest()
  const value = digest.readBigUInt64BE(0) % 1_000_000n
  return value.toString(10).padStart(6, '0')
}

/** Domain-separated Relay Host authentication challenge payload. */
function buildRelayHostAuthMessage(input: {
  readonly relayOrigin: string
  readonly timestampMs: number
  readonly challenge: string
}): Buffer {
  return Buffer.from(
    `pact-relay-host-auth-v1\0${input.relayOrigin}\0${String(input.timestampMs)}\0${input.challenge}`,
    'utf8',
  )
}

export function signRelayHostAuth(
  privateKeyDerBase64: string,
  input: {
    readonly relayOrigin: string
    readonly timestampMs: number
    readonly challenge: string
  },
): string {
  return ed25519Sign(
    null,
    buildRelayHostAuthMessage(input),
    privateKeyFromDer(privateKeyDerBase64),
  ).toString('base64url')
}

function updateLenPrefixed(hash: ReturnType<typeof createHash>, value: string): void {
  const bytes = Buffer.from(value, 'utf8')
  const len = Buffer.allocUnsafe(4)
  len.writeUInt32BE(bytes.length, 0)
  hash.update(len)
  hash.update(bytes)
}

function updateBytesLenPrefixed(hash: ReturnType<typeof createHash>, bytes: Buffer): void {
  const len = Buffer.allocUnsafe(4)
  len.writeUInt32BE(bytes.length, 0)
  hash.update(len)
  hash.update(bytes)
}

export function computePairingTranscriptHash(input: {
  readonly version?: number | undefined
  readonly relayOrigin: string
  readonly pairingSlotId: string
  readonly hostDeviceId: string
  readonly hostName: string
  readonly hostPlatform: string
  readonly hostEd25519PublicKey: string
  readonly hostX25519PublicKey: string
  readonly hostSpake2Share: string
  readonly hostNonce: string
  readonly clientDeviceId: string
  readonly clientName: string
  readonly clientPlatform: string
  readonly clientEd25519PublicKey: string
  readonly clientX25519PublicKey: string
  readonly clientSpake2Share: string
  readonly clientNonce: string
  readonly sharedPointBytes: Buffer
  readonly passwordScalarBytes: Buffer
}): Buffer {
  const hash = createHash('sha256')
  updateLenPrefixed(hash, 'pact-pair-spake2-p256-v1')
  updateLenPrefixed(hash, String(input.version ?? CRYPTO_PROTOCOL_VERSION))
  updateLenPrefixed(hash, input.relayOrigin)
  updateLenPrefixed(hash, input.pairingSlotId)
  updateLenPrefixed(hash, input.hostDeviceId)
  updateLenPrefixed(hash, input.hostName)
  updateLenPrefixed(hash, input.hostPlatform)
  updateLenPrefixed(hash, input.hostEd25519PublicKey)
  updateLenPrefixed(hash, input.hostX25519PublicKey)
  updateLenPrefixed(hash, input.hostSpake2Share)
  updateLenPrefixed(hash, input.hostNonce)
  updateLenPrefixed(hash, input.clientDeviceId)
  updateLenPrefixed(hash, input.clientName)
  updateLenPrefixed(hash, input.clientPlatform)
  updateLenPrefixed(hash, input.clientEd25519PublicKey)
  updateLenPrefixed(hash, input.clientX25519PublicKey)
  updateLenPrefixed(hash, input.clientSpake2Share)
  updateLenPrefixed(hash, input.clientNonce)
  updateBytesLenPrefixed(hash, input.sharedPointBytes)
  updateBytesLenPrefixed(hash, input.passwordScalarBytes)
  return hash.digest()
}

export function signPairDecision(
  hostPrivateKeyDerBase64: string,
  transcriptHash: Buffer,
  approved: boolean,
): string {
  const payload = Buffer.concat([
    Buffer.from('pact-pair-decision-v1\0', 'utf8'),
    transcriptHash,
    Buffer.from([approved ? 1 : 0]),
  ])
  return ed25519Sign(null, payload, privateKeyFromDer(hostPrivateKeyDerBase64)).toString(
    'base64url',
  )
}

export function verifyPairDecision(
  hostEd25519PublicKeyBase64Url: string,
  transcriptHash: Buffer,
  approved: boolean,
  signatureBase64Url: string,
): boolean {
  try {
    const sig = Buffer.from(signatureBase64Url, 'base64url')
    if (sig.length !== 64) return false
    const payload = Buffer.concat([
      Buffer.from('pact-pair-decision-v1\0', 'utf8'),
      transcriptHash,
      Buffer.from([approved ? 1 : 0]),
    ])
    return ed25519Verify(
      null,
      payload,
      raw32ToPublicKey(hostEd25519PublicKeyBase64Url, ED25519_SPKI_PREFIX),
      sig,
    )
  } catch {
    return false
  }
}

export function deriveSasCode(transcriptHash: Buffer): string {
  const value = transcriptHash.readBigUInt64BE(0) % 1_000_000n
  return value.toString(10).padStart(6, '0')
}

export function buildSasThreeChoices(realSasCode: string): [string, string, string] {
  const choices = new Set<string>([realSasCode])
  while (choices.size < 3) {
    choices.add(String(randomInt(0, 1_000_000)).padStart(6, '0'))
  }
  const list = [...choices]
  for (let i = list.length - 1; i > 0; i -= 1) {
    const j = randomInt(0, i + 1)
    ;[list[i], list[j]] = [list[j]!, list[i]!]
  }
  return [list[0]!, list[1]!, list[2]!]
}

function buildSessionClientHelloDigest(input: {
  readonly relayOrigin: string
  readonly hostId: string
  readonly clientId: string
  readonly clientEphemeralPublicKey: string
  readonly clientNonce: string
  readonly timestampMs: number
}): Buffer {
  const hash = createHash('sha256')
  updateLenPrefixed(hash, 'pact-session-client-hello-v1')
  updateLenPrefixed(hash, String(CRYPTO_PROTOCOL_VERSION))
  updateLenPrefixed(hash, input.relayOrigin)
  updateLenPrefixed(hash, input.hostId)
  updateLenPrefixed(hash, input.clientId)
  updateLenPrefixed(hash, input.clientEphemeralPublicKey)
  updateLenPrefixed(hash, input.clientNonce)
  updateLenPrefixed(hash, String(input.timestampMs))
  return hash.digest()
}

export function signSessionClientHello(
  clientPrivateKeyDerBase64: string,
  input: {
    readonly relayOrigin: string
    readonly hostId: string
    readonly clientId: string
    readonly clientEphemeralPublicKey: string
    readonly clientNonce: string
    readonly timestampMs: number
  },
): string {
  return ed25519Sign(
    null,
    buildSessionClientHelloDigest(input),
    privateKeyFromDer(clientPrivateKeyDerBase64),
  ).toString('base64url')
}

export function verifySessionClientHello(input: {
  readonly relayOrigin: string
  readonly hostId: string
  readonly clientId: string
  readonly clientEd25519PublicKey: string
  readonly clientEphemeralPublicKey: string
  readonly clientNonce: string
  readonly timestampMs: number
  readonly signature: string
  readonly nowMs?: number
}): boolean {
  const now = input.nowMs ?? Date.now()
  if (Math.abs(now - input.timestampMs) > CRYPTO_HOST_AUTH_MAX_SKEW_MS) return false
  if (
    !DEVICE_ID_RE.test(input.hostId) ||
    !DEVICE_ID_RE.test(input.clientId) ||
    !BASE64URL_32_RE.test(input.clientEd25519PublicKey) ||
    !BASE64URL_32_RE.test(input.clientEphemeralPublicKey) ||
    !BASE64URL_64_RE.test(input.signature)
  ) {
    return false
  }
  try {
    if (deriveDeviceId(input.clientEd25519PublicKey) !== input.clientId) return false
    const sig = Buffer.from(input.signature, 'base64url')
    if (sig.length !== 64) return false
    return ed25519Verify(
      null,
      buildSessionClientHelloDigest(input),
      raw32ToPublicKey(input.clientEd25519PublicKey, ED25519_SPKI_PREFIX),
      sig,
    )
  } catch {
    return false
  }
}

export function computeSessionTranscriptHash(input: {
  readonly relayOrigin: string
  readonly hostId: string
  readonly clientId: string
  readonly hostEphemeralPublicKey: string
  readonly clientEphemeralPublicKey: string
  readonly hostNonce: string
  readonly clientNonce: string
  readonly clientTimestampMs: number
  readonly hostTimestampMs: number
}): Buffer {
  const hash = createHash('sha256')
  updateLenPrefixed(hash, 'pact-session-v1')
  updateLenPrefixed(hash, String(CRYPTO_PROTOCOL_VERSION))
  updateLenPrefixed(hash, input.relayOrigin)
  updateLenPrefixed(hash, input.hostId)
  updateLenPrefixed(hash, input.clientId)
  updateLenPrefixed(hash, input.hostEphemeralPublicKey)
  updateLenPrefixed(hash, input.clientEphemeralPublicKey)
  updateLenPrefixed(hash, input.hostNonce)
  updateLenPrefixed(hash, input.clientNonce)
  updateLenPrefixed(hash, String(input.clientTimestampMs))
  updateLenPrefixed(hash, String(input.hostTimestampMs))
  return hash.digest()
}

export function signTranscript(
  privateKeyDerBase64: string,
  domain: string,
  transcriptHash: Buffer,
): string {
  const payload = Buffer.concat([Buffer.from(`${domain}\0`, 'utf8'), transcriptHash])
  return ed25519Sign(null, payload, privateKeyFromDer(privateKeyDerBase64)).toString('base64url')
}

export function verifyTranscriptSignature(
  publicKeyBase64Url: string,
  domain: string,
  transcriptHash: Buffer,
  signatureBase64Url: string,
): boolean {
  try {
    const sig = Buffer.from(signatureBase64Url, 'base64url')
    if (sig.length !== 64) return false
    const payload = Buffer.concat([Buffer.from(`${domain}\0`, 'utf8'), transcriptHash])
    return ed25519Verify(
      null,
      payload,
      raw32ToPublicKey(publicKeyBase64Url, ED25519_SPKI_PREFIX),
      sig,
    )
  } catch {
    return false
  }
}

export function deriveSessionKeys(
  sharedSecret: Buffer,
  transcriptHash: Buffer,
): DerivedSessionKeys {
  const h2c = Buffer.from(hkdfSync('sha256', sharedSecret, transcriptHash, 'pact-e2ee-h2c-v1', 36))
  const c2h = Buffer.from(hkdfSync('sha256', sharedSecret, transcriptHash, 'pact-e2ee-c2h-v1', 36))
  return {
    keyHostToClient: h2c.subarray(0, 32),
    saltHostToClient: h2c.subarray(32, 36),
    keyClientToHost: c2h.subarray(0, 32),
    saltClientToHost: c2h.subarray(32, 36),
  }
}

function directionByte(direction: RemoteChannelDirection): number {
  return direction === 'host_to_client' ? DIRECTION_HOST_TO_CLIENT : DIRECTION_CLIENT_TO_HOST
}

function buildAad(direction: RemoteChannelDirection, seq: bigint, flags: number): Buffer {
  const aad = Buffer.allocUnsafe(AEAD_HEADER_BYTES)
  aad.writeUInt8(CRYPTO_PROTOCOL_VERSION, 0)
  aad.writeUInt8(directionByte(direction), 1)
  aad.writeBigUInt64BE(seq, 2)
  aad.writeUInt8(flags, 10)
  return aad
}

function buildNonce(salt4: Buffer, seq: bigint): Buffer {
  const nonce = Buffer.allocUnsafe(12)
  salt4.copy(nonce, 0, 0, 4)
  nonce.writeBigUInt64BE(seq, 4)
  return nonce
}

/**
 * Bidirectional AES-256-GCM AEAD channel (supported natively by both Node.js OpenSSL and
 * Electron BoringSSL) with strictly separated directional keys, monotonic 64-bit sequence
 * numbers (anti-replay & anti-reflection), and bound AAD.
 */
export class NodeRemoteAeadChannel implements RemoteAeadChannelLike {
  private readonly sendKey: Buffer
  private readonly sendSalt: Buffer
  private readonly recvKey: Buffer
  private readonly recvSalt: Buffer
  private readonly sendDirection: RemoteChannelDirection
  private readonly recvDirection: RemoteChannelDirection
  private nextSendSeq = 1n
  private nextExpectedRecvSeq = 1n

  constructor(role: 'host' | 'client', keys: DerivedSessionKeys) {
    const host = role === 'host'
    if (
      keys.keyHostToClient.length !== 32 ||
      keys.keyClientToHost.length !== 32 ||
      keys.saltHostToClient.length !== 4 ||
      keys.saltClientToHost.length !== 4
    )
      throw new Error('Invalid session key material.')
    this.sendDirection = host ? 'host_to_client' : 'client_to_host'
    this.recvDirection = host ? 'client_to_host' : 'host_to_client'
    this.sendKey = Buffer.from(host ? keys.keyHostToClient : keys.keyClientToHost)
    this.recvKey = Buffer.from(host ? keys.keyClientToHost : keys.keyHostToClient)
    this.sendSalt = Buffer.from(host ? keys.saltHostToClient : keys.saltClientToHost)
    this.recvSalt = Buffer.from(host ? keys.saltClientToHost : keys.saltHostToClient)
  }

  encryptFrame(plaintext: Uint8Array, flags: number = FLAG_SINGLE): Buffer {
    const rawFrameBytes = plaintext.length + AEAD_HEADER_BYTES + AEAD_TAG_BYTES
    if (rawFrameBytes > CRYPTO_MAX_FRAME_BYTES) {
      throw new Error('Plaintext exceeds single encrypted frame wire budget.')
    }
    if (this.nextSendSeq > 0xffff_ffff_ffff_ffffn) {
      throw new Error('AEAD sequence number exhausted; reconnect to rotate session keys.')
    }
    const seq = this.nextSendSeq
    this.nextSendSeq += 1n
    const aad = buildAad(this.sendDirection, seq, flags)
    const nonce = buildNonce(this.sendSalt, seq)
    const cipher = createCipheriv('aes-256-gcm', this.sendKey, nonce, {
      authTagLength: AEAD_TAG_BYTES,
    })
    cipher.setAAD(aad)
    return Buffer.concat([aad, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()])
  }

  decryptFrame(bytes: Uint8Array): {
    readonly plaintext: Buffer
    readonly flags: number
    readonly seq: bigint
  } {
    const frame = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    if (
      frame.length < AEAD_HEADER_BYTES + AEAD_TAG_BYTES ||
      frame.length > CRYPTO_MAX_FRAME_BYTES
    ) {
      throw new Error('Encrypted frame size is out of bounds.')
    }
    const version = frame.readUInt8(0)
    const dir = frame.readUInt8(1)
    const seq = frame.readBigUInt64BE(2)
    const flags = frame.readUInt8(10)

    if (version !== CRYPTO_PROTOCOL_VERSION) {
      throw new Error('Unsupported encrypted frame protocol version.')
    }
    if (dir !== directionByte(this.recvDirection)) {
      throw new Error('Rejected reflected or wrong-direction encrypted frame.')
    }
    if (seq !== this.nextExpectedRecvSeq) {
      throw new Error('Rejected replayed, skipped, or out-of-order encrypted frame.')
    }

    const aad = frame.subarray(0, AEAD_HEADER_BYTES)
    const ciphertext = frame.subarray(AEAD_HEADER_BYTES, frame.length - AEAD_TAG_BYTES)
    const tag = frame.subarray(frame.length - AEAD_TAG_BYTES)
    const nonce = buildNonce(this.recvSalt, seq)

    const decipher = createDecipheriv('aes-256-gcm', this.recvKey, nonce, {
      authTagLength: AEAD_TAG_BYTES,
    })
    decipher.setAAD(aad)
    decipher.setAuthTag(tag)
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    this.nextExpectedRecvSeq = seq + 1n
    return { plaintext, flags, seq }
  }
}

export { NodeRemoteAeadChannel as RemoteAeadChannel }

export function createNodeAeadChannel(
  role: 'host' | 'client',
  keys: DerivedSessionKeys,
): NodeRemoteAeadChannel {
  return new NodeRemoteAeadChannel(role, keys)
}

export function encodeAndEncryptLogicalMessage(
  channel: NodeRemoteAeadChannel,
  messageBytes: Uint8Array,
  streamId: number,
): Buffer[] {
  return Array.from(logicalMessageChunks(messageBytes, streamId), (chunk) =>
    channel.encryptFrame(chunk.plaintext, chunk.flags),
  )
}
