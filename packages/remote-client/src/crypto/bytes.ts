// The portable entry has no Node type or runtime dependency.
declare const Buffer:
  | {
      byteLength(text: string, encoding: 'utf8'): number
      from(
        bytes: ArrayBufferLike,
        offset: number,
        length: number,
      ): { toString(encoding: 'base64'): string }
      from(text: string, encoding: 'base64'): Uint8Array
    }
  | undefined

const decoder = new TextDecoder('utf-8', { fatal: true })
export function decodeUtf8Fatal(bytes: Uint8Array): string {
  return decoder.decode(bytes)
}

const encoder = new TextEncoder()
export const utf8 = (text: string) => encoder.encode(text)
export function concat(chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(chunks.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of chunks) {
    bytes.set(part, offset)
    offset += part.byteLength
  }
  return bytes
}

export function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
  if ((padding && value.length % 4 !== 0) || value.length % 4 === 1) {
    throw new TypeError('Invalid Base64 encoding.')
  }
  if (typeof Buffer !== 'undefined') {
    // Reject non-ASCII before decoding. At valid lengths, any skipped character
    // or premature padding makes Buffer's permissive decoder return fewer bytes.
    if (Buffer.byteLength(value, 'utf8') !== value.length)
      throw new TypeError('Invalid Base64 encoding.')
    const expected = Math.floor(((value.length - padding) * 3) / 4)
    const buf = Buffer.from(value, 'base64')
    if (buf.length !== expected) throw new TypeError('Invalid Base64 encoding.')
    return new Uint8Array(buf)
  }
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/u.test(value)) throw new TypeError('Invalid Base64 encoding.')
  const raw = atob(value.replaceAll('-', '+').replaceAll('_', '/'))
  const decoded = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) decoded[i] = raw.charCodeAt(i)
  return decoded
}

export function toBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined')
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
  const chunks: string[] = []
  for (let start = 0; start < bytes.length; start += 8192) {
    chunks.push(String.fromCharCode(...bytes.subarray(start, start + 8192)))
  }
  return btoa(chunks.join(''))
}

export function base64url(bytes: Uint8Array): string {
  return toBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
}

export async function hkdf(input: Uint8Array, salt: Uint8Array, info: string, size: number) {
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    new Uint8Array(input),
    'HKDF',
    false,
    ['deriveBits'],
  )
  return new Uint8Array(
    await globalThis.crypto.subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: new Uint8Array(salt),
        info: utf8(info),
      },
      key,
      size * 8,
    ),
  )
}
