import { useCallback, useEffect, useRef, useState } from 'react'

import type { ConversationMentionHit, ConversationMentionSearchResult } from '@pact/contracts'

import { MAX_CONVERSATION_MENTION_TOTAL_RESULTS, REMOTE_RPC_TIMEOUT_MS } from '@pact/contracts'

const CONVERSATION_MENTION_DEBOUNCE_MS = 120
const CONVERSATION_MENTION_TIMEOUT_MS = 3_000
const CONVERSATION_MENTION_CACHE_TTL_MS = 10_000
const CONVERSATION_MENTION_CACHE_MAX_ENTRIES = 24
const EMPTY_HITS: readonly ConversationMentionHit[] = []

interface CacheEntry {
  readonly at: number
  readonly result: ConversationMentionSearchResult
}

const searchCache = new Map<string, CacheEntry>()

export function clearConversationMentionSearchCache(): void {
  searchCache.clear()
}

function readCachedSearch(key: string): ConversationMentionSearchResult | undefined {
  const entry = searchCache.get(key)
  if (!entry) return undefined
  if (Date.now() - entry.at > CONVERSATION_MENTION_CACHE_TTL_MS) {
    searchCache.delete(key)
    return undefined
  }
  return entry.result
}

function writeCachedSearch(key: string, result: ConversationMentionSearchResult): void {
  searchCache.delete(key)
  searchCache.set(key, { at: Date.now(), result })
  while (searchCache.size > CONVERSATION_MENTION_CACHE_MAX_ENTRIES) {
    const oldest = searchCache.keys().next().value
    if (oldest === undefined) break
    searchCache.delete(oldest)
  }
}

export interface ConversationMentionSearchState {
  readonly currentProjectHits: readonly ConversationMentionHit[]
  readonly otherProjectHits: readonly ConversationMentionHit[]
  readonly loading: boolean
  /** True while debouncing or fetching a newer query: retains prior hits dimmed to prevent flicker. */
  readonly stale: boolean
  readonly settled: boolean
  readonly failed: boolean
  readonly retry: () => void
}

/**
 * Anti-flicker search state machine for the Composer `@ -> Conversations` subview:
 * - Zero IPC while closed.
 * - Immediate fetch on empty query, 120ms debounce while typing.
 * - Retains last settled hits dimmed (`stale = true`) during refreshes.
 * - Host-scoped cache & timeout (3s local / 18s remote) + explicit retryable failure state.
 */
export function useConversationMentionSearch(input: {
  readonly open: boolean
  readonly hostKey?: string | undefined
  readonly projectId: string | undefined
  readonly sessionId: string | undefined
  readonly query: string
}): ConversationMentionSearchState {
  const { open, hostKey = 'local', projectId, sessionId, query } = input
  const timeoutMs = hostKey.startsWith('remote:')
    ? REMOTE_RPC_TIMEOUT_MS.read
    : CONVERSATION_MENTION_TIMEOUT_MS
  const [openCycle, setOpenCycle] = useState(0)
  const [prevOpen, setPrevOpen] = useState(open)
  if (prevOpen !== open) {
    setPrevOpen(open)
    if (open) setOpenCycle((value) => value + 1)
  }
  const [retryNonce, setRetryNonce] = useState(0)
  const retryImmediateRef = useRef(false)
  const [state, setState] = useState<{
    readonly scopeKey: string
    readonly settledQuery: string | undefined
    readonly currentProjectHits: readonly ConversationMentionHit[]
    readonly otherProjectHits: readonly ConversationMentionHit[]
    readonly loading: boolean
    readonly failed: boolean
  }>({
    scopeKey: '',
    settledQuery: undefined,
    currentProjectHits: EMPTY_HITS,
    otherProjectHits: EMPTY_HITS,
    loading: false,
    failed: false,
  })
  const requestSeqRef = useRef(0)
  const baseScopeKey = `${hostKey}:${projectId ?? ''}:${sessionId ?? ''}`
  const scopeKey = `${baseScopeKey}:${openCycle}`
  const bridgeAvailable =
    typeof window !== 'undefined' && typeof window.pact?.searchConversationMentions === 'function'

  const trimmed = query.trim()
  const cacheKey = `${baseScopeKey}:${trimmed}`
  const cachedResult =
    open && projectId && sessionId && bridgeAvailable ? readCachedSearch(cacheKey) : undefined

  const retry = useCallback((): void => {
    searchCache.delete(cacheKey)
    retryImmediateRef.current = true
    setState((current) => ({
      scopeKey,
      settledQuery: current.scopeKey === scopeKey ? current.settledQuery : undefined,
      currentProjectHits: EMPTY_HITS,
      otherProjectHits: EMPTY_HITS,
      loading: true,
      failed: false,
    }))
    setRetryNonce((value) => value + 1)
  }, [cacheKey, scopeKey])

  useEffect(() => {
    if (!open || !projectId || !sessionId || !bridgeAvailable) {
      requestSeqRef.current += 1
      retryImmediateRef.current = false
      return undefined
    }
    let cancelled = false
    const immediate = trimmed.length === 0 || (retryNonce > 0 && retryImmediateRef.current)
    retryImmediateRef.current = false
    const delayMs = immediate ? 0 : CONVERSATION_MENTION_DEBOUNCE_MS
    let timeoutId: number | undefined

    const run = async (): Promise<void> => {
      const seq = ++requestSeqRef.current
      setState((current) => ({
        scopeKey,
        settledQuery: current.scopeKey === scopeKey ? current.settledQuery : undefined,
        currentProjectHits: current.scopeKey === scopeKey ? current.currentProjectHits : EMPTY_HITS,
        otherProjectHits: current.scopeKey === scopeKey ? current.otherProjectHits : EMPTY_HITS,
        loading: true,
        failed: false,
      }))
      timeoutId = window.setTimeout(() => {
        if (cancelled || requestSeqRef.current !== seq) return
        cancelled = true
        searchCache.delete(cacheKey)
        setState({
          scopeKey,
          settledQuery: trimmed,
          currentProjectHits: EMPTY_HITS,
          otherProjectHits: EMPTY_HITS,
          loading: false,
          failed: true,
        })
      }, timeoutMs)

      try {
        const result = await window.pact.searchConversationMentions?.({
          projectId,
          activeSessionId: sessionId,
          query: trimmed,
          limit: MAX_CONVERSATION_MENTION_TOTAL_RESULTS,
        })
        if (cancelled || requestSeqRef.current !== seq) return
        if (result?.ok) {
          writeCachedSearch(cacheKey, result.value)
          setState({
            scopeKey,
            settledQuery: trimmed,
            currentProjectHits: result.value.currentProjectHits,
            otherProjectHits: result.value.otherProjectHits,
            loading: false,
            failed: false,
          })
        } else {
          searchCache.delete(cacheKey)
          setState({
            scopeKey,
            settledQuery: trimmed,
            currentProjectHits: EMPTY_HITS,
            otherProjectHits: EMPTY_HITS,
            loading: false,
            failed: true,
          })
        }
      } catch {
        if (cancelled || requestSeqRef.current !== seq) return
        searchCache.delete(cacheKey)
        setState({
          scopeKey,
          settledQuery: trimmed,
          currentProjectHits: EMPTY_HITS,
          otherProjectHits: EMPTY_HITS,
          loading: false,
          failed: true,
        })
      } finally {
        if (timeoutId !== undefined) window.clearTimeout(timeoutId)
      }
    }

    if (delayMs === 0) {
      void run()
      return () => {
        cancelled = true
        requestSeqRef.current += 1
        if (timeoutId !== undefined) window.clearTimeout(timeoutId)
      }
    }

    const debounceId = window.setTimeout(() => {
      void run()
    }, delayMs)
    return () => {
      cancelled = true
      requestSeqRef.current += 1
      window.clearTimeout(debounceId)
      if (timeoutId !== undefined) window.clearTimeout(timeoutId)
    }
  }, [
    open,
    projectId,
    sessionId,
    trimmed,
    scopeKey,
    cacheKey,
    bridgeAvailable,
    timeoutMs,
    retryNonce,
  ])

  const aligned =
    open &&
    Boolean(projectId) &&
    Boolean(sessionId) &&
    bridgeAvailable &&
    state.scopeKey === scopeKey
  const settledFromState = aligned && state.settledQuery === trimmed && !state.loading
  const settled = settledFromState || Boolean(cachedResult)
  const loading =
    open &&
    Boolean(projectId) &&
    Boolean(sessionId) &&
    bridgeAvailable &&
    !cachedResult &&
    (!aligned || state.loading || state.settledQuery !== trimmed)
  const failed = !cachedResult && settledFromState && state.failed
  const currentProjectHits = settledFromState
    ? state.currentProjectHits
    : cachedResult
      ? cachedResult.currentProjectHits
      : aligned
        ? state.currentProjectHits
        : EMPTY_HITS
  const otherProjectHits = settledFromState
    ? state.otherProjectHits
    : cachedResult
      ? cachedResult.otherProjectHits
      : aligned
        ? state.otherProjectHits
        : EMPTY_HITS
  const totalCount = currentProjectHits.length + otherProjectHits.length

  return {
    currentProjectHits,
    otherProjectHits,
    loading,
    stale: loading && totalCount > 0,
    settled,
    failed,
    retry,
  }
}
