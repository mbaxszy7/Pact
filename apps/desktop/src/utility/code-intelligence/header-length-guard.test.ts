import { describe, expect, it } from 'vitest'

import { HeaderLengthGuard } from './header-length-guard'

function runGuard(chunks: Array<string | Buffer>, settleAfterEach = false): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const guard = new HeaderLengthGuard()
    const out: Buffer[] = []
    guard.on('data', (chunk: Buffer) => {
      out.push(chunk)
      if (settleAfterEach) guard.settled()
    })
    guard.on('error', reject)
    guard.on('end', () => resolve(Buffer.concat(out)))
    for (const chunk of chunks) {
      guard.write(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)
    }
    guard.end()
  })
}

describe('HeaderLengthGuard', () => {
  it('passes through valid fragmented LSP frames', async () => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } })
    const frame = `Content-Length: ${Buffer.byteLength(body)}\r\nContent-Type: application/vscode-jsonrpc; charset=utf-8\r\n\r\n${body}`
    const output = await runGuard([frame.slice(0, 12), frame.slice(12, 35), frame.slice(35)], true)
    expect(output.toString('utf8')).toBe(frame)
  })

  it('rejects headers larger than 8 KiB', async () => {
    await expect(runGuard([`X-Pad: ${'a'.repeat(8200)}\r\n\r\n`])).rejects.toThrow(
      /LSP header overflow/u,
    )
  })

  it('rejects missing, duplicate, non-decimal, zero, and oversized Content-Length', async () => {
    await expect(runGuard(['Content-Type: application/json\r\n\r\n{}'])).rejects.toThrow(
      /Invalid LSP header/u,
    )
    await expect(runGuard(['Content-Length: 2\r\nContent-Length: 2\r\n\r\n{}'])).rejects.toThrow(
      /Invalid LSP header/u,
    )
    await expect(runGuard(['Content-Length: 0x10\r\n\r\n0123456789abcdef'])).rejects.toThrow(
      /Invalid LSP header/u,
    )
    await expect(runGuard(['Content-Length: 0\r\n\r\n'])).rejects.toThrow(/Invalid LSP header/u)
    await expect(runGuard([`Content-Length: ${16 * 1024 * 1024 + 1}\r\n\r\n`])).rejects.toThrow(
      /Invalid LSP header/u,
    )
  })

  it('rejects incomplete trailing frames on EOF', async () => {
    await expect(runGuard(['Content-Length: 10\r\n\r\nhello'])).rejects.toThrow(
      /Incomplete LSP frame/u,
    )
  })

  it('trips circuit breaker when unsettled frame count exceeds 1024 without settled()', async () => {
    const frame = 'Content-Length: 2\r\n\r\n{}'
    const chunks = Array.from({ length: 1026 }, () => frame)
    await expect(runGuard(chunks, false)).rejects.toThrow(/LSP backlog overflow/u)
    // Settling each frame keeps backlog bounded
    const settled = await runGuard(chunks, true)
    expect(settled.length).toBe(frame.length * chunks.length)
  })
})
