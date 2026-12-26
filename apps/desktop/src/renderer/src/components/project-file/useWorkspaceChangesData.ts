import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

import type { I18nRuntime } from '@pact/i18n'

import {
  WORKSPACE_CHANGE_FILES,
  WORKSPACE_CHANGE_PAGE_FILES,
  WORKSPACE_OPERATION_TIMEOUT_MS,
  WORKSPACE_PREVIEW_BYTES,
  type WorkspaceChangeFilePreview,
  type WorkspaceChangeSet,
  type WorkspaceChangesPage,
  type WorkspaceFileChange,
} from '@pact/contracts'

import { unavailableMessage } from './workspace-changes-helpers'

export interface WorkspaceChangesPanelState {
  sessionId: string
  changeSetId: string
  path: string
  revision?: number | undefined
}

export interface PreviewReadState {
  key: string
  loading: boolean
  preview?: WorkspaceChangeFilePreview
  patches?: string[]
  error?: { message: string; retryable: boolean }
}

export type CachedPreviewEntry = Omit<PreviewReadState, 'loading'>

// Each side owns one bounded result and deadline. Retrying it cannot discard the other sides.
export function useSavedPreview(
  { sessionId, changeSetId, path, revision }: WorkspaceChangesPanelState,
  side: WorkspaceChangeFilePreview['side'],
  previewCache: ReadonlyMap<string, CachedPreviewEntry>,
  onCacheEntry: (key: string, entry: CachedPreviewEntry) => void,
  onEvictEntry: (key: string) => void,
  enabled = true,
  patchCount = 1,
): PreviewReadState & { retry: () => void } {
  const [attempt, setAttempt] = useState(0)
  const key = JSON.stringify([
    sessionId,
    changeSetId,
    path,
    revision ?? 0,
    side,
    patchCount,
    attempt,
  ])
  const cachedForKey = enabled ? previewCache.get(key) : undefined
  const [read, setRead] = useState<Omit<PreviewReadState, 'loading'>>({ key })

  useEffect(() => {
    if (!enabled || cachedForKey) return undefined
    let cancelled = false
    const fail = (message: string, retryable: boolean): void => {
      if (!cancelled) setRead({ key, error: { message, retryable } })
    }
    const timeout = window.setTimeout(() => {
      fail('Loading this preview took too long. Try again.', true)
      cancelled = true
    }, WORKSPACE_OPERATION_TIMEOUT_MS)
    const load = async (): Promise<void> => {
      let first: WorkspaceChangeFilePreview | undefined
      const patches: string[] = []
      let bytes = 0
      for (let index = 0; index < (side === 'patch' ? patchCount : 1); index += 1) {
        if (cancelled) return
        const patchIndex = side === 'patch' ? index : undefined
        // oxlint-disable-next-line no-await-in-loop -- Immutable patches are read sequentially under one deadline and aggregate byte budget.
        const result = await window.pact.readWorkspaceChangeFile({
          changeSetId,
          path,
          side,
          ...(side === 'patch' ? { patchIndex } : {}),
        })
        if (cancelled) return undefined
        if (!result.ok) {
          fail(
            result.error.message,
            result.error.code === 'TIMEOUT' || result.error.code === 'RUNTIME_UNAVAILABLE',
          )
          return undefined
        }
        const preview = result.value
        const identity = preview.status === 'available' ? preview.file : preview
        if (
          preview.changeSetId !== changeSetId ||
          preview.side !== side ||
          preview.patchIndex !== patchIndex ||
          identity.sessionId !== sessionId ||
          identity.relativePath !== path
        ) {
          fail('This preview doesn’t match the selected changes.', false)
          return undefined
        }
        if (side === 'patch' && preview.patchCount !== patchCount) {
          fail('These file changes were updated. Reopen this file.', true)
          return
        }
        first ??= preview
        if (preview.status === 'unavailable') {
          const entry: CachedPreviewEntry = { key, preview }
          if (preview.reason !== 'temporary_io' && preview.reason !== 'not_final') {
            onCacheEntry(key, entry)
          }
          setRead(entry)
          return
        }
        if (side === 'patch') {
          bytes += new TextEncoder().encode(preview.file.content).byteLength
          if (bytes > WORKSPACE_PREVIEW_BYTES) {
            fail('This change is too large to preview.', false)
            return
          }
          patches.push(preview.file.content)
        }
      }
      if (first) {
        const entry: CachedPreviewEntry = {
          key,
          preview: first,
          ...(side === 'patch' ? { patches } : {}),
        }
        onCacheEntry(key, entry)
        setRead(entry)
      }
    }
    void load()
      .catch(() => fail('Couldn’t load this preview. Try again.', true))
      .finally(() => window.clearTimeout(timeout))
    return () => {
      cancelled = true
      window.clearTimeout(timeout)
    }
  }, [sessionId, changeSetId, path, side, patchCount, key, enabled, cachedForKey, onCacheEntry])

  const active = cachedForKey ?? (read.key === key ? read : { key })
  return {
    ...active,
    loading: enabled && !active.preview && !active.error,
    retry: () => {
      onEvictEntry(key)
      setAttempt((value) => value + 1)
    },
  }
}

export function useNextSavedFile(
  { sessionId, changeSetId, path, revision }: WorkspaceChangesPanelState,
  enabled: boolean,
): {
  path?: string | null | undefined
  page?: WorkspaceChangesPage | undefined
  afterPath?: string | undefined
  loading: boolean
  error?: string | undefined
  retry: () => void
} {
  const [attempt, setAttempt] = useState(0)
  const [settlement, setSettlement] = useState(0)
  const pendingRef = useRef(false)
  const completedKey = useRef<string | undefined>(undefined)
  const mounted = useRef(true)
  const key = JSON.stringify([sessionId, changeSetId, path, revision ?? 0, attempt])
  const [read, setRead] = useState<{
    key: string
    afterPath?: string | undefined
    nextPath?: string | null | undefined
    page?: WorkspaceChangesPage | undefined
    error?: string | undefined
  }>({
    key: '',
  })
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  useEffect(() => {
    if (!enabled || pendingRef.current || completedKey.current === key) return undefined
    if (typeof window.pact?.readWorkspaceChanges !== 'function') return undefined
    let retired = false
    pendingRef.current = true
    completedKey.current = undefined
    const fail = (message: string): void => {
      if (retired) return
      completedKey.current = key
      setRead({ key, error: message })
    }
    const timeout = window.setTimeout(() => {
      fail('Loading the next file took too long. Try again.')
      retired = true
    }, WORKSPACE_OPERATION_TIMEOUT_MS)
    const load = async (): Promise<void> => {
      const result = await window.pact.readWorkspaceChanges({ changeSetId, afterPath: path })
      if (retired) return
      if (!result.ok) {
        fail(result.error.message || 'Couldn’t load the next file. Try again.')
        return
      }
      const page = result.value
      if (page.changeSet.id !== changeSetId || page.changeSet.sessionId !== sessionId)
        throw new Error('These files don’t match the selected changes.')
      if (revision !== undefined && (page.changeSet.revision ?? 0) !== revision)
        throw new Error('The file changes were updated. Reopen this card.')
      const next = page.files[0]
      if (
        page.files.length > WORKSPACE_CHANGE_PAGE_FILES ||
        next?.path === path ||
        next?.hidden ||
        (!next && page.nextPath !== null)
      )
        throw new Error('Couldn’t load the next file. Reopen this card.')
      completedKey.current = key
      setRead({ key, afterPath: path, nextPath: next?.path ?? null, page })
    }
    void load()
      .catch((failure: unknown) =>
        fail(
          failure instanceof Error ? failure.message : 'Couldn’t load the next file. Try again.',
        ),
      )
      .finally(() => {
        window.clearTimeout(timeout)
        pendingRef.current = false
        if (mounted.current) {
          setSettlement((value) => value + 1)
        }
      })
    return () => {
      retired = true
      window.clearTimeout(timeout)
    }
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Settlement retries the current key after a retired request releases pendingRef.
  }, [sessionId, changeSetId, path, revision, key, enabled, settlement])
  const current = read.key === key ? read : undefined
  const bridgeAvailable = typeof window.pact?.readWorkspaceChanges === 'function'
  return {
    path: current?.nextPath,
    page: current?.page,
    afterPath: current?.afterPath,
    error: current?.error,
    loading:
      enabled &&
      bridgeAvailable &&
      (!current || (current.nextPath === undefined && !current.error)),
    retry: () => setAttempt((value) => value + 1),
  }
}

interface ActiveLoadMoreRequest {
  requestId: number
  listKey: string
  revision: number
  startCursor: string
  timeout: number
  timedOut: boolean
  retired: boolean
}

export function useChangedFilesList({
  sessionId,
  changeSetId,
  revision,
  workspaceGeneration,
}: Pick<WorkspaceChangesPanelState, 'sessionId' | 'changeSetId' | 'revision'> & {
  workspaceGeneration?: number | undefined
}): {
  changeSet?: WorkspaceChangeSet | undefined
  loadedRevision?: number | undefined
  files: WorkspaceFileChange[]
  nextPath: string | null
  loading: boolean
  loadingMore: boolean
  error?: string | undefined
  loadMoreError?: string | undefined
  loadMore: () => void
  mergePage: (page: WorkspaceChangesPage, afterPath: string) => void
  refresh: () => void
} {
  const [refreshCount, setRefreshCount] = useState(0)
  const [state, setState] = useState<{
    key: string
    changeSet?: WorkspaceChangeSet | undefined
    loadedRevision?: number | undefined
    files: WorkspaceFileChange[]
    nextPath: string | null
    loadingMore: boolean
    error?: string | undefined
    loadMoreError?: string | undefined
  }>({
    key: '',
    files: [],
    nextPath: null,
    loadingMore: false,
  })
  const mountedRef = useRef(true)
  const minRevisionRef = useRef<number>(revision ?? 0)
  const loadMoreRequestSeqRef = useRef(0)
  const activeLoadMoreRef = useRef<ActiveLoadMoreRequest | undefined>(undefined)
  const pendingRetryRef = useRef<string | undefined>(undefined)
  const listKey = JSON.stringify([
    sessionId,
    changeSetId,
    revision ?? 0,
    workspaceGeneration ?? 0,
    refreshCount,
  ])
  const listKeyRef = useRef(listKey)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      pendingRetryRef.current = undefined
      if (activeLoadMoreRef.current) {
        window.clearTimeout(activeLoadMoreRef.current.timeout)
        activeLoadMoreRef.current.retired = true
      }
    }
  }, [])

  useEffect(() => {
    listKeyRef.current = listKey
  }, [listKey])

  useEffect(() => {
    if (revision !== undefined && revision > minRevisionRef.current) {
      minRevisionRef.current = revision
    }
  }, [revision])

  useEffect(() => {
    if (typeof window.pact?.readWorkspaceChanges !== 'function') return undefined
    let cancelled = false
    pendingRetryRef.current = undefined
    if (activeLoadMoreRef.current) {
      window.clearTimeout(activeLoadMoreRef.current.timeout)
      activeLoadMoreRef.current.retired = true
    }
    const expectedMinRevision = Math.max(revision ?? 0, minRevisionRef.current)
    const timeout = window.setTimeout(() => {
      if (cancelled || !mountedRef.current) return
      cancelled = true
      setState({
        key: listKey,
        files: [],
        nextPath: null,
        loadingMore: false,
        error: 'Loading changed files took too long.',
      })
    }, WORKSPACE_OPERATION_TIMEOUT_MS)

    const loadInitial = async (): Promise<void> => {
      const result = await window.pact.readWorkspaceChanges({ changeSetId })
      if (cancelled || !mountedRef.current) return
      if (!result.ok) {
        setState({
          key: listKey,
          files: [],
          nextPath: null,
          loadingMore: false,
          error: result.error.message || 'Couldn’t load changed files.',
        })
        return
      }
      const page = result.value
      if (page.changeSet.id !== changeSetId || page.changeSet.sessionId !== sessionId) {
        setState({
          key: listKey,
          files: [],
          nextPath: null,
          loadingMore: false,
          error: 'These files don’t match the selected changes.',
        })
        return
      }
      const pageRevision = page.changeSet.revision ?? 0
      if (
        (revision !== undefined && pageRevision < revision) ||
        pageRevision < expectedMinRevision
      ) {
        setState({
          key: listKey,
          files: [],
          nextPath: null,
          loadingMore: false,
          error: 'Changed files were updated while loading. Try again.',
        })
        return
      }
      if (page.files.length > WORKSPACE_CHANGE_PAGE_FILES) {
        setState({
          key: listKey,
          files: [],
          nextPath: null,
          loadingMore: false,
          error: 'Couldn’t load changed files.',
        })
        return
      }
      const visibleFiles = page.files.filter((f) => !f.hidden)
      if (new Set(visibleFiles.map((f) => f.path)).size !== visibleFiles.length) {
        setState({
          key: listKey,
          files: [],
          nextPath: null,
          loadingMore: false,
          error: 'Changed file list contained duplicate paths.',
        })
        return
      }
      minRevisionRef.current = Math.max(minRevisionRef.current, pageRevision)
      setState({
        key: listKey,
        changeSet: page.changeSet,
        loadedRevision: pageRevision,
        files: visibleFiles,
        nextPath: page.nextPath,
        loadingMore: false,
      })
    }

    void loadInitial()
      .catch(() => {
        if (!cancelled && mountedRef.current) {
          setState({
            key: listKey,
            files: [],
            nextPath: null,
            loadingMore: false,
            error: 'Couldn’t load changed files.',
          })
        }
      })
      .finally(() => window.clearTimeout(timeout))

    return () => {
      cancelled = true
      window.clearTimeout(timeout)
      if (pendingRetryRef.current === listKey) {
        pendingRetryRef.current = undefined
      }
      if (activeLoadMoreRef.current?.listKey === listKey) {
        window.clearTimeout(activeLoadMoreRef.current.timeout)
        activeLoadMoreRef.current.retired = true
      }
    }
  }, [sessionId, changeSetId, listKey, revision])

  const bridgeAvailable = typeof window.pact?.readWorkspaceChanges === 'function'
  const settled = state.key === listKey
  const active = settled
    ? state
    : {
        key: listKey,
        files: [] as WorkspaceFileChange[],
        nextPath: null,
        loadingMore: false,
      }

  const refresh = useCallback(() => {
    setRefreshCount((value) => value + 1)
  }, [])

  const startLoadMoreRef = useRef<() => boolean>(() => false)

  const startLoadMore = useCallback((): boolean => {
    if (
      !active.nextPath ||
      active.loadedRevision === undefined ||
      active.files.length >= WORKSPACE_CHANGE_FILES ||
      typeof window.pact?.readWorkspaceChanges !== 'function'
    )
      return false
    const expectedKey = listKey
    if (activeLoadMoreRef.current) {
      // Never overlap a second physical IPC while the previous request has not settled.
      if (activeLoadMoreRef.current.timedOut || activeLoadMoreRef.current.retired) {
        pendingRetryRef.current = expectedKey
        setState((current) =>
          current.key === expectedKey
            ? { ...current, loadingMore: true, loadMoreError: undefined }
            : current,
        )
        return true
      }
      return false
    }
    const startCursor = active.nextPath
    const expectedRevision = active.loadedRevision
    const requestId = ++loadMoreRequestSeqRef.current
    pendingRetryRef.current = undefined
    let localTimedOut = false
    const timeout = window.setTimeout(() => {
      localTimedOut = true
      if (
        !mountedRef.current ||
        activeLoadMoreRef.current?.requestId !== requestId ||
        activeLoadMoreRef.current.retired ||
        listKeyRef.current !== expectedKey
      ) {
        return
      }
      activeLoadMoreRef.current.timedOut = true
      setState((current) =>
        current.key === expectedKey
          ? { ...current, loadingMore: false, loadMoreError: 'Loading more files took too long.' }
          : current,
      )
    }, WORKSPACE_OPERATION_TIMEOUT_MS)

    activeLoadMoreRef.current = {
      requestId,
      listKey: expectedKey,
      revision: expectedRevision,
      startCursor,
      timeout,
      timedOut: false,
      retired: false,
    }
    setState((current) =>
      current.key === expectedKey
        ? { ...current, loadingMore: true, loadMoreError: undefined }
        : current,
    )

    const isCurrentRequest = (): boolean =>
      mountedRef.current &&
      !localTimedOut &&
      activeLoadMoreRef.current?.requestId === requestId &&
      !activeLoadMoreRef.current.retired &&
      listKeyRef.current === expectedKey

    const run = async (): Promise<void> => {
      const result = await window.pact.readWorkspaceChanges({
        changeSetId,
        afterPath: startCursor,
      })
      if (!isCurrentRequest()) return
      if (!result.ok) {
        setState((current) =>
          current.key === expectedKey
            ? {
                ...current,
                loadingMore: false,
                loadMoreError: result.error.message || 'Couldn’t load more files.',
              }
            : current,
        )
        return
      }
      const page = result.value
      if (page.changeSet.id !== changeSetId || page.changeSet.sessionId !== sessionId) {
        setState((current) =>
          current.key === expectedKey
            ? {
                ...current,
                loadingMore: false,
                loadMoreError: 'These files don’t match the selected changes.',
              }
            : current,
        )
        return
      }
      const pageRevision = page.changeSet.revision ?? 0
      if (pageRevision !== expectedRevision) {
        // Revision changed mid-pagination: discard mixed page results and reload cleanly from page 1.
        if (pageRevision > expectedRevision) {
          minRevisionRef.current = Math.max(minRevisionRef.current, pageRevision)
          setRefreshCount((value) => value + 1)
        } else {
          setState((current) =>
            current.key === expectedKey
              ? {
                  ...current,
                  loadingMore: false,
                  loadMoreError: 'Changed files were updated while loading. Try again.',
                }
              : current,
          )
        }
        return
      }
      if (page.files.length > WORKSPACE_CHANGE_PAGE_FILES || page.nextPath === startCursor) {
        setState((current) =>
          current.key === expectedKey
            ? {
                ...current,
                loadingMore: false,
                loadMoreError: 'Couldn’t load the next page of changed files.',
              }
            : current,
        )
        return
      }
      setState((current) => {
        if (current.key !== expectedKey || current.loadedRevision !== expectedRevision) {
          return current
        }
        if (current.nextPath !== startCursor) {
          return current.loadingMore ? { ...current, loadingMore: false } : current
        }
        const seen = new Set(current.files.map((item) => item.path))
        const merged = [...current.files]
        for (const item of page.files) {
          if (!item.hidden && !seen.has(item.path) && merged.length < WORKSPACE_CHANGE_FILES) {
            seen.add(item.path)
            merged.push(item)
          }
        }
        return {
          ...current,
          changeSet: page.changeSet,
          files: merged,
          nextPath: merged.length < WORKSPACE_CHANGE_FILES ? page.nextPath : null,
          loadingMore: false,
          loadMoreError: undefined,
        }
      })
    }

    void run()
      .catch(() => {
        if (!isCurrentRequest()) return
        setState((current) =>
          current.key === expectedKey
            ? { ...current, loadingMore: false, loadMoreError: 'Couldn’t load more files.' }
            : current,
        )
      })
      .finally(() => {
        window.clearTimeout(timeout)
        if (activeLoadMoreRef.current?.requestId === requestId) {
          activeLoadMoreRef.current = undefined
        }
        if (mountedRef.current && pendingRetryRef.current === listKeyRef.current) {
          pendingRetryRef.current = undefined
          if (!startLoadMoreRef.current()) {
            setState((current) =>
              current.key === listKeyRef.current && current.loadingMore
                ? { ...current, loadingMore: false }
                : current,
            )
          }
        }
      })
    return true
  }, [active.files.length, active.loadedRevision, active.nextPath, changeSetId, listKey, sessionId])

  useLayoutEffect(() => {
    startLoadMoreRef.current = startLoadMore
  }, [startLoadMore])

  const loadMore = useCallback(() => {
    startLoadMore()
  }, [startLoadMore])

  const mergePage = useCallback(
    (page: WorkspaceChangesPage, afterPath: string) => {
      if (
        page.changeSet.id !== changeSetId ||
        page.changeSet.sessionId !== sessionId ||
        page.files.length > WORKSPACE_CHANGE_PAGE_FILES
      ) {
        return
      }
      const pageRevision = page.changeSet.revision ?? 0
      setState((current) => {
        if (
          current.key !== listKeyRef.current ||
          !current.changeSet ||
          current.loadedRevision !== pageRevision ||
          current.files.length === 0 ||
          current.files[current.files.length - 1]?.path !== afterPath
        ) {
          return current
        }
        const seen = new Set(current.files.map((item) => item.path))
        const merged = [...current.files]
        let added = 0
        for (const item of page.files) {
          if (!item.hidden && !seen.has(item.path) && merged.length < WORKSPACE_CHANGE_FILES) {
            seen.add(item.path)
            merged.push(item)
            added += 1
          }
        }
        const nextPath = merged.length < WORKSPACE_CHANGE_FILES ? page.nextPath : null
        const advanced = added > 0 || current.nextPath !== nextPath
        if (!advanced && !current.loadingMore && !current.loadMoreError) return current
        if (advanced && pendingRetryRef.current === current.key) {
          pendingRetryRef.current = undefined
        }
        return {
          ...current,
          changeSet: page.changeSet,
          files: merged,
          nextPath,
          loadingMore: false,
          loadMoreError: undefined,
        }
      })
    },
    [changeSetId, sessionId],
  )

  return {
    changeSet: active.changeSet,
    loadedRevision: active.loadedRevision,
    files: active.files,
    nextPath: active.nextPath,
    loading: bridgeAvailable && !settled,
    loadingMore: active.loadingMore,
    error: active.error,
    loadMoreError: active.loadMoreError,
    loadMore,
    mergePage,
    refresh,
  }
}

export function readError(
  read: {
    preview?: WorkspaceChangeFilePreview | undefined
    error?: { message: string; retryable: boolean } | undefined
  },
  t?: I18nRuntime['t'],
): { message: string; retryable: boolean } | undefined {
  if (read.error) return read.error
  return read.preview?.status === 'unavailable'
    ? {
        message: unavailableMessage(read.preview.reason, t),
        retryable: read.preview.reason === 'temporary_io',
      }
    : undefined
}
