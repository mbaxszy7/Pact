declare const Buffer: { byteLength(text: string, encoding: 'utf8'): number } | undefined

const utf8Encoder = new TextEncoder()

export function utf8ByteLength(text: string): number {
  return typeof Buffer !== 'undefined'
    ? Buffer.byteLength(text, 'utf8')
    : utf8Encoder.encode(text).byteLength
}

export function jsonUtf8WithinBytes(value: unknown, maxBytes: number): boolean {
  const json = JSON.stringify(value)
  // JSON escaping can expand a single code unit to six ASCII bytes.
  return (
    json !== undefined &&
    (json.length * 3 <= maxBytes || (json.length <= maxBytes && utf8ByteLength(json) <= maxBytes))
  )
}
