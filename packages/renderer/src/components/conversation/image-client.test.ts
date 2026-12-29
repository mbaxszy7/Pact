// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ConversationImage } from '@pact/contracts'

import { loadImageThumbnail } from './image-client'

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const TINY_PNG_BYTES = Uint8Array.from(atob(TINY_PNG_BASE64), (c) => c.charCodeAt(0))

function makeImage(id: string): ConversationImage {
  return {
    id,
    name: `${id}.png`,
    mediaType: 'image/png',
    bytes: TINY_PNG_BYTES.byteLength,
    width: 1,
    height: 1,
    sha256: id.padEnd(64, 'a').slice(0, 64),
  }
}

describe('image-client thumbnail semaphore', () => {
  const originalPact = window.pact
  let urlCounter = 0

  beforeEach(() => {
    urlCounter = 0
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:test-${++urlCounter}`)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
  })

  afterEach(() => {
    window.pact = originalPact
    vi.restoreAllMocks()
  })

  it('forwards semaphore wakeup to the next waiter when a woken waiter aborts before resuming', async () => {
    const deferred = new Map<string, () => void>()
    const started: string[] = []

    const readConversationImage = vi.fn<
      (input: { imageId: string }) => Promise<{
        ok: true
        value: {
          imageId: string
          mediaType: 'image/png'
          totalBytes: number
          offset: number
          nextOffset: number
          hasMore: false
          data: string
        }
      }>
    >(async (input) => {
      started.push(input.imageId)
      if (input.imageId !== 'img-b') {
        await new Promise<void>((resolve) => {
          deferred.set(input.imageId, resolve)
        })
      }
      return {
        ok: true,
        value: {
          imageId: input.imageId,
          mediaType: 'image/png',
          totalBytes: TINY_PNG_BYTES.byteLength,
          offset: 0,
          nextOffset: TINY_PNG_BYTES.byteLength,
          hasMore: false,
          data: TINY_PNG_BASE64,
        },
      }
    })

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal DesktopBridge stub for thumbnail read test.
    window.pact = { readConversationImage } as unknown as typeof window.pact

    const sessionId = '00000000-0000-4000-8000-000000000001'
    const c0 = new AbortController()
    const c1 = new AbortController()
    const c2 = new AbortController()
    const c3 = new AbortController()
    const cA = new AbortController()
    const cB = new AbortController()

    // Occupy all 4 active thumbnail slots
    const p0 = loadImageThumbnail(sessionId, makeImage('img-0'), c0.signal)
    const p1 = loadImageThumbnail(sessionId, makeImage('img-1'), c1.signal)
    const p2 = loadImageThumbnail(sessionId, makeImage('img-2'), c2.signal)
    const p3 = loadImageThumbnail(sessionId, makeImage('img-3'), c3.signal)

    await vi.waitFor(() => {
      expect(started).toEqual(['img-0', 'img-1', 'img-2', 'img-3'])
    })

    // Enqueue Waiter A then Waiter B while all 4 slots are busy
    const pA = loadImageThumbnail(sessionId, makeImage('img-a'), cA.signal)
    const pB = loadImageThumbnail(sessionId, makeImage('img-b'), cB.signal)

    // Schedule cA.abort() to fire in the exact microtask window AFTER img-0's finally
    // calls releaseSlot() -> resumeA() (which removes Waiter A from thumbnailWaiters and
    // queues Waiter A's continuation) and BEFORE Waiter A's continuation runs.
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      if (urlCounter === 0) queueMicrotask(() => cA.abort())
      return `blob:test-${++urlCounter}`
    })

    deferred.get('img-0')!()
    const r0 = await p0

    await expect(pA).rejects.toThrow(/abort|cancel/iu)

    // Waiter B MUST acquire the freed slot immediately without waiting for slots 1-3!
    const rB = await Promise.race([
      pB,
      new Promise<never>((_resolve, reject) => {
        setTimeout(() => reject(new Error('Waiter B starved after Waiter A aborted')), 500)
      }),
    ])
    expect(rB.url).toMatch(/^blob:test-/u)
    expect(started).toContain('img-b')
    expect(started).not.toContain('img-a')

    // Clean up remaining in-flight slots
    r0.release()
    rB.release()
    deferred.get('img-1')!()
    deferred.get('img-2')!()
    deferred.get('img-3')!()
    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    r1.release()
    r2.release()
    r3.release()
  })
})
