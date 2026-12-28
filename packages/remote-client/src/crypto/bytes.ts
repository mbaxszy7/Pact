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
  const raw = atob(value.replaceAll('-', '+').replaceAll('_', '/'))
  const decoded = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) decoded[i] = raw.charCodeAt(i)
  return decoded
}

export function toBase64(bytes: Uint8Array): string {
  const chunks: string[] = []
  for (let start = 0; start < bytes.length; start += 8192) {
    chunks.push(String.fromCharCode(...bytes.subarray(start, start + 8192)))
  }
  return btoa(chunks.join(''))
}

export function base64url(bytes: Uint8Array): string {
  return toBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
}

export function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(hex.match(/../gu) ?? [], (pair) => Number.parseInt(pair, 16))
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
