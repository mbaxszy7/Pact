import type {
  ProjectFile,
  RpcResult,
  WorkspaceChangeFilePreview,
  WorkspaceFileChange,
} from '@pact/contracts'

import type { CodeReviewScope } from './useCodeReviewWorkbench'

import { readProjectFileShared } from './project-file-read-scheduler'

const inFlightDiffSideReads = new Map<
  string,
  Promise<RpcResult<WorkspaceChangeFilePreview> | undefined>
>()

export function readDiffSideCoalesced(
  key: string,
  loader: () => Promise<RpcResult<WorkspaceChangeFilePreview> | undefined> | undefined,
): Promise<RpcResult<WorkspaceChangeFilePreview> | undefined> {
  const existing = inFlightDiffSideReads.get(key)
  if (existing) return existing
  const promise = Promise.resolve(loader()).finally(() => {
    if (inFlightDiffSideReads.get(key) === promise) inFlightDiffSideReads.delete(key)
  })
  inFlightDiffSideReads.set(key, promise)
  return promise
}

const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

export function makeEmptySidePreview(
  sessionId: string,
  path: string,
  side: 'before' | 'after',
): WorkspaceChangeFilePreview {
  return {
    status: 'available',
    changeSetId: sessionId,
    side,
    file: {
      sessionId,
      relativePath: path,
      anchorPath: path,
      content: '',
      contentHash: EMPTY_SHA256,
      lineCount: 0,
      updatedAt: new Date().toISOString(),
    },
    patchCount: 0,
  }
}

export function readProjectFileSerialized(
  hostKey: string,
  sessionId: string,
  path: string,
  isCancelled: () => boolean,
  onRegisterRelease: (release: () => void) => void,
): Promise<RpcResult<ProjectFile> | undefined> {
  return readProjectFileShared({
    hostKey,
    sessionId,
    path,
    priority: 'foreground',
    isCancelled,
    onRegisterRelease,
  })
}

export const MAX_PREVIEW_CACHE_ENTRIES = 16
export const MAX_PREVIEW_CACHE_BYTES = 8 * 1024 * 1024
export const MAX_SINGLE_PREVIEW_CACHE_BYTES = 2 * 1024 * 1024

export interface CachedFilePreviewRecord {
  readonly mode: 'diff' | 'file'
  readonly path: string
  readonly changeKind: WorkspaceFileChange['kind'] | ''
  readonly beforePreview?: WorkspaceChangeFilePreview | undefined
  readonly afterPreview?: WorkspaceChangeFilePreview | undefined
  readonly fullFile?: ProjectFile | undefined
  readonly byteLength: number
}

export interface BoundedPreviewCache {
  readonly scopeKey: string
  readonly entries: ReadonlyMap<string, CachedFilePreviewRecord>
  readonly totalBytes: number
}

export const EMPTY_PREVIEW_CACHE: BoundedPreviewCache = {
  scopeKey: '',
  entries: new Map(),
  totalBytes: 0,
}

export function buildPreviewCacheEntryKey(
  mode: 'diff' | 'file',
  path: string,
  changeKind: WorkspaceFileChange['kind'] | '',
): string {
  return `${mode}\0${path}\0${mode === 'diff' ? changeKind : ''}`
}

export function measurePreviewRecordBytes(input: {
  readonly beforePreview?: WorkspaceChangeFilePreview | undefined
  readonly afterPreview?: WorkspaceChangeFilePreview | undefined
  readonly fullFile?: ProjectFile | undefined
}): number {
  const beforeLen =
    input.beforePreview?.status === 'available' ? input.beforePreview.file.content.length : 0
  const afterLen =
    input.afterPreview?.status === 'available' ? input.afterPreview.file.content.length : 0
  const fullLen = input.fullFile ? input.fullFile.content.length : 0
  return (beforeLen + afterLen + fullLen) * 2
}

function previewRecordHashesMatch(
  left: CachedFilePreviewRecord,
  right: CachedFilePreviewRecord,
): boolean {
  const leftBefore =
    left.beforePreview?.status === 'available' ? left.beforePreview.file.contentHash : ''
  const rightBefore =
    right.beforePreview?.status === 'available' ? right.beforePreview.file.contentHash : ''
  const leftAfter =
    left.afterPreview?.status === 'available' ? left.afterPreview.file.contentHash : ''
  const rightAfter =
    right.afterPreview?.status === 'available' ? right.afterPreview.file.contentHash : ''
  const leftFull = left.fullFile?.contentHash ?? ''
  const rightFull = right.fullFile?.contentHash ?? ''
  return leftBefore === rightBefore && leftAfter === rightAfter && leftFull === rightFull
}

export function lookupPreviewCache(
  cache: BoundedPreviewCache,
  scopeKey: string,
  mode: 'diff' | 'file',
  path: string,
  changeKind: WorkspaceFileChange['kind'] | '',
): CachedFilePreviewRecord | undefined {
  if (!path || cache.scopeKey !== scopeKey || cache.entries.size === 0) return undefined
  const direct = cache.entries.get(buildPreviewCacheEntryKey(mode, path, changeKind))
  if (direct) return direct
  if (mode === 'file') {
    for (const candidate of cache.entries.values()) {
      if (
        candidate.mode === 'diff' &&
        candidate.path === path &&
        candidate.changeKind !== 'deleted' &&
        candidate.afterPreview?.status === 'available' &&
        !candidate.afterPreview.file.binaryFallback
      ) {
        return {
          mode: 'file',
          path,
          changeKind: '',
          fullFile: candidate.afterPreview.file,
          byteLength: candidate.afterPreview.file.content.length * 2,
        }
      }
    }
  }
  return undefined
}

export function upsertPreviewCache(
  cache: BoundedPreviewCache,
  scopeKey: string,
  record: CachedFilePreviewRecord,
): BoundedPreviewCache {
  if (record.fullFile?.binaryFallback) return cache
  if (
    record.mode === 'diff' &&
    (record.beforePreview?.status !== 'available' ||
      record.afterPreview?.status !== 'available' ||
      record.beforePreview.file.binaryFallback ||
      record.afterPreview.file.binaryFallback)
  ) {
    return cache
  }
  if (record.mode === 'file' && !record.fullFile) return cache
  if (record.byteLength > MAX_SINGLE_PREVIEW_CACHE_BYTES) return cache

  const entryKey = buildPreviewCacheEntryKey(record.mode, record.path, record.changeKind)
  if (cache.scopeKey === scopeKey) {
    const existing = cache.entries.get(entryKey)
    if (existing && previewRecordHashesMatch(existing, record)) {
      return cache
    }
  }

  const nextEntries =
    cache.scopeKey === scopeKey
      ? new Map<string, CachedFilePreviewRecord>(cache.entries)
      : new Map<string, CachedFilePreviewRecord>()
  let nextBytes = cache.scopeKey === scopeKey ? cache.totalBytes : 0

  const previous = nextEntries.get(entryKey)
  if (previous) {
    nextEntries.delete(entryKey)
    nextBytes = Math.max(0, nextBytes - previous.byteLength)
  }
  nextEntries.set(entryKey, record)
  nextBytes += record.byteLength

  while (nextEntries.size > MAX_PREVIEW_CACHE_ENTRIES || nextBytes > MAX_PREVIEW_CACHE_BYTES) {
    const oldestKey = nextEntries.keys().next().value
    if (oldestKey === undefined || oldestKey === entryKey) break
    const evicted = nextEntries.get(oldestKey)
    nextEntries.delete(oldestKey)
    if (evicted) nextBytes = Math.max(0, nextBytes - evicted.byteLength)
  }

  return {
    scopeKey,
    entries: nextEntries,
    totalBytes: nextBytes,
  }
}

/**
 * Low-priority background file prefetcher that shares `activeFileRead` without ever cancelling
 * an active foreground read for another file. Foreground `readProjectFileSerialized` callers can
 * coalesce onto an in-flight prefetch of the same file or preempt a prefetch of a different file.
 */
export function prefetchProjectFileIfIdle(
  hostKey: string,
  sessionId: string,
  path: string,
  isCancelled: () => boolean,
  onRegisterRelease: (release: () => void) => void,
): Promise<RpcResult<ProjectFile> | undefined> {
  return readProjectFileShared({
    hostKey,
    sessionId,
    path,
    priority: 'background',
    isCancelled,
    onRegisterRelease,
  })
}

export async function readDiffPreviewSides(input: {
  readonly hostKey: string
  readonly sessionId: string
  readonly scope: CodeReviewScope
  readonly path: string
  readonly changeKind: WorkspaceFileChange['kind']
  readonly refreshNonce: number
  readonly fileRetryNonce: number
}): Promise<
  readonly [
    RpcResult<WorkspaceChangeFilePreview> | undefined,
    RpcResult<WorkspaceChangeFilePreview> | undefined,
  ]
> {
  const { hostKey, sessionId, scope, path, changeKind, refreshNonce, fileRetryNonce } = input
  const readSide = (side: 'before' | 'after') => {
    if (side === 'before' && changeKind === 'added') {
      return Promise.resolve({
        ok: true as const,
        value: makeEmptySidePreview(sessionId, path, 'before'),
      })
    }
    if (side === 'after' && changeKind === 'deleted') {
      return Promise.resolve({
        ok: true as const,
        value: makeEmptySidePreview(sessionId, path, 'after'),
      })
    }
    const sideKey = `${hostKey}:${sessionId}:${scope}:${path}:${side}:${refreshNonce}:${fileRetryNonce}`
    return readDiffSideCoalesced(sideKey, () =>
      scope === 'uncommitted'
        ? window.pact.readWorkingTreeDiffFile?.({ sessionId, path, side })
        : window.pact.readSessionDiffFile?.({
            sessionId,
            path,
            side,
            target: 'working_tree',
          }),
    )
  }
  return Promise.all([readSide('before'), readSide('after')])
}

export async function prefetchCodeTrailStepPreview(input: {
  readonly hostKey: string
  readonly sessionId: string
  readonly scope: CodeReviewScope
  readonly refreshNonce: number
  readonly fileRetryNonce: number
  readonly cacheScopeKey: string
  readonly stepPath: string
  readonly stepViewMode: 'diff' | 'file'
  readonly trailMode: 'changes' | 'explore'
  readonly changedFile: WorkspaceFileChange | undefined
  readonly getCache: () => BoundedPreviewCache
  readonly isCancelled: () => boolean
  readonly onRegisterRelease: (release: () => void) => void
  readonly onResolved: (record: CachedFilePreviewRecord) => void
}): Promise<void> {
  const {
    hostKey,
    sessionId,
    scope,
    refreshNonce,
    fileRetryNonce,
    cacheScopeKey,
    stepPath,
    stepViewMode,
    trailMode,
    changedFile,
    getCache,
    isCancelled,
    onRegisterRelease,
    onResolved,
  } = input
  const candidateMode: 'diff' | 'file' = changedFile ? stepViewMode : 'file'
  const candidateKind = changedFile?.kind ?? ''
  if (lookupPreviewCache(getCache(), cacheScopeKey, candidateMode, stepPath, candidateKind)) {
    return
  }
  if (candidateMode === 'diff' && changedFile) {
    const [beforeRes, afterRes] = await readDiffPreviewSides({
      hostKey,
      sessionId,
      scope,
      path: stepPath,
      changeKind: changedFile.kind,
      refreshNonce,
      fileRetryNonce,
    })
    if (isCancelled()) return
    if (
      beforeRes?.ok &&
      afterRes?.ok &&
      beforeRes.value.status === 'available' &&
      afterRes.value.status === 'available'
    ) {
      onResolved({
        mode: 'diff',
        path: stepPath,
        changeKind: changedFile.kind,
        beforePreview: beforeRes.value,
        afterPreview: afterRes.value,
        byteLength: measurePreviewRecordBytes({
          beforePreview: beforeRes.value,
          afterPreview: afterRes.value,
        }),
      })
    }
    return
  }
  if (stepViewMode === 'diff' && trailMode === 'changes' && !changedFile) {
    return
  }
  const fileRes = await prefetchProjectFileIfIdle(
    hostKey,
    sessionId,
    stepPath,
    isCancelled,
    onRegisterRelease,
  )
  if (isCancelled()) return
  if (fileRes?.ok && !fileRes.value.binaryFallback) {
    onResolved({
      mode: 'file',
      path: stepPath,
      changeKind: '',
      fullFile: fileRes.value,
      byteLength: measurePreviewRecordBytes({ fullFile: fileRes.value }),
    })
  }
}
