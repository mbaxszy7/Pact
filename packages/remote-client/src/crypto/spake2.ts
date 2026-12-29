import { p256 } from '@noble/curves/nist.js'
import { bytesToNumberBE } from '@noble/curves/utils.js'

import { concat, utf8, base64url, fromBase64, hkdf } from './bytes.js'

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

const Point = p256.Point
const P256_N = Point.Fn.ORDER
// Official RFC 9382 §4 P-256 compressed generator constants M and N
const SPAKE2_P256_M_HEX = '02886e2f97ace46e55ba9dd7242579f2993b64e16ef3dcab95afd497333d8fa12f'
const SPAKE2_P256_N_HEX = '03d8bbd6c639c62937b04d997f38c3770719c629d7014d49a24b4f98baa1292b49'

const M = Point.fromHex(SPAKE2_P256_M_HEX)
const N = Point.fromHex(SPAKE2_P256_N_HEX)

export function reduceSpake2PasswordScalar(expanded48: Uint8Array): bigint {
  if (expanded48.length !== 48) throw new Error('Expected 48 bytes of SPAKE2 scalar material.')
  return (bytesToNumberBE(expanded48) % (P256_N - 1n)) + 1n
}

type PointValue = typeof Point.BASE

function createShare(w: bigint, generator: PointValue) {
  const mask = generator.multiply(w)
  for (let attempt = 0; attempt < 8; attempt++) {
    const scalar = reduceSpake2PasswordScalar(globalThis.crypto.getRandomValues(new Uint8Array(48)))
    const share = Point.BASE.multiply(scalar).add(mask)
    if (!share.equals(Point.ZERO)) {
      const shareBytes = share.toBytes(true)
      return { scalar, shareBytes, shareBase64Url: base64url(shareBytes) }
    }
  }
  throw new Error('Failed to generate non-identity SPAKE2 share.')
}

function unmask(value: string, w: bigint, generator: PointValue) {
  if (!/^[A-Za-z0-9_-]{44}$/u.test(value)) throw new Error('Invalid compressed P-256 share.')
  const bytes = fromBase64(value)
  if (bytes.length !== 33 || (bytes[0] !== 2 && bytes[0] !== 3))
    throw new Error('Invalid compressed P-256 point prefix.')
  const share = Point.fromBytes(bytes)
  share.assertValidity()
  if (share.equals(Point.ZERO)) throw new Error('Invalid SPAKE2 identity point.')
  const unmasked = share.subtract(generator.multiply(w))
  if (unmasked.equals(Point.ZERO)) throw new Error('Rejected degenerate SPAKE2 share.')
  return unmasked
}

function completeExchange(peer: PointValue, scalar: bigint, w: bigint) {
  const shared = peer.multiply(scalar)
  if (shared.equals(Point.ZERO)) throw new Error('Rejected degenerate SPAKE2 shared point.')
  return { sharedPointBytes: shared.toBytes(true), passwordScalarBytes: Point.Fn.toBytes(w) }
}

export function createSpake2ClientShareWithScalar(passwordScalarW: bigint): Spake2ClientSession {
  const { scalar, ...share } = createShare(passwordScalarW, M)
  return { ...share, scalarX: scalar, passwordScalarW }
}

export function completeSpake2HostWithScalar(
  passwordScalarW: bigint,
  clientShareBase64Url: string,
) {
  const client = unmask(clientShareBase64Url, passwordScalarW, M)
  const { scalar, ...share } = createShare(passwordScalarW, N)
  return { ...share, ...completeExchange(client, scalar, passwordScalarW) }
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
  return reduceSpake2PasswordScalar(expanded)
}

export async function createSpake2ClientShare(
  pairPin: string,
  relayOrigin: string,
  pairingSlotId: string,
): Promise<Spake2ClientSession> {
  const passwordScalarW = await deriveSpake2PasswordScalar(pairPin, relayOrigin, pairingSlotId)
  return createSpake2ClientShareWithScalar(passwordScalarW)
}

export function completeSpake2Client(session: Spake2ClientSession, hostShareBase64Url: string) {
  const host = unmask(hostShareBase64Url, session.passwordScalarW, N)
  return completeExchange(host, session.scalarX, session.passwordScalarW)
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
