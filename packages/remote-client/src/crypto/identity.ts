import { base64url, concat, fromBase64, utf8 } from './bytes.js'

export interface RemoteClientIdentity {
  readonly deviceId: string
  readonly ed25519PublicKey: string
  readonly x25519PublicKey: string
  sign(message: Uint8Array): Promise<Uint8Array>
}

export interface PortableWebClientIdentity extends RemoteClientIdentity {
  readonly signingKey: CryptoKey
}

export function randomNonce32(): string {
  return base64url(globalThis.crypto.getRandomValues(new Uint8Array(32)))
}

function publicKeyBytes(raw: string) {
  if (!/^[A-Za-z0-9_-]{43}$/u.test(raw)) throw new Error('Invalid 32-byte public key.')
  return fromBase64(raw)
}

export async function deriveDeviceId(publicKey: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    concat([utf8('pact-device-id-v1\0'), publicKeyBytes(publicKey)]),
  )
  return Array.from(new Uint8Array(digest, 0, 16), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
}

export async function derivePairingSlotId(pairId: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    utf8('pact-pairing-slot-v1\0' + pairId.toUpperCase()),
  )
  return base64url(new Uint8Array(digest, 0, 16))
}

export interface EphemeralX25519KeyPair {
  readonly privateKey: CryptoKey
  readonly publicKey: string
}

async function exportPublicKey(key: CryptoKey) {
  return base64url(new Uint8Array(await globalThis.crypto.subtle.exportKey('raw', key)))
}

export async function createEphemeralX25519KeyPair(): Promise<EphemeralX25519KeyPair> {
  const pair = await globalThis.crypto.subtle.generateKey('X25519', false, ['deriveBits'])
  return { privateKey: pair.privateKey, publicKey: await exportPublicKey(pair.publicKey) }
}

export async function computeX25519SharedSecret(privateKey: CryptoKey, peerPublicKey: string) {
  const peer = await globalThis.crypto.subtle.importKey(
    'raw',
    publicKeyBytes(peerPublicKey),
    'X25519',
    false,
    [],
  )
  const bits = await globalThis.crypto.subtle.deriveBits(
    { name: 'X25519', public: peer },
    privateKey,
    256,
  )
  const secret = new Uint8Array(bits)
  let nonZero = 0
  for (const byte of secret) nonZero |= byte
  if (!nonZero) throw new Error('Rejected low-order X25519 shared secret.')
  return secret
}

// Methods live on the prototype so structured clone stores only the public
// fields and the non-extractable signing key. Restore the method after a read.
class WebIdentity implements PortableWebClientIdentity {
  readonly deviceId: string
  readonly ed25519PublicKey: string
  readonly x25519PublicKey: string
  readonly signingKey: CryptoKey

  constructor(material: Omit<PortableWebClientIdentity, 'sign'>) {
    const { signingKey } = material
    if (
      signingKey.extractable ||
      signingKey.type !== 'private' ||
      signingKey.algorithm.name !== 'Ed25519' ||
      !signingKey.usages.includes('sign')
    ) {
      throw new Error('Invalid signing key.')
    }
    this.deviceId = material.deviceId
    this.ed25519PublicKey = material.ed25519PublicKey
    this.x25519PublicKey = material.x25519PublicKey
    this.signingKey = signingKey
  }

  async sign(message: Uint8Array) {
    return new Uint8Array(
      await globalThis.crypto.subtle.sign('Ed25519', this.signingKey, new Uint8Array(message)),
    )
  }
}

export function restorePortableWebClientIdentity(
  material: Omit<PortableWebClientIdentity, 'sign'>,
): PortableWebClientIdentity {
  return new WebIdentity(material)
}

export async function generatePortableWebClientIdentity(): Promise<PortableWebClientIdentity> {
  const ed = await globalThis.crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify'])
  const ed25519PublicKey = await exportPublicKey(ed.publicKey)
  const { publicKey: x25519PublicKey } = await createEphemeralX25519KeyPair()
  return restorePortableWebClientIdentity({
    deviceId: await deriveDeviceId(ed25519PublicKey),
    ed25519PublicKey,
    x25519PublicKey,
    signingKey: ed.privateKey,
  })
}

export function importEd25519Pkcs8Identity(
  material: Omit<RemoteClientIdentity, 'sign'> & { readonly ed25519PrivateKeyDer: string },
): RemoteClientIdentity {
  const { deviceId, ed25519PublicKey, x25519PublicKey, ed25519PrivateKeyDer } = material
  let key: Promise<CryptoKey> | undefined
  return {
    deviceId,
    ed25519PublicKey,
    x25519PublicKey,
    async sign(message) {
      key ??= globalThis.crypto.subtle.importKey(
        'pkcs8',
        fromBase64(ed25519PrivateKeyDer),
        'Ed25519',
        false,
        ['sign'],
      )
      return new Uint8Array(
        await globalThis.crypto.subtle.sign('Ed25519', await key, new Uint8Array(message)),
      )
    },
  }
}

export async function signTranscript(
  identity: RemoteClientIdentity,
  domain: string,
  hash: Uint8Array,
): Promise<string> {
  return base64url(await identity.sign(concat([utf8(domain + '\0'), hash])))
}

export async function verifyTranscriptSignature(
  publicKey: string,
  domain: string,
  hash: Uint8Array,
  signature: string,
): Promise<boolean> {
  try {
    if (!/^[A-Za-z0-9_-]{86}$/u.test(signature)) return false
    const key = await globalThis.crypto.subtle.importKey(
      'raw',
      publicKeyBytes(publicKey),
      'Ed25519',
      false,
      ['verify'],
    )
    return await globalThis.crypto.subtle.verify(
      'Ed25519',
      key,
      fromBase64(signature),
      concat([utf8(domain + '\0'), hash]),
    )
  } catch {
    return false
  }
}

export function signPairDecision(
  identity: RemoteClientIdentity,
  hash: Uint8Array,
  approved: boolean,
) {
  return signTranscript(
    identity,
    'pact-pair-decision-v1',
    concat([hash, Uint8Array.of(Number(approved))]),
  )
}

export function verifyPairDecision(
  publicKey: string,
  hash: Uint8Array,
  approved: boolean,
  signature: string,
) {
  return verifyTranscriptSignature(
    publicKey,
    'pact-pair-decision-v1',
    concat([hash, Uint8Array.of(Number(approved))]),
    signature,
  )
}
