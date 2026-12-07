import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'

import type { WorkspaceFileSearchHit } from '@pact/contracts'
import type { I18nRuntime } from '@pact/i18n'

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
const FILE_MENTION_MAX_RESULTS = 12
const MAX_MRU_SESSIONS = 16
const MAX_MRU_FILES_PER_SESSION = 20
const EMPTY_FILE_HITS: readonly WorkspaceFileSearchHit[] = []

const recentFilesBySession = new Map<string, string[]>()

/** Records a recently viewed or cited relative path for zero-query `@` prioritization. */
export function recordWorkspaceRecentFile(sessionId: string | undefined, rawPath: string): void {
  if (!sessionId) return
  const normalized = rawPath.replaceAll('\\', '/').replace(/^\.\//u, '').trim()
  if (!normalized) return
  const existing = recentFilesBySession.get(sessionId) ?? []
  const next = [normalized, ...existing.filter((item) => item !== normalized)].slice(
    0,
    MAX_MRU_FILES_PER_SESSION,
  )
  recentFilesBySession.delete(sessionId)
  recentFilesBySession.set(sessionId, next)
  while (recentFilesBySession.size > MAX_MRU_SESSIONS) {
    const oldest = recentFilesBySession.keys().next().value
    if (oldest === undefined) break
    recentFilesBySession.delete(oldest)
  }
}

export function getWorkspaceRecentFiles(sessionId: string | undefined): readonly string[] {
  if (!sessionId) return []
  return recentFilesBySession.get(sessionId) ?? []
}

export interface WorkspaceFileMentionSearchState {
  readonly hits: readonly WorkspaceFileSearchHit[]
  readonly loading: boolean
  /** True while debouncing or fetching a newer query: retains prior hits dimmed to prevent flicker. */
  readonly stale: boolean
  readonly settled: boolean
}

/**
 * Anti-flicker workspace file search state machine for the Composer `@` popover:
 * - Zero subscriptions and zero IPC while closed.
 * - Immediate fetch on empty query (`@`), 120ms debounce while typing.
 * - Retains last settled hits while debouncing/loading (`stale = true`) to prevent layout jump.
 * - Enforces a 3s timeout and monotonic sequence fence so stale responses never overwrite state.
 */
export function useWorkspaceFileMentionSearch(input: {
  readonly open: boolean
  readonly projectId: string | undefined
  readonly sessionId: string | undefined
  readonly query: string
}): WorkspaceFileMentionSearchState {
  const { open, projectId, sessionId, query } = input
  const [state, setState] = useState<{
    readonly scopeKey: string
    readonly settledQuery: string | undefined
    readonly hits: readonly WorkspaceFileSearchHit[]
    readonly loading: boolean
  }>({
    scopeKey: '',
    settledQuery: undefined,
    hits: [],
    loading: false,
  })
  const requestSeqRef = useRef(0)
  const scopeKey = `${projectId ?? ''}:${sessionId ?? ''}`
  const bridgeAvailable =
    typeof window !== 'undefined' && typeof window.pact?.searchWorkspaceFiles === 'function'

  useEffect(() => {
    if (!open || !projectId || !bridgeAvailable) {
      requestSeqRef.current += 1
      return undefined
    }
    let cancelled = false
    const trimmed = query.trim()
    const delayMs = trimmed.length === 0 ? 0 : FILE_MENTION_DEBOUNCE_MS
    let timeoutId: number | undefined

    const run = async (): Promise<void> => {
      const seq = ++requestSeqRef.current
      setState((current) => ({
        scopeKey,
        settledQuery: current.scopeKey === scopeKey ? current.settledQuery : undefined,
        hits: current.scopeKey === scopeKey ? current.hits : [],
        loading: true,
      }))
      timeoutId = window.setTimeout(() => {
        if (cancelled || requestSeqRef.current !== seq) return
        cancelled = true
        setState({
          scopeKey,
          settledQuery: trimmed,
          hits: [],
          loading: false,
        })
      }, FILE_MENTION_TIMEOUT_MS)

      try {
        const result = await window.pact.searchWorkspaceFiles?.({
          projectId,
          ...(sessionId ? { activeSessionId: sessionId } : {}),
          query: trimmed,
          limit: FILE_MENTION_MAX_RESULTS,
        })
        if (cancelled || requestSeqRef.current !== seq) return
        if (result?.ok) {
          setState({
            scopeKey,
            settledQuery: trimmed,
            hits: result.value.hits,
            loading: false,
          })
        } else {
          setState({
            scopeKey,
            settledQuery: trimmed,
            hits: [],
            loading: false,
          })
        }
      } catch {
        if (cancelled || requestSeqRef.current !== seq) return
        setState({
          scopeKey,
          settledQuery: trimmed,
          hits: [],
          loading: false,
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
  }, [open, projectId, sessionId, query, scopeKey, bridgeAvailable])

  const trimmed = query.trim()
  const aligned = open && Boolean(projectId) && bridgeAvailable && state.scopeKey === scopeKey
  const settled = aligned && state.settledQuery === trimmed && !state.loading
  const loading =
    open &&
    Boolean(projectId) &&
    bridgeAvailable &&
    (!aligned || state.loading || state.settledQuery !== trimmed)
  const rawHits = aligned ? state.hits : EMPTY_FILE_HITS

  const hits = useMemo(() => {
    if (!aligned || trimmed.length > 0 || rawHits.length === 0) return rawHits
    const recent = getWorkspaceRecentFiles(sessionId)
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
  }, [aligned, trimmed, rawHits, sessionId])

  return {
    hits,
    loading,
    stale: loading && hits.length > 0,
    settled,
  }
}

export function useComposerWorkspaceActions(input: {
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
      clearMentionMenu()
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
      recordWorkspaceRecentFile(sessionId, normalized)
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
