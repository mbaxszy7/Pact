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

// Shared protocol bounds (kept in parity with @pact/contracts/remote-control)
export const CRYPTO_PROTOCOL_VERSION = 4 as const
export const CRYPTO_MAX_FRAME_BYTES = 512 * 1024
export const CRYPTO_CHUNK_PAYLOAD_BYTES = 380 * 1024
export const CRYPTO_MAX_MESSAGE_BYTES = 8 * 1024 * 1024
export const CRYPTO_MAX_CONCURRENT_STREAMS = 2
export const CRYPTO_REASSEMBLY_IDLE_TIMEOUT_MS = 10_000
export const CRYPTO_HOST_AUTH_MAX_SKEW_MS = 120_000
export const CRYPTO_PAIR_ID_ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789'

// Fixed ASN.1 DER SPKI headers for raw 32-byte Ed25519 & X25519 public keys (RFC 8410)
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')

const DIRECTION_HOST_TO_CLIENT = 1 as const
const DIRECTION_CLIENT_TO_HOST = 2 as const
export type RemoteChannelDirection = 'host_to_client' | 'client_to_host'

const FLAG_SINGLE = 0x00
const FLAG_CHUNK = 0x01
const AEAD_HEADER_BYTES = 11 // version(1) + direction(1) + seq64(8) + flags(1)
const AEAD_TAG_BYTES = 16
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

export interface DerivedSessionKeys {
  readonly keyHostToClient: Buffer
  readonly keyClientToHost: Buffer
  readonly saltHostToClient: Buffer
  readonly saltClientToHost: Buffer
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

export function deriveDeviceId(ed25519PublicKeyBase64Url: string): string {
  const raw = Buffer.from(ed25519PublicKeyBase64Url, 'base64url')
  if (raw.length !== 32) throw new Error('Invalid Ed25519 public key length.')
  return createHash('sha256').update('pact-device-id-v1\0').update(raw).digest('hex').slice(0, 32)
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

// ── Pact v1 SPAKE2-style PAKE over NIST P-256 (secp256r1, RFC 9382 M/N generators, 33-byte SEC1 shares) ──

const P256_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn
const P256_B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n
const P256_GX = 0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n
const P256_GY = 0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n
const P256_SQRT_EXP = (P256_P + 1n) >> 2n
// Official RFC 9382 §4 P-256 compressed generator constants M and N
const SPAKE2_P256_M_HEX = '02886e2f97ace46e55ba9dd7242579f2993b64e16ef3dcab95afd497333d8fa12f'
const SPAKE2_P256_N_HEX = '03d8bbd6c639c62937b04d997f38c3770719c629d7014d49a24b4f98baa1292b49'

interface P256Point {
  readonly x: bigint
  readonly y: bigint
  readonly z: bigint
}

const P256_INF: P256Point = { x: 0n, y: 1n, z: 0n }
const P256_G: P256Point = { x: P256_GX, y: P256_GY, z: 1n }

function modP(value: bigint): bigint {
  const r = value % P256_P
  return r >= 0n ? r : r + P256_P
}

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n
  let b = ((base % modulus) + modulus) % modulus
  let e = exponent
  while (e > 0n) {
    if ((e & 1n) === 1n) result = (result * b) % modulus
    b = (b * b) % modulus
    e >>= 1n
  }
  return result
}

function bigIntFromBytes(bytes: Buffer): bigint {
  let out = 0n
  for (const byte of bytes) {
    out = (out << 8n) | BigInt(byte)
  }
  return out
}

function bigIntToBe32(value: bigint): Buffer {
  const hex = value.toString(16).padStart(64, '0')
  return Buffer.from(hex, 'hex')
}

function p256Double(p: P256Point): P256Point {
  if (p.z === 0n || p.y === 0n) return P256_INF
  const delta = modP(p.z * p.z)
  const gamma = modP(p.y * p.y)
  const beta = modP(p.x * gamma)
  const alpha = modP(3n * modP(p.x - delta) * modP(p.x + delta))
  const x3 = modP(alpha * alpha - 8n * beta)
  const z3 = modP(modP(p.y + p.z) * modP(p.y + p.z) - gamma - delta)
  const y3 = modP(alpha * modP(4n * beta - x3) - 8n * gamma * gamma)
  return { x: x3, y: y3, z: z3 }
}

function p256Add(p: P256Point, q: P256Point): P256Point {
  if (p.z === 0n) return q
  if (q.z === 0n) return p
  const z1z1 = modP(p.z * p.z)
  const z2z2 = modP(q.z * q.z)
  const u1 = modP(p.x * z2z2)
  const u2 = modP(q.x * z1z1)
  const s1 = modP(p.y * q.z * z2z2)
  const s2 = modP(q.y * p.z * z1z1)
  if (u1 === u2) {
    return s1 === s2 ? p256Double(p) : P256_INF
  }
  const h = modP(u2 - u1)
  const i = modP(4n * h * h)
  const j = modP(h * i)
  const r = modP(2n * (s2 - s1))
  const v = modP(u1 * i)
  const x3 = modP(r * r - j - 2n * v)
  const y3 = modP(r * modP(v - x3) - 2n * s1 * j)
  const z3 = modP(modP(modP(p.z + q.z) * modP(p.z + q.z) - z1z1 - z2z2) * h)
  return { x: x3, y: y3, z: z3 }
}

function p256Neg(p: P256Point): P256Point {
  if (p.z === 0n) return P256_INF
  return { x: p.x, y: modP(P256_P - p.y), z: p.z }
}

function p256Scale(scalar: bigint, point: P256Point): P256Point {
  let r0: P256Point = P256_INF
  let r1: P256Point = point
  for (let bit = 255; bit >= 0; bit -= 1) {
    if (((scalar >> BigInt(bit)) & 1n) === 0n) {
      r1 = p256Add(r0, r1)
      r0 = p256Double(r0)
    } else {
      r0 = p256Add(r0, r1)
      r1 = p256Double(r1)
    }
  }
  return r0
}

function encodeP256Compressed(point: P256Point): Buffer {
  if (point.z === 0n) {
    throw new Error('Cannot encode P-256 point at infinity.')
  }
  const zInv = modPow(point.z, P256_P - 2n, P256_P)
  const zInv2 = modP(zInv * zInv)
  const zInv3 = modP(zInv2 * zInv)
  const x = modP(point.x * zInv2)
  const y = modP(point.y * zInv3)
  const prefix = (y & 1n) === 1n ? 0x03 : 0x02
  return Buffer.concat([Buffer.from([prefix]), bigIntToBe32(x)])
}

function decodeP256Compressed(bytes: Buffer): P256Point {
  if (bytes.length !== 33) {
    throw new Error('Expected 33-byte compressed P-256 point.')
  }
  const prefix = bytes[0]
  if (prefix !== 0x02 && prefix !== 0x03) {
    throw new Error('Invalid compressed P-256 point prefix.')
  }
  const x = bigIntFromBytes(bytes.subarray(1))
  if (x >= P256_P) {
    throw new Error('P-256 x-coordinate out of field range.')
  }
  const rhs = modP(modP(modP(x * x) * x) - 3n * x + P256_B)
  let y = modPow(rhs, P256_SQRT_EXP, P256_P)
  if (modP(y * y) !== rhs) {
    throw new Error('Point is not on NIST P-256 curve.')
  }
  const wantOdd = prefix === 0x03 ? 1n : 0n
  if ((y & 1n) !== wantOdd) {
    y = P256_P - y
  }
  return { x, y, z: 1n }
}

const SPAKE2_M = decodeP256Compressed(Buffer.from(SPAKE2_P256_M_HEX, 'hex'))
const SPAKE2_N = decodeP256Compressed(Buffer.from(SPAKE2_P256_N_HEX, 'hex'))

function randomP256Scalar(): bigint {
  return (bigIntFromBytes(randomBytes(48)) % (P256_N - 1n)) + 1n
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
  return (bigIntFromBytes(expanded) % (P256_N - 1n)) + 1n
}

export function createSpake2ClientShare(
  pairPin: string,
  relayOrigin: string,
  pairingSlotId: string,
): Spake2ClientSession {
  const passwordScalarW = deriveSpake2PasswordScalar(pairPin, relayOrigin, pairingSlotId)
  const wM = p256Scale(passwordScalarW, SPAKE2_M)
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const scalarX = randomP256Scalar()
    const pA = p256Add(p256Scale(scalarX, P256_G), wM)
    if (pA.z !== 0n) {
      const shareBytes = encodeP256Compressed(pA)
      return {
        scalarX,
        passwordScalarW,
        shareBase64Url: shareBytes.toString('base64url'),
        shareBytes,
      }
    }
  }
  throw new Error('Failed to generate non-identity SPAKE2 client share.')
}

export function completeSpake2Host(input: {
  readonly pairPin: string
  readonly relayOrigin: string
  readonly pairingSlotId: string
  readonly clientShareBase64Url: string
}): Spake2HostResult {
  const clientShareBytes = Buffer.from(input.clientShareBase64Url, 'base64url')
  const pA = decodeP256Compressed(clientShareBytes)
  const w = deriveSpake2PasswordScalar(input.pairPin, input.relayOrigin, input.pairingSlotId)
  const unmaskedA = p256Add(pA, p256Neg(p256Scale(w, SPAKE2_M)))
  if (unmaskedA.z === 0n) {
    throw new Error('Rejected degenerate SPAKE2 client share.')
  }
  const wN = p256Scale(w, SPAKE2_N)
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const scalarY = randomP256Scalar()
    const pB = p256Add(p256Scale(scalarY, P256_G), wN)
    const K = p256Scale(scalarY, unmaskedA)
    if (pB.z !== 0n && K.z !== 0n) {
      const shareBytes = encodeP256Compressed(pB)
      return {
        shareBase64Url: shareBytes.toString('base64url'),
        shareBytes,
        sharedPointBytes: encodeP256Compressed(K),
        passwordScalarBytes: bigIntToBe32(w),
      }
    }
  }
  throw new Error('Failed to complete SPAKE2 host key exchange.')
}

export function completeSpake2Client(
  session: Spake2ClientSession,
  hostShareBase64Url: string,
): {
  readonly sharedPointBytes: Buffer
  readonly passwordScalarBytes: Buffer
} {
  const hostShareBytes = Buffer.from(hostShareBase64Url, 'base64url')
  const pB = decodeP256Compressed(hostShareBytes)
  const unmaskedB = p256Add(pB, p256Neg(p256Scale(session.passwordScalarW, SPAKE2_N)))
  if (unmaskedB.z === 0n) {
    throw new Error('Rejected degenerate SPAKE2 host share.')
  }
  const K = p256Scale(session.scalarX, unmaskedB)
  if (K.z === 0n) {
    throw new Error('Rejected degenerate SPAKE2 shared point.')
  }
  return {
    sharedPointBytes: encodeP256Compressed(K),
    passwordScalarBytes: bigIntToBe32(session.passwordScalarW),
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

export function verifyRelayHostAuth(input: {
  readonly hostId: string
  readonly ed25519PublicKey: string
  readonly relayOrigin: string
  readonly timestampMs: number
  readonly challenge: string
  readonly signature: string
  readonly nowMs?: number
}): boolean {
  const now = input.nowMs ?? Date.now()
  if (Math.abs(now - input.timestampMs) > CRYPTO_HOST_AUTH_MAX_SKEW_MS) return false
  if (
    !DEVICE_ID_RE.test(input.hostId) ||
    !BASE64URL_32_RE.test(input.ed25519PublicKey) ||
    !BASE64URL_64_RE.test(input.signature)
  ) {
    return false
  }
  try {
    if (deriveDeviceId(input.ed25519PublicKey) !== input.hostId) return false
    const sig = Buffer.from(input.signature, 'base64url')
    if (sig.length !== 64) return false
    return ed25519Verify(
      null,
      buildRelayHostAuthMessage(input),
      raw32ToPublicKey(input.ed25519PublicKey, ED25519_SPKI_PREFIX),
      sig,
    )
  } catch {
    return false
  }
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
export class RemoteAeadChannel {
  private readonly sendKey: Buffer
  private readonly sendSalt: Buffer
  private readonly recvKey: Buffer
  private readonly recvSalt: Buffer
  private readonly sendDirection: RemoteChannelDirection
  private readonly recvDirection: RemoteChannelDirection
  private nextSendSeq = 1n
  private nextExpectedRecvSeq = 1n

  constructor(role: 'host' | 'client', keys: DerivedSessionKeys) {
    if (role === 'host') {
      this.sendDirection = 'host_to_client'
      this.recvDirection = 'client_to_host'
      this.sendKey = keys.keyHostToClient
      this.sendSalt = keys.saltHostToClient
      this.recvKey = keys.keyClientToHost
      this.recvSalt = keys.saltClientToHost
    } else {
      this.sendDirection = 'client_to_host'
      this.recvDirection = 'host_to_client'
      this.sendKey = keys.keyClientToHost
      this.sendSalt = keys.saltClientToHost
      this.recvKey = keys.keyHostToClient
      this.recvSalt = keys.saltHostToClient
    }
  }

  encryptFrame(plaintext: Buffer, flags: number = FLAG_SINGLE): Buffer {
    const rawFrameBytes = plaintext.length + AEAD_HEADER_BYTES + AEAD_TAG_BYTES
    const base64WireBytes = Math.ceil(rawFrameBytes / 3) * 4
    if (base64WireBytes > CRYPTO_MAX_FRAME_BYTES) {
      throw new Error('Plaintext exceeds single encrypted frame Base64 wire budget.')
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
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()])
    const tag = cipher.getAuthTag()
    return Buffer.concat([aad, encrypted, tag])
  }

  decryptFrame(frame: Buffer): {
    readonly plaintext: Buffer
    readonly flags: number
    readonly seq: bigint
  } {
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

const CHUNK_META_BYTES = 16 // streamId(4) + chunkIndex(4) + totalChunks(4) + totalBytes(4)

/** Splits a logical message into bounded encrypted frames (single frame if <= 384 KiB). */
export function encodeAndEncryptLogicalMessage(
  channel: RemoteAeadChannel,
  messageBytes: Buffer,
  streamId: number,
): Buffer[] {
  if (messageBytes.length > CRYPTO_MAX_MESSAGE_BYTES) {
    throw new Error(`Logical message exceeds ${String(CRYPTO_MAX_MESSAGE_BYTES)} bytes.`)
  }
  if (messageBytes.length <= CRYPTO_CHUNK_PAYLOAD_BYTES) {
    return [channel.encryptFrame(messageBytes, FLAG_SINGLE)]
  }
  const totalChunks = Math.ceil(messageBytes.length / CRYPTO_CHUNK_PAYLOAD_BYTES)
  const frames: Buffer[] = []
  for (let index = 0; index < totalChunks; index += 1) {
    const start = index * CRYPTO_CHUNK_PAYLOAD_BYTES
    const slice = messageBytes.subarray(
      start,
      Math.min(messageBytes.length, start + CRYPTO_CHUNK_PAYLOAD_BYTES),
    )
    const chunkBuf = Buffer.allocUnsafe(CHUNK_META_BYTES + slice.length)
    chunkBuf.writeUInt32BE(streamId >>> 0, 0)
    chunkBuf.writeUInt32BE(index, 4)
    chunkBuf.writeUInt32BE(totalChunks, 8)
    chunkBuf.writeUInt32BE(messageBytes.length, 12)
    slice.copy(chunkBuf, CHUNK_META_BYTES)
    frames.push(channel.encryptFrame(chunkBuf, FLAG_CHUNK))
  }
  return frames
}

interface PendingReassemblyStream {
  readonly totalChunks: number
  readonly totalBytes: number
  readonly chunks: Array<Buffer | undefined>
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
    this.pruneTimer.unref()
  }

  admit(
    decrypted: { readonly plaintext: Buffer; readonly flags: number },
    nowMs: number = Date.now(),
  ): Buffer | undefined {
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
    const streamId = decrypted.plaintext.readUInt32BE(0)
    const chunkIndex = decrypted.plaintext.readUInt32BE(4)
    const totalChunks = decrypted.plaintext.readUInt32BE(8)
    const totalBytes = decrypted.plaintext.readUInt32BE(12)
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
        chunks: Array.from<Buffer | undefined>({ length: totalChunks }),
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

    state.chunks[chunkIndex] = Buffer.from(data)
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
    const orderedChunks: Buffer[] = []
    for (const chunk of state.chunks) {
      if (!chunk) {
        throw new Error('Missing chunk during remote stream reassembly.')
      }
      orderedChunks.push(chunk)
    }
    return Buffer.concat(orderedChunks, state.totalBytes)
  }
}
