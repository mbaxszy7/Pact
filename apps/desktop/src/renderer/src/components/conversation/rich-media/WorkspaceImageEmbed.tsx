import { ExternalLink, ImageOff, RotateCcw, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import type { CollaborationSession } from '@pact/contracts'

import { useI18n } from '../../../i18n/LocaleProvider'
import {
  RichPreviewContext,
  useRichPreviewContext,
  type LocalWorkspaceImageItem,
  type RichPreviewPayload,
} from './rich-media-types'

export type { RichPreviewPayload }

const ALLOWED_LOCAL_IMAGE_EXT = /\.(?:png|jpe?g|webp|gif)$/iu
const MAX_CACHE_ENTRIES = 24
/** Resident cap billed against stored encoded `dataUrl` character bytes. */
const MAX_CACHE_BYTES = 16 * 1024 * 1024
const IMAGE_CACHE_TTL_MS = 30_000
const MAX_CLIENT_CONCURRENT_READS = 3
export const MAX_PENDING_IMAGE_QUEUE = 24
export const MAX_DEFERRED_IMAGE_WAITERS = 64
const IMAGE_QUEUE_WAIT_TIMEOUT_MS = 10_000

interface CachedImage {
  dataUrl: string
  path: string
  encodedBytes: number
  version: number
  expiresAt: number
}

type ImageReadOutcome = { ok: true; dataUrl: string; path: string; version: number } | { ok: false }

const imageCache = new Map<string, CachedImage>()
let imageCacheBytes = 0
let cacheGeneration = 0
let nextReadVersion = 1

interface QueuedWaiter {
  wake: () => void
  cancel: () => void
}

interface InFlightImageRead {
  state: 'queued' | 'dispatched' | 'settled'
  refs: number
  version: number
  invalidated: boolean
  generation: number
  promise: Promise<ImageReadOutcome>
  cancelQueued?: (() => void) | undefined
}

const inFlightReads = new Map<string, InFlightImageRead>()
const pendingQueue: QueuedWaiter[] = []
const deferredWaiters = new Set<() => void>()
let activeClientReads = 0
let deferredWakeCountForTests = 0

function wakeNextDeferredWaiter(): void {
  if (
    activeClientReads >= MAX_CLIENT_CONCURRENT_READS &&
    pendingQueue.length >= MAX_PENDING_IMAGE_QUEUE
  ) {
    return
  }
  const next = deferredWaiters.values().next().value
  if (!next) return
  deferredWaiters.delete(next)
  deferredWakeCountForTests += 1
  next()
}

export function getWorkspaceImageSchedulerStatsForTests(): {
  active: number
  queued: number
  deferred: number
  wakes: number
} {
  return {
    active: activeClientReads,
    queued: pendingQueue.length,
    deferred: deferredWaiters.size,
    wakes: deferredWakeCountForTests,
  }
}

export function clearWorkspaceImageCache(): void {
  resetWorkspaceImageCacheForTests()
}

export function resetWorkspaceImageCacheForTests(): void {
  cacheGeneration += 1
  for (const waiter of pendingQueue.splice(0)) waiter.cancel()
  for (const entry of inFlightReads.values()) {
    entry.invalidated = true
    entry.state = 'settled'
  }
  imageCache.clear()
  imageCacheBytes = 0
  inFlightReads.clear()
  deferredWaiters.clear()
  activeClientReads = 0
  deferredWakeCountForTests = 0
}

function readCachedImage(key: string): CachedImage | undefined {
  const hit = imageCache.get(key)
  if (!hit) return undefined
  if (Date.now() > hit.expiresAt) {
    imageCacheBytes -= hit.encodedBytes
    imageCache.delete(key)
    return undefined
  }
  imageCache.delete(key)
  imageCache.set(key, hit)
  return hit
}

/**
 * Invalidates only the specific image version that failed decoding so a newer retry IPC
 * or freshly populated cache entry for the same path is never clobbered.
 */
function invalidateCachedImageVersion(key: string, expectedVersion: number): void {
  const existing = imageCache.get(key)
  if (existing && existing.version === expectedVersion) {
    imageCacheBytes -= existing.encodedBytes
    imageCache.delete(key)
  }
  const inFlight = inFlightReads.get(key)
  if (inFlight && inFlight.version === expectedVersion) {
    inFlight.invalidated = true
  }
}

function writeCachedImage(key: string, dataUrl: string, path: string, version: number): void {
  const encodedBytes = dataUrl.length
  const existing = imageCache.get(key)
  if (existing) {
    imageCacheBytes -= existing.encodedBytes
    imageCache.delete(key)
  }
  while (
    imageCache.size > 0 &&
    (imageCache.size >= MAX_CACHE_ENTRIES || imageCacheBytes + encodedBytes > MAX_CACHE_BYTES)
  ) {
    const oldestKey = imageCache.keys().next().value
    if (oldestKey === undefined) break
    const oldest = imageCache.get(oldestKey)
    if (oldest) imageCacheBytes -= oldest.encodedBytes
    imageCache.delete(oldestKey)
  }
  imageCache.set(key, {
    dataUrl,
    path,
    encodedBytes,
    version,
    expiresAt: Date.now() + IMAGE_CACHE_TTL_MS,
  })
  imageCacheBytes += encodedBytes
}

function releaseClientSlot(): void {
  const next = pendingQueue.shift()
  if (next) {
    next.wake()
    wakeNextDeferredWaiter()
    return
  }
  activeClientReads = Math.max(0, activeClientReads - 1)
  wakeNextDeferredWaiter()
}

type ImageReadSubscription =
  | { status: 'subscribed'; promise: Promise<ImageReadOutcome>; release: () => void }
  | { status: 'deferred' }
  | { status: 'saturated' }

function subscribeWorkspaceImageRead(
  cacheKey: string,
  sessionId: string,
  path: string,
): ImageReadSubscription {
  let entry = inFlightReads.get(cacheKey)
  if (entry && entry.state !== 'settled' && !entry.invalidated) {
    entry.refs += 1
  } else {
    if (
      activeClientReads >= MAX_CLIENT_CONCURRENT_READS &&
      pendingQueue.length >= MAX_PENDING_IMAGE_QUEUE
    ) {
      return deferredWaiters.size >= MAX_DEFERRED_IMAGE_WAITERS
        ? { status: 'saturated' }
        : { status: 'deferred' }
    }

    const generation = cacheGeneration
    const version = nextReadVersion++
    const created: InFlightImageRead = {
      state: 'queued',
      refs: 1,
      version,
      invalidated: false,
      generation,
      promise: Promise.resolve({ ok: false }),
    }

    let slotPromise: Promise<boolean> | undefined
    if (activeClientReads < MAX_CLIENT_CONCURRENT_READS) {
      activeClientReads += 1
      created.state = 'dispatched'
    } else {
      slotPromise = new Promise<boolean>((resolve) => {
        let settled = false
        const removeFromQueue = (): void => {
          const idx = pendingQueue.indexOf(waiter)
          if (idx >= 0) pendingQueue.splice(idx, 1)
        }
        const cancel = (): void => {
          if (settled) return
          settled = true
          window.clearTimeout(waitTimer)
          removeFromQueue()
          created.state = 'settled'
          created.cancelQueued = undefined
          if (inFlightReads.get(cacheKey) === created) inFlightReads.delete(cacheKey)
          resolve(false)
          wakeNextDeferredWaiter()
        }
        const wake = (): void => {
          if (settled) return
          settled = true
          window.clearTimeout(waitTimer)
          created.state = 'dispatched'
          created.cancelQueued = undefined
          resolve(true)
        }
        const waiter: QueuedWaiter = { wake, cancel }
        const waitTimer = window.setTimeout(cancel, IMAGE_QUEUE_WAIT_TIMEOUT_MS)
        created.cancelQueued = cancel
        pendingQueue.push(waiter)
      })
    }

    created.promise = (async (): Promise<ImageReadOutcome> => {
      if (slotPromise) {
        const acquired = await slotPromise
        if (!acquired) return { ok: false }
      }
      try {
        const result = await window.pact?.readProjectImage?.({ sessionId, path })
        if (!result?.ok) return { ok: false }
        const { dataUrl, relativePath } = result.value
        if (
          !created.invalidated &&
          created.generation === cacheGeneration &&
          inFlightReads.get(cacheKey) === created
        ) {
          writeCachedImage(cacheKey, dataUrl, relativePath, created.version)
        }
        return { ok: true, dataUrl, path: relativePath, version: created.version }
      } catch {
        return { ok: false }
      } finally {
        created.state = 'settled'
        if (inFlightReads.get(cacheKey) === created) {
          inFlightReads.delete(cacheKey)
        }
        releaseClientSlot()
      }
    })()

    inFlightReads.set(cacheKey, created)
    entry = created
  }

  const bound = entry
  let released = false
  return {
    status: 'subscribed',
    promise: bound.promise,
    release: () => {
      if (released) return
      released = true
      bound.refs = Math.max(0, bound.refs - 1)
      // Drop unmounted queued entries immediately; keep already-dispatched IPCs owned
      // until settlement so remounts share them and late responses cannot clobber newer reads.
      if (bound.refs === 0 && bound.state === 'queued') {
        bound.cancelQueued?.()
      }
    },
  }
}

function cleanLocalImagePath(src: string): string {
  return src.split(/[?#]/u)[0] ?? ''
}

function isLocalWorkspaceImagePath(src: string): boolean {
  if (!src || src.startsWith('#')) return false
  // Reject network URLs, data/blob/script schemes, and Windows/POSIX UNC network shares.
  if (/^(?:\\\\|\/\/)/u.test(src)) return false
  if (/^(?:https?|data|blob|javascript|vbscript|mailto):/iu.test(src)) return false
  return ALLOWED_LOCAL_IMAGE_EXT.test(cleanLocalImagePath(src))
}

function basenameOf(path: string): string {
  const parts = path.split(/[\\/]/u).filter(Boolean)
  return parts.at(-1) ?? path
}

export function WorkspaceImageEmbed({
  src,
  alt,
}: {
  src?: string | undefined
  alt?: string | undefined
}): React.JSX.Element {
  const { t } = useI18n()
  const { sessionId, cacheScope, cacheVersion, onOpenLocalImage } = useRichPreviewContext()
  const rawSrc = (src ?? '').trim()
  const isWeb = /^https?:/iu.test(rawSrc)
  const isLocal = isLocalWorkspaceImagePath(rawSrc)
  const cleanPath = isLocal ? cleanLocalImagePath(rawSrc) : ''
  const [retryCount, setRetryCount] = useState(0)
  const [visible, setVisible] = useState(() => typeof IntersectionObserver !== 'function')
  const placeholderRef = useRef<HTMLSpanElement>(null)
  const cacheKey =
    sessionId && isLocal
      ? `${sessionId}:${cacheScope ?? 'root'}:${cacheVersion ?? 0}:${cleanPath}`
      : undefined
  const requestKey = cacheKey ? `${cacheKey}#${retryCount}` : undefined
  const cached = cacheKey ? readCachedImage(cacheKey) : undefined
  const canReadBridge =
    typeof window !== 'undefined' && typeof window.pact?.readProjectImage === 'function'

  const [fetched, setFetched] = useState<
    | { key: string; status: 'error' }
    | { key: string; status: 'ready'; dataUrl: string; path: string; version: number }
    | undefined
  >()

  const needsPlaceholder =
    isLocal && Boolean(sessionId) && canReadBridge && !cached && fetched?.key !== requestKey

  useEffect(() => {
    if (!needsPlaceholder || typeof IntersectionObserver !== 'function') return undefined
    const element = placeholderRef.current
    if (!element) return undefined
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries.at(-1)
        if (!entry) return
        setVisible(entry.isIntersecting)
      },
      { rootMargin: '200px 0px' },
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [needsPlaceholder])

  useEffect(() => {
    if (
      !isLocal ||
      !sessionId ||
      !cacheKey ||
      !requestKey ||
      cached ||
      !canReadBridge ||
      !visible
    ) {
      return undefined
    }
    if (fetched?.key === requestKey) return undefined
    let active = true
    let releaseSub: (() => void) | undefined
    let onDeferredWake: (() => void) | undefined

    const startRead = (): void => {
      if (!active) return
      const sub = subscribeWorkspaceImageRead(cacheKey, sessionId, cleanPath)
      if (sub.status === 'saturated') {
        setFetched({ key: requestKey, status: 'error' })
        return
      }
      if (sub.status === 'deferred') {
        if (!onDeferredWake) {
          onDeferredWake = () => {
            onDeferredWake = undefined
            if (active) startRead()
          }
          deferredWaiters.add(onDeferredWake)
        }
        return
      }
      releaseSub = sub.release
      void (async () => {
        const outcome = await sub.promise
        if (!active) return
        if (!outcome.ok) {
          setFetched({ key: requestKey, status: 'error' })
          return
        }
        setFetched({
          key: requestKey,
          status: 'ready',
          dataUrl: outcome.dataUrl,
          path: outcome.path,
          version: outcome.version,
        })
      })()
    }

    startRead()
    return () => {
      active = false
      if (onDeferredWake) deferredWaiters.delete(onDeferredWake)
      releaseSub?.()
    }
  }, [
    cacheKey,
    cached,
    canReadBridge,
    cleanPath,
    fetched?.key,
    isLocal,
    requestKey,
    sessionId,
    visible,
  ])

  // Never trigger silent external network image loads inside messages.
  if (isWeb) {
    return (
      <a
        href={rawSrc}
        target="_blank"
        rel="noreferrer"
        className="inline-flex items-center gap-1 text-caption font-medium text-status-info-foreground underline decoration-status-info/40 underline-offset-4 hover:decoration-status-info"
      >
        <span>{alt?.trim() || rawSrc}</span>
        <ExternalLink aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.75} />
      </a>
    )
  }

  const resolved =
    fetched && fetched.key === requestKey && fetched.status === 'error'
      ? fetched
      : cached
        ? {
            status: 'ready' as const,
            dataUrl: cached.dataUrl,
            path: cached.path,
            version: cached.version,
          }
        : fetched && fetched.key === requestKey
          ? fetched
          : undefined

  if (!isLocal || !sessionId || !canReadBridge || resolved?.status === 'error') {
    const canRetry = isLocal && Boolean(sessionId) && canReadBridge && resolved?.status === 'error'
    return (
      <span className="my-1.5 inline-flex items-center gap-1.5 rounded-control border border-border bg-surface-muted px-2.5 py-1.5 text-caption text-secondary">
        <ImageOff
          aria-hidden="true"
          className="size-3.5 shrink-0 text-tertiary"
          strokeWidth={1.75}
        />
        <span>{alt?.trim() || basenameOf(rawSrc) || t('message.preview.image_unavailable')}</span>
        {canRetry ? (
          <button
            type="button"
            className="ml-1 inline-flex cursor-pointer items-center gap-1 rounded px-1 py-0.5 font-medium text-primary hover:bg-surface-raised"
            onClick={() => {
              setVisible(true)
              setRetryCount((n) => n + 1)
            }}
          >
            <RotateCcw aria-hidden="true" className="size-3" strokeWidth={1.75} />
            <span>{t('common.retry')}</span>
          </button>
        ) : null}
      </span>
    )
  }

  if (resolved?.status !== 'ready') {
    return (
      <span
        ref={placeholderRef}
        className="my-1.5 inline-flex items-center gap-1.5 rounded-control border border-border bg-surface-muted px-2.5 py-1.5 text-caption text-tertiary"
      >
        {t('message.preview.image_loading')}
      </span>
    )
  }

  const name = alt?.trim() || basenameOf(resolved.path)
  const resolvedVersion = resolved.version
  const handleDecodeError = (): void => {
    if (cacheKey) invalidateCachedImageVersion(cacheKey, resolvedVersion)
    if (requestKey) setFetched({ key: requestKey, status: 'error' })
  }

  return (
    <button
      type="button"
      className="my-2 block max-w-full cursor-pointer overflow-hidden rounded-card border border-border bg-surface-muted transition-colors hover:border-focus focus-visible:outline-2 focus-visible:outline-focus"
      aria-label={t('message.preview.image_open_aria', { name })}
      title={resolved.path}
      onClick={() =>
        onOpenLocalImage?.({
          id: `${cacheKey ?? resolved.path}@${resolvedVersion}`,
          name,
          path: resolved.path,
          dataUrl: resolved.dataUrl,
        })
      }
    >
      <img
        src={resolved.dataUrl}
        alt={name}
        className="block max-h-60 max-w-full object-contain"
        loading="lazy"
        onError={handleDecodeError}
      />
    </button>
  )
}

function parseVersionedImageId(id: string): { cacheKey: string; version: number } | undefined {
  const idx = id.lastIndexOf('@')
  if (idx <= 0) return undefined
  const version = Number(id.slice(idx + 1))
  if (!Number.isInteger(version) || version <= 0) return undefined
  return { cacheKey: id.slice(0, idx), version }
}

function LocalImageLightbox({
  image,
  suspended = false,
  onClose,
  onDecodeError,
}: {
  image: LocalWorkspaceImageItem | undefined
  suspended?: boolean | undefined
  onClose: () => void
  onDecodeError?: ((id: string) => void) | undefined
}): React.JSX.Element | null {
  const { t } = useI18n()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [failedId, setFailedId] = useState<string | undefined>()

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return undefined
    if (!image || suspended) {
      if (dialog.open) dialog.close()
      return undefined
    }
    if (!dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal()
      else dialog.setAttribute('open', '')
    }
    return () => {
      if (dialog.open) dialog.close()
    }
  }, [image, suspended])

  if (!image) return null

  return (
    <dialog
      ref={dialogRef}
      aria-label={image.name}
      className="fixed inset-0 m-0 grid h-dvh w-dvw max-h-none max-w-none place-items-center border-0 bg-transparent p-section backdrop:bg-black/75"
      onCancel={(event) => {
        event.preventDefault()
        setFailedId(undefined)
        onClose()
      }}
    >
      <button
        type="button"
        tabIndex={-1}
        aria-label={t('message.preview.close_aria')}
        className="fixed inset-0 cursor-default border-0 bg-transparent"
        onClick={() => {
          setFailedId(undefined)
          onClose()
        }}
      />
      <div className="relative z-10 flex max-h-[88dvh] max-w-[90dvw] flex-col overflow-hidden rounded-panel border border-border-strong bg-surface shadow-dialog">
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-3.5 py-2.5">
          <div className="min-w-0">
            <div className="truncate text-body font-medium text-primary">{image.name}</div>
            <div className="truncate font-mono text-caption text-tertiary">{image.path}</div>
          </div>
          <button
            type="button"
            aria-label={t('message.preview.close_aria')}
            className="pact-pressable grid size-8 shrink-0 cursor-pointer place-items-center rounded-control text-secondary hover:bg-surface-muted hover:text-primary"
            onClick={() => {
              setFailedId(undefined)
              onClose()
            }}
          >
            <X aria-hidden="true" className="size-4" strokeWidth={1.75} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto bg-canvas/60 p-4">
          {failedId === image.id ? (
            <div className="flex items-center justify-center gap-2 p-8 text-body text-secondary">
              <ImageOff aria-hidden="true" className="size-4 text-tertiary" strokeWidth={1.75} />
              <span>{t('message.preview.image_unavailable')}</span>
            </div>
          ) : (
            <img
              src={image.dataUrl}
              alt={image.name}
              className="mx-auto block max-h-[74dvh] max-w-full rounded-control object-contain"
              onError={() => {
                const parsed = parseVersionedImageId(image.id)
                if (parsed) invalidateCachedImageVersion(parsed.cacheKey, parsed.version)
                setFailedId(image.id)
                onDecodeError?.(image.id)
              }}
            />
          )}
        </div>
      </div>
    </dialog>
  )
}

export function RichPreviewProvider({
  session,
  cacheVersion,
  onExpandPreview,
  suspended,
  children,
}: {
  session: Pick<CollaborationSession, 'id' | 'worktree'>
  cacheVersion?: number | undefined
  onExpandPreview?: ((payload: RichPreviewPayload) => void) | undefined
  suspended?: boolean | undefined
  children: ReactNode
}): React.JSX.Element {
  const [localImage, setLocalImage] = useState<LocalWorkspaceImageItem | undefined>()
  const cacheScope = session.worktree?.id ?? session.worktree?.canonicalPath ?? 'root'
  const value = useMemo(
    () => ({
      sessionId: session.id,
      cacheScope,
      cacheVersion,
      onExpandPreview,
      onOpenLocalImage: setLocalImage,
    }),
    [session.id, cacheScope, cacheVersion, onExpandPreview],
  )
  return (
    <RichPreviewContext.Provider value={value}>
      {children}
      <LocalImageLightbox
        image={localImage}
        suspended={suspended}
        onClose={() => setLocalImage(undefined)}
      />
    </RichPreviewContext.Provider>
  )
}
