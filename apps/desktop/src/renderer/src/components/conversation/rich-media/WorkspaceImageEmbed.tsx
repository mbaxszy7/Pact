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
const MAX_CACHE_BYTES = 16 * 1024 * 1024
const IMAGE_CACHE_TTL_MS = 30_000
const MAX_CLIENT_CONCURRENT_READS = 3

interface CachedImage {
  dataUrl: string
  path: string
  byteLength: number
  expiresAt: number
}

type ImageReadOutcome =
  | { ok: true; dataUrl: string; path: string; byteLength: number }
  | { ok: false }

const imageCache = new Map<string, CachedImage>()
let imageCacheBytes = 0

interface InFlightImageRead {
  promise: Promise<ImageReadOutcome>
  refs: number
  controller: AbortController
}

const inFlightReads = new Map<string, InFlightImageRead>()
const pendingQueue: Array<() => void> = []
let activeClientReads = 0

export function resetWorkspaceImageCacheForTests(): void {
  for (const entry of inFlightReads.values()) entry.controller.abort()
  imageCache.clear()
  imageCacheBytes = 0
  inFlightReads.clear()
  pendingQueue.length = 0
  activeClientReads = 0
}

function readCachedImage(key: string): CachedImage | undefined {
  const hit = imageCache.get(key)
  if (!hit) return undefined
  if (Date.now() > hit.expiresAt) {
    imageCacheBytes -= hit.byteLength
    imageCache.delete(key)
    return undefined
  }
  imageCache.delete(key)
  imageCache.set(key, hit)
  return hit
}

function writeCachedImage(key: string, dataUrl: string, path: string, byteLength: number): void {
  const existing = imageCache.get(key)
  if (existing) {
    imageCacheBytes -= existing.byteLength
    imageCache.delete(key)
  }
  while (
    imageCache.size > 0 &&
    (imageCache.size >= MAX_CACHE_ENTRIES || imageCacheBytes + byteLength > MAX_CACHE_BYTES)
  ) {
    const oldestKey = imageCache.keys().next().value
    if (oldestKey === undefined) break
    const oldest = imageCache.get(oldestKey)
    if (oldest) imageCacheBytes -= oldest.byteLength
    imageCache.delete(oldestKey)
  }
  imageCache.set(key, { dataUrl, path, byteLength, expiresAt: Date.now() + IMAGE_CACHE_TTL_MS })
  imageCacheBytes += byteLength
}

function acquireClientSlot(signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  if (activeClientReads < MAX_CLIENT_CONCURRENT_READS) {
    activeClientReads += 1
    return Promise.resolve(true)
  }
  return new Promise<boolean>((resolve) => {
    const wake = (): void => {
      signal.removeEventListener('abort', onAbort)
      if (signal.aborted) {
        releaseClientSlot()
        resolve(false)
        return
      }
      resolve(true)
    }
    const onAbort = (): void => {
      const idx = pendingQueue.indexOf(wake)
      if (idx >= 0) pendingQueue.splice(idx, 1)
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    pendingQueue.push(wake)
  })
}

function releaseClientSlot(): void {
  const next = pendingQueue.shift()
  if (next) {
    next()
    return
  }
  activeClientReads = Math.max(0, activeClientReads - 1)
}

function subscribeWorkspaceImageRead(
  cacheKey: string,
  sessionId: string,
  path: string,
): { promise: Promise<ImageReadOutcome>; release: () => void } {
  let entry = inFlightReads.get(cacheKey)
  if (entry && !entry.controller.signal.aborted) {
    entry.refs += 1
  } else {
    const controller = new AbortController()
    const promise = (async (): Promise<ImageReadOutcome> => {
      const acquired = await acquireClientSlot(controller.signal)
      if (!acquired) return { ok: false }
      try {
        if (controller.signal.aborted) return { ok: false }
        const result = await window.pact?.readProjectImage?.({ sessionId, path })
        if (!result?.ok) return { ok: false }
        const { dataUrl, byteLength, relativePath } = result.value
        writeCachedImage(cacheKey, dataUrl, relativePath, byteLength)
        return { ok: true, dataUrl, path: relativePath, byteLength }
      } catch {
        return { ok: false }
      } finally {
        releaseClientSlot()
      }
    })()
    entry = { promise, refs: 1, controller }
    inFlightReads.set(cacheKey, entry)
    const captured = entry
    void promise.finally(() => {
      if (inFlightReads.get(cacheKey) === captured) {
        inFlightReads.delete(cacheKey)
      }
    })
  }
  const bound = entry
  let released = false
  return {
    promise: bound.promise,
    release: () => {
      if (released) return
      released = true
      bound.refs = Math.max(0, bound.refs - 1)
      if (bound.refs === 0) {
        if (inFlightReads.get(cacheKey) === bound) inFlightReads.delete(cacheKey)
        bound.controller.abort()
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
    | { key: string; status: 'ready'; dataUrl: string; path: string }
    | undefined
  >()

  useEffect(() => {
    if (!isLocal || !sessionId || !cacheKey || !requestKey || cached || !canReadBridge) {
      return undefined
    }
    let active = true
    const sub = subscribeWorkspaceImageRead(cacheKey, sessionId, cleanPath)
    void (async () => {
      const outcome = await sub.promise
      if (!active) return
      if (!outcome.ok) {
        setFetched({ key: requestKey, status: 'error' })
        return
      }
      setFetched({ key: requestKey, status: 'ready', dataUrl: outcome.dataUrl, path: outcome.path })
    })()
    return () => {
      active = false
      sub.release()
    }
  }, [cacheKey, cached, canReadBridge, cleanPath, isLocal, requestKey, sessionId])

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

  const resolved = cached
    ? { status: 'ready' as const, dataUrl: cached.dataUrl, path: cached.path }
    : fetched?.key === requestKey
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
            onClick={() => setRetryCount((n) => n + 1)}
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
      <span className="my-1.5 inline-flex items-center gap-1.5 rounded-control border border-border bg-surface-muted px-2.5 py-1.5 text-caption text-tertiary">
        {t('message.preview.image_loading')}
      </span>
    )
  }

  const name = alt?.trim() || basenameOf(resolved.path)
  return (
    <button
      type="button"
      className="my-2 block max-w-full cursor-pointer overflow-hidden rounded-card border border-border bg-surface-muted transition-colors hover:border-focus focus-visible:outline-2 focus-visible:outline-focus"
      aria-label={t('message.preview.image_open_aria', { name })}
      title={resolved.path}
      onClick={() =>
        onOpenLocalImage?.({
          id: cacheKey ?? resolved.path,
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
      />
    </button>
  )
}

export function LocalImageLightbox({
  image,
  suspended = false,
  onClose,
}: {
  image: LocalWorkspaceImageItem | undefined
  suspended?: boolean | undefined
  onClose: () => void
}): React.JSX.Element | null {
  const { t } = useI18n()
  const dialogRef = useRef<HTMLDialogElement>(null)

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
        onClose()
      }}
    >
      <button
        type="button"
        tabIndex={-1}
        aria-label={t('message.preview.close_aria')}
        className="fixed inset-0 cursor-default border-0 bg-transparent"
        onClick={onClose}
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
            onClick={onClose}
          >
            <X aria-hidden="true" className="size-4" strokeWidth={1.75} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto bg-canvas/60 p-4">
          <img
            src={image.dataUrl}
            alt={image.name}
            className="mx-auto block max-h-[74dvh] max-w-full rounded-control object-contain"
          />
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
