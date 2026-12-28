import { concat, utf8, base64url, fromBase64, hkdf, fromHex } from './bytes.js'
export interface Spake2ClientSession {
  readonly scalarX: bigint
  readonly passwordScalarW: bigint
  readonly shareBase64Url: string
  readonly shareBytes: Uint8Array
}

export interface Spake2DerivedKeys {
  readonly confirmKeyHost: Uint8Array
  readonly confirmKeyClient: Uint8Array
  readonly decisionKey: Uint8Array
  readonly sasKey: Uint8Array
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

function bigIntFromBytes(bytes: Uint8Array): bigint {
  let out = 0n
  for (const byte of bytes) {
    out = (out << 8n) | BigInt(byte)
  }
  return out
}

function bigIntToBe32(value: bigint): Uint8Array {
  const hex = value.toString(16).padStart(64, '0')
  return fromHex(hex)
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

function encodeP256Compressed(point: P256Point): Uint8Array {
  if (point.z === 0n) {
    throw new Error('Cannot encode P-256 point at infinity.')
  }
  const zInv = modPow(point.z, P256_P - 2n, P256_P)
  const zInv2 = modP(zInv * zInv)
  const zInv3 = modP(zInv2 * zInv)
  const x = modP(point.x * zInv2)
  const y = modP(point.y * zInv3)
  const prefix = (y & 1n) === 1n ? 0x03 : 0x02
  return concat([Uint8Array.of(prefix), bigIntToBe32(x)])
}

function decodeP256Compressed(bytes: Uint8Array): P256Point {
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

const SPAKE2_M = decodeP256Compressed(fromHex(SPAKE2_P256_M_HEX))
const SPAKE2_N = decodeP256Compressed(fromHex(SPAKE2_P256_N_HEX))

function randomP256Scalar(): bigint {
  return (
    (bigIntFromBytes(globalThis.crypto.getRandomValues(new Uint8Array(48))) % (P256_N - 1n)) + 1n
  )
}

export async function deriveSpake2PasswordScalar(
  pairPin: string,
  relayOrigin: string,
  pairingSlotId: string,
) {
  const expanded = await hkdf(
    utf8(pairPin),
    utf8(relayOrigin + '\0' + pairingSlotId),
    'pact-spake2-p256-w-v1',
    48,
  )
  return (bigIntFromBytes(expanded) % (P256_N - 1n)) + 1n
}

export async function createSpake2ClientShare(
  pairPin: string,
  relayOrigin: string,
  pairingSlotId: string,
): Promise<Spake2ClientSession> {
  const passwordScalarW = await deriveSpake2PasswordScalar(pairPin, relayOrigin, pairingSlotId)
  const wM = p256Scale(passwordScalarW, SPAKE2_M)
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const scalarX = randomP256Scalar()
    const pA = p256Add(p256Scale(scalarX, P256_G), wM)
    if (pA.z !== 0n) {
      const shareBytes = encodeP256Compressed(pA)
      return {
        scalarX,
        passwordScalarW,
        shareBase64Url: base64url(shareBytes),
        shareBytes,
      }
    }
  }
  throw new Error('Failed to generate non-identity SPAKE2 client share.')
}

export function completeSpake2Client(
  session: Spake2ClientSession,
  hostShareBase64Url: string,
): {
  readonly sharedPointBytes: Uint8Array
  readonly passwordScalarBytes: Uint8Array
} {
  const hostShareBytes = fromBase64(hostShareBase64Url)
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

export async function deriveSpake2Keys(
  transcriptHash: Uint8Array,
  sharedPointBytes: Uint8Array,
): Promise<Spake2DerivedKeys> {
  const kA = await hkdf(transcriptHash, sharedPointBytes, 'pact-spake2-ka-v1', 32)
  const derive = (name: string) => hkdf(kA, transcriptHash, 'pact-spake2-' + name + '-v1', 32)
  const [confirmKeyHost, confirmKeyClient, decisionKey, sasKey] = await Promise.all([
    derive('confirm-host'),
    derive('confirm-client'),
    derive('decision'),
    derive('sas'),
  ])
  return { confirmKeyHost, confirmKeyClient, decisionKey, sasKey }
}

async function hmacKey(key: Uint8Array) {
  return globalThis.crypto.subtle.importKey(
    'raw',
    new Uint8Array(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  )
}

async function mac(key: Uint8Array, data: Uint8Array<ArrayBuffer>) {
  return new Uint8Array(await globalThis.crypto.subtle.sign('HMAC', await hmacKey(key), data))
}

async function verifyMac(key: Uint8Array, data: Uint8Array<ArrayBuffer>, proof: string) {
  if (!/^[A-Za-z0-9_-]{43}$/u.test(proof)) return false
  return globalThis.crypto.subtle.verify('HMAC', await hmacKey(key), fromBase64(proof), data)
}

const confirmPayload = (hash: Uint8Array) => concat([utf8('pact-spake2-confirm-v1\0'), hash])
const decisionPayload = (hash: Uint8Array, approved: boolean) =>
  concat([utf8('pact-pair-decision-mac-v1\0'), hash, Uint8Array.of(Number(approved))])
export async function computeSpake2Confirmation(key: Uint8Array, hash: Uint8Array) {
  return base64url(await mac(key, confirmPayload(hash)))
}

export function verifySpake2Confirmation(key: Uint8Array, hash: Uint8Array, proof: string) {
  return verifyMac(key, confirmPayload(hash), proof)
}

export async function computePairDecisionMac(key: Uint8Array, hash: Uint8Array, approved: boolean) {
  return base64url(await mac(key, decisionPayload(hash, approved)))
}

export function verifyPairDecisionMac(
  key: Uint8Array,
  hash: Uint8Array,
  approved: boolean,
  proof: string,
) {
  return verifyMac(key, decisionPayload(hash, approved), proof)
}

export async function deriveBoundSasCode(key: Uint8Array, hash: Uint8Array) {
  const digest = await mac(key, concat([utf8('pact-pair-sas-v1\0'), hash]))
  return (new DataView(digest.buffer).getBigUint64(0) % 1_000_000n).toString().padStart(6, '0')
}
