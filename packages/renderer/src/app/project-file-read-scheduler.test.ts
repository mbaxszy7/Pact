// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  resetWorkspaceImageCacheForTests,
  subscribeSharedProjectImageRead,
} from '../components/conversation/rich-media/WorkspaceImageEmbed'
import {
  acquireSharedPreviewReadSlot,
  readProjectFileShared,
  releaseSharedPreviewReadSlot,
  resetSharedPreviewReadSchedulerForTests,
} from './project-file-read-scheduler'

afterEach(() => {
  resetWorkspaceImageCacheForTests()
  resetSharedPreviewReadSchedulerForTests()
  vi.unstubAllGlobals()
})

describe('project-file-read-scheduler', () => {
  it('bounds concurrent shared preview slots to 3 and prioritizes foreground waiters over background', async () => {
    const s1 = acquireSharedPreviewReadSlot({ priority: 'foreground' })
    const s2 = acquireSharedPreviewReadSlot({ priority: 'foreground' })
    const s3 = acquireSharedPreviewReadSlot({ priority: 'foreground' })
    expect(s1.wait).toBeUndefined()
    expect(s2.wait).toBeUndefined()
    expect(s3.wait).toBeUndefined()

    const wakeOrder: string[] = []
    const bg = acquireSharedPreviewReadSlot({ priority: 'background' })
    const fg = acquireSharedPreviewReadSlot({ priority: 'foreground' })
    expect(bg.wait).toBeDefined()
    expect(fg.wait).toBeDefined()

    const bgDone = bg.wait!.then((ok) => {
      wakeOrder.push(`bg:${ok}`)
      return ok
    })
    const fgDone = fg.wait!.then((ok) => {
      wakeOrder.push(`fg:${ok}`)
      return ok
    })

    releaseSharedPreviewReadSlot()
    await fgDone
    expect(wakeOrder).toEqual(['fg:true'])

    releaseSharedPreviewReadSlot()
    await bgDone
    expect(wakeOrder).toEqual(['fg:true', 'bg:true'])

    // Drain remaining 3 slots cleanly.
    releaseSharedPreviewReadSlot()
    releaseSharedPreviewReadSlot()
    releaseSharedPreviewReadSlot()
  })

  it('recovers from transient RUNTIME_UNAVAILABLE within bounded retry budget and honors cancellation', async () => {
    let attempts = 0
    vi.stubGlobal('pact', {
      readProjectFile: vi.fn<NonNullable<typeof window.pact.readProjectFile>>(async (input) => {
        attempts += 1
        if (attempts === 1) {
          return {
            ok: false as const,
            error: { code: 'RUNTIME_UNAVAILABLE' as const, message: 'busy' },
          }
        }
        return {
          ok: true as const,
          value: {
            sessionId: input.sessionId,
            relativePath: input.path,
            content: 'ok',
            contentHash: 'a'.repeat(64),
            lineCount: 1,
            updatedAt: '2026-12-29T00:00:00.000Z',
          },
        }
      }),
      cancelProjectPreviewRead: vi.fn<NonNullable<typeof window.pact.cancelProjectPreviewRead>>(
        async () => ({ ok: true as const, value: { ready: true } }),
      ),
    })

    const res = await readProjectFileShared({
      hostKey: 'local',
      sessionId: '11111111-1111-4111-8111-111111111111',
      path: 'src/a.ts',
      priority: 'foreground',
      isCancelled: () => false,
      onRegisterRelease: () => undefined,
    })
    expect(attempts).toBe(2)
    expect(res?.ok).toBe(true)
  })

  it('W6 R1: settles cancelQueued immediately, evicts background before foreground on overflow, and never leaks slots on sync throw', async () => {
    const s1 = acquireSharedPreviewReadSlot({ priority: 'foreground' })
    const s2 = acquireSharedPreviewReadSlot({ priority: 'foreground' })
    const s3 = acquireSharedPreviewReadSlot({ priority: 'foreground' })
    expect(s1.wait).toBeUndefined()
    expect(s2.wait).toBeUndefined()
    expect(s3.wait).toBeUndefined()

    // 1. cancelQueued MUST settle wait promise to false instead of hanging forever.
    const cancelled = acquireSharedPreviewReadSlot({ priority: 'foreground' })
    cancelled.cancelQueued()
    await expect(cancelled.wait).resolves.toBe(false)

    // 2. Filling queue with 1 foreground + 15 background waiters then pushing 1 more foreground
    //    must evict a background waiter, NOT the earlier foreground waiter.
    const fgFirst = acquireSharedPreviewReadSlot({ priority: 'foreground' })
    const bgWaiters = Array.from({ length: 15 }, () =>
      acquireSharedPreviewReadSlot({ priority: 'background' }),
    )
    const fgSecond = acquireSharedPreviewReadSlot({ priority: 'foreground' })
    await expect(bgWaiters.at(-1)!.wait).resolves.toBe(false)

    // Releasing 2 slots wakes fgFirst then fgSecond (FIFO foreground over background).
    releaseSharedPreviewReadSlot()
    await expect(fgFirst.wait).resolves.toBe(true)
    releaseSharedPreviewReadSlot()
    await expect(fgSecond.wait).resolves.toBe(true)

    // Cancel remaining background waiters and drain all 3 active slots cleanly.
    for (const bg of bgWaiters.slice(0, -1)) bg.cancelQueued()
    releaseSharedPreviewReadSlot()
    releaseSharedPreviewReadSlot()
    releaseSharedPreviewReadSlot()

    // 3. Synchronous throws from window.pact.readProjectFile MUST release slots cleanly (no deadlock after 3 throws).
    vi.stubGlobal('pact', {
      readProjectFile: vi.fn<NonNullable<typeof window.pact.readProjectFile>>(() => {
        throw new Error('sync bridge torn down')
      }),
    })
    for (let i = 0; i < 4; i += 1) {
      // oxlint-disable-next-line no-await-in-loop -- Sequential sync throws verify slots never leak across iterations.
      await expect(
        readProjectFileShared({
          hostKey: 'local',
          sessionId: '11111111-1111-4111-8111-111111111111',
          path: `src/sync-throw-${i}.ts`,
          priority: 'foreground',
          isCancelled: () => false,
          onRegisterRelease: () => undefined,
        }),
      ).rejects.toThrow('sync bridge torn down')
    }
    const probeAfterThrows = acquireSharedPreviewReadSlot({ priority: 'foreground' })
    expect(probeAfterThrows.wait).toBeUndefined()
    releaseSharedPreviewReadSlot()
  })

  it('Shard C4: enforces Code Review single-flight when multiple requests queue behind full slots and shares bounded retry across foreground takeover', async () => {
    // 1. Occupy all 3 shared slots, enqueue 2 same-key + 1 different-key Code Review reads, then release 2 slots.
    const s1 = acquireSharedPreviewReadSlot({ priority: 'foreground' })
    const s2 = acquireSharedPreviewReadSlot({ priority: 'foreground' })
    const s3 = acquireSharedPreviewReadSlot({ priority: 'foreground' })
    expect(s1.wait).toBeUndefined()
    expect(s2.wait).toBeUndefined()
    expect(s3.wait).toBeUndefined()

    let inFlight = 0
    let peakInFlight = 0
    const calls: string[] = []
    const resolvers = new Map<string, () => void>()
    vi.stubGlobal('pact', {
      readProjectFile: vi.fn<NonNullable<typeof window.pact.readProjectFile>>((input) => {
        calls.push(input.path)
        inFlight += 1
        peakInFlight = Math.max(peakInFlight, inFlight)
        return new Promise((resolve) => {
          resolvers.set(input.path, () => {
            inFlight -= 1
            resolve({
              ok: true as const,
              value: {
                sessionId: input.sessionId,
                relativePath: input.path,
                content: `content:${input.path}`,
                contentHash: 'a'.repeat(64),
                lineCount: 1,
                updatedAt: '2026-12-29T00:00:00.000Z',
              },
            })
          })
        })
      }),
      cancelProjectPreviewRead: vi.fn<NonNullable<typeof window.pact.cancelProjectPreviewRead>>(
        async () => ({ ok: true as const, value: { ready: true } }),
      ),
    })

    const sessionId = '11111111-1111-4111-8111-111111111111'
    const pSame1 = readProjectFileShared({
      hostKey: 'local',
      sessionId,
      path: 'src/same.ts',
      priority: 'foreground',
      isCancelled: () => false,
      onRegisterRelease: () => undefined,
    })
    const pSame2 = readProjectFileShared({
      hostKey: 'local',
      sessionId,
      path: 'src/same.ts',
      priority: 'foreground',
      isCancelled: () => false,
      onRegisterRelease: () => undefined,
    })
    const pOther = readProjectFileShared({
      hostKey: 'local',
      sessionId,
      path: 'src/other.ts',
      priority: 'background',
      isCancelled: () => false,
      onRegisterRelease: () => undefined,
    })

    // Release 2 slots at once: only ONE physical read for src/same.ts may dispatch; src/other.ts waits.
    releaseSharedPreviewReadSlot()
    releaseSharedPreviewReadSlot()
    await Promise.resolve()
    await Promise.resolve()
    expect(calls).toEqual(['src/same.ts'])
    expect(peakInFlight).toBe(1)

    resolvers.get('src/same.ts')?.()
    const [r1, r2] = await Promise.all([pSame1, pSame2])
    expect(r1?.ok && r1.value.content).toBe('content:src/same.ts')
    expect(r2?.ok && r2.value.content).toBe('content:src/same.ts')

    // Now src/other.ts dispatches cleanly on the freed Code Review single-flight lane.
    await vi.waitFor(() => expect(calls).toEqual(['src/same.ts', 'src/other.ts']))
    expect(peakInFlight).toBe(1)
    resolvers.get('src/other.ts')?.()
    const r3 = await pOther
    expect(r3?.ok && r3.value.content).toBe('content:src/other.ts')
    releaseSharedPreviewReadSlot()

    // 2. Foreground joins background prefetch; prefetch cancels while attempt 1 returns RUNTIME_UNAVAILABLE -> foreground still retries and succeeds.
    let retryAttempt = 0
    let releaseFirstAttempt: (() => void) | undefined
    vi.stubGlobal('pact', {
      readProjectFile: vi.fn<NonNullable<typeof window.pact.readProjectFile>>((input) => {
        retryAttempt += 1
        if (retryAttempt === 1) {
          return new Promise((resolve) => {
            releaseFirstAttempt = () =>
              resolve({
                ok: false as const,
                error: { code: 'RUNTIME_UNAVAILABLE' as const, message: 'busy' },
              })
          })
        }
        return Promise.resolve({
          ok: true as const,
          value: {
            sessionId: input.sessionId,
            relativePath: input.path,
            content: 'recovered-after-retry',
            contentHash: 'b'.repeat(64),
            lineCount: 1,
            updatedAt: '2026-12-29T00:00:00.000Z',
          },
        })
      }),
      cancelProjectPreviewRead: vi.fn<NonNullable<typeof window.pact.cancelProjectPreviewRead>>(
        async () => ({ ok: true as const, value: { ready: true } }),
      ),
    })

    let bgCancelled = false
    let bgRelease: (() => void) | undefined
    const bgPrefetch = readProjectFileShared({
      hostKey: 'local',
      sessionId,
      path: 'src/retry.ts',
      priority: 'background',
      isCancelled: () => bgCancelled,
      onRegisterRelease: (fn) => {
        bgRelease = fn
      },
    })
    const fgJoin = readProjectFileShared({
      hostKey: 'local',
      sessionId,
      path: 'src/retry.ts',
      priority: 'foreground',
      isCancelled: () => false,
      onRegisterRelease: () => undefined,
    })
    await vi.waitFor(() => expect(releaseFirstAttempt).toBeDefined())
    // Cancel the original background prefetch consumer while foreground stays subscribed.
    bgCancelled = true
    bgRelease?.()
    releaseFirstAttempt?.()

    const [bgOut, fgOut] = await Promise.all([bgPrefetch, fgJoin])
    expect(bgOut).toBeUndefined()
    expect(retryAttempt).toBe(2)
    expect(fgOut?.ok && fgOut.value.content).toBe('recovered-after-retry')
  })

  it('Shard C5: enforces global concurrency cap of 3 across WorkspaceImageEmbed and preview file reads', async () => {
    let activeBridgeCalls = 0
    let peakBridgeCalls = 0
    const pendingImages: Array<() => void> = []
    let releaseFile: (() => void) | undefined
    vi.stubGlobal('pact', {
      readProjectImage: vi.fn<NonNullable<typeof window.pact.readProjectImage>>((input) => {
        activeBridgeCalls += 1
        peakBridgeCalls = Math.max(peakBridgeCalls, activeBridgeCalls)
        return new Promise((resolve) => {
          pendingImages.push(() => {
            activeBridgeCalls -= 1
            resolve({
              ok: true as const,
              value: {
                sessionId: input.sessionId,
                relativePath: input.path,
                dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
                mimeType: 'image/png',
                byteLength: 8,
              },
            })
          })
        })
      }),
      readProjectFile: vi.fn<NonNullable<typeof window.pact.readProjectFile>>((input) => {
        activeBridgeCalls += 1
        peakBridgeCalls = Math.max(peakBridgeCalls, activeBridgeCalls)
        return new Promise((resolve) => {
          releaseFile = () => {
            activeBridgeCalls -= 1
            resolve({
              ok: true as const,
              value: {
                sessionId: input.sessionId,
                relativePath: input.path,
                content: 'file-ok',
                contentHash: 'c'.repeat(64),
                lineCount: 1,
                updatedAt: '2026-12-29T00:00:00.000Z',
              },
            })
          }
        })
      }),
    })

    const sessionId = '11111111-1111-4111-8111-111111111111'
    const img1 = subscribeSharedProjectImageRead('k1', sessionId, 'a.png', false)
    const img2 = subscribeSharedProjectImageRead('k2', sessionId, 'b.png', false)
    const img3 = subscribeSharedProjectImageRead('k3', sessionId, 'c.png', false)
    expect(img1.status).toBe('subscribed')
    expect(img2.status).toBe('subscribed')
    expect(img3.status).toBe('subscribed')
    await vi.waitFor(() => expect(pendingImages).toHaveLength(3))

    // Starting a 4th read via Code Review / Workspace MUST wait instead of breaching global cap 3.
    const fileRead = readProjectFileShared({
      hostKey: 'local',
      sessionId,
      path: 'src/fourth.ts',
      priority: 'foreground',
      isCancelled: () => false,
      onRegisterRelease: () => undefined,
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(releaseFile).toBeUndefined()
    expect(peakBridgeCalls).toBe(3)

    // Completing 1 image frees 1 shared slot so the 4th read starts cleanly while peak stays 3.
    pendingImages.shift()?.()
    await vi.waitFor(() => expect(releaseFile).toBeDefined())
    expect(peakBridgeCalls).toBe(3)

    while (pendingImages.length > 0) pendingImages.shift()?.()
    releaseFile?.()
    const fileRes = await fileRead
    expect(fileRes?.ok && fileRes.value.content).toBe('file-ok')
    if (img1.status === 'subscribed') await img1.promise
    if (img2.status === 'subscribed') await img2.promise
    if (img3.status === 'subscribed') await img3.promise
    expect(activeBridgeCalls).toBe(0)
    expect(peakBridgeCalls).toBe(3)

    // All 3 shared slots are cleanly available again.
    const p1 = acquireSharedPreviewReadSlot({ priority: 'foreground' })
    const p2 = acquireSharedPreviewReadSlot({ priority: 'foreground' })
    const p3 = acquireSharedPreviewReadSlot({ priority: 'foreground' })
    expect(p1.wait).toBeUndefined()
    expect(p2.wait).toBeUndefined()
    expect(p3.wait).toBeUndefined()
    releaseSharedPreviewReadSlot()
    releaseSharedPreviewReadSlot()
    releaseSharedPreviewReadSlot()
  })

  it('Shard C5 R2: StrictMode same-tick release + re-subscribe while waiting on a shared slot starts a fresh image read instead of reusing the cancelled promise', async () => {
    const s1 = acquireSharedPreviewReadSlot({ priority: 'foreground' })
    const s2 = acquireSharedPreviewReadSlot({ priority: 'foreground' })
    const s3 = acquireSharedPreviewReadSlot({ priority: 'foreground' })
    expect(s1.wait).toBeUndefined()
    expect(s2.wait).toBeUndefined()
    expect(s3.wait).toBeUndefined()

    const readProjectImage = vi.fn<NonNullable<typeof window.pact.readProjectImage>>(
      async (input) => ({
        ok: true as const,
        value: {
          sessionId: input.sessionId,
          relativePath: input.path,
          dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
          mimeType: 'image/png',
          byteLength: 8,
        },
      }),
    )
    vi.stubGlobal('pact', { readProjectImage })

    const sessionId = '11111111-1111-4111-8111-111111111111'
    const first = subscribeSharedProjectImageRead('strict-k', sessionId, 'strict.png', false)
    expect(first.status).toBe('subscribed')
    if (first.status !== 'subscribed') return
    // Simulate StrictMode cleanup + immediate synchronous remount in the same tick.
    first.release()
    const second = subscribeSharedProjectImageRead('strict-k', sessionId, 'strict.png', false)
    expect(second.status).toBe('subscribed')
    if (second.status !== 'subscribed') return

    releaseSharedPreviewReadSlot()
    const [r1, r2] = await Promise.all([first.promise, second.promise])
    expect(r1.ok).toBe(false)
    expect(r2.ok).toBe(true)
    expect(readProjectImage).toHaveBeenCalledTimes(1)

    releaseSharedPreviewReadSlot()
    releaseSharedPreviewReadSlot()
    // All 3 slots reclaimed cleanly.
    const probe1 = acquireSharedPreviewReadSlot({ priority: 'foreground' })
    const probe2 = acquireSharedPreviewReadSlot({ priority: 'foreground' })
    const probe3 = acquireSharedPreviewReadSlot({ priority: 'foreground' })
    expect(probe1.wait).toBeUndefined()
    expect(probe2.wait).toBeUndefined()
    expect(probe3.wait).toBeUndefined()
    releaseSharedPreviewReadSlot()
    releaseSharedPreviewReadSlot()
    releaseSharedPreviewReadSlot()
  })
})
