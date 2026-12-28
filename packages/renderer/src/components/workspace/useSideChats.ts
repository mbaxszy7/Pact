import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

import type { I18nRuntime } from '@pact/i18n'

import {
  CONVERSATION_ACTIVE_SESSIONS_PER_VIEWER,
  SIDE_CHAT_LIST_PAGE_BYTES,
  SIDE_CHAT_LIST_PAGE_ITEMS,
  SIDE_CHAT_LIST_RESIDENT_BYTES,
  SIDE_CHAT_LIST_RESIDENT_ITEMS,
  type AppError,
  type CollaborationSession,
  type ConversationPatch,
  type ListSideChatsPage,
  type RemoteFailure,
  type SideChatCursor,
  type SideChatSummary,
} from '@pact/contracts'

import { useWorkspaceHostKey } from '../../app/remote-host-scope'
import { useI18n } from '../../i18n/LocaleProvider'
import { formatLocalizedError, getRemoteFailure } from '../../rpc-result'

const SIDE_CHAT_READ_TIMEOUT_MS = 5_000
const textEncoder = new TextEncoder()

function summaryByteSize(item: SideChatSummary): number {
  return textEncoder.encode(JSON.stringify(item)).byteLength + 1
}

function pageWithinByteLimit(page: ListSideChatsPage): boolean {
  return textEncoder.encode(JSON.stringify(page)).byteLength <= SIDE_CHAT_LIST_PAGE_BYTES
}

function compareSideChatOrder(a: SideChatSummary, b: SideChatSummary): number {
  if (a.createdAt !== b.createdAt) return a.createdAt > b.createdAt ? -1 : 1
  if (a.id !== b.id) return a.id > b.id ? -1 : 1
  return 0
}

function cursorFromSummary(item: SideChatSummary | undefined): SideChatCursor | null {
  return item ? { createdAt: item.createdAt, id: item.id } : null
}

function isRunningStatus(session: Pick<ConversationPatch['session'], 'activity'>): boolean {
  return session.activity.state === 'agent_working' || session.activity.state === 'recovering'
}

function isAttentionSession(
  session: Pick<ConversationPatch['session'], 'status' | 'activity'>,
): boolean {
  return session.status === 'waiting_for_user' || session.activity.state === 'waiting_for_user'
}

function trimSurrogateSafePreview(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text
  const boundary = text.charCodeAt(maxUnits - 1)
  const end = boundary >= 0xd800 && boundary <= 0xdbff ? maxUnits - 1 : maxUnits
  return text.slice(0, end)
}

interface SideChatWindowState {
  parentSessionId: string | undefined
  items: SideChatSummary[]
  bytes: number
  nextCursor: SideChatCursor | null
  prevCursor: SideChatCursor | null
  hasMoreOlder: boolean
  hasMoreNewer: boolean
  activeCount: number
  attentionCount: number
  unreadCount: number
  initialized: boolean
  loadingInitial: boolean
  loadingMoreOlder: boolean
  loadingMoreNewer: boolean
  initialError?: string | undefined
  olderError?: string | undefined
  newerError?: string | undefined
}

const emptyState = (parentSessionId: string | undefined): SideChatWindowState => ({
  parentSessionId,
  items: [],
  bytes: 2,
  nextCursor: null,
  prevCursor: null,
  hasMoreOlder: false,
  hasMoreNewer: false,
  activeCount: 0,
  attentionCount: 0,
  unreadCount: 0,
  initialized: false,
  loadingInitial: false,
  loadingMoreOlder: false,
  loadingMoreNewer: false,
})

function totalSummaryBytes(items: readonly SideChatSummary[]): number {
  return items.reduce((sum, item) => sum + summaryByteSize(item), 2)
}

function trimResidentWindow(
  items: SideChatSummary[],
  trimFrom: 'head' | 'tail',
): { items: SideChatSummary[]; bytes: number; trimmedCount: number } {
  const next = [...items]
  let bytes = totalSummaryBytes(next)
  let trimmedCount = 0
  while (
    next.length > 0 &&
    (next.length > SIDE_CHAT_LIST_RESIDENT_ITEMS || bytes > SIDE_CHAT_LIST_RESIDENT_BYTES)
  ) {
    const removed = trimFrom === 'head' ? next.shift() : next.pop()
    if (!removed) break
    bytes -= summaryByteSize(removed)
    trimmedCount += 1
  }
  return { items: next, bytes, trimmedCount }
}

function mergeOrderedUnique(
  existing: readonly SideChatSummary[],
  incoming: readonly SideChatSummary[],
): SideChatSummary[] {
  const byId = new Map<string, SideChatSummary>()
  for (const item of existing) byId.set(item.id, item)
  for (const item of incoming) byId.set(item.id, item)
  return [...byId.values()].toSorted(compareSideChatOrder)
}

function filterSuppressedSideChats(
  suppressedByParent: Map<string, Set<string>>,
  targetParentId: string,
  items: readonly SideChatSummary[],
): SideChatSummary[] {
  const suppressed = suppressedByParent.get(targetParentId)
  if (!suppressed || suppressed.size === 0) return [...items]
  return items.filter((item) => !suppressed.has(item.id))
}

function commitSideChatState(
  stateRef: { current: SideChatWindowState },
  setState: (next: SideChatWindowState) => void,
  updater: (current: SideChatWindowState) => SideChatWindowState,
): SideChatWindowState {
  const next = updater(stateRef.current)
  stateRef.current = next
  setState(next)
  return next
}

async function readSideChatsWithTimeout(
  input: Parameters<Window['pact']['listSideChats']>[0],
  i18n: Pick<I18nRuntime, 't' | 'tKey'>,
  onStart?: (underlying: Promise<unknown>) => void,
): Promise<ListSideChatsPage> {
  let timer: number | undefined
  const ipcPromise = window.pact.listSideChats(input)
  onStart?.(ipcPromise)
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = window.setTimeout(() => {
        reject(new Error(i18n.t('side_chats.error.load_timeout')))
      }, SIDE_CHAT_READ_TIMEOUT_MS)
    })
    const result = await Promise.race([ipcPromise, timeout])
    if (!result.ok) {
      throw new Error(
        formatLocalizedError(result.error, i18n.tKey, i18n.t('side_chats.error.load_failed'), {
          codeFallbacks: {
            TIMEOUT: i18n.t('side_chats.error.load_timeout'),
            INTERNAL: i18n.t('side_chats.error.load_failed'),
            RUNTIME_UNAVAILABLE: i18n.t('side_chats.error.load_failed'),
          },
        }),
      )
    }
    if (!pageWithinByteLimit(result.value)) {
      throw new Error(i18n.t('side_chats.error.page_budget'))
    }
    return result.value
  } finally {
    if (timer !== undefined) window.clearTimeout(timer)
  }
}

/**
 * Publishes up to two visible active conversation session IDs (`main` + optional `sideChat`)
 * from one owner so dual Conversation hooks never clobber conversation interest.
 */
export function useActiveSessionInterest(
  sessionIds: readonly (string | undefined)[],
  visible: boolean,
  resetGeneration = 0,
  explicitHostKey?: string,
): {
  waitForReady: () => Promise<boolean>
  ensureSessionInterest: (requestedSessionId?: string) => Promise<boolean>
  getInterestFailureCode: (requestedSessionId?: string) => AppError['code'] | undefined
  getInterestFailure: (
    requestedSessionId?: string,
  ) => { readonly code: AppError['code']; readonly remoteFailure?: RemoteFailure } | undefined
  error: string | undefined
} {
  const contextHostKey = useWorkspaceHostKey()
  const activeHostKey = explicitHostKey ?? contextHostKey
  const { t, tKey } = useI18n()
  const i18nRef = useRef({ t, tKey })
  useLayoutEffect(() => {
    i18nRef.current = { t, tKey }
  }, [t, tKey])
  const generationRef = useRef(0)
  const publishedRef = useRef<
    { key: string; ids: readonly string[]; resetGeneration: number } | undefined
  >(undefined)
  const pendingRef = useRef<
    | {
        generation: number
        key: string
        ids: readonly string[]
        resetGeneration: number
        promise: Promise<boolean>
      }
    | undefined
  >(undefined)
  const lastFailureRef = useRef<
    { key: string; code: AppError['code']; remoteFailure?: RemoteFailure } | undefined
  >(undefined)
  const [error, setError] = useState<string | undefined>(undefined)

  const unique: string[] = []
  if (visible) {
    for (const candidate of sessionIds) {
      if (!candidate || unique.includes(candidate)) continue
      unique.push(candidate)
      if (unique.length >= CONVERSATION_ACTIVE_SESSIONS_PER_VIEWER) break
    }
  }
  const key = visible ? unique.join(',') : ''
  const effectiveKey = `${activeHostKey}#${key}#${resetGeneration}`
  const desiredRef = useRef<{
    visible: boolean
    unique: readonly string[]
    resetGeneration: number
    hostKey: string
    effectiveKey: string
  }>({
    visible,
    unique,
    resetGeneration,
    hostKey: activeHostKey,
    effectiveKey,
  })
  useLayoutEffect(() => {
    const activeIds = visible && key ? key.split(',') : []
    desiredRef.current = {
      visible,
      unique: activeIds,
      resetGeneration,
      hostKey: activeHostKey,
      effectiveKey,
    }
  }, [activeHostKey, visible, key, resetGeneration, effectiveKey])

  const pendingUnmountClearRef = useRef(false)
  const unmountedRef = useRef(false)

  const dispatchInterest = useCallback(
    (
      ids: readonly string[],
      targetResetGeneration: number,
      targetHostKey: string,
    ): {
      generation: number
      key: string
      ids: readonly string[]
      resetGeneration: number
      promise: Promise<boolean>
    } => {
      const normalized = [...ids]
      const targetKey = `${targetHostKey}#${normalized.join(',')}#${targetResetGeneration}`
      if (
        unmountedRef.current ||
        typeof window === 'undefined' ||
        typeof window.pact?.setConversationInterest !== 'function'
      ) {
        return {
          generation: generationRef.current,
          key: targetKey,
          ids: normalized,
          resetGeneration: targetResetGeneration,
          promise: Promise.resolve(false),
        }
      }
      const generation = ++generationRef.current
      lastFailureRef.current = undefined
      const target: string | string[] | null =
        normalized.length === 0 ? null : normalized.length === 1 ? normalized[0]! : normalized
      const promise = window.pact
        .setConversationInterest(target, generation)
        .then((result) => {
          if (unmountedRef.current || generationRef.current !== generation) return false
          if (result.ok) {
            publishedRef.current = {
              key: targetKey,
              ids: normalized,
              resetGeneration: targetResetGeneration,
            }
            lastFailureRef.current = undefined
            setError(undefined)
            return true
          }
          publishedRef.current = undefined
          lastFailureRef.current = {
            key: targetKey,
            code: result.error.code,
            ...(result.error.remoteFailure ? { remoteFailure: result.error.remoteFailure } : {}),
          }
          const localizedError = formatLocalizedError(
            result.error,
            i18nRef.current.tKey,
            i18nRef.current.t('side_chats.error.subscribe_failed'),
            {
              codeFallbacks: {
                TIMEOUT: i18nRef.current.t('side_chats.error.subscribe_failed'),
                INTERNAL: i18nRef.current.t('side_chats.error.subscribe_failed'),
                RUNTIME_UNAVAILABLE: i18nRef.current.t('side_chats.error.subscribe_failed'),
              },
            },
          )
          setError(localizedError)
          return false
        })
        .catch((caught: unknown) => {
          if (unmountedRef.current || generationRef.current !== generation) return false
          publishedRef.current = undefined
          const remoteFailure = getRemoteFailure(caught)
          lastFailureRef.current = {
            key: targetKey,
            code: 'INTERNAL',
            ...(remoteFailure ? { remoteFailure } : {}),
          }
          setError(
            formatLocalizedError(
              caught,
              i18nRef.current.tKey,
              i18nRef.current.t('side_chats.error.subscribe_failed'),
            ),
          )
          return false
        })
        .finally(() => {
          if (pendingRef.current?.promise === promise) {
            pendingRef.current = undefined
          }
        })
      const entry = {
        generation,
        key: targetKey,
        ids: normalized,
        resetGeneration: targetResetGeneration,
        promise,
      }
      pendingRef.current = entry
      return entry
    },
    [],
  )

  useLayoutEffect(() => {
    pendingUnmountClearRef.current = false
    unmountedRef.current = false
    const activeIds = visible && key ? key.split(',') : []
    if (lastFailureRef.current?.key !== effectiveKey) {
      lastFailureRef.current = undefined
    }
    if (publishedRef.current?.key === effectiveKey && !pendingRef.current) return
    if (pendingRef.current?.key === effectiveKey) return
    publishedRef.current = undefined
    void dispatchInterest(activeIds, resetGeneration, activeHostKey)
  }, [activeHostKey, dispatchInterest, effectiveKey, key, resetGeneration, visible])

  useEffect(
    () => () => {
      // Defer interest teardown to a microtask so React <StrictMode> / keep-alive synchronous
      // remounts cancel it without emitting a spurious `null` IPC round-trip.
      pendingUnmountClearRef.current = true
      queueMicrotask(() => {
        if (!pendingUnmountClearRef.current) return
        pendingUnmountClearRef.current = false
        unmountedRef.current = true
        publishedRef.current = undefined
        pendingRef.current = undefined
        lastFailureRef.current = undefined
        if (
          typeof window !== 'undefined' &&
          typeof window.pact?.setConversationInterest === 'function'
        ) {
          void window.pact
            .setConversationInterest(null, ++generationRef.current)
            .catch(() => undefined)
        }
      })
    },
    [],
  )

  const ensureSessionInterest = useCallback(
    async (requestedSessionId?: string): Promise<boolean> => {
      const deadline = Date.now() + 15_000
      let lastFailedKey: string | undefined
      for (let hop = 0; hop < 16; hop += 1) {
        if (unmountedRef.current) return false
        const current = desiredRef.current
        if (!current.visible) return true
        if (requestedSessionId && !current.unique.includes(requestedSessionId)) {
          if (hop === 0) {
            // Allow one microtask for layout effects to commit newly selected Side Chat interest.
            // oxlint-disable-next-line no-await-in-loop -- Bounded single microtask yield on hop 0.
            await Promise.resolve()
            continue
          }
          // A navigated-away or closed side chat must never rewrite the interest set or evict Main.
          return false
        }
        const targetIds = current.unique
        const targetResetGen = current.resetGeneration
        const targetKey = current.effectiveKey

        if (
          publishedRef.current &&
          !pendingRef.current &&
          publishedRef.current.key === targetKey &&
          publishedRef.current.resetGeneration === targetResetGen
        ) {
          return true
        }
        if (Date.now() >= deadline) {
          lastFailureRef.current = { key: targetKey, code: 'TIMEOUT' }
          return false
        }

        let awaiting =
          pendingRef.current &&
          pendingRef.current.key === targetKey &&
          pendingRef.current.resetGeneration === targetResetGen
            ? pendingRef.current
            : undefined
        if (!awaiting) {
          if (lastFailedKey === targetKey) return false
          awaiting = dispatchInterest(targetIds, targetResetGen, current.hostKey)
        }
        // oxlint-disable-next-line no-await-in-loop -- Follow superseding publishes or recovery generations while this session remains selected.
        const ok = await awaiting.promise
        if (unmountedRef.current) return false
        const latest = desiredRef.current
        if (!latest.visible) return true
        if (requestedSessionId && !latest.unique.includes(requestedSessionId)) {
          return false
        }
        if (
          ok &&
          awaiting.resetGeneration === latest.resetGeneration &&
          awaiting.key === latest.effectiveKey
        ) {
          return true
        }
        if (!ok && awaiting.key === latest.effectiveKey && !pendingRef.current) {
          lastFailedKey = awaiting.key
          return false
        }
      }
      return false
    },
    [dispatchInterest],
  )

  const getInterestFailure = useCallback(
    (
      requestedSessionId?: string,
    ): { readonly code: AppError['code']; readonly remoteFailure?: RemoteFailure } | undefined => {
      if (unmountedRef.current) return undefined
      const current = desiredRef.current
      if (!current.visible) return undefined
      if (requestedSessionId && !current.unique.includes(requestedSessionId)) return undefined
      if (publishedRef.current?.key === current.effectiveKey && !pendingRef.current) {
        return undefined
      }
      if (lastFailureRef.current?.key !== current.effectiveKey) return undefined
      return {
        code: lastFailureRef.current.code,
        ...(lastFailureRef.current.remoteFailure
          ? { remoteFailure: lastFailureRef.current.remoteFailure }
          : {}),
      }
    },
    [],
  )

  const getInterestFailureCode = useCallback(
    (requestedSessionId?: string): AppError['code'] | undefined =>
      getInterestFailure(requestedSessionId)?.code,
    [getInterestFailure],
  )

  const waitForReady = useCallback(
    (): Promise<boolean> => ensureSessionInterest(),
    [ensureSessionInterest],
  )

  return { waitForReady, ensureSessionInterest, getInterestFailureCode, getInterestFailure, error }
}

/** Continuous, bidirectional keyset-cursor side chat list bounded to 100 items / 256 KiB. */
export function useSideChats({
  hostKey = 'local',
  parentSessionId,
  listOpen,
}: {
  hostKey?: string | undefined
  parentSessionId: string | undefined
  listOpen: boolean
}) {
  const { t, tKey } = useI18n()
  const i18nRef = useRef({ t, tKey })
  useLayoutEffect(() => {
    i18nRef.current = { t, tKey }
  }, [t, tKey])
  const scopeKey = `${hostKey}\0${parentSessionId ?? ''}`
  const [trackedScope, setTrackedScope] = useState(scopeKey)
  const [state, setState] = useState<SideChatWindowState>(() =>
    parentSessionId
      ? { ...emptyState(parentSessionId), loadingInitial: true }
      : emptyState(undefined),
  )

  if (trackedScope !== scopeKey) {
    setTrackedScope(scopeKey)
    setState(
      parentSessionId
        ? { ...emptyState(parentSessionId), loadingInitial: true }
        : emptyState(undefined),
    )
  }

  const stateRef = useRef(state)
  useLayoutEffect(() => {
    stateRef.current = state
  }, [state])

  const parentRef = useRef(parentSessionId)
  const generationRef = useRef(0)
  const inFlightRef = useRef(false)
  const queuedReadRef = useRef<
    | {
        targetParentId: string
        mode: 'initial' | 'older' | 'newer' | 'refresh_counts'
        cursor?: SideChatCursor | undefined
      }
    | undefined
  >(undefined)
  const suppressedIdsRef = useRef<Map<string, Set<string>>>(new Map())
  const headDeltaRowsRef = useRef(0)
  const previousOpenRef = useRef(listOpen)
  const runReadRef = useRef<
    | ((
        targetParentId: string,
        mode: 'initial' | 'older' | 'newer' | 'refresh_counts',
        cursor?: SideChatCursor,
      ) => Promise<void>)
    | undefined
  >(undefined)

  const runRead = useCallback(
    async (
      targetParentId: string,
      mode: 'initial' | 'older' | 'newer' | 'refresh_counts',
      cursor?: SideChatCursor,
    ): Promise<void> => {
      if (inFlightRef.current) {
        const existing = queuedReadRef.current
        // Never let a background count refresh evict a queued initial/older/newer pagination read
        // for the same parent session (those reads already return fresh global counts).
        if (
          mode === 'refresh_counts' &&
          existing &&
          existing.targetParentId === targetParentId &&
          existing.mode !== 'refresh_counts'
        ) {
          return
        }
        queuedReadRef.current = { targetParentId, mode, cursor }
        return
      }
      inFlightRef.current = true
      let nextParentId = targetParentId
      let nextMode = mode
      let nextCursor = cursor

      try {
        // Coalesce pending refreshes iteratively so only one underlying IPC request chain is in flight.
        while (true) {
          const reqParentId = nextParentId
          const reqMode = nextMode
          const reqCursor = nextCursor
          const generation = generationRef.current

          try {
            // oxlint-disable-next-line no-await-in-loop -- Bounded single-flight reader with coalesced refresh loop.
            const page = await readSideChatsWithTimeout(
              {
                parentSessionId: reqParentId,
                limit: SIDE_CHAT_LIST_PAGE_ITEMS,
                ...(reqCursor ? { cursor: reqCursor } : {}),
                direction: reqMode === 'newer' ? 'newer' : 'older',
              },
              i18nRef.current,
            )

            let refreshCollected = page.items
            let refreshLastPage = page
            if (
              reqMode === 'refresh_counts' &&
              !stateRef.current.hasMoreNewer &&
              stateRef.current.items.length > SIDE_CHAT_LIST_PAGE_ITEMS
            ) {
              const initialIds = new Set(stateRef.current.items.map((item) => item.id))
              let overlaps =
                !refreshLastPage.hasMoreOlder ||
                refreshCollected.some((item) => initialIds.has(item.id))
              for (
                let bridge = 0;
                bridge < 2 &&
                !overlaps &&
                refreshLastPage.hasMoreOlder &&
                refreshLastPage.nextCursor;
                bridge += 1
              ) {
                if (parentRef.current !== reqParentId || generation !== generationRef.current) break
                // oxlint-disable-next-line no-await-in-loop -- At most two bounded bridge pages to close a refresh gap.
                const nextBridge = await readSideChatsWithTimeout(
                  {
                    parentSessionId: reqParentId,
                    limit: SIDE_CHAT_LIST_PAGE_ITEMS,
                    cursor: refreshLastPage.nextCursor,
                    direction: 'older',
                  },
                  i18nRef.current,
                )
                refreshCollected = mergeOrderedUnique(refreshCollected, nextBridge.items)
                refreshLastPage = nextBridge
                overlaps =
                  !refreshLastPage.hasMoreOlder ||
                  refreshCollected.some((item) => initialIds.has(item.id))
              }
            }

            if (parentRef.current === reqParentId && generation === generationRef.current) {
              const queuedForParent =
                queuedReadRef.current?.targetParentId === reqParentId
                  ? queuedReadRef.current.mode
                  : undefined
              const filteredCollected = filterSuppressedSideChats(
                suppressedIdsRef.current,
                reqParentId,
                refreshCollected,
              )
              const filteredPageItems = filterSuppressedSideChats(
                suppressedIdsRef.current,
                reqParentId,
                page.items,
              )
              commitSideChatState(stateRef, setState, (current) => {
                if (current.parentSessionId !== reqParentId) return current

                if (reqMode === 'initial' || reqMode === 'refresh_counts') {
                  if (reqMode === 'refresh_counts' && current.hasMoreNewer) {
                    return {
                      ...current,
                      activeCount: page.activeCount,
                      attentionCount: page.attentionCount,
                      unreadCount: page.unreadCount,
                      loadingMoreOlder:
                        queuedForParent === 'older' ? current.loadingMoreOlder : false,
                      loadingMoreNewer:
                        queuedForParent === 'newer' ? current.loadingMoreNewer : false,
                    }
                  }
                  const currentIds = new Set(current.items.map((item) => item.id))
                  const overlapsCurrent =
                    !refreshLastPage.hasMoreOlder ||
                    filteredCollected.some((item) => currentIds.has(item.id))
                  const preservedTail =
                    reqMode === 'refresh_counts' &&
                    current.items.length > SIDE_CHAT_LIST_PAGE_ITEMS &&
                    overlapsCurrent
                  const merged = preservedTail
                    ? mergeOrderedUnique(current.items, filteredCollected)
                    : [...filteredCollected].toSorted(compareSideChatOrder)
                  const trimmed = trimResidentWindow(merged, 'tail')
                  const didTrimTail = trimmed.trimmedCount > 0
                  return {
                    parentSessionId: reqParentId,
                    items: trimmed.items,
                    bytes: trimmed.bytes,
                    nextCursor: didTrimTail
                      ? cursorFromSummary(trimmed.items.at(-1))
                      : preservedTail
                        ? current.nextCursor
                        : refreshLastPage.nextCursor,
                    prevCursor: current.hasMoreNewer ? cursorFromSummary(trimmed.items[0]) : null,
                    hasMoreOlder:
                      didTrimTail ||
                      (preservedTail ? current.hasMoreOlder : refreshLastPage.hasMoreOlder),
                    hasMoreNewer:
                      reqMode === 'refresh_counts' ? current.hasMoreNewer : page.hasMoreNewer,
                    activeCount: refreshLastPage.activeCount,
                    attentionCount: refreshLastPage.attentionCount,
                    unreadCount: refreshLastPage.unreadCount,
                    initialized: true,
                    loadingInitial: false,
                    loadingMoreOlder:
                      queuedForParent === 'older' ? current.loadingMoreOlder : false,
                    loadingMoreNewer:
                      queuedForParent === 'newer' ? current.loadingMoreNewer : false,
                  }
                }

                if (reqMode === 'older') {
                  const previousIds = new Set(current.items.map((item) => item.id))
                  const merged = mergeOrderedUnique(current.items, filteredPageItems)
                  const trimmed = trimResidentWindow(merged, 'head')
                  if (trimmed.trimmedCount > 0) {
                    headDeltaRowsRef.current -= trimmed.trimmedCount
                  }
                  const evictedHead = trimmed.trimmedCount > 0 || current.hasMoreNewer
                  const noNewItems =
                    filteredPageItems.length === page.items.length &&
                    filteredPageItems.every((item) => previousIds.has(item.id))
                  return {
                    ...current,
                    items: trimmed.items,
                    bytes: trimmed.bytes,
                    nextCursor: page.nextCursor ?? cursorFromSummary(trimmed.items.at(-1)),
                    prevCursor: evictedHead ? cursorFromSummary(trimmed.items[0]) : null,
                    hasMoreOlder: noNewItems ? false : page.hasMoreOlder,
                    hasMoreNewer: evictedHead,
                    activeCount: page.activeCount,
                    attentionCount: page.attentionCount,
                    unreadCount: page.unreadCount,
                    loadingMoreOlder: false,
                    olderError: undefined,
                  }
                }

                const previousIds = new Set(current.items.map((item) => item.id))
                const insertedCount = filteredPageItems.filter(
                  (item) => !previousIds.has(item.id),
                ).length
                const merged = mergeOrderedUnique(current.items, filteredPageItems)
                const trimmed = trimResidentWindow(merged, 'tail')
                if (insertedCount > 0) {
                  headDeltaRowsRef.current += insertedCount
                }
                const evictedTail = trimmed.trimmedCount > 0 || current.hasMoreOlder
                const reachedTop =
                  !page.hasMoreNewer ||
                  (insertedCount === 0 && filteredPageItems.length === page.items.length)
                return {
                  ...current,
                  items: trimmed.items,
                  bytes: trimmed.bytes,
                  nextCursor: evictedTail ? cursorFromSummary(trimmed.items.at(-1)) : null,
                  prevCursor: reachedTop
                    ? null
                    : (page.prevCursor ?? cursorFromSummary(trimmed.items[0])),
                  hasMoreOlder: evictedTail,
                  hasMoreNewer: !reachedTop,
                  activeCount: page.activeCount,
                  attentionCount: page.attentionCount,
                  unreadCount: page.unreadCount,
                  loadingMoreNewer: false,
                  newerError: undefined,
                }
              })
            }
          } catch (error) {
            if (parentRef.current === reqParentId && generation === generationRef.current) {
              const message =
                error instanceof Error
                  ? error.message
                  : i18nRef.current.t('side_chats.error.load_failed')
              const queuedForParent =
                queuedReadRef.current?.targetParentId === reqParentId
                  ? queuedReadRef.current.mode
                  : undefined
              commitSideChatState(stateRef, setState, (current) => {
                if (current.parentSessionId !== reqParentId) return current
                if (reqMode === 'initial') {
                  return { ...current, loadingInitial: false, initialError: message }
                }
                if (reqMode === 'older') {
                  return { ...current, loadingMoreOlder: false, olderError: message }
                }
                if (reqMode === 'newer') {
                  return { ...current, loadingMoreNewer: false, newerError: message }
                }
                return {
                  ...current,
                  loadingMoreOlder: queuedForParent === 'older' ? current.loadingMoreOlder : false,
                  loadingMoreNewer: queuedForParent === 'newer' ? current.loadingMoreNewer : false,
                }
              })
            }
          }
          const queued = queuedReadRef.current
          if (queued && queued.targetParentId === parentRef.current) {
            queuedReadRef.current = undefined
            nextParentId = queued.targetParentId
            if (queued.mode === 'refresh_counts' && !stateRef.current.initialized) {
              nextMode = 'initial'
              nextCursor = undefined
            } else if (queued.mode === 'older') {
              const latestCursor = stateRef.current.nextCursor
              if (!stateRef.current.hasMoreOlder || !latestCursor) {
                commitSideChatState(stateRef, setState, (current) =>
                  current.parentSessionId === nextParentId
                    ? { ...current, loadingMoreOlder: false }
                    : current,
                )
                break
              }
              nextMode = 'older'
              nextCursor = latestCursor
            } else if (queued.mode === 'newer') {
              const latestCursor = stateRef.current.prevCursor
              if (!stateRef.current.hasMoreNewer || !latestCursor) {
                commitSideChatState(stateRef, setState, (current) =>
                  current.parentSessionId === nextParentId
                    ? { ...current, loadingMoreNewer: false }
                    : current,
                )
                break
              }
              nextMode = 'newer'
              nextCursor = latestCursor
            } else {
              nextMode = queued.mode
              nextCursor = queued.cursor
            }
            continue
          }
          break
        }
      } finally {
        inFlightRef.current = false
      }
    },
    [],
  )

  useLayoutEffect(() => {
    runReadRef.current = runRead
  }, [runRead])

  const prevHostKeyRef = useRef(hostKey)
  useEffect(() => {
    if (prevHostKeyRef.current !== hostKey) {
      prevHostKeyRef.current = hostKey
      suppressedIdsRef.current.clear()
    }
    parentRef.current = parentSessionId
    generationRef.current += 1
    queuedReadRef.current = undefined
    headDeltaRowsRef.current = 0
    if (!parentSessionId) return
    void runRead(parentSessionId, 'initial')
  }, [hostKey, parentSessionId, runRead])

  useEffect(() => {
    const wasOpen = previousOpenRef.current
    previousOpenRef.current = listOpen
    if (!listOpen || wasOpen || !parentSessionId) return
    const current = stateRef.current
    if (current.parentSessionId !== parentSessionId) return
    if (!current.initialized || current.initialError) {
      void runRead(parentSessionId, 'initial')
    } else {
      void runRead(parentSessionId, 'refresh_counts')
    }
  }, [listOpen, parentSessionId, runRead])

  const loadOlder = useCallback((): void => {
    const current = stateRef.current
    if (
      !current.parentSessionId ||
      !current.hasMoreOlder ||
      !current.nextCursor ||
      current.loadingInitial ||
      current.loadingMoreOlder ||
      current.loadingMoreNewer
    ) {
      return
    }
    commitSideChatState(stateRef, setState, (prev) =>
      prev.parentSessionId === current.parentSessionId
        ? { ...prev, loadingMoreOlder: true, olderError: undefined }
        : prev,
    )
    void runRead(current.parentSessionId, 'older', current.nextCursor)
  }, [runRead])

  const loadNewer = useCallback((): void => {
    const current = stateRef.current
    if (
      !current.parentSessionId ||
      !current.hasMoreNewer ||
      !current.prevCursor ||
      current.loadingInitial ||
      current.loadingMoreOlder ||
      current.loadingMoreNewer
    ) {
      return
    }
    commitSideChatState(stateRef, setState, (prev) =>
      prev.parentSessionId === current.parentSessionId
        ? { ...prev, loadingMoreNewer: true, newerError: undefined }
        : prev,
    )
    void runRead(current.parentSessionId, 'newer', current.prevCursor)
  }, [runRead])

  const retryInitial = useCallback((): void => {
    const target = parentRef.current
    if (!target) return
    generationRef.current += 1
    queuedReadRef.current = undefined
    commitSideChatState(stateRef, setState, (prev) =>
      prev.parentSessionId === target
        ? {
            ...prev,
            loadingInitial: true,
            loadingMoreOlder: false,
            loadingMoreNewer: false,
            initialError: undefined,
            olderError: undefined,
            newerError: undefined,
          }
        : prev,
    )
    void runRead(target, 'initial')
  }, [runRead])

  const refresh = useCallback((): void => {
    if (!parentRef.current) return
    const current = stateRef.current
    void runRead(
      parentRef.current,
      current.initialized && !current.initialError ? 'refresh_counts' : 'initial',
    )
  }, [runRead])

  const applyCreatedSideChat = useCallback((summary: SideChatSummary): void => {
    commitSideChatState(stateRef, setState, (current) => {
      if (current.parentSessionId !== summary.parentSessionId) return current
      const existing = current.items.find((item) => item.id === summary.id)
      const activeDelta =
        (summary.isRunning || summary.needsAttention ? 1 : 0) -
        (existing && (existing.isRunning || existing.needsAttention) ? 1 : 0)
      const attentionDelta = (summary.needsAttention ? 1 : 0) - (existing?.needsAttention ? 1 : 0)
      const unreadDelta = (summary.hasUnread ? 1 : 0) - (existing?.hasUnread ? 1 : 0)

      if (current.hasMoreNewer && !existing) {
        return {
          ...current,
          activeCount: Math.max(0, current.activeCount + activeDelta),
          attentionCount: Math.max(0, current.attentionCount + attentionDelta),
          unreadCount: Math.max(0, current.unreadCount + unreadDelta),
        }
      }

      const merged = mergeOrderedUnique(current.items, [summary])
      const trimmed = trimResidentWindow(merged, 'tail')
      const didTrimTail = trimmed.trimmedCount > 0 || current.hasMoreOlder
      return {
        ...current,
        items: trimmed.items,
        bytes: trimmed.bytes,
        nextCursor: didTrimTail ? cursorFromSummary(trimmed.items.at(-1)) : current.nextCursor,
        hasMoreOlder: didTrimTail,
        activeCount: Math.max(0, current.activeCount + activeDelta),
        attentionCount: Math.max(0, current.attentionCount + attentionDelta),
        unreadCount: Math.max(0, current.unreadCount + unreadDelta),
        initialized: true,
      }
    })
  }, [])

  const removeSideChat = useCallback(
    (sideChatId: string, options?: { deferRefill?: boolean }): void => {
      const before = stateRef.current
      const targetParentId = before.parentSessionId ?? parentRef.current
      const willEmptyPagedWindow =
        before.items.length === 1 &&
        before.items[0]?.id === sideChatId &&
        (before.hasMoreOlder || before.hasMoreNewer)
      if (options?.deferRefill && targetParentId) {
        let suppressed = suppressedIdsRef.current.get(targetParentId)
        if (!suppressed) {
          suppressed = new Set()
          suppressedIdsRef.current.set(targetParentId, suppressed)
        }
        suppressed.add(sideChatId)
      }
      commitSideChatState(stateRef, setState, (current) => {
        const removed = current.items.find((item) => item.id === sideChatId)
        if (!removed) return current
        const nextItems = current.items.filter((item) => item.id !== sideChatId)
        return {
          ...current,
          items: nextItems,
          bytes: totalSummaryBytes(nextItems),
          nextCursor: current.hasMoreOlder ? cursorFromSummary(nextItems.at(-1)) : null,
          prevCursor: current.hasMoreNewer ? cursorFromSummary(nextItems[0]) : null,
          activeCount: Math.max(
            0,
            current.activeCount - (removed.isRunning || removed.needsAttention ? 1 : 0),
          ),
          attentionCount: Math.max(0, current.attentionCount - (removed.needsAttention ? 1 : 0)),
          unreadCount: Math.max(0, current.unreadCount - (removed.hasUnread ? 1 : 0)),
        }
      })
      if (options?.deferRefill) return
      const currentParentId = parentRef.current
      if (currentParentId && before.parentSessionId === currentParentId) {
        if (willEmptyPagedWindow) {
          void runReadRef.current?.(currentParentId, 'initial')
        } else if (before.hasMoreOlder) {
          void runReadRef.current?.(currentParentId, 'refresh_counts')
        }
      }
    },
    [],
  )

  const settleRemovedSideChat = useCallback(
    (targetParentId: string | undefined, sideChatId: string, discarded: boolean): void => {
      if (targetParentId) {
        const suppressed = suppressedIdsRef.current.get(targetParentId)
        if (suppressed) {
          suppressed.delete(sideChatId)
          if (suppressed.size === 0) suppressedIdsRef.current.delete(targetParentId)
        }
      }
      const currentParentId = parentRef.current
      if (!currentParentId || (targetParentId && targetParentId !== currentParentId)) return
      const current = stateRef.current
      if (current.parentSessionId !== currentParentId) return
      if (!discarded) {
        void runReadRef.current?.(
          currentParentId,
          current.initialized && !current.initialError ? 'refresh_counts' : 'initial',
        )
        return
      }
      if (current.items.length === 0 && (current.hasMoreOlder || current.hasMoreNewer)) {
        void runReadRef.current?.(currentParentId, 'initial')
      } else if (current.hasMoreOlder) {
        void runReadRef.current?.(currentParentId, 'refresh_counts')
      }
    },
    [],
  )

  const updateSideChatFromSession = useCallback(
    (
      session:
        | CollaborationSession
        | (ConversationPatch['session'] & { parentSessionId?: string | null }),
      previewText?: string,
    ): void => {
      const explicitParentId = 'parentSessionId' in session ? session.parentSessionId : undefined
      if (explicitParentId === null) return
      commitSideChatState(stateRef, setState, (current) => {
        if (explicitParentId && current.parentSessionId !== explicitParentId) return current
        if (
          current.parentSessionId &&
          suppressedIdsRef.current.get(current.parentSessionId)?.has(session.id)
        ) {
          return current
        }
        const nextRunning = isRunningStatus(session)
        const nextAttention = isAttentionSession(session)
        const index = current.items.findIndex((item) => item.id === session.id)
        if (index === -1) return current

        const existing = current.items[index]!
        const nextHasUnread =
          'hasUnread' in session
            ? !existing.hasUnread && session.hasUnread && session.updatedAt <= existing.updatedAt
              ? false
              : session.hasUnread
            : existing.hasUnread
        const nextPreview = previewText ?? existing.previewText
        const updated: SideChatSummary = {
          ...existing,
          title: session.title,
          status: session.status,
          isRunning: nextRunning,
          needsAttention: nextAttention,
          hasUnread: nextHasUnread,
          previewText: nextPreview,
          updatedAt: session.updatedAt,
          ...(session.titlePlaceholderKind
            ? { titlePlaceholderKind: session.titlePlaceholderKind }
            : {}),
        }
        if (session.titlePlaceholderKind === undefined) {
          delete updated.titlePlaceholderKind
        }
        if (
          existing.title === updated.title &&
          existing.titlePlaceholderKind === updated.titlePlaceholderKind &&
          existing.status === updated.status &&
          existing.isRunning === updated.isRunning &&
          existing.needsAttention === updated.needsAttention &&
          existing.hasUnread === updated.hasUnread &&
          existing.previewText === updated.previewText &&
          existing.updatedAt === updated.updatedAt
        ) {
          return current
        }

        const nextItems = current.items.map((item) => (item.id === session.id ? updated : item))
        const trimmed = trimResidentWindow(nextItems, 'tail')
        const activeDelta =
          (nextRunning || nextAttention ? 1 : 0) -
          (existing.isRunning || existing.needsAttention ? 1 : 0)
        const attentionDelta = (nextAttention ? 1 : 0) - (existing.needsAttention ? 1 : 0)
        const unreadDelta = (nextHasUnread ? 1 : 0) - (existing.hasUnread ? 1 : 0)

        return {
          ...current,
          items: trimmed.items,
          bytes: trimmed.bytes,
          nextCursor:
            trimmed.trimmedCount > 0 ? cursorFromSummary(trimmed.items.at(-1)) : current.nextCursor,
          hasMoreOlder: current.hasMoreOlder || trimmed.trimmedCount > 0,
          activeCount: Math.max(0, current.activeCount + activeDelta),
          attentionCount: Math.max(0, current.attentionCount + attentionDelta),
          unreadCount: Math.max(0, current.unreadCount + unreadDelta),
        }
      })
    },
    [],
  )

  useEffect(() => {
    let presenceTimer: number | undefined
    const scheduleRefresh = (): void => {
      const targetParentId = parentRef.current
      if (!targetParentId || presenceTimer !== undefined) return
      presenceTimer = window.setTimeout(() => {
        presenceTimer = undefined
        const currentParentId = parentRef.current
        if (
          currentParentId &&
          stateRef.current.parentSessionId === currentParentId &&
          stateRef.current.initialized &&
          !stateRef.current.initialError
        ) {
          void runReadRef.current?.(currentParentId, 'refresh_counts')
        }
      }, 120)
    }
    const removeConversation = window.pact?.onConversationChanged?.((patch) => {
      const session = patch.session
      if (session.id === parentRef.current) return
      if (stateRef.current.items.some((item) => item.id === session.id)) {
        const latestText = patch.messages
          .toReversed()
          .map((change) =>
            change.mode === 'replace' && !change.message.historicalBackgroundReport
              ? change.text?.trim()
              : undefined,
          )
          .find((text): text is string => Boolean(text))
        const collapsed = latestText?.replace(/\s+/gu, ' ').trim()
        const normalizedPreview = collapsed ? trimSurrogateSafePreview(collapsed, 240) : undefined
        updateSideChatFromSession(session, normalizedPreview)
      }
    })
    const removePresence = window.pact?.onNativePresenceChanged?.(() => {
      scheduleRefresh()
    })
    return () => {
      if (presenceTimer !== undefined) window.clearTimeout(presenceTimer)
      removeConversation?.()
      removePresence?.()
    }
  }, [updateSideChatFromSession])

  const consumeHeadDelta = useCallback((): number => {
    const delta = headDeltaRowsRef.current
    headDeltaRowsRef.current = 0
    return delta
  }, [])

  return {
    items: state.items,
    residentBytes: state.bytes,
    hasMoreOlder: state.hasMoreOlder,
    hasMoreNewer: state.hasMoreNewer,
    activeCount: state.activeCount,
    attentionCount: state.attentionCount,
    unreadCount: state.unreadCount,
    initialized: state.initialized,
    loadingInitial: state.loadingInitial,
    loadingMoreOlder: state.loadingMoreOlder,
    loadingMoreNewer: state.loadingMoreNewer,
    initialError: state.initialError,
    olderError: state.olderError,
    newerError: state.newerError,
    loadOlder,
    loadNewer,
    retryInitial,
    refresh,
    applyCreatedSideChat,
    removeSideChat,
    settleRemovedSideChat,
    updateSideChatFromSession,
    consumeHeadDelta,
  }
}
