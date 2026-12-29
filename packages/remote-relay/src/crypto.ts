import { createHash, createPublicKey, verify as ed25519Verify } from 'node:crypto'

export const CRYPTO_PROTOCOL_VERSION = 6 as const
export const CRYPTO_HOST_AUTH_MAX_SKEW_MS = 120_000
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
const DEVICE_ID_RE = /^[a-f0-9]{32}$/u
const BASE64URL_32_RE = /^[A-Za-z0-9_-]{43}$/u
const BASE64URL_64_RE = /^[A-Za-z0-9_-]{86}$/u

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

export function deriveDeviceId(ed25519PublicKeyBase64Url: string): string {
  const raw = Buffer.from(ed25519PublicKeyBase64Url, 'base64url')
  if (raw.length !== 32) throw new Error('Invalid Ed25519 public key length.')
  return createHash('sha256').update('pact-device-id-v1\0').update(raw).digest('hex').slice(0, 32)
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
