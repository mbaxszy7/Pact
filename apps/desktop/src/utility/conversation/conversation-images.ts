import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open, mkdir, lstat, realpath, rename, rm, opendir } from 'node:fs/promises'
import { join, basename } from 'node:path'
import { Worker } from 'node:worker_threads'

import type {
  ConversationImage,
  ImageWriteInput,
  ImageWriteState,
  ImageReadInput,
  ImageReadPart,
} from '@pact/contracts/images'

import {
  imageCodecResultSchema,
  visionCodecResultSchema,
  visionFailureSchema,
  visionRegion,
  type VisionImage,
  type VisionResult,
} from '@pact/contracts/images'
import { ConversationRepository } from '@pact/persistence'

/* oxlint-disable no-await-in-loop -- Ordered byte writes, bounded cleanup pages and physical codec settlement belong to one finite image I/O owner. */
import { LogicalIpcWorkerTraffic, observeWorkerTraffic } from '../../shared/logical-ipc-traffic'
import { bindNativeVision } from './native-image-content'
import { imageStamp, isWindowsCtimeOnlyDrift, verifyImageSource } from './verified-image-source'

interface VisionJob {
  work: Promise<VisionResult>
  controller: AbortController
  waiters: number
  retained: boolean
}

interface VisionRun {
  activeCalls: number
  sessionId: string
  jobs: Map<string, VisionJob>
  cache: Map<string, VisionResult>
  tail: Promise<void>
  release: () => void
}

const PART = 32 * 1024,
  FILE = 64 * 1024 * 1024,
  DEADLINE = 10_000,
  MAX_OPERATIONS = 4,
  MAX_CODECS = 2,
  MAX_NATIVE_WAITERS = 8
const uuid = /^[a-f0-9-]{36}$/iu
const suffix = (mime: string): string =>
  mime === 'image/png' ? 'png' : mime === 'image/jpeg' ? 'jpg' : 'webp'
/** Owns only Pact image files and finite I/O/codec operations. SQLite owns immutable refs. */
export class ConversationImages {
  private readonly physicalVision = new Map<
    AbortController,
    { sessionId: string; done: Promise<void> }
  >()
  private readonly visionRuns = new Map<AbortSignal, VisionRun>()
  private readonly nativeWaiters = new Set<() => void>()
  private active = 0
  private codecs = 0
  private disposed = false
  private readonly controllers = new Set<AbortController>()
  private readonly busy = new Set<string>()
  private readonly busyStorageIds = new Map<string, string>()
  private readonly held = new Map<string, number>()
  private readonly checkAfterRelease = new Set<string>()
  private readonly releasedOwners = new Set<string>()
  private folder: string
  constructor(
    private readonly repository: ConversationRepository,
    root: string,
    private readonly ipcTraffic?: LogicalIpcWorkerTraffic,
    private readonly codecPath = join(__dirname, 'image-codec-worker.js'),
  ) {
    this.folder = join(root, 'images')
  }
  async initialize(): Promise<void> {
    await mkdir(this.folder, { recursive: true, mode: 0o700 })
    if ((await lstat(this.folder)).isSymbolicLink())
      throw new Error('Image storage is unavailable.')
    this.folder = await realpath(this.folder)
    // Recover only our UUID-named orphan files, never persistent records or unrelated paths.
    const entries = await opendir(this.folder)
    for await (const entry of entries) {
      const match = /^([a-f0-9-]{36})\.(part|png|jpg|webp|thumb\.webp)$/iu.exec(entry.name)
      if (
        match &&
        entry.isFile() &&
        !this.repository.imageRecord(match[1]!) &&
        !this.repository.imageStorageObjectReferenced(match[1]!)
      )
        await rm(join(this.folder, entry.name), { force: true })
    }
    for (;;) {
      const rows = this.repository.temporaryImages(undefined, true)
      if (!rows.length) break
      for (const row of rows) await this.release(row.ownerSessionId, row.id, row.ownerKey)
    }
  }
  private path(id: string, ext: string): string {
    if (!uuid.test(id)) throw new Error('Invalid image identity.')
    return join(this.folder, `${id}.${ext}`)
  }
  private async operation<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.disposed || this.active >= MAX_OPERATIONS)
      throw new Error('Image preparation is busy. Try again shortly.')
    this.active += 1
    const controller = new AbortController()
    this.controllers.add(controller)
    const timer = setTimeout(() => controller.abort(), DEADLINE)
    try {
      return await work(controller.signal)
    } finally {
      clearTimeout(timer)
      this.controllers.delete(controller)
      this.active -= 1
      this.drainNativeWaiters()
    }
  }
  async write(input: ImageWriteInput, owner: string): Promise<ImageWriteState> {
    if (input.type === 'release') {
      await this.release(input.sessionId, input.imageId, owner)
      return { imageId: input.imageId, offset: 0, ready: false }
    }
    const id = input.type === 'begin' ? input.clientImageId : input.imageId
    if (this.busy.has(id)) throw new Error('Wait for the current image segment.')
    this.busy.add(id)
    try {
      return await this.operation(async (signal) => {
        signal.throwIfAborted()
        if (input.type === 'begin') {
          const row = this.repository.beginImage(input.sessionId, id, input.name, owner)
          if (row.ready)
            return { imageId: id, offset: row.bytes, ready: true, image: this.meta(row) }
          const storageId = row.storageObjectId ?? id
          this.busyStorageIds.set(id, storageId)
          const path = this.path(storageId, 'part')
          let fd
          try {
            fd = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600)
          } catch (error) {
            if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
          }
          await fd?.close()
          return { imageId: id, offset: row.bytes, ready: false }
        }
        const row = this.repository.imageRecord(id)
        if (!row || row.ownerSessionId !== input.sessionId || row.ownerKey !== owner)
          throw new Error('This image belongs to another input.')
        if (row.ready) return { imageId: id, offset: row.bytes, ready: true, image: this.meta(row) }
        const storageId = row.storageObjectId ?? id
        this.busyStorageIds.set(id, storageId)
        if (input.type === 'append') {
          if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(input.data)) throw new Error('Invalid image segment.')
          const data = Buffer.from(input.data, 'base64')
          if (
            !data.length ||
            data.length > PART ||
            data.toString('base64') !== input.data ||
            input.offset !== row.bytes ||
            row.bytes + data.length > FILE
          )
            throw new Error('Invalid image offset or preparation capacity.')
          this.repository.assertImageCapacity(owner, data.length)
          const fd = await open(
            this.path(storageId, 'part'),
            constants.O_WRONLY | constants.O_NOFOLLOW,
          )
          try {
            let written = 0
            while (written < data.length) {
              signal.throwIfAborted()
              const result = await fd.write(
                data,
                written,
                data.length - written,
                input.offset + written,
              )
              if (!result.bytesWritten) throw new Error('Image write stopped.')
              written += result.bytesWritten
            }
          } finally {
            await fd.close()
          }
          signal.throwIfAborted()
          const next = this.repository.advanceImage(
            id,
            input.sessionId,
            owner,
            row.bytes,
            row.bytes + data.length,
          )
          return { imageId: id, offset: next.bytes, ready: false }
        }
        const source = this.path(storageId, 'part'),
          thumbnail = this.path(storageId, 'thumb.webp')
        const named =
          process.platform === 'win32' ? await lstat(source, { bigint: true }) : undefined
        if (named && (!named.isFile() || named.isSymbolicLink() || named.nlink !== 1n))
          throw new Error('The complete image changed.')
        const fd = await open(
          source,
          (process.platform === 'win32' ? constants.O_RDWR : constants.O_RDONLY) |
            (constants.O_NOFOLLOW ?? 0),
        )
        let bytes = 0
        const hash = createHash('sha256')
        try {
          const stat = await fd.stat()
          if (!stat.isFile() || stat.size !== row.bytes || !stat.size)
            throw new Error('The complete image changed.')
          const opened = named ? await fd.stat({ bigint: true }) : undefined
          if (
            named &&
            opened &&
            (named.dev !== opened.dev ||
              named.ino !== opened.ino ||
              named.size !== opened.size ||
              named.mtimeNs !== opened.mtimeNs ||
              named.ctimeNs !== opened.ctimeNs)
          )
            throw new Error('The complete image changed.')
          const buffer = Buffer.allocUnsafe(PART)
          for (;;) {
            signal.throwIfAborted()
            const part = await fd.read(buffer, 0, PART, bytes)
            if (!part.bytesRead) break
            hash.update(buffer.subarray(0, part.bytesRead))
            bytes += part.bytesRead
          }
          if (opened) {
            const after = await fd.stat({ bigint: true })
            const current = await lstat(source, { bigint: true })
            if (
              !current.isFile() ||
              current.isSymbolicLink() ||
              current.nlink !== 1n ||
              after.nlink !== 1n ||
              current.dev !== after.dev ||
              current.ino !== after.ino ||
              current.size !== after.size ||
              current.mtimeNs !== after.mtimeNs ||
              current.ctimeNs !== after.ctimeNs ||
              opened.size !== after.size ||
              opened.mtimeNs !== after.mtimeNs ||
              opened.ctimeNs !== after.ctimeNs ||
              bytes !== row.bytes
            )
              throw new Error('The complete image changed.')
          }
          await fd.sync()
        } finally {
          await fd.close()
        }
        const decoded = await this.decode({ source, thumbnail }, signal, imageCodecResultSchema)
        signal.throwIfAborted()
        if (!this.repository.imageRecord(id)) throw new Error('Image preparation was cancelled.')
        await rename(source, this.path(storageId, suffix(decoded.mediaType)))
        const image: ConversationImage = {
          id,
          name: row.name,
          bytes,
          sha256: hash.digest('hex'),
          mediaType: decoded.mediaType,
          width: decoded.width,
          height: decoded.height,
        }
        this.repository.sealImage(id, input.sessionId, owner, image, decoded.thumbnailBytes)
        return { imageId: id, offset: bytes, ready: true, image }
      })
    } catch (error) {
      if (input.type === 'seal') await this.release(input.sessionId, id, owner)
      throw error
    } finally {
      this.busy.delete(id)
      const busyStorage = this.busyStorageIds.get(id)
      this.busyStorageIds.delete(id)
      if (
        busyStorage &&
        !this.held.has(busyStorage) &&
        !this.repository.imageRecord(id) &&
        !this.repository.imageStorageObjectReferenced(busyStorage)
      ) {
        await this.unlinkUnreferencedStorageObjects([busyStorage]).catch(() => undefined)
      }
    }
  }
  private meta(
    row: NonNullable<ReturnType<ConversationRepository['imageRecord']>>,
  ): ConversationImage {
    if (!row.ready || !row.mediaType || !row.width || !row.height || !row.sha256)
      throw new Error('This image is not ready.')
    return {
      id: row.id,
      name: row.name,
      mediaType: row.mediaType,
      bytes: row.bytes,
      width: row.width,
      height: row.height,
      sha256: row.sha256,
    }
  }
  private async decode<T>(
    input:
      | { source: string; thumbnail: string }
      | { source: string; image: VisionImage; offset: number },
    signal: AbortSignal,
    schema: { parse: (value: unknown) => T },
  ): Promise<T> {
    if (this.codecs >= MAX_CODECS)
      throw Error('thumbnail' in input ? 'Image decoding is busy. Try again shortly.' : 'busy')
    signal.throwIfAborted()
    this.codecs += 1
    let worker: Worker | undefined
    try {
      worker = new Worker(this.codecPath, {
        workerData: input,
        resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16 },
      })
      const traffic = this.ipcTraffic?.collector('utility-image')
      traffic?.record('utility-image.init', 'business', input)
      observeWorkerTraffic(worker, traffic, 'utility-image.init', 'image-utility.reply')
      const owned = worker
      return await new Promise((accept, reject) => {
        const cancel = () =>
          reject(
            Error(
              'thumbnail' in input ? 'Image preparation was cancelled or timed out.' : 'cancelled',
            ),
          )
        signal.addEventListener('abort', cancel, { once: true })
        const finish = (error: unknown, value?: unknown): void => {
          signal.removeEventListener('abort', cancel)
          if (error) {
            reject(error)
            return
          }
          try {
            accept(schema.parse(value))
          } catch {
            reject(Error('decode_failed'))
          }
        }
        owned.once('message', (value: unknown) => {
          if (value && typeof value === 'object' && 'error' in value)
            finish(
              Error(
                'thumbnail' in input
                  ? value.error === 'too_large'
                    ? 'This image needs too much decoding memory.'
                    : 'Choose a static PNG, JPEG or WebP image.'
                  : (visionFailureSchema.safeParse(value.error).data ?? 'decode_failed'),
              ),
            )
          else finish(undefined, value)
        })
        owned.once('error', () => finish(Error('decode_failed')))
        owned.once('exit', () => finish(Error('decode_failed')))
        if (signal.aborted) cancel()
      })
    } finally {
      if (worker) await worker.terminate()
      this.codecs -= 1
      this.drainNativeWaiters()
    }
  }
  // Start synchronously in insertion order. renderVision claims both slots before its first await.
  private drainNativeWaiters(): void {
    for (const start of this.nativeWaiters) {
      if (!this.disposed && (this.active >= MAX_OPERATIONS || this.codecs >= MAX_CODECS)) break
      start()
    }
  }

  private queueNativeVision(
    signal: AbortSignal,
    prepare: () => Promise<VisionResult>,
  ): Promise<VisionResult> {
    return new Promise((resolve, reject) => {
      if (this.nativeWaiters.size >= MAX_NATIVE_WAITERS) return reject(Error('busy'))
      const start = () => {
        this.nativeWaiters.delete(start)
        signal.removeEventListener('abort', start)
        if (signal.aborted || this.disposed) reject(Error('cancelled'))
        else resolve(prepare())
      }
      if (signal.aborted) return start()
      this.nativeWaiters.add(start)
      signal.addEventListener('abort', start, { once: true })
      this.drainNativeWaiters()
    })
  }

  private async renderVision(
    sessionId: string,
    image: VisionImage,
    offset: number,
    signal: AbortSignal,
    cached?: VisionResult,
  ) {
    if (this.disposed || signal.aborted) throw Error('cancelled')
    if (this.active >= MAX_OPERATIONS) throw Error('busy')
    const source = this.path(image.storageObjectId, suffix(image.mediaType))
    const release = this.hold([...new Set([image.id, image.storageObjectId])])
    const controller = new AbortController()
    const done = Promise.withResolvers<void>()
    this.physicalVision.set(controller, { sessionId, done: done.promise })
    signal = AbortSignal.any([signal, controller.signal])
    try {
      return await this.operation(async (deadline) => {
        const combined = AbortSignal.any([signal, deadline])
        try {
          const result =
            cached ??
            (await this.decode({ source, image, offset }, combined, visionCodecResultSchema))
          const stamp = cached
            ? (await verifyImageSource(source, image, false, combined)).stamp
            : await imageStamp(source)
          combined.throwIfAborted()
          if (stamp !== result.stamp) {
            if (!isWindowsCtimeOnlyDrift(result.stamp, stamp)) throw Error('file_changed')
            const verifiedStamp = cached
              ? stamp
              : (await verifyImageSource(source, image, false, combined)).stamp
            combined.throwIfAborted()
            if (
              verifiedStamp !== result.stamp &&
              !isWindowsCtimeOnlyDrift(result.stamp, verifiedStamp)
            )
              throw Error('file_changed')
            return { ...result, stamp: verifiedStamp }
          }
          return result
        } catch (error) {
          if (deadline.aborted) throw Error('timeout', { cause: error })
          if (combined.aborted) throw Error('cancelled', { cause: error })
          throw Error(
            visionFailureSchema.safeParse(error instanceof Error ? error.message : null).data ??
              'decode_failed',
            { cause: error },
          )
        }
      })
    } finally {
      release()
      this.physicalVision.delete(controller)
      done.resolve()
      if (!this.repository.imageStorageObjectReferenced(image.storageObjectId))
        await this.unlinkUnreferencedStorageObjects([image.storageObjectId])
    }
  }

  // One owner per physical Run. 8 owners × 4 WebPs × 512 KiB = 16 MiB App-wide.
  private visionRun(sessionId: string, owner: AbortSignal): VisionRun {
    if (this.disposed || owner.aborted) throw Error('cancelled')
    const existing = this.visionRuns.get(owner)
    if (existing) {
      if (existing.sessionId !== sessionId) throw Error('unauthorized')
      return existing
    }
    if (this.visionRuns.size >= 8) throw Error('busy')
    const run: VisionRun = {
      activeCalls: 0,
      sessionId,
      jobs: new Map(),
      cache: new Map(),
      tail: Promise.resolve(),
      release: () => {
        owner.removeEventListener('abort', run.release)
        this.visionRuns.delete(owner)
        run.cache.clear()
        for (const job of run.jobs.values()) job.controller.abort()
      },
    }
    this.visionRuns.set(owner, run)
    owner.addEventListener('abort', run.release, { once: true })
    return run
  }

  async cancelSessionVision(sessionId: string): Promise<void> {
    // Physical storage may also be held by a Fork or Side Chat using the same object.
    for (const id of this.held.keys()) this.checkAfterRelease.add(id)
    for (const run of this.visionRuns.values()) if (run.sessionId === sessionId) run.release()
    const exiting: Promise<void>[] = []
    for (const [controller, work] of this.physicalVision)
      if (work.sessionId === sessionId) {
        controller.abort()
        exiting.push(work.done)
      }
    await Promise.all(exiting)
  }

  async prepareVision(input: {
    sessionId: string
    owner: AbortSignal
    signal?: AbortSignal | undefined
    respondBy: number
    image: VisionImage
    offset: number
    assertCurrent: () => void
  }) {
    const { image, offset, owner, signal, assertCurrent } = input
    assertCurrent()
    visionRegion(image.width, image.height, offset)
    if (signal?.aborted) throw Error('cancelled')
    const run = this.visionRun(input.sessionId, owner)
    if (run.activeCalls >= 4) throw Error('busy')
    run.activeCalls++
    try {
      const key = [image.id, image.storageObjectId, image.sha256, offset].join(':')
      let job = run.jobs.get(key)
      const cache = job
        ? ('shared' as const)
        : run.cache.has(key)
          ? ('hit' as const)
          : ('miss' as const)
      if (!job) {
        if (run.jobs.size >= 4) throw Error('busy')
        const controller = new AbortController()
        const timeout = AbortSignal.timeout(DEADLINE)
        const physical = AbortSignal.any([controller.signal, timeout, owner])
        const work = run.tail.then(async () => {
          try {
            physical.throwIfAborted()
            assertCurrent()
            const result = await this.renderVision(
              input.sessionId,
              image,
              offset,
              physical,
              run.cache.get(key),
            )
            physical.throwIfAborted()
            assertCurrent()
            run.cache.delete(key)
            if (run.cache.size >= 4) run.cache.delete(run.cache.keys().next().value!)
            run.cache.set(key, result)
            return result
          } catch (error) {
            run.cache.delete(key)
            if (timeout.aborted) throw Error('timeout', { cause: error })
            if (physical.aborted) throw Error('cancelled', { cause: error })
            throw error
          } finally {
            run.jobs.delete(key)
          }
        })
        job = { work, controller, waiters: 0, retained: false }
        run.jobs.set(key, job)
        run.tail = work.then(
          () => undefined,
          () => undefined,
        )
      }
      job.waiters++
      const waitSignal = AbortSignal.any([
        owner,
        job.controller.signal,
        ...(signal ? [signal] : []),
      ])
      let timer: ReturnType<typeof setTimeout> | undefined
      let cancel: () => void
      const pending = new Promise<undefined>((resolve, reject) => {
        cancel = () => reject(Error('cancelled'))
        if (waitSignal.aborted) return cancel()
        waitSignal.addEventListener('abort', cancel, { once: true })
        timer = setTimeout(() => resolve(undefined), Math.max(0, input.respondBy - Date.now()))
      })
      try {
        const value = await Promise.race([job.work, pending])
        assertCurrent()
        if (waitSignal.aborted) throw Error('cancelled')
        if (!value) job.retained = true
        return { value, cache }
      } finally {
        clearTimeout(timer)
        waitSignal.removeEventListener('abort', cancel!)
        job.waiters--
        if (!job.waiters && !job.retained && run.jobs.get(key) === job) job.controller.abort()
      }
    } finally {
      run.activeCalls--
    }
  }

  async choose(session: string, paths: string[], owner: string): Promise<ConversationImage[]> {
    return this.operation(async (signal) => {
      const images: ConversationImage[] = []
      const created: string[] = []
      try {
        for (const source of paths) {
          signal.throwIfAborted()
          const id = randomUUID()
          created.push(id)
          await this.write(
            {
              type: 'begin',
              sessionId: session,
              clientImageId: id,
              name: basename(source).slice(0, 255),
            },
            owner,
          )
          const fd = await open(await realpath(source), constants.O_RDONLY | constants.O_NOFOLLOW)
          try {
            const stat = await fd.stat()
            if (!stat.isFile() || stat.size > FILE)
              throw new Error('Choose an image within available preparation capacity.')
            const buffer = Buffer.allocUnsafe(PART)
            let offset = 0
            for (;;) {
              signal.throwIfAborted()
              const part = await fd.read(buffer, 0, PART, offset)
              if (!part.bytesRead) break
              await this.write(
                {
                  type: 'append',
                  sessionId: session,
                  imageId: id,
                  offset,
                  data: buffer.subarray(0, part.bytesRead).toString('base64'),
                },
                owner,
              )
              offset += part.bytesRead
            }
          } finally {
            await fd.close()
          }
          const ready = await this.write({ type: 'seal', sessionId: session, imageId: id }, owner)
          signal.throwIfAborted()
          images.push(ready.image!)
        }
        return images
      } catch (error) {
        for (const id of created) await this.release(session, id, owner)
        throw error
      }
    })
  }
  async read(input: ImageReadInput, owner: string): Promise<ImageReadPart> {
    return this.operation(async (signal) => {
      if (!this.repository.imageAccessible(input.sessionId, input.imageId, owner))
        throw new Error('This image is unavailable in this Session.')
      const row = this.repository.imageRecord(input.imageId)!
      const image = this.meta(row)
      const thumbnail = input.variant === 'thumbnail'
      const total = thumbnail ? row.thumbnailBytes : image.bytes
      if (input.offset > total) throw new Error('Invalid image read offset.')
      const storageObjectId = row.storageObjectId ?? image.id
      const fd = await open(
        this.path(storageObjectId, thumbnail ? 'thumb.webp' : suffix(image.mediaType)),
        constants.O_RDONLY | constants.O_NOFOLLOW,
      )
      try {
        signal.throwIfAborted()
        const data = Buffer.allocUnsafe(Math.min(PART, total - input.offset))
        const result = await fd.read(data, 0, data.length, input.offset)
        const next = input.offset + result.bytesRead
        if (next < total && !result.bytesRead) throw new Error('The saved image is incomplete.')
        return {
          imageId: image.id,
          offset: input.offset,
          nextOffset: next,
          totalBytes: total,
          mediaType: thumbnail ? 'image/webp' : image.mediaType,
          data: data.subarray(0, result.bytesRead).toString('base64'),
          hasMore: next < total,
        }
      } finally {
        await fd.close()
      }
    })
  }
  resolve(
    session: string,
    image: ConversationImage,
    owner?: string,
  ): ConversationImage & { path: string } {
    if (!this.repository.imageAccessible(session, image.id, owner))
      throw new Error('This image source is unavailable.')
    const storageObjectId = this.repository.imageStorageObjectId(image.id) ?? image.id
    const resolved = { ...image, path: this.path(storageObjectId, suffix(image.mediaType)) }
    const { name: _name, ...original } = image
    bindNativeVision(resolved, (signal) =>
      this.queueNativeVision(signal, async () => {
        if (!this.repository.imageAccessible(session, image.id, owner)) throw Error('unauthorized')
        const result = await this.renderVision(session, { ...original, storageObjectId }, 0, signal)
        if (!this.repository.imageAccessible(session, image.id, owner)) throw Error('unauthorized')
        return result
      }),
    )
    return resolved
  }
  heldImageIds(): ReadonlySet<string> {
    return new Set([...this.held.keys(), ...this.busy, ...this.busyStorageIds.values()])
  }
  async unlinkUnreferencedStorageObjects(storageObjectIds: readonly string[]): Promise<void> {
    const busyValues = new Set(this.busyStorageIds.values())
    for (const storageObjectId of storageObjectIds) {
      if (!uuid.test(storageObjectId)) continue
      if (this.held.has(storageObjectId) || busyValues.has(storageObjectId)) continue
      if (this.repository.imageStorageObjectReferenced(storageObjectId)) continue
      await Promise.all(
        ['part', 'png', 'jpg', 'webp', 'thumb.webp'].map((ext) =>
          rm(this.path(storageObjectId, ext), { force: true }).catch(() => undefined),
        ),
      )
    }
  }
  hold(ids: string[]): () => void {
    if (this.held.size + new Set(ids.filter((id) => !this.held.has(id))).size > 512)
      throw new Error('Image preparation references are full.')
    for (const id of ids) this.held.set(id, (this.held.get(id) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const deferred = new Set<string>()
      for (const id of ids) {
        const count = (this.held.get(id) ?? 1) - 1
        if (count) this.held.set(id, count)
        else {
          this.held.delete(id)
          if (this.checkAfterRelease.delete(id)) deferred.add(id)
        }
      }
      if (deferred.size && !this.disposed) void this.pruneReleased(deferred).catch(() => undefined)
      void this.cleanReleasedOwners().catch(() => undefined)
    }
  }
  private async pruneReleased(ids: Set<string>) {
    const storageIds = new Set(ids)
    for (const id of ids) {
      const storage = this.repository.pruneDeletedImage(id)
      if (storage) storageIds.add(storage)
    }
    await this.unlinkUnreferencedStorageObjects([...storageIds])
  }
  async release(session: string, id: string, owner: string): Promise<void> {
    if (this.held.has(id)) return
    const { released, deleteStorageObjectId } = this.repository.releaseImageAsset(
      id,
      session,
      owner,
    )
    if (released && deleteStorageObjectId && !this.held.has(deleteStorageObjectId)) {
      await Promise.all(
        ['part', 'png', 'jpg', 'webp', 'thumb.webp'].map((ext) =>
          rm(this.path(deleteStorageObjectId, ext), { force: true }),
        ),
      )
    }
  }
  async releaseOwner(owner: string): Promise<void> {
    if (!this.releasedOwners.has(owner) && this.releasedOwners.size >= 512)
      throw new Error('Image cleanup owner capacity is full.')
    this.releasedOwners.add(owner)
    await this.cleanReleasedOwners()
  }
  private async cleanReleasedOwners(): Promise<void> {
    for (const owner of this.releasedOwners) {
      for (;;) {
        const rows = this.repository.temporaryImages(owner)
        let released = 0
        for (const row of rows) {
          if (this.held.has(row.id)) continue
          await this.release(row.ownerSessionId, row.id, owner)
          released += 1
        }
        if (!rows.length || !released) break
      }
      if (!this.repository.temporaryImages(owner).length) this.releasedOwners.delete(owner)
    }
  }
  async dispose(): Promise<void> {
    this.disposed = true
    this.drainNativeWaiters()
    const runs = [...this.visionRuns.values()]
    for (const run of runs) run.release()
    for (const controller of this.controllers) controller.abort()
    await Promise.all(runs.map((run) => run.tail))
    while (this.active || this.codecs) await new Promise<void>((done) => setTimeout(done, 10))
    await this.cleanReleasedOwners()
  }
}
