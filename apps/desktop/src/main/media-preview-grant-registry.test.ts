import type { WebContents } from 'electron'

import { EventEmitter } from 'node:events'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  computeRemoteStreamTotalDeadlineMs,
  MediaPreviewGrantRegistry,
} from './media-preview-grant-registry'

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

/**
 * Builds a valid PNG whose total size exceeds 256 KiB by inserting an ancillary `tEXt` chunk
 * between `IHDR` and `IDAT`, so `MediaPreviewGrantRegistry` streams multiple 64 KiB chunks.
 */
function buildLargePng(extraBytes: number): Buffer {
  // Minimal 1x1 PNG split right after IHDR (8-byte sig + 25-byte IHDR = 33 bytes)
  const head = ONE_PIXEL_PNG.subarray(0, 33)
  const tail = ONE_PIXEL_PNG.subarray(33)
  const chunkLen = Buffer.alloc(4)
  chunkLen.writeUInt32BE(extraBytes, 0)
  const chunkType = Buffer.from('tEXt', 'ascii')
  const payload = Buffer.alloc(extraBytes, 0x41)
  const crc = Buffer.alloc(4)
  return Buffer.concat([head, chunkLen, chunkType, payload, crc, tail])
}

class FakeWebContents extends EventEmitter {
  destroyed = false
  constructor(readonly id: number) {
    super()
  }
  isDestroyed(): boolean {
    return this.destroyed
  }
}

function asWebContents(fake: FakeWebContents): WebContents {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal WebContents test double.
  return fake as unknown as WebContents
}

async function grantMetaFor(filePath: string) {
  const stat = await fs.stat(filePath, { bigint: true })
  return {
    canonicalPath: filePath,
    device: stat.dev.toString(),
    inode: stat.ino.toString(),
    byteLength: Number(stat.size),
    mtimeNs: stat.mtimeNs.toString(),
    ctimeNs: stat.ctimeNs.toString(),
    mimeType: 'image/png' as const,
  }
}

let tempDir: string
let registry: MediaPreviewGrantRegistry

beforeEach(async () => {
  tempDir = await fs.mkdtemp(join(tmpdir(), 'pact-media-grant-'))
  registry = new MediaPreviewGrantRegistry()
})

afterEach(async () => {
  registry.dispose()
  vi.restoreAllMocks()
  await fs.rm(tempDir, { recursive: true, force: true })
})

describe('MediaPreviewGrantRegistry', () => {
  it('streams a granted multi-chunk PNG with strict security headers and supports HEAD', async () => {
    const filePath = join(tempDir, 'large.png')
    const pngBytes = buildLargePng(300 * 1024)
    await fs.writeFile(filePath, pngBytes)
    const sender = new FakeWebContents(101)
    const meta = await grantMetaFor(filePath)

    const url = registry.mintGrant(asWebContents(sender), meta, 'rev-1')
    expect(url).toMatch(/^pact-media:\/\/image\/[a-f0-9-]+\?rev=rev-1$/u)

    const headResp = await registry.handleProtocolRequest(new Request(url!, { method: 'HEAD' }))
    expect(headResp.status).toBe(200)
    expect(headResp.headers.get('content-type')).toBe('image/png')
    expect(headResp.headers.get('content-length')).toBe(String(pngBytes.length))
    expect(headResp.headers.get('x-content-type-options')).toBe('nosniff')
    expect(headResp.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
    expect(headResp.headers.get('referrer-policy')).toBe('no-referrer')

    const getResp = await registry.handleProtocolRequest(new Request(url!, { method: 'GET' }))
    expect(getResp.status).toBe(200)
    const streamed = Buffer.from(await getResp.arrayBuffer())
    expect(streamed.equals(pngBytes)).toBe(true)
  })

  it('returns 409 and revokes grant when the underlying file changes on disk', async () => {
    const filePath = join(tempDir, 'mutable.png')
    await fs.writeFile(filePath, ONE_PIXEL_PNG)
    const sender = new FakeWebContents(102)
    const meta = await grantMetaFor(filePath)

    const url = registry.mintGrant(asWebContents(sender), meta)
    expect(url).toBeDefined()

    // Mutate file length & mtime so grant version no longer matches
    await fs.writeFile(filePath, buildLargePng(64))

    const resp = await registry.handleProtocolRequest(new Request(url!, { method: 'GET' }))
    expect(resp.status).toBe(409)

    // Subsequent fetch returns 404 because the stale grant was purged
    const second = await registry.handleProtocolRequest(new Request(url!, { method: 'GET' }))
    expect(second.status).toBe(404)
  })

  it('revokes grants on window destruction, crash, and main-frame navigation while preserving in-place navigation', async () => {
    const filePath = join(tempDir, 'nav.png')
    await fs.writeFile(filePath, ONE_PIXEL_PNG)
    const meta = await grantMetaFor(filePath)

    const senderA = new FakeWebContents(201)
    const urlA = registry.mintGrant(asWebContents(senderA), meta)!

    // In-place or subframe navigation keeps grant alive
    senderA.emit('did-start-navigation', {}, 'pact://app/#section', true, true)
    senderA.emit('did-start-navigation', {}, 'pact-sandbox://preview/frame', false, false)
    const stillOk = await registry.handleProtocolRequest(new Request(urlA, { method: 'HEAD' }))
    expect(stillOk.status).toBe(200)

    // Main-frame non-in-place navigation revokes grants
    senderA.emit('did-start-navigation', {}, 'pact://app/other', false, true)
    const revokedNav = await registry.handleProtocolRequest(new Request(urlA, { method: 'HEAD' }))
    expect(revokedNav.status).toBe(404)

    // Destroyed sender revokes immediately and cannot mint new grants
    const senderB = new FakeWebContents(202)
    const urlB = registry.mintGrant(asWebContents(senderB), meta)!
    senderB.destroyed = true
    senderB.emit('destroyed')
    expect(
      (await registry.handleProtocolRequest(new Request(urlB, { method: 'HEAD' }))).status,
    ).toBe(404)
    expect(registry.mintGrant(asWebContents(senderB), meta)).toBeUndefined()
  })

  it('enforces method/path validation, 8-stream concurrency cap with slot release, and dispose shutdown', async () => {
    const filePath = join(tempDir, 'cap.png')
    const pngBytes = buildLargePng(320 * 1024)
    await fs.writeFile(filePath, pngBytes)
    const sender = new FakeWebContents(301)
    const meta = await grantMetaFor(filePath)
    const url = registry.mintGrant(asWebContents(sender), meta)!

    expect(
      (await registry.handleProtocolRequest(new Request(url, { method: 'POST' }))).status,
    ).toBe(405)
    expect(
      (await registry.handleProtocolRequest(new Request('pact-media://image/not-a-uuid'))).status,
    ).toBe(404)

    // Open 8 live streams without draining them to saturate MAX_CONCURRENT_STREAMS
    const liveResponses: Response[] = []
    for (let i = 0; i < 8; i += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Sequentially saturate concurrency slots.
      const resp = await registry.handleProtocolRequest(new Request(url, { method: 'GET' }))
      expect(resp.status).toBe(200)
      liveResponses.push(resp)
    }

    // 9th concurrent stream returns 503
    const overflow = await registry.handleProtocolRequest(new Request(url, { method: 'GET' }))
    expect(overflow.status).toBe(503)

    // Cancelling one active stream frees its slot asynchronously once handle closes
    await liveResponses[0]!.body?.cancel()
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 20))

    const recovered = await registry.handleProtocolRequest(new Request(url, { method: 'HEAD' }))
    expect(recovered.status).toBe(200)

    // Dispose cancels remaining active streams and rejects future requests with 503
    registry.dispose()
    const afterDispose = await registry.handleProtocolRequest(new Request(url, { method: 'HEAD' }))
    expect(afterDispose.status).toBe(503)
  })

  it('streams remote chunked images, aborts fetchChunk on cancel/nav, avoids unhandledRejection, and tracks re-minted grants after expiry', async () => {
    const sender = new FakeWebContents(401)
    const remotePayload = buildLargePng(300 * 1024)
    const streamId = '44444444-4444-4444-8444-444444444444'

    const remoteUrl = registry.mintRemoteStreamGrant(
      asWebContents(sender),
      {
        hostId: 'host-a',
        streamId,
        byteLength: remotePayload.length,
        mimeType: 'image/png',
        fetchChunk: async (offset, length) => {
          const slice = remotePayload.subarray(offset, offset + length)
          return {
            ok: true as const,
            value: {
              streamId,
              offset,
              totalBytes: remotePayload.length,
              dataBase64: slice.toString('base64'),
              eof: offset + slice.length >= remotePayload.length,
            },
          }
        },
      },
      'remote-rev-1',
    )
    expect(remoteUrl).toBeDefined()

    const headResp = await registry.handleProtocolRequest(
      new Request(remoteUrl!, { method: 'HEAD' }),
    )
    expect(headResp.status).toBe(200)
    expect(headResp.headers.get('content-length')).toBe(String(remotePayload.length))

    const getResp = await registry.handleProtocolRequest(new Request(remoteUrl!, { method: 'GET' }))
    expect(getResp.status).toBe(200)
    expect(Buffer.from(await getResp.arrayBuffer()).equals(remotePayload)).toBe(true)

    // In-flight remote stream receives AbortSignal cancellation on sender navigation (B2 + B4)
    let observedAbort = false
    let rejectChunk!: (err: Error) => void
    const hangingUrl = registry.mintRemoteStreamGrant(asWebContents(sender), {
      hostId: 'host-a',
      streamId,
      byteLength: 1024,
      mimeType: 'image/png',
      fetchChunk: (_offset, _length, signal) =>
        new Promise((_resolve, reject) => {
          rejectChunk = reject
          signal.addEventListener(
            'abort',
            () => {
              observedAbort = true
              reject(new Error('aborted'))
            },
            { once: true },
          )
        }),
    })!
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      const liveResp = await registry.handleProtocolRequest(
        new Request(hangingUrl, { method: 'GET' }),
      )
      const reader = liveResp.body!.getReader()
      const readPromise = reader.read().catch(() => undefined)
      await new Promise((r) => setTimeout(r, 15))
      // Main-frame navigation revokes grants AND cancels in-flight streams cleanly (B2 + B4 + B5)
      sender.emit('did-start-navigation', {}, 'pact://app/next', false, true)
      await readPromise
      await new Promise((r) => setTimeout(r, 15))
      expect(observedAbort).toBe(true)
      expect(unhandled).toHaveLength(0)

      // Explicitly rejecting fetchChunk without abort also produces zero unhandledRejection (B5)
      const failingUrl = registry.mintRemoteStreamGrant(asWebContents(sender), {
        hostId: 'host-a',
        streamId,
        byteLength: 1024,
        mimeType: 'image/png',
        fetchChunk: () =>
          new Promise((_resolve, reject) => {
            rejectChunk = reject
          }),
      })!
      const failingResp = await registry.handleProtocolRequest(
        new Request(failingUrl, { method: 'GET' }),
      )
      const failingRead = failingResp
        .body!.getReader()
        .read()
        .catch(() => undefined)
      await new Promise((r) => setTimeout(r, 10))
      rejectChunk(new Error('network reset'))
      await failingRead
      await new Promise((r) => setTimeout(r, 15))
      expect(unhandled).toHaveLength(0)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }

    // beginSenderMint blocks post-navigation minting (B6)
    const mintGuard = registry.beginSenderMint(asWebContents(sender))!
    expect(mintGuard.isValid()).toBe(true)
    sender.emit('did-start-navigation', {}, 'pact://app/other', false, true)
    expect(mintGuard.isValid()).toBe(false)
    expect(
      registry.mintRemoteStreamGrant(
        asWebContents(sender),
        {
          hostId: 'host-a',
          streamId,
          byteLength: 1024,
          mimeType: 'image/png',
          fetchChunk: async () => ({
            ok: false as const,
            error: { code: 'TIMEOUT' as const, message: 'unused' },
          }),
        },
        undefined,
        mintGuard,
      ),
    ).toBeUndefined()
    mintGuard.release()

    // Re-minting after sender's sole grant expires stays tracked on sender destroy (B1)
    const senderExpire = new FakeWebContents(402)
    let fakeNow = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow)
    const firstExpiredUrl = registry.mintRemoteStreamGrant(asWebContents(senderExpire), {
      hostId: 'host-a',
      streamId,
      byteLength: 1024,
      mimeType: 'image/png',
      fetchChunk: async () => ({
        ok: false as const,
        error: { code: 'TIMEOUT' as const, message: 'unused' },
      }),
    })!
    expect(firstExpiredUrl).toBeDefined()
    fakeNow += 20 * 60 * 1000
    const freshAfterExpiry = registry.mintRemoteStreamGrant(asWebContents(senderExpire), {
      hostId: 'host-a',
      streamId,
      byteLength: 1024,
      mimeType: 'image/png',
      fetchChunk: async () => ({
        ok: false as const,
        error: { code: 'TIMEOUT' as const, message: 'unused' },
      }),
    })!
    senderExpire.destroyed = true
    senderExpire.emit('destroyed')
    expect(
      (await registry.handleProtocolRequest(new Request(freshAfterExpiry, { method: 'HEAD' })))
        .status,
    ).toBe(404)
  })

  it('pipelines 2-slot chunk prefetch while guaranteeing zero demand starvation across 8 concurrent streams on the same host', async () => {
    const sender = new FakeWebContents(501)
    const remotePayload = buildLargePng(600 * 1024) // > 2 chunks of 256 KiB
    const pendingFetches: Array<() => void> = []
    let maxInFlightForSingleStream = 0
    let activeSingle = 0

    // 1. Single stream pipelines chunk 0 and speculative chunk 1 concurrently (2-slot window)
    const singleId = '55555555-5555-4555-8555-555555555551'
    const singleUrl = registry.mintRemoteStreamGrant(asWebContents(sender), {
      hostId: 'host-pipe',
      streamId: singleId,
      byteLength: remotePayload.length,
      mimeType: 'image/png',
      fetchChunk: async (offset, length) => {
        activeSingle += 1
        maxInFlightForSingleStream = Math.max(maxInFlightForSingleStream, activeSingle)
        await new Promise((r) => setTimeout(r, 15))
        activeSingle -= 1
        const slice = remotePayload.subarray(offset, offset + length)
        return {
          ok: true as const,
          value: {
            streamId: singleId,
            offset,
            totalBytes: remotePayload.length,
            dataBase64: slice.toString('base64'),
            eof: offset + slice.length >= remotePayload.length,
          },
        }
      },
    })!
    const singleResp = await registry.handleProtocolRequest(
      new Request(singleUrl, { method: 'GET' }),
    )
    expect(Buffer.from(await singleResp.arrayBuffer()).equals(remotePayload)).toBe(true)
    expect(maxInFlightForSingleStream).toBe(2)

    // 2. 8 concurrent streams on ONE host all dispatch their demand chunk immediately (never starved by speculative prefetches)
    const startedStreams = new Set<number>()
    const streamUrls: string[] = []
    for (let i = 0; i < 8; i += 1) {
      const sid = `66666666-6666-4666-8666-66666666660${i}`
      streamUrls.push(
        registry.mintRemoteStreamGrant(asWebContents(sender), {
          hostId: 'host-fair',
          streamId: sid,
          byteLength: remotePayload.length,
          mimeType: 'image/png',
          fetchChunk: (offset, length) =>
            new Promise((resolveChunk) => {
              startedStreams.add(i)
              pendingFetches.push(() => {
                const slice = remotePayload.subarray(offset, offset + length)
                resolveChunk({
                  ok: true as const,
                  value: {
                    streamId: sid,
                    offset,
                    totalBytes: remotePayload.length,
                    dataBase64: slice.toString('base64'),
                    eof: offset + slice.length >= remotePayload.length,
                  },
                })
              })
            }),
        })!,
      )
    }

    const responses = await Promise.all(
      streamUrls.map((u) => registry.handleProtocolRequest(new Request(u, { method: 'GET' }))),
    )
    const readTasks = responses.map((resp) => resp.arrayBuffer())
    await new Promise((r) => setTimeout(r, 20))
    // Every single one of the 8 streams started its demand fetch without blocking on other streams' prefetch
    expect(startedStreams.size).toBe(8)

    // Drain gated chunks until all 8 streams finish byte-for-byte
    for (let round = 0; round < 20; round += 1) {
      const batch = pendingFetches.splice(0)
      for (const release of batch) release()
      if (batch.length === 0) break
      // oxlint-disable-next-line eslint/no-await-in-loop -- Flush async stream pulls between released chunk batches.
      await new Promise((r) => setTimeout(r, 10))
    }
    const buffers = await Promise.all(readTasks)
    expect(buffers).toHaveLength(8)
    for (const buf of buffers) {
      expect(Buffer.from(buf).equals(remotePayload)).toBe(true)
    }
  })

  it('completes paced 22 MiB and 32 MiB remote streams past 30s while cancelling stalled streams at the 30s idle watchdog', async () => {
    vi.useFakeTimers()
    try {
      const sender = new FakeWebContents(601)
      expect(computeRemoteStreamTotalDeadlineMs(22 * 1024 * 1024)).toBeGreaterThan(60_000)
      expect(computeRemoteStreamTotalDeadlineMs(32 * 1024 * 1024)).toBeLessThanOrEqual(180_000)

      // 1. Paced 32 MiB remote stream serialized at shared ~920 KiB/s double-Base64 wire budget
      // (~510 ms per 256 KiB chunk = >60 s actual virtual elapsed time) completes cleanly without
      // hitting the old fixed 30 s deadline.
      const totalBytes32m = 32 * 1024 * 1024
      const chunk256kB64 = Buffer.alloc(256 * 1024, 0x5a).toString('base64')
      const stream32mId = '77777777-7777-4777-8777-777777777701'
      const streamStartMs = Date.now()
      let nextWireFreeAtMs = streamStartMs
      const url32m = registry.mintRemoteStreamGrant(asWebContents(sender), {
        hostId: 'host-large',
        streamId: stream32mId,
        byteLength: totalBytes32m,
        mimeType: 'image/png',
        fetchChunk: (offset, length, signal) =>
          new Promise((resolveChunk, rejectChunk) => {
            const finishAtMs = Math.max(Date.now(), nextWireFreeAtMs) + 510
            nextWireFreeAtMs = finishAtMs
            const delayMs = Math.max(0, finishAtMs - Date.now())
            const delayTimer = setTimeout(() => {
              resolveChunk({
                ok: true as const,
                value: {
                  streamId: stream32mId,
                  offset,
                  totalBytes: totalBytes32m,
                  dataBase64:
                    length === 256 * 1024
                      ? chunk256kB64
                      : Buffer.alloc(length, 0x5a).toString('base64'),
                  eof: offset + length >= totalBytes32m,
                },
              })
            }, delayMs)
            signal.addEventListener(
              'abort',
              () => {
                clearTimeout(delayTimer)
                rejectChunk(new Error('aborted'))
              },
              { once: true },
            )
          }),
      })!

      const resp32m = await registry.handleProtocolRequest(new Request(url32m, { method: 'GET' }))
      expect(resp32m.status).toBe(200)
      let receivedBytes = 0
      const readAll = (async (): Promise<number> => {
        const reader = resp32m.body!.getReader()
        while (true) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- Drain ReadableStream chunks sequentially.
          const part = await reader.read()
          if (part.done) break
          receivedBytes += part.value.byteLength
        }
        return receivedBytes
      })()

      // Advance virtual time in steps past 60 s (~65 s serialized total for 128 chunks)
      for (let step = 0; step < 160; step += 1) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Pump fake timers alongside microtasks.
        await vi.advanceTimersByTimeAsync(500)
        if (receivedBytes >= totalBytes32m) break
      }
      expect(await readAll).toBe(totalBytes32m)
      expect(Date.now() - streamStartMs).toBeGreaterThanOrEqual(60_000)

      // 2. A stalled 32 MiB stream that stops making progress aborts promptly at 30 s idle watchdog.
      let stalledAborted = false
      const stalledId = '77777777-7777-4777-8777-777777777702'
      const stalledUrl = registry.mintRemoteStreamGrant(asWebContents(sender), {
        hostId: 'host-large',
        streamId: stalledId,
        byteLength: totalBytes32m,
        mimeType: 'image/png',
        fetchChunk: (_offset, _length, signal) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => {
                stalledAborted = true
                reject(new Error('stalled-abort'))
              },
              { once: true },
            )
          }),
      })!
      const stalledResp = await registry.handleProtocolRequest(
        new Request(stalledUrl, { method: 'GET' }),
      )
      const stalledRead = stalledResp
        .body!.getReader()
        .read()
        .catch(() => 'errored')
      await vi.advanceTimersByTimeAsync(30_500)
      expect(await stalledRead).toBe('errored')
      expect(stalledAborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})
