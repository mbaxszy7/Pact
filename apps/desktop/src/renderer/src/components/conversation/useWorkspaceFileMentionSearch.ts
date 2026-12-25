import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'

import type { I18nRuntime } from '@pact/i18n'

import {
  REMOTE_RPC_TIMEOUT_MS,
  WORKSPACE_FILE_MENTION_MAX_RESULTS,
  type WorkspaceFileSearchHit,
} from '@pact/contracts'

import type { ComposerEditorHandle } from './ComposerEditor'
import type { MentionQuery } from './conversation-view-helpers'
import type { ComposerEdit } from './useSkillComposer'

import {
  extractComposerFileMentions,
  formatWorkspaceFileMentionToken,
  MAX_COMPOSER_FILE_MENTIONS,
  normalizeWorkspaceFilePath,
  type ComposerDocument,
} from './composer-document'

const FILE_MENTION_DEBOUNCE_MS = 120
const FILE_MENTION_TIMEOUT_MS = 3_000
export const INLINE_FILE_MENTION_MAX_RESULTS = 6
const MAX_MRU_SESSIONS = 16
const MAX_MRU_FILES_PER_SESSION = 20
const EMPTY_FILE_HITS: readonly WorkspaceFileSearchHit[] = []

const FILES_CATEGORY_KEYWORDS = ['file', 'files', 'path', 'paths', '文件', '路径'] as const

export function matchesFilesCategoryQuery(rawQuery: string): boolean {
  const query = rawQuery.trim().toLowerCase()
  if (!query) return true
  return FILES_CATEGORY_KEYWORDS.some(
    (keyword) => keyword.startsWith(query) || (query.length >= 2 && keyword.includes(query)),
  )
}

const recentFilesBySession = new Map<string, string[]>()

export function clearWorkspaceFileMentionCache(): void {
  recentFilesBySession.clear()
}

function mruSessionKey(hostKey: string, sessionId: string): string {
  return `${hostKey}:${sessionId}`
}

/** Records a recently viewed or cited relative path for zero-query `@` prioritization. */
export function recordWorkspaceRecentFile(
  sessionId: string | undefined,
  rawPath: string,
  hostKey = 'local',
): void {
  if (!sessionId) return
  const normalized = rawPath.replaceAll('\\', '/').replace(/^\.\//u, '').trim()
  if (!normalized) return
  const key = mruSessionKey(hostKey, sessionId)
  const existing = recentFilesBySession.get(key) ?? []
  const next = [normalized, ...existing.filter((item) => item !== normalized)].slice(
    0,
    MAX_MRU_FILES_PER_SESSION,
  )
  recentFilesBySession.delete(key)
  recentFilesBySession.set(key, next)
  while (recentFilesBySession.size > MAX_MRU_SESSIONS) {
    const oldest = recentFilesBySession.keys().next().value
    if (oldest === undefined) break
    recentFilesBySession.delete(oldest)
  }
}

function getWorkspaceRecentFiles(
  hostKey: string,
  sessionId: string | undefined,
): readonly string[] {
  if (!sessionId) return []
  return recentFilesBySession.get(mruSessionKey(hostKey, sessionId)) ?? []
}

export interface WorkspaceFileMentionSearchState {
  readonly hits: readonly WorkspaceFileSearchHit[]
  readonly loading: boolean
  /** True while debouncing or fetching a newer query: retains prior hits dimmed to prevent flicker. */
  readonly stale: boolean
  readonly settled: boolean
  readonly failed: boolean
  readonly retry: () => void
}

/**
 * Anti-flicker workspace file search state machine for the Composer `@` popover:
 * - Zero subscriptions and zero IPC while closed.
 * - Immediate fetch on empty query, 120ms debounce while typing.
 * - Retains last settled hits while debouncing/loading (`stale = true`) to prevent layout jump.
 * - Host-scoped MRU & timeout (3s local / 18s remote) + explicit retryable failure state.
 */
export function useWorkspaceFileMentionSearch(input: {
  readonly open: boolean
  readonly hostKey?: string | undefined
  readonly projectId: string | undefined
  readonly sessionId: string | undefined
  readonly query: string
  readonly limit?: number | undefined
}): WorkspaceFileMentionSearchState {
  const { open, hostKey = 'local', projectId, sessionId, query, limit } = input
  const timeoutMs = hostKey.startsWith('remote:')
    ? REMOTE_RPC_TIMEOUT_MS.read
    : FILE_MENTION_TIMEOUT_MS
  const maxResults = Math.min(
    WORKSPACE_FILE_MENTION_MAX_RESULTS,
    Math.max(1, limit ?? WORKSPACE_FILE_MENTION_MAX_RESULTS),
  )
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
    readonly hits: readonly WorkspaceFileSearchHit[]
    readonly loading: boolean
    readonly failed: boolean
  }>({
    scopeKey: '',
    settledQuery: undefined,
    hits: [],
    loading: false,
    failed: false,
  })
  const requestSeqRef = useRef(0)
  const trimmed = query.trim()
  const scopeKey = `${hostKey}:${projectId ?? ''}:${sessionId ?? ''}:${maxResults}:${openCycle}`
  const bridgeAvailable =
    typeof window !== 'undefined' && typeof window.pact?.searchWorkspaceFiles === 'function'

  const retry = useCallback((): void => {
    retryImmediateRef.current = true
    setState((current) => ({
      scopeKey,
      settledQuery: current.scopeKey === scopeKey ? current.settledQuery : undefined,
      hits: [],
      loading: true,
      failed: false,
    }))
    setRetryNonce((value) => value + 1)
  }, [scopeKey])

  useEffect(() => {
    if (!open || !projectId || !bridgeAvailable) {
      requestSeqRef.current += 1
      retryImmediateRef.current = false
      return undefined
    }
    let cancelled = false
    const immediate = trimmed.length === 0 || (retryNonce > 0 && retryImmediateRef.current)
    retryImmediateRef.current = false
    const delayMs = immediate ? 0 : FILE_MENTION_DEBOUNCE_MS
    let timeoutId: number | undefined

    const run = async (): Promise<void> => {
      const seq = ++requestSeqRef.current
      setState((current) => ({
        scopeKey,
        settledQuery: current.scopeKey === scopeKey ? current.settledQuery : undefined,
        hits: current.scopeKey === scopeKey ? current.hits : [],
        loading: true,
        failed: false,
      }))
      timeoutId = window.setTimeout(() => {
        if (cancelled || requestSeqRef.current !== seq) return
        cancelled = true
        setState({
          scopeKey,
          settledQuery: trimmed,
          hits: [],
          loading: false,
          failed: true,
        })
      }, timeoutMs)

      try {
        const result = await window.pact.searchWorkspaceFiles?.({
          projectId,
          ...(sessionId ? { activeSessionId: sessionId } : {}),
          query: trimmed,
          limit: maxResults,
        })
        if (cancelled || requestSeqRef.current !== seq) return
        if (result?.ok) {
          setState({
            scopeKey,
            settledQuery: trimmed,
            hits: result.value.hits,
            loading: false,
            failed: false,
          })
        } else {
          setState({
            scopeKey,
            settledQuery: trimmed,
            hits: [],
            loading: false,
            failed: true,
          })
        }
      } catch {
        if (cancelled || requestSeqRef.current !== seq) return
        setState({
          scopeKey,
          settledQuery: trimmed,
          hits: [],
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
    bridgeAvailable,
    maxResults,
    timeoutMs,
    retryNonce,
  ])

  const aligned = open && Boolean(projectId) && bridgeAvailable && state.scopeKey === scopeKey
  const settled = aligned && state.settledQuery === trimmed && !state.loading
  const loading =
    open &&
    Boolean(projectId) &&
    bridgeAvailable &&
    (!aligned || state.loading || state.settledQuery !== trimmed)
  const failed = settled && state.failed
  const rawHits = aligned ? state.hits : EMPTY_FILE_HITS

  const hits = useMemo(() => {
    if (!aligned || trimmed.length > 0 || rawHits.length === 0) return rawHits
    const recent = getWorkspaceRecentFiles(hostKey, sessionId)
    if (recent.length === 0) return rawHits
    const recentRank = new Map(recent.map((path, index) => [path, index]))
    return [...rawHits].toSorted((a, b) => {
      const aChanged = a.gitStatus !== undefined ? 0 : 1
      const bChanged = b.gitStatus !== undefined ? 0 : 1
      if (aChanged !== bChanged) return aChanged - bChanged
      const aMru = recentRank.get(a.path) ?? Number.MAX_SAFE_INTEGER
      const bMru = recentRank.get(b.path) ?? Number.MAX_SAFE_INTEGER
      if (aMru !== bMru) return aMru - bMru
      return 0
    })
  }, [aligned, trimmed, rawHits, hostKey, sessionId])

  return {
    hits,
    loading,
    stale: loading && hits.length > 0,
    settled,
    failed,
    retry,
  }
}

export function useComposerWorkspaceActions(input: {
  readonly hostKey?: string | undefined
  readonly sessionId: string
  readonly composerRef: RefObject<ComposerEditorHandle | null>
  readonly editorValue: ComposerDocument
  readonly composerDisabled: boolean
  readonly inputTakeover: boolean
  readonly mentionQuery: MentionQuery | undefined
  readonly dismissMentionMenu: () => void
  readonly clearMentionMenu: () => void
  readonly documentAfterEdits: (edits: ComposerEdit[]) => ComposerDocument | undefined
  readonly onNotice: (message: string) => void
  readonly t: I18nRuntime['t']
}): {
  readonly chooseFileMention: (hit: WorkspaceFileSearchHit) => void
  readonly triggerMentionButton: () => void
} {
  const {
    hostKey = 'local',
    sessionId,
    composerRef,
    editorValue,
    composerDisabled,
    inputTakeover,
    mentionQuery,
    dismissMentionMenu,
    clearMentionMenu,
    documentAfterEdits,
    onNotice,
    t,
  } = input

  const chooseFileMention = (hit: WorkspaceFileSearchHit): void => {
    if (!mentionQuery) return
    const current = composerRef.current?.document() ?? editorValue
    const normalized = normalizeWorkspaceFilePath(hit.path)
    const existing = extractComposerFileMentions(current.text, { requireTrailingSpace: false })
    if (
      !existing.some((entry) => normalizeWorkspaceFilePath(entry.path) === normalized) &&
      existing.length >= MAX_COMPOSER_FILE_MENTIONS
    ) {
      onNotice(t('conversation.mention.limit_reached', { max: MAX_COMPOSER_FILE_MENTIONS }))
      dismissMentionMenu()
      composerRef.current?.focus()
      return
    }
    const suffix = current.text.slice(mentionQuery.end)
    const insertion = `${formatWorkspaceFileMentionToken(normalized)}${suffix.length === 0 || !/^\s/u.test(suffix) ? ' ' : ''}`
    const edits: ComposerEdit[] = [
      { start: mentionQuery.start, end: mentionQuery.end, text: insertion },
    ]
    try {
      const next = documentAfterEdits(edits)
      if (!next) return
      const cursor = mentionQuery.start + insertion.length
      composerRef.current?.focus()
      composerRef.current?.apply(next, { start: cursor, end: cursor }, edits)
      recordWorkspaceRecentFile(sessionId, normalized, hostKey)
    } catch (editError) {
      composerRef.current?.refuseEdit(
        editError instanceof Error ? editError.message : t('conversation.composer.mention_failed'),
      )
      return
    }
    clearMentionMenu()
  }

  const triggerMentionButton = (): void => {
    if (composerDisabled || inputTakeover) return
    if (mentionQuery) {
      dismissMentionMenu()
      return
    }
    const current = composerRef.current?.document() ?? editorValue
    const range = composerRef.current?.selection() ?? {
      start: current.text.length,
      end: current.text.length,
    }
    const insertion =
      range.start > 0 && !/\s$/u.test(current.text.slice(0, range.start)) ? ' @' : '@'
    const edits: ComposerEdit[] = [{ start: range.start, end: range.end, text: insertion }]
    try {
      const next = documentAfterEdits(edits)
      if (!next) return
      const cursor = range.start + insertion.length
      composerRef.current?.focus()
      composerRef.current?.apply(next, { start: cursor, end: cursor }, edits)
    } catch {
      // Ignore refused edit at capacity.
    }
  }

  return { chooseFileMention, triggerMentionButton }
}
