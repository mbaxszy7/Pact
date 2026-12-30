import { ExternalLink, ImageOff, Maximize2, PanelRight, RotateCcw, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import {
  formatLocalImageBytes,
  getProjectImageResidentBytes,
  isConnectionBoundProjectImage,
  isLocalImagePath,
  isLocalSvgImagePath,
  normalizeLocalMediaPath,
  type ProjectPreviewRootScope,
} from '@pact/contracts'

import {
  acquireSharedPreviewReadSlot,
  releaseSharedPreviewReadSlot,
  resetSharedPreviewReadSchedulerForTests,
} from '../../../app/project-file-read-scheduler'
import { useI18n } from '../../../i18n/LocaleProvider'
import { ScrollArea } from '../../ui/ScrollArea'
import {
  isRichPayloadWithinBudget,
  readCurrentDocumentTheme,
  RichPreviewContext,
  useRichPreviewContext,
  utf8ByteLength,
  type LocalWorkspaceImageItem,
  type RichPreviewPayload,
} from './rich-media-types'
import { sanitizeSvgDocument } from './svg-sanitizer'

export type { LocalWorkspaceImageItem, RichPreviewPayload }

const MAX_CACHE_ENTRIES = 64
/** Resident cap billed against stored encoded `src` string bytes (tiny for `pact-media://`). */
const MAX_CACHE_BYTES = 16 * 1024 * 1024
const IMAGE_CACHE_TTL_MS = 30_000
/** Covers active streamed `pact-media://` downloads until `<img>` `onLoad` switches to idle TTL. */
const REMOTE_MEDIA_LOADING_TTL_MS = 180_000
const MAX_CLIENT_CONCURRENT_READS = 3
export const MAX_PENDING_IMAGE_QUEUE = 24
export const MAX_DEFERRED_IMAGE_WAITERS = 64
const IMAGE_QUEUE_WAIT_TIMEOUT_MS = 10_000

export interface CachedWorkspaceImage {
  src: string
  path: string
  width?: number | undefined
  height?: number | undefined
  mimeType?: string | undefined
  byteLength?: number | undefined
  mediaLeaseId?: string | undefined
  connectionBound?: boolean | undefined
  encodedBytes: number
  version: number
  expiresAt: number
  loadingMedia?: boolean | undefined
}

export type WorkspaceImageReadOutcome =
  | {
      ok: true
      src: string
      path: string
      width?: number | undefined
      height?: number | undefined
      mimeType?: string | undefined
      byteLength?: number | undefined
      mediaLeaseId?: string | undefined
      connectionBound?: boolean | undefined
      version: number
    }
  | {
      ok: false
      errorMessage?: string | undefined
      errorKey?: string | undefined
      disconnected?: boolean | undefined
    }

const pinnedMediaLeases = new Map<string, number>()
const pendingReleaseMediaLeases = new Set<string>()
let unsubLeaseRevoked: (() => void) | undefined
let subscribedLeaseBridge: unknown

function evictWorkspaceImageByLeaseId(leaseId: string): void {
  const evictedKeys: string[] = []
  for (const [key, entry] of Array.from(imageCache.entries())) {
    if (entry.mediaLeaseId !== leaseId) continue
    imageCacheBytes -= entry.encodedBytes
    imageCache.delete(key)
    evictedKeys.push(key)
  }
  for (const key of evictedKeys) {
    notifyCacheKeyLifecycle(key, 'evicted')
  }
}

function ensureLeaseRevocationSubscribed(): void {
  if (typeof window === 'undefined') return
  const currentBridge = window.pact
  if (unsubLeaseRevoked && subscribedLeaseBridge === currentBridge) return
  unsubLeaseRevoked?.()
  unsubLeaseRevoked = undefined
  subscribedLeaseBridge = currentBridge
  unsubLeaseRevoked = currentBridge?.onProjectImageLeaseRevoked?.((leaseId) => {
    evictWorkspaceImageByLeaseId(leaseId)
  })
}

function invokeLeaseRelease(leaseId: string): void {
  try {
    window.pact?.releaseProjectImageLease?.(leaseId)
  } catch {
    // Best-effort cleanup during eviction or teardown.
  }
}

function releaseCachedImageLease(
  entry: Pick<CachedWorkspaceImage, 'mediaLeaseId'> | undefined,
): void {
  const leaseId = entry?.mediaLeaseId
  if (!leaseId) return
  if ((pinnedMediaLeases.get(leaseId) ?? 0) > 0) {
    pendingReleaseMediaLeases.add(leaseId)
    return
  }
  invokeLeaseRelease(leaseId)
}

function pinMediaLease(leaseId: string | undefined): () => void {
  if (!leaseId) return () => undefined
  pinnedMediaLeases.set(leaseId, (pinnedMediaLeases.get(leaseId) ?? 0) + 1)
  return () => {
    const next = (pinnedMediaLeases.get(leaseId) ?? 0) - 1
    if (next > 0) {
      pinnedMediaLeases.set(leaseId, next)
      return
    }
    pinnedMediaLeases.delete(leaseId)
    if (pendingReleaseMediaLeases.delete(leaseId)) {
      invokeLeaseRelease(leaseId)
    }
  }
}

function releaseAllPinnedAndPendingLeases(): void {
  const toRelease = new Set<string>([...pendingReleaseMediaLeases, ...pinnedMediaLeases.keys()])
  pendingReleaseMediaLeases.clear()
  pinnedMediaLeases.clear()
  for (const leaseId of toRelease) {
    invokeLeaseRelease(leaseId)
  }
}

type CacheLifecycleEvent = 'evicted' | 'expired' | 'remote-disconnected'
export type RemoteMediaLifecyclePhase = 'disconnected' | 'reconnected'

const imageCache = new Map<string, CachedWorkspaceImage>()
const cacheEvictionListeners = new Map<string, Set<(reason: CacheLifecycleEvent) => void>>()
const remoteMediaLifecycleListeners = new Set<(phase: RemoteMediaLifecyclePhase) => void>()
let imageCacheBytes = 0
let activeLightboxBytes = 0
let cacheGeneration = 0
let remoteMediaGeneration = 0
let remoteMediaDisconnected = false
let schedulerResetEpoch = 0
let nextReadVersion = 1

export function subscribeRemoteMediaLifecycle(
  onPhase: (phase: RemoteMediaLifecyclePhase) => void,
): () => void {
  remoteMediaLifecycleListeners.add(onPhase)
  return () => {
    remoteMediaLifecycleListeners.delete(onPhase)
  }
}

export function subscribeWorkspaceImageCacheEviction(
  key: string,
  onEvent: (reason: CacheLifecycleEvent) => void,
): () => void {
  return subscribeCacheKeyEviction(key, onEvent)
}

function subscribeCacheKeyEviction(
  key: string,
  onEvent: (reason: CacheLifecycleEvent) => void,
): () => void {
  let set = cacheEvictionListeners.get(key)
  if (!set) {
    set = new Set()
    cacheEvictionListeners.set(key, set)
  }
  set.add(onEvent)
  return () => {
    const current = cacheEvictionListeners.get(key)
    if (!current) return
    current.delete(onEvent)
    if (current.size === 0) cacheEvictionListeners.delete(key)
  }
}

function notifyCacheKeyLifecycle(key: string, reason: CacheLifecycleEvent): void {
  const listeners = cacheEvictionListeners.get(key)
  if (!listeners || listeners.size === 0) return
  for (const listener of listeners) {
    listener(reason)
  }
}

let sharedIntersectionObserver: IntersectionObserver | undefined
const sharedObserverCallbacks = new WeakMap<Element, (isIntersecting: boolean) => void>()
let sharedObservedElementCount = 0

function observeSharedVisibility(
  element: Element,
  onChange: (isIntersecting: boolean) => void,
): () => void {
  if (typeof IntersectionObserver !== 'function') {
    onChange(true)
    return () => undefined
  }
  if (!sharedIntersectionObserver) {
    sharedIntersectionObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          sharedObserverCallbacks.get(entry.target)?.(entry.isIntersecting)
        }
      },
      { rootMargin: '200px 0px' },
    )
  }
  sharedObserverCallbacks.set(element, onChange)
  sharedObservedElementCount += 1
  sharedIntersectionObserver.observe(element)
  return () => {
    sharedObserverCallbacks.delete(element)
    sharedIntersectionObserver?.unobserve(element)
    sharedObservedElementCount = Math.max(0, sharedObservedElementCount - 1)
    if (sharedObservedElementCount === 0 && sharedIntersectionObserver) {
      sharedIntersectionObserver.disconnect()
      sharedIntersectionObserver = undefined
    }
  }
}

interface QueuedWaiter {
  wake: () => void
  cancel: () => void
}

interface InFlightImageRead {
  readonly isSvg: boolean
  state: 'queued' | 'dispatched' | 'settled'
  refs: number
  version: number
  invalidated: boolean
  disconnectedCancel: boolean
  generation: number
  remoteGeneration: number
  promise: Promise<WorkspaceImageReadOutcome>
  cancelQueued?: (() => void) | undefined
  cancelSharedSlotWait?: (() => void) | undefined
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
  cacheEntries: number
  cacheBytes: number
  lightboxBytes: number
  observedElements: number
} {
  return {
    active: activeClientReads,
    queued: pendingQueue.length,
    deferred: deferredWaiters.size,
    wakes: deferredWakeCountForTests,
    cacheEntries: imageCache.size,
    cacheBytes: imageCacheBytes,
    lightboxBytes: activeLightboxBytes,
    observedElements: sharedObservedElementCount,
  }
}

/**
 * Clears cached image payloads and cancels un-dispatched queued/deferred work (used on host switch).
 * Already-dispatched bridge calls retain their physical concurrency slot until actual settlement so
 * switching hosts never allows overlapping hosts to exceed `MAX_CLIENT_CONCURRENT_READS` or corrupt
 * the new host's slot accounting.
 */
export function clearWorkspaceImageCache(): void {
  cacheGeneration += 1
  remoteMediaGeneration += 1
  remoteMediaDisconnected = false
  // Clear deferred waiters BEFORE cancelling queued items so cancel callbacks cannot wake and
  // re-enqueue stale host waiters during teardown.
  deferredWaiters.clear()
  for (const entry of inFlightReads.values()) {
    entry.invalidated = true
    entry.cancelSharedSlotWait?.()
  }
  inFlightReads.clear()
  for (const waiter of pendingQueue.splice(0)) waiter.cancel()
  const evictedEntries = [...imageCache.entries()]
  imageCache.clear()
  imageCacheBytes = 0
  for (const [key, entry] of evictedEntries) {
    releaseCachedImageLease(entry)
    notifyCacheKeyLifecycle(key, 'evicted')
  }
  releaseAllPinnedAndPendingLeases()
}

/**
 * Handles same-host remote disconnect/reconnect without evicting inline `dataUrl` or SVG entries
 * and without putting visible `WorkspaceImageEmbed` consumers into capacity-evicted lock state.
 */
export function invalidateRemoteWorkspaceMediaCache(phase: RemoteMediaLifecyclePhase): void {
  remoteMediaDisconnected = phase === 'disconnected'
  remoteMediaGeneration += 1
  const purgedMediaKeys: string[] = []
  for (const [key, entry] of Array.from(imageCache.entries())) {
    if (
      entry.connectionBound ||
      entry.src.startsWith('pact-media://') ||
      entry.src.startsWith('blob:')
    ) {
      imageCacheBytes -= entry.encodedBytes
      imageCache.delete(key)
      releaseCachedImageLease(entry)
      purgedMediaKeys.push(key)
    }
  }
  if (phase === 'disconnected') {
    releaseAllPinnedAndPendingLeases()
  }
  for (const [key, entry] of Array.from(inFlightReads.entries())) {
    if (entry.isSvg) continue
    entry.invalidated = true
    entry.disconnectedCancel = true
    inFlightReads.delete(key)
    if (entry.state === 'queued') {
      entry.cancelQueued?.()
    }
    entry.cancelSharedSlotWait?.()
  }
  for (const key of purgedMediaKeys) {
    notifyCacheKeyLifecycle(key, 'remote-disconnected')
  }
  for (const listener of Array.from(remoteMediaLifecycleListeners)) {
    listener(phase)
  }
}

export function resetWorkspaceImageCacheForTests(): void {
  schedulerResetEpoch += 1
  clearWorkspaceImageCache()
  resetSharedPreviewReadSchedulerForTests()
  activeLightboxBytes = 0
  activeClientReads = 0
  deferredWakeCountForTests = 0
  cacheEvictionListeners.clear()
  remoteMediaLifecycleListeners.clear()
  sharedIntersectionObserver?.disconnect()
  sharedIntersectionObserver = undefined
  sharedObservedElementCount = 0
  unsubLeaseRevoked?.()
  unsubLeaseRevoked = undefined
  subscribedLeaseBridge = undefined
}

function enforceImageCacheBudget(incomingBytes = 0): void {
  const maxCacheableBytes = Math.max(0, MAX_CACHE_BYTES - activeLightboxBytes)
  const evictedKeys: string[] = []
  while (
    imageCache.size > 0 &&
    (imageCache.size >= (incomingBytes > 0 ? MAX_CACHE_ENTRIES : MAX_CACHE_ENTRIES + 1) ||
      imageCacheBytes + incomingBytes > maxCacheableBytes)
  ) {
    const oldestKey = imageCache.keys().next().value
    if (oldestKey === undefined) break
    const oldest = imageCache.get(oldestKey)
    if (oldest) {
      imageCacheBytes -= oldest.encodedBytes
      releaseCachedImageLease(oldest)
    }
    imageCache.delete(oldestKey)
    evictedKeys.push(oldestKey)
  }
  for (const key of evictedKeys) {
    notifyCacheKeyLifecycle(key, 'evicted')
  }
}

function setActiveLightboxPayloadBytes(bytes: number): void {
  const normalized = Math.max(0, bytes)
  if (activeLightboxBytes === normalized) return
  activeLightboxBytes = normalized
  enforceImageCacheBudget(0)
}

export function readCachedWorkspaceImage(key: string): CachedWorkspaceImage | undefined {
  const hit = imageCache.get(key)
  if (!hit) return undefined
  if (Date.now() > hit.expiresAt) {
    imageCacheBytes -= hit.encodedBytes
    imageCache.delete(key)
    releaseCachedImageLease(hit)
    // Defer notification to a microtask so reads occurring inside React render never trigger
    // synchronous cross-component setState while still releasing expired DOM `img.src` refs.
    queueMicrotask(() => notifyCacheKeyLifecycle(key, 'expired'))
    return undefined
  }
  imageCache.delete(key)
  imageCache.set(key, hit)
  return hit
}

export function invalidateWorkspaceImageCacheKey(key: string): void {
  const existing = imageCache.get(key)
  if (existing) {
    imageCacheBytes -= existing.encodedBytes
    imageCache.delete(key)
    releaseCachedImageLease(existing)
  }
  const inFlight = inFlightReads.get(key)
  if (inFlight) {
    inFlight.invalidated = true
  }
}

function invalidateCachedImageVersion(key: string, expectedVersion: number): void {
  const existing = imageCache.get(key)
  if (existing && existing.version === expectedVersion) {
    imageCacheBytes -= existing.encodedBytes
    imageCache.delete(key)
    releaseCachedImageLease(existing)
  }
  const inFlight = inFlightReads.get(key)
  if (inFlight && inFlight.version === expectedVersion) {
    inFlight.invalidated = true
  }
}

export function markWorkspaceImageMediaSettled(key: string, expectedVersion: number): void {
  markCachedMediaSettled(key, expectedVersion)
}

function markCachedMediaSettled(key: string, expectedVersion: number): void {
  const existing = imageCache.get(key)
  if (!existing || existing.version !== expectedVersion || !existing.loadingMedia) return
  existing.loadingMedia = false
  existing.expiresAt = Date.now() + IMAGE_CACHE_TTL_MS
}

function writeCachedImage(
  key: string,
  entry: Omit<CachedWorkspaceImage, 'encodedBytes' | 'expiresAt' | 'loadingMedia'>,
  residentBytesOverride?: number,
): boolean {
  const encodedBytes =
    residentBytesOverride !== undefined ? residentBytesOverride : entry.src.length
  const maxCacheableBytes = Math.max(0, MAX_CACHE_BYTES - activeLightboxBytes)
  if (encodedBytes > maxCacheableBytes) {
    releaseCachedImageLease(entry)
    return false
  }
  const existing = imageCache.get(key)
  if (existing) {
    imageCacheBytes -= existing.encodedBytes
    imageCache.delete(key)
    releaseCachedImageLease(existing)
  }
  enforceImageCacheBudget(encodedBytes)
  if (imageCacheBytes + encodedBytes > maxCacheableBytes) {
    releaseCachedImageLease(entry)
    return false
  }
  if (entry.mediaLeaseId) {
    ensureLeaseRevocationSubscribed()
  }
  const isStreamedMedia =
    entry.connectionBound === true ||
    entry.src.startsWith('pact-media://') ||
    entry.src.startsWith('blob:')
  imageCache.set(key, {
    ...entry,
    encodedBytes,
    loadingMedia: isStreamedMedia,
    expiresAt: Date.now() + (isStreamedMedia ? REMOTE_MEDIA_LOADING_TTL_MS : IMAGE_CACHE_TTL_MS),
  })
  imageCacheBytes += encodedBytes
  return true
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

export type WorkspaceImageReadSubscription =
  | { status: 'subscribed'; promise: Promise<WorkspaceImageReadOutcome>; release: () => void }
  | { status: 'deferred' }
  | { status: 'saturated' }

export function registerDeferredWorkspaceImageWaiter(onWake: () => void): () => void {
  deferredWaiters.add(onWake)
  return () => {
    deferredWaiters.delete(onWake)
  }
}

export function subscribeSharedProjectImageRead(
  cacheKey: string,
  sessionId: string,
  path: string,
  isSvg: boolean,
  rootScope?: ProjectPreviewRootScope,
): WorkspaceImageReadSubscription {
  return subscribeWorkspaceImageRead(cacheKey, sessionId, path, isSvg, rootScope)
}

function subscribeWorkspaceImageRead(
  cacheKey: string,
  sessionId: string,
  path: string,
  isSvg: boolean,
  rootScope?: ProjectPreviewRootScope,
): WorkspaceImageReadSubscription {
  if (!isSvg && remoteMediaDisconnected) {
    return {
      status: 'subscribed',
      promise: Promise.resolve({ ok: false, disconnected: true }),
      release: () => undefined,
    }
  }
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
    const remoteGen = remoteMediaGeneration
    const resetEpoch = schedulerResetEpoch
    const version = nextReadVersion++
    const created: InFlightImageRead = {
      isSvg,
      state: 'queued',
      refs: 1,
      version,
      invalidated: false,
      disconnectedCancel: false,
      generation,
      remoteGeneration: remoteGen,
      promise: Promise.resolve({ ok: false }),
    }

    let ownsActiveSlot = false
    let slotPromise: Promise<boolean> | undefined
    if (activeClientReads < MAX_CLIENT_CONCURRENT_READS) {
      activeClientReads += 1
      ownsActiveSlot = true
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
          ownsActiveSlot = true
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

    created.promise = (async (): Promise<WorkspaceImageReadOutcome> => {
      if (slotPromise) {
        const acquired = await slotPromise
        if (!acquired) {
          return created.disconnectedCancel ? { ok: false, disconnected: true } : { ok: false }
        }
      }
      let ownsSharedSlot = false
      try {
        if (
          created.invalidated ||
          created.generation !== cacheGeneration ||
          (!isSvg &&
            (created.remoteGeneration !== remoteMediaGeneration || remoteMediaDisconnected))
        ) {
          return created.disconnectedCancel || (!isSvg && remoteMediaDisconnected)
            ? { ok: false, disconnected: true }
            : { ok: false }
        }
        const sharedSlot = acquireSharedPreviewReadSlot({ priority: 'foreground' })
        if (sharedSlot.wait) {
          let waitTimer: number | undefined
          const cancelShared = (): void => {
            if (waitTimer !== undefined) {
              window.clearTimeout(waitTimer)
              waitTimer = undefined
            }
            created.state = 'settled'
            created.cancelSharedSlotWait = undefined
            if (inFlightReads.get(cacheKey) === created) inFlightReads.delete(cacheKey)
            sharedSlot.cancelQueued()
          }
          created.cancelSharedSlotWait = cancelShared
          waitTimer = window.setTimeout(cancelShared, IMAGE_QUEUE_WAIT_TIMEOUT_MS)
          const acquiredShared = await sharedSlot.wait
          if (waitTimer !== undefined) {
            window.clearTimeout(waitTimer)
            waitTimer = undefined
          }
          if (created.cancelSharedSlotWait === cancelShared) {
            created.cancelSharedSlotWait = undefined
          }
          if (!acquiredShared) {
            return created.disconnectedCancel ? { ok: false, disconnected: true } : { ok: false }
          }
          ownsSharedSlot = true
          if (
            created.refs === 0 ||
            created.invalidated ||
            created.generation !== cacheGeneration ||
            (!isSvg &&
              (created.remoteGeneration !== remoteMediaGeneration || remoteMediaDisconnected))
          ) {
            return created.disconnectedCancel || (!isSvg && remoteMediaDisconnected)
              ? { ok: false, disconnected: true }
              : { ok: false }
          }
        } else {
          ownsSharedSlot = true
          if (created.refs === 0) return { ok: false }
        }
        if (isSvg) {
          const fileResult = await window.pact?.readProjectFile?.({
            sessionId,
            path,
            ...(rootScope ? { rootScope } : {}),
          })
          if (!fileResult?.ok) {
            return { ok: false, errorMessage: fileResult?.error.message }
          }
          const contentBytes = utf8ByteLength(fileResult.value.content)
          if (!isRichPayloadWithinBudget(fileResult.value.content, contentBytes)) {
            return {
              ok: false,
              errorKey: 'file.image.svg_too_large',
              errorMessage: 'SVG exceeds the 1 MiB preview limit.',
            }
          }
          const sanitized = sanitizeSvgDocument(fileResult.value.content, {
            theme: readCurrentDocumentTheme(),
          })
          if (!sanitized) {
            return {
              ok: false,
              errorKey: 'file.image.svg_unsafe',
              errorMessage: 'This SVG file cannot be rendered safely.',
            }
          }
          const resolvedPath = fileResult.value.absolutePath || fileResult.value.relativePath
          const payload = {
            src: sanitized.dataUrl,
            path: resolvedPath,
            mimeType: 'image/svg+xml',
            byteLength: contentBytes,
            version: created.version,
          }
          if (
            !created.invalidated &&
            created.generation === cacheGeneration &&
            inFlightReads.get(cacheKey) === created
          ) {
            const admitted = writeCachedImage(cacheKey, payload)
            if (!admitted) {
              return {
                ok: false,
                errorKey: 'file.image.preview_memory_budget',
                errorMessage: 'Preview memory budget reached.',
              }
            }
          }
          return { ok: true, ...payload }
        }

        const result = await window.pact?.readProjectImage?.({
          sessionId,
          path,
          literalPath: true,
          ...(rootScope ? { rootScope } : {}),
        })
        const returnedLeaseId = result?.ok ? result.value.mediaLease?.resourceId : undefined
        if (
          created.invalidated ||
          created.generation !== cacheGeneration ||
          created.remoteGeneration !== remoteMediaGeneration
        ) {
          releaseCachedImageLease({ mediaLeaseId: returnedLeaseId })
          return created.disconnectedCancel || created.remoteGeneration !== remoteMediaGeneration
            ? { ok: false, disconnected: true }
            : { ok: false }
        }
        if (!result?.ok) {
          if (remoteMediaDisconnected && result?.error.code === 'RUNTIME_UNAVAILABLE') {
            return { ok: false, disconnected: true }
          }
          return { ok: false, errorMessage: result?.error.message }
        }
        const image = result.value
        const src = image.mediaUrl ?? image.dataUrl
        if (!src) {
          releaseCachedImageLease({ mediaLeaseId: returnedLeaseId })
          return { ok: false }
        }
        const leaseId = returnedLeaseId
        const connectionBound = isConnectionBoundProjectImage(image)
        if (remoteMediaDisconnected && connectionBound) {
          releaseCachedImageLease({ mediaLeaseId: leaseId })
          return { ok: false, disconnected: true }
        }
        const resolvedPath = image.absolutePath ?? image.relativePath
        const residentBytes = getProjectImageResidentBytes(image)
        const payload = {
          src,
          path: resolvedPath,
          width: image.width,
          height: image.height,
          mimeType: image.mimeType,
          byteLength: image.byteLength,
          ...(leaseId ? { mediaLeaseId: leaseId } : {}),
          connectionBound,
          version: created.version,
        }
        if (
          !created.invalidated &&
          created.generation === cacheGeneration &&
          created.remoteGeneration === remoteMediaGeneration &&
          inFlightReads.get(cacheKey) === created
        ) {
          const admitted = writeCachedImage(cacheKey, payload, residentBytes)
          if (!admitted) {
            return {
              ok: false,
              errorKey: 'file.image.preview_memory_budget',
              errorMessage: 'Preview memory budget reached.',
            }
          }
        } else {
          releaseCachedImageLease({ mediaLeaseId: leaseId })
          return { ok: false }
        }
        return { ok: true, ...payload }
      } catch {
        return { ok: false }
      } finally {
        created.cancelSharedSlotWait = undefined
        created.state = 'settled'
        if (inFlightReads.get(cacheKey) === created) {
          inFlightReads.delete(cacheKey)
        }
        if (ownsSharedSlot && resetEpoch === schedulerResetEpoch) {
          ownsSharedSlot = false
          releaseSharedPreviewReadSlot()
        }
        if (ownsActiveSlot && resetEpoch === schedulerResetEpoch) {
          ownsActiveSlot = false
          releaseClientSlot()
        }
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
      if (bound.refs === 0) {
        if (bound.state === 'queued') bound.cancelQueued?.()
        bound.cancelSharedSlotWait?.()
      }
    },
  }
}

function basenameOf(path: string): string {
  const parts = path.split(/[\\/]/u).filter(Boolean)
  return parts.at(-1) ?? path
}

function mimeShortLabel(mimeType: string | undefined): string | undefined {
  switch (mimeType) {
    case 'image/png':
      return 'PNG'
    case 'image/jpeg':
      return 'JPEG'
    case 'image/webp':
      return 'WEBP'
    case 'image/gif':
      return 'GIF'
    case 'image/avif':
      return 'AVIF'
    case 'image/bmp':
      return 'BMP'
    case 'image/x-icon':
      return 'ICO'
    case 'image/svg+xml':
      return 'SVG'
    default:
      return undefined
  }
}

export function WorkspaceImageEmbed({
  src,
  alt,
}: {
  src?: string | undefined
  alt?: string | undefined
}): React.JSX.Element {
  const { t, tKey } = useI18n()
  const { sessionId, cacheScope, cacheVersion, rootScope, onOpenLocalImage, onOpenProjectFile } =
    useRichPreviewContext()
  const rawSrc = (src ?? '').trim()
  const isWeb = /^https?:/iu.test(rawSrc)
  const isLocal = isLocalImagePath(rawSrc)
  const isSvg = isLocal && isLocalSvgImagePath(rawSrc)
  const cleanPath = isLocal ? (normalizeLocalMediaPath(rawSrc) ?? '') : ''
  const [retryCount, setRetryCount] = useState(0)
  const [remoteReconnectGen, setRemoteReconnectGen] = useState(0)
  const [visible, setVisible] = useState(() => typeof IntersectionObserver !== 'function')
  const [visibilityCycle, setVisibilityCycle] = useState(0)
  const containerRef = useRef<HTMLSpanElement>(null)
  const rootScopeKey = rootScope
    ? rootScope.kind === 'main'
      ? 'main'
      : `wt:${rootScope.worktreeId}`
    : 'current'
  const cacheKey =
    sessionId && isLocal && cleanPath
      ? `${sessionId}:${cacheScope ?? 'root'}:${rootScopeKey}:${cacheVersion ?? 0}:${cleanPath}`
      : undefined
  const requestKey = cacheKey ? `${cacheKey}#${retryCount}@${remoteReconnectGen}` : undefined
  // Read payload directly from the bounded cache (sole owner of large SVG / dataUrl strings).
  const cached = visible && cacheKey ? readCachedWorkspaceImage(cacheKey) : undefined
  const hasCached = Boolean(cached)
  const canReadBridge =
    typeof window !== 'undefined' &&
    (isSvg
      ? typeof window.pact?.readProjectFile === 'function'
      : typeof window.pact?.readProjectImage === 'function')

  // Component state holds ONLY lightweight metadata & lifecycle status — NEVER `src` payload strings.
  const [embedState, setEmbedState] = useState<
    | {
        key: string
        status: 'error'
        errorMessage?: string | undefined
        errorKey?: string | undefined
      }
    | {
        key: string
        status: 'evicted'
        cycle: number
        width?: number | undefined
        height?: number | undefined
      }
    | {
        key: string
        status: 'reconnecting'
        width?: number | undefined
        height?: number | undefined
      }
    | {
        key: string
        status: 'ready'
        cycle: number
        path: string
        width?: number | undefined
        height?: number | undefined
        mimeType?: string | undefined
        byteLength?: number | undefined
        version: number
      }
    | undefined
  >()

  const shouldObserve = isLocal && Boolean(sessionId) && canReadBridge

  useEffect(() => {
    if (!shouldObserve || typeof IntersectionObserver !== 'function') return undefined
    const element = containerRef.current
    if (!element) return undefined
    return observeSharedVisibility(element, (isIntersecting) => {
      setVisible((prev) => {
        if (!prev && isIntersecting) {
          setVisibilityCycle((cycle) => cycle + 1)
        }
        return isIntersecting
      })
    })
  }, [shouldObserve])

  // Subscribe to capacity eviction, TTL expiry, and remote disconnect notifications so visible
  // embeds drop stale `img.src` refs immediately while preserving distinct recovery semantics.
  useEffect(() => {
    if (!cacheKey || !requestKey) return undefined
    return subscribeCacheKeyEviction(cacheKey, (reason) => {
      if (reason === 'expired') {
        setEmbedState((prev) => {
          if (!prev || prev.key !== requestKey || prev.status !== 'ready') return prev
          // Clear ready status so the visible effect performs one fresh reload & unmounts stale DOM src.
          return undefined
        })
        return
      }
      if (reason === 'remote-disconnected') {
        setEmbedState((prev) => {
          if (prev?.key === requestKey && (prev.status === 'error' || prev.status === 'evicted')) {
            return prev
          }
          const width =
            prev &&
            (prev.status === 'ready' || prev.status === 'evicted' || prev.status === 'reconnecting')
              ? prev.width
              : undefined
          const height =
            prev &&
            (prev.status === 'ready' || prev.status === 'evicted' || prev.status === 'reconnecting')
              ? prev.height
              : undefined
          return { key: requestKey, status: 'reconnecting', width, height }
        })
        return
      }
      setEmbedState((prev) => {
        if (prev?.key === requestKey && prev.status === 'error') return prev
        const width =
          prev &&
          (prev.status === 'ready' || prev.status === 'evicted' || prev.status === 'reconnecting')
            ? prev.width
            : undefined
        const height =
          prev &&
          (prev.status === 'ready' || prev.status === 'evicted' || prev.status === 'reconnecting')
            ? prev.height
            : undefined
        return {
          key: requestKey,
          status: 'evicted',
          cycle: visibilityCycle,
          width,
          height,
        }
      })
    })
  }, [cacheKey, requestKey, visibilityCycle])

  const embedStatusRef = useRef<'error' | 'evicted' | 'reconnecting' | 'ready' | undefined>(
    undefined,
  )
  useLayoutEffect(() => {
    embedStatusRef.current = embedState?.status
  }, [embedState?.status])

  // Recover visible or pending remote streamed embeds once the same remote host reconnects,
  // leaving cached inline dataUrl images, ordinary capacity evictions, and real errors untouched.
  useEffect(() => {
    if (!isLocal || isSvg || !cacheKey) return undefined
    return subscribeRemoteMediaLifecycle((phase) => {
      if (phase !== 'reconnected') return
      if (readCachedWorkspaceImage(cacheKey)) return
      if (embedStatusRef.current === 'error' || embedStatusRef.current === 'evicted') return
      setEmbedState((prev) => {
        if (prev?.status === 'error' || prev?.status === 'evicted') return prev
        return undefined
      })
      setRemoteReconnectGen((n) => n + 1)
    })
  }, [cacheKey, isLocal, isSvg])

  const isErrorForRequest =
    embedState !== undefined && embedState.key === requestKey && embedState.status === 'error'
  const isCapacityEvictedForCycle =
    embedState !== undefined &&
    embedState.key === requestKey &&
    embedState.status === 'evicted' &&
    embedState.cycle === visibilityCycle
  const isReconnectingForRequest =
    embedState !== undefined &&
    embedState.key === requestKey &&
    embedState.status === 'reconnecting'

  useEffect(() => {
    if (
      !isLocal ||
      !sessionId ||
      !cacheKey ||
      !requestKey ||
      !cleanPath ||
      hasCached ||
      !canReadBridge ||
      !visible ||
      isErrorForRequest ||
      isCapacityEvictedForCycle ||
      isReconnectingForRequest
    ) {
      return undefined
    }

    let active = true
    let releaseSub: (() => void) | undefined
    let onDeferredWake: (() => void) | undefined

    const startRead = (): void => {
      if (!active) return
      const sub = subscribeWorkspaceImageRead(cacheKey, sessionId, cleanPath, isSvg, rootScope)
      if (sub.status === 'saturated') {
        setEmbedState({ key: requestKey, status: 'error' })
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
          if (outcome.disconnected) {
            setEmbedState((prev) => {
              const width =
                prev &&
                (prev.status === 'ready' ||
                  prev.status === 'evicted' ||
                  prev.status === 'reconnecting')
                  ? prev.width
                  : undefined
              const height =
                prev &&
                (prev.status === 'ready' ||
                  prev.status === 'evicted' ||
                  prev.status === 'reconnecting')
                  ? prev.height
                  : undefined
              return { key: requestKey, status: 'reconnecting', width, height }
            })
            return
          }
          setEmbedState({
            key: requestKey,
            status: 'error',
            errorMessage: outcome.errorMessage,
            errorKey: outcome.errorKey,
          })
          return
        }
        setEmbedState({
          key: requestKey,
          status: 'ready',
          cycle: visibilityCycle,
          path: outcome.path,
          width: outcome.width,
          height: outcome.height,
          mimeType: outcome.mimeType,
          byteLength: outcome.byteLength,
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
    canReadBridge,
    cleanPath,
    hasCached,
    isCapacityEvictedForCycle,
    isErrorForRequest,
    isLocal,
    isReconnectingForRequest,
    isSvg,
    requestKey,
    rootScope,
    sessionId,
    visibilityCycle,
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

  if (!isLocal || !sessionId || !canReadBridge || isErrorForRequest) {
    const canRetry = isLocal && Boolean(sessionId) && canReadBridge && isErrorForRequest
    const errorDetail =
      embedState !== undefined && embedState.key === requestKey && embedState.status === 'error'
        ? embedState.errorKey
          ? (tKey(embedState.errorKey) ?? embedState.errorMessage)
          : embedState.errorMessage
        : undefined
    const label = alt?.trim() || basenameOf(rawSrc) || t('message.preview.image_unavailable')
    return (
      <span
        ref={containerRef}
        className="my-1.5 inline-flex max-w-full flex-wrap items-center gap-1.5 rounded-control border border-border bg-surface-muted px-2.5 py-1.5 text-caption text-secondary"
      >
        <ImageOff
          aria-hidden="true"
          className="size-3.5 shrink-0 text-tertiary"
          strokeWidth={1.75}
        />
        <span className="truncate font-medium text-primary">{label}</span>
        {errorDetail ? <span className="truncate text-tertiary">· {errorDetail}</span> : null}
        {canRetry ? (
          <button
            type="button"
            className="ml-0.5 inline-flex cursor-pointer items-center gap-1 rounded px-1 py-0.5 font-medium text-primary hover:bg-surface-raised"
            onClick={() => {
              setVisible(true)
              setVisibilityCycle((cycle) => cycle + 1)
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

  // Off-screen, capacity-evicted, or not yet hydrated in cache: preserve dimensions if known and drop <img> / src ref.
  if (!visible || !cached) {
    const knownDims =
      embedState &&
      (embedState.status === 'ready' ||
        embedState.status === 'evicted' ||
        embedState.status === 'reconnecting') &&
      embedState.width &&
      embedState.height
        ? {
            width: `${Math.min(embedState.width, 512)}px`,
            height: `${Math.min(embedState.height, 256)}px`,
          }
        : undefined
    return (
      <span
        ref={containerRef}
        data-pact-image-placeholder={
          !visible ? 'offscreen' : isCapacityEvictedForCycle ? 'evicted' : 'loading'
        }
        style={knownDims}
        className="my-1.5 inline-flex items-center justify-center gap-1.5 rounded-control border border-border bg-surface-muted px-2.5 py-1.5 text-caption text-tertiary"
      >
        {visible ? (
          isCapacityEvictedForCycle ? (
            <button
              type="button"
              className="inline-flex cursor-pointer items-center gap-1 rounded px-1 py-0.5 font-medium text-primary hover:bg-surface-raised"
              onClick={() => {
                setVisibilityCycle((cycle) => cycle + 1)
                setRetryCount((n) => n + 1)
              }}
            >
              <RotateCcw aria-hidden="true" className="size-3" strokeWidth={1.75} />
              <span>{t('common.retry')}</span>
            </button>
          ) : (
            t('message.preview.image_loading')
          )
        ) : null}
      </span>
    )
  }

  const name = alt?.trim() || basenameOf(cached.path)
  const resolvedVersion = cached.version
  const openLightbox = (): void => {
    // Always read live cache on click; if TTL expired without a prior re-render, trigger reload.
    const liveCached = cacheKey ? readCachedWorkspaceImage(cacheKey) : undefined
    if (!liveCached) {
      setEmbedState(undefined)
      setRetryCount((n) => n + 1)
      return
    }
    onOpenLocalImage?.({
      id: `${cacheKey ?? liveCached.path}@${liveCached.version}`,
      name,
      path: liveCached.path,
      src: liveCached.src,
      width: liveCached.width,
      height: liveCached.height,
      mimeType: liveCached.mimeType,
      byteLength: liveCached.byteLength,
      ...(liveCached.mediaLeaseId ? { mediaLeaseId: liveCached.mediaLeaseId } : {}),
      residentBytes: liveCached.encodedBytes,
    })
  }
  const handleDecodeError = (): void => {
    if (cacheKey) invalidateCachedImageVersion(cacheKey, resolvedVersion)
    if (requestKey) setEmbedState({ key: requestKey, status: 'error' })
  }

  return (
    <span ref={containerRef} className="group relative my-2 inline-block max-w-full align-top">
      <button
        type="button"
        className="block max-w-full cursor-pointer overflow-hidden rounded-card border border-border bg-surface-muted transition-colors hover:border-focus focus-visible:outline-2 focus-visible:outline-focus"
        aria-label={t('message.preview.image_open_aria', { name })}
        title={cached.path}
        onClick={openLightbox}
      >
        <img
          src={cached.src}
          alt={name}
          width={cached.width}
          height={cached.height}
          className="block max-h-64 max-w-full object-contain"
          loading="lazy"
          onLoad={() => {
            if (cacheKey) markCachedMediaSettled(cacheKey, resolvedVersion)
          }}
          onError={handleDecodeError}
        />
      </button>
      <span className="pointer-events-none absolute top-2 right-2 flex items-center gap-1 opacity-0 transition-opacity duration-150 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100">
        <button
          type="button"
          className="pact-pressable grid size-7 cursor-pointer place-items-center rounded-lg border border-border-strong bg-surface-raised/95 text-primary shadow-xs hover:bg-surface"
          aria-label={t('message.preview.image_open_aria', { name })}
          title={t('message.preview.image_fullscreen_title')}
          onClick={(event) => {
            event.stopPropagation()
            openLightbox()
          }}
        >
          <Maximize2 aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
        </button>
        {onOpenProjectFile ? (
          <button
            type="button"
            className="pact-pressable grid size-7 cursor-pointer place-items-center rounded-lg border border-border-strong bg-surface-raised/95 text-primary shadow-xs hover:bg-surface"
            aria-label={t('message.preview.image_open_panel_aria', { name })}
            title={t('message.preview.image_open_panel_title')}
            onClick={(event) => {
              event.stopPropagation()
              onOpenProjectFile(cleanPath)
            }}
          >
            <PanelRight aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
          </button>
        ) : null}
      </span>
    </span>
  )
}

function parseVersionedImageId(id: string): { cacheKey: string; version: number } | undefined {
  const idx = id.lastIndexOf('@')
  if (idx <= 0) return undefined
  const version = Number(id.slice(idx + 1))
  if (!Number.isInteger(version) || version <= 0) return undefined
  return { cacheKey: id.slice(0, idx), version }
}

export function LocalImageLightbox({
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
  const [zoomState, setZoomState] = useState<{ id: string; pct: number }>({
    id: image?.id ?? '',
    pct: 100,
  })
  const zoomPct = zoomState.id === (image?.id ?? '') ? zoomState.pct : 100

  useEffect(() => {
    const activeLease = image && !suspended ? image.mediaLeaseId : undefined
    const unpin = pinMediaLease(activeLease)
    const parsed = image ? parseVersionedImageId(image.id) : undefined
    const alreadyInCache = Boolean(parsed && imageCache.has(parsed.cacheKey))
    const payloadBytes =
      image && !suspended ? (alreadyInCache ? 0 : (image.residentBytes ?? image.src.length)) : 0
    setActiveLightboxPayloadBytes(payloadBytes)
    return () => {
      setActiveLightboxPayloadBytes(0)
      unpin()
    }
  }, [image, suspended])

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return undefined
    const closeDialog = (): void => {
      if (!dialog.open) return
      if (typeof dialog.close === 'function') dialog.close()
      else dialog.removeAttribute('open')
    }
    if (!image || suspended) {
      closeDialog()
      return undefined
    }
    if (!dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal()
      else dialog.setAttribute('open', '')
    }
    return closeDialog
  }, [image, suspended])

  if (!image) return null

  const metaParts: string[] = []
  if (image.width && image.height) metaParts.push(`${image.width} × ${image.height}`)
  const format = mimeShortLabel(image.mimeType)
  if (format) metaParts.push(format)
  if (image.byteLength) metaParts.push(formatLocalImageBytes(image.byteLength))
  const metaText = metaParts.length > 0 ? metaParts.join(' · ') : image.path

  const adjustZoom = (delta: number): void => {
    setZoomState({
      id: image.id,
      pct: Math.max(50, Math.min(300, zoomPct + delta)),
    })
  }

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
      <div className="relative z-10 flex max-h-[90dvh] max-w-[92dvw] flex-col overflow-hidden rounded-panel border border-border-strong bg-surface shadow-dialog">
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-4 py-2.5">
          <div className="min-w-0">
            <div className="truncate text-body font-medium text-primary">{image.name}</div>
            <div className="truncate font-mono text-caption text-tertiary" title={image.path}>
              {metaText}
            </div>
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
        <ScrollArea
          inset="sheet"
          className="min-h-0 flex-1 bg-canvas/60 p-6"
          viewportClassName="relative"
        >
          {failedId === image.id ? (
            <div className="flex items-center justify-center gap-2 p-8 text-body text-secondary">
              <ImageOff aria-hidden="true" className="size-4 text-tertiary" strokeWidth={1.75} />
              <span>{t('message.preview.image_unavailable')}</span>
            </div>
          ) : (
            <img
              src={image.src}
              alt={image.name}
              style={{ transform: `scale(${zoomPct / 100})`, transformOrigin: 'center center' }}
              className="mx-auto block max-h-[74dvh] max-w-full rounded-control object-contain transition-transform duration-150"
              onError={() => {
                const parsed = parseVersionedImageId(image.id)
                if (parsed) invalidateCachedImageVersion(parsed.cacheKey, parsed.version)
                setFailedId(image.id)
                onDecodeError?.(image.id)
              }}
            />
          )}
          {failedId !== image.id ? (
            <div className="sticky bottom-1 mx-auto mt-3 flex w-fit items-center gap-0.5 rounded-full border border-border-strong bg-surface-raised/95 px-1.5 py-1 text-caption shadow-popover">
              <button
                type="button"
                aria-label={t('file.image.zoom_out_aria')}
                className="pact-pressable grid size-6 cursor-pointer place-items-center rounded-full text-secondary hover:bg-surface-muted hover:text-primary"
                onClick={() => adjustZoom(-25)}
              >
                −
              </button>
              <button
                type="button"
                title={t('file.image.zoom_toggle_title')}
                className="pact-pressable h-6 cursor-pointer rounded-full px-2 font-mono tabular-nums text-primary hover:bg-surface-muted"
                onClick={() => setZoomState({ id: image.id, pct: 100 })}
              >
                {zoomPct}%
              </button>
              <button
                type="button"
                aria-label={t('file.image.zoom_in_aria')}
                className="pact-pressable grid size-6 cursor-pointer place-items-center rounded-full text-secondary hover:bg-surface-muted hover:text-primary"
                onClick={() => adjustZoom(25)}
              >
                +
              </button>
            </div>
          ) : null}
        </ScrollArea>
      </div>
    </dialog>
  )
}

export function RichPreviewProvider({
  session,
  cacheVersion,
  onExpandPreview,
  onOpenProjectFile,
  suspended,
  children,
}: {
  session: {
    readonly id: string
    readonly worktree?:
      | { readonly id?: string | undefined; readonly canonicalPath?: string | undefined }
      | undefined
  }
  cacheVersion?: number | undefined
  onExpandPreview?: ((payload: RichPreviewPayload) => void) | undefined
  onOpenProjectFile?: ((path: string) => void) | undefined
  suspended?: boolean | undefined
  children: ReactNode
}): React.JSX.Element {
  const [localImageState, setLocalImageState] = useState<
    { sessionId: string; image: LocalWorkspaceImageItem } | undefined
  >()
  const localImage = localImageState?.sessionId === session.id ? localImageState.image : undefined
  const cacheScope = session.worktree?.id ?? session.worktree?.canonicalPath ?? 'root'
  const value = useMemo(
    () => ({
      sessionId: session.id,
      cacheScope,
      cacheVersion,
      onExpandPreview,
      onOpenLocalImage: (nextImage: LocalWorkspaceImageItem) =>
        setLocalImageState({ sessionId: session.id, image: nextImage }),
      onOpenProjectFile,
    }),
    [session.id, cacheScope, cacheVersion, onExpandPreview, onOpenProjectFile],
  )
  return (
    <RichPreviewContext.Provider value={value}>
      {children}
      <LocalImageLightbox
        image={localImage}
        suspended={suspended}
        onClose={() => setLocalImageState(undefined)}
      />
    </RichPreviewContext.Provider>
  )
}
