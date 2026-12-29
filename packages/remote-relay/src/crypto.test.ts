import {
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign as ed25519Sign,
} from 'node:crypto'
import { describe, expect, it } from 'vitest'

import {
  CRYPTO_HOST_AUTH_MAX_SKEW_MS,
  CRYPTO_PROTOCOL_VERSION,
  deriveDeviceId,
  verifyRelayHostAuth,
} from './crypto.ts'

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

function createTestHostIdentity() {
  const pair = generateKeyPairSync('ed25519')
  const spki = pair.publicKey.export({ format: 'der', type: 'spki' })
  const ed25519PublicKey = spki.subarray(ED25519_SPKI_PREFIX.length).toString('base64url')
  const ed25519PrivateKeyDer = pair.privateKey
    .export({ format: 'der', type: 'pkcs8' })
    .toString('base64')
  return {
    deviceId: deriveDeviceId(ed25519PublicKey),
    ed25519PublicKey,
    ed25519PrivateKeyDer,
  }
}

function signHostAuth(
  privateKeyDerBase64: string,
  input: { readonly relayOrigin: string; readonly timestampMs: number; readonly challenge: string },
): string {
  const key = createPrivateKey({
    key: Buffer.from(privateKeyDerBase64, 'base64'),
    format: 'der',
    type: 'pkcs8',
  })
  const payload = Buffer.from(
    `pact-relay-host-auth-v1\0${input.relayOrigin}\0${String(input.timestampMs)}\0${input.challenge}`,
    'utf8',
  )
  return ed25519Sign(null, payload, key).toString('base64url')
}

describe('@pact/remote-relay standalone zero-dep host auth crypto', () => {
  it('derives stable 32-hex device IDs and rejects invalid public key lengths', () => {
    expect(CRYPTO_PROTOCOL_VERSION).toBe(6)
    expect(CRYPTO_HOST_AUTH_MAX_SKEW_MS).toBe(120_000)

    const host = createTestHostIdentity()
    expect(host.deviceId).toMatch(/^[a-f0-9]{32}$/u)
    expect(deriveDeviceId(host.ed25519PublicKey)).toBe(host.deviceId)
    expect(() => deriveDeviceId('AAAA')).toThrow(/Invalid Ed25519 public key length/u)
  })

  it('verifies domain-separated relay host auth signatures and enforces origin, skew, key, and deviceId bounds', () => {
    const host = createTestHostIdentity()
    const attacker = createTestHostIdentity()
    const challenge = randomBytes(32).toString('base64url')
    const nowMs = 1_750_000_000_000
    const relayOrigin = 'wss://relay.example.com/v1'
    const signature = signHostAuth(host.ed25519PrivateKeyDer, {
      relayOrigin,
      timestampMs: nowMs,
      challenge,
    })

    expect(
      verifyRelayHostAuth({
        hostId: host.deviceId,
        ed25519PublicKey: host.ed25519PublicKey,
        relayOrigin,
        timestampMs: nowMs,
        challenge,
        signature,
        nowMs: nowMs + 10_000,
      }),
    ).toBe(true)

    expect(
      verifyRelayHostAuth({
        hostId: host.deviceId,
        ed25519PublicKey: host.ed25519PublicKey,
        relayOrigin: 'wss://evil-relay.example.com/v1',
        timestampMs: nowMs,
        challenge,
        signature,
        nowMs,
      }),
    ).toBe(false)

    expect(
      verifyRelayHostAuth({
        hostId: host.deviceId,
        ed25519PublicKey: host.ed25519PublicKey,
        relayOrigin,
        timestampMs: nowMs,
        challenge,
        signature,
        nowMs: nowMs + CRYPTO_HOST_AUTH_MAX_SKEW_MS + 1,
      }),
    ).toBe(false)

    expect(
      verifyRelayHostAuth({
        hostId: attacker.deviceId,
        ed25519PublicKey: host.ed25519PublicKey,
        relayOrigin,
        timestampMs: nowMs,
        challenge,
        signature,
        nowMs,
      }),
    ).toBe(false)

    expect(
      verifyRelayHostAuth({
        hostId: host.deviceId,
        ed25519PublicKey: host.ed25519PublicKey,
        relayOrigin,
        timestampMs: nowMs,
        challenge,
        signature: 'A'.repeat(86),
        nowMs,
      }),
    ).toBe(false)
  })
})
