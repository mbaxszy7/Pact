import type { RemoteClientIdentity } from './identity.js'

import { concat, utf8, base64url } from './bytes.js'
import { CRYPTO_PROTOCOL_VERSION } from './channel.js'

async function transcript(fields: readonly (string | Uint8Array)[]) {
  const parts: Uint8Array[] = []
  for (const field of fields) {
    const bytes = typeof field === 'string' ? utf8(field) : field
    const length = new Uint8Array(4)
    new DataView(length.buffer).setUint32(0, bytes.length)
    parts.push(length, bytes)
  }
  return new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', concat(parts)))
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
  readonly sharedPointBytes: Uint8Array
  readonly passwordScalarBytes: Uint8Array
}) {
  return transcript([
    'pact-pair-spake2-p256-v1',
    String(input.version ?? CRYPTO_PROTOCOL_VERSION),
    input.relayOrigin,
    input.pairingSlotId,
    input.hostDeviceId,
    input.hostName,
    input.hostPlatform,
    input.hostEd25519PublicKey,
    input.hostX25519PublicKey,
    input.hostSpake2Share,
    input.hostNonce,
    input.clientDeviceId,
    input.clientName,
    input.clientPlatform,
    input.clientEd25519PublicKey,
    input.clientX25519PublicKey,
    input.clientSpake2Share,
    input.clientNonce,
    input.sharedPointBytes,
    input.passwordScalarBytes,
  ])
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
}) {
  return transcript([
    'pact-session-v1',
    String(CRYPTO_PROTOCOL_VERSION),
    input.relayOrigin,
    input.hostId,
    input.clientId,
    input.hostEphemeralPublicKey,
    input.clientEphemeralPublicKey,
    input.hostNonce,
    input.clientNonce,
    String(input.clientTimestampMs),
    String(input.hostTimestampMs),
  ])
}

export async function signSessionClientHello(
  identity: RemoteClientIdentity,
  input: {
    readonly relayOrigin: string
    readonly hostId: string
    readonly clientId: string
    readonly clientEphemeralPublicKey: string
    readonly clientNonce: string
    readonly timestampMs: number
  },
) {
  return base64url(
    await identity.sign(
      await transcript([
        'pact-session-client-hello-v1',
        String(CRYPTO_PROTOCOL_VERSION),
        input.relayOrigin,
        input.hostId,
        input.clientId,
        input.clientEphemeralPublicKey,
        input.clientNonce,
        String(input.timestampMs),
      ]),
    ),
  )
}
