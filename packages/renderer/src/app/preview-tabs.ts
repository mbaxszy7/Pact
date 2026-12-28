import type { ProjectFile, ProjectImage, ProjectPreviewRootScope } from '@pact/contracts'

import {
  getProjectImageResidentBytes,
  isConnectionBoundProjectImage,
  isLocalImagePath,
  isLocalSvgImagePath,
} from '@pact/contracts'

import type { ProjectFileTarget } from '../components/conversation/MessageMarkdown'
import type { RichPreviewPayload } from '../components/conversation/rich-media/rich-media-types'
import type { HtmlViewportMode } from '../components/project-file/ProjectHtmlViewer'

import { richPreviewPayloadKey } from '../components/conversation/rich-media/RichPreviewInspectorPanel'

export const MAX_PREVIEW_TABS_PER_SESSION = 8
export const MAX_PREVIEW_TAB_SESSIONS = 16
export const MAX_PREVIEW_SESSION_RESIDENT_BYTES = 12 * 1024 * 1024
export const MAX_PREVIEW_WORKBENCH_RESIDENT_BYTES = 24 * 1024 * 1024
export const MAX_RICH_BLOCK_RESIDENT_BYTES = 8 * 1024 * 1024
export const PREVIEW_TAB_IDLE_TTL_MS = 5 * 60 * 1000

export type PreviewTabKind = 'file' | 'image' | 'rich-block'
export type PreviewTabViewMode = 'preview' | 'code'

export interface PreviewTab {
  readonly id: string
  readonly sessionId: string
  readonly kind: PreviewTabKind
  readonly title: string
  readonly subtitle: string
  readonly pinned: boolean
  readonly transient?: boolean | undefined
  readonly lastAccessedAt: number
  readonly requestId?: number | undefined
  readonly loading: boolean
  readonly error?: string | undefined
  readonly target?: ProjectFileTarget | undefined
  readonly file?: ProjectFile | undefined
  readonly image?: ProjectImage | undefined
  readonly richPayload?: RichPreviewPayload | undefined
  readonly viewMode?: PreviewTabViewMode | undefined
  readonly htmlViewport: HtmlViewportMode
  readonly dirtyOnDisk: boolean
  readonly reloadNonce: number
  readonly sideChatBackId?: string | undefined
  /** Set when a remote streamed image tab was invalidated/failed due to disconnect and awaits reconnect recovery. */
  readonly pendingRemoteReconnect?: boolean | undefined
  readonly pendingRemoteHostKey?: string | undefined
}

export interface PreviewWorkbenchState {
  readonly tabsBySession: Readonly<Record<string, readonly PreviewTab[]>>
  readonly activeTabIdBySession: Readonly<Record<string, string | undefined>>
  readonly sessionOrder: readonly string[]
}

export const EMPTY_PREVIEW_WORKBENCH_STATE: PreviewWorkbenchState = {
  tabsBySession: {},
  activeTabIdBySession: {},
  sessionOrder: [],
}

function baseNameOf(path: string): string {
  const cleaned = path.replace(/^\[[^\]]+\]\s*/u, '')
  const parts = cleaned.split(/[\\/]/u).filter(Boolean)
  return parts.at(-1) ?? path
}

export function normalizePreviewTargetKey(path: string): string {
  return path.trim().replaceAll('\\', '/')
}

function rootScopeTag(rootScope?: ProjectPreviewRootScope): string {
  if (!rootScope) return 'current'
  return rootScope.kind === 'main' ? 'main' : `wt:${rootScope.worktreeId}`
}

export function buildFilePreviewTabId(
  sessionId: string,
  kind: 'file' | 'image',
  path: string,
  rootScope?: ProjectPreviewRootScope,
): string {
  const scopePrefix = rootScope ? `${rootScopeTag(rootScope)}:` : ''
  return `${kind}:${sessionId}:${scopePrefix}${normalizePreviewTargetKey(path)}`
}

export function buildRichPreviewTabId(sessionId: string, payload: RichPreviewPayload): string {
  return `rich:${sessionId}:${richPreviewPayloadKey(payload)}`
}

export function inferPreviewTabDefaultViewMode(
  target: ProjectFileTarget,
): PreviewTabViewMode | undefined {
  if (target.initialView === 'code' || target.lineStart !== undefined) return 'code'
  if (target.initialView === 'preview') return 'preview'
  const cleanPath = target.path.trim()
  if (/\.html?$/iu.test(cleanPath)) return 'preview'
  if (/\.mdx?$/iu.test(cleanPath)) return 'preview'
  if (isLocalSvgImagePath(cleanPath, { literalPath: !/^file:/iu.test(cleanPath) })) return 'preview'
  return undefined
}

export function previewTabKindBadge(
  tab: Pick<PreviewTab, 'kind' | 'title' | 'file' | 'richPayload'>,
): 'html' | 'md' | 'svg' | 'image' | 'binary' | 'mermaid' | 'chart' | 'code' {
  if (tab.kind === 'image') return 'image'
  if (tab.kind === 'rich-block') {
    if (tab.richPayload?.kind === 'html') return 'html'
    if (tab.richPayload?.kind === 'mermaid') return 'mermaid'
    if (tab.richPayload?.kind === 'chart') return 'chart'
    return 'svg'
  }
  if (tab.file?.binaryFallback) return 'binary'
  const path = tab.file?.relativePath ?? tab.title
  if (/\.html?$/iu.test(path)) return 'html'
  if (/\.mdx?$/iu.test(path)) return 'md'
  if (isLocalSvgImagePath(path, { literalPath: true })) return 'svg'
  if (isLocalImagePath(path, { literalPath: true })) return 'image'
  return 'code'
}

function touchSessionOrder(order: readonly string[], sessionId: string): string[] {
  const next = order.filter((id) => id !== sessionId)
  next.push(sessionId)
  return next
}

export function estimatePreviewTabPayloadBytes(tab: PreviewTab): number {
  let bytes = 0
  if (tab.file) {
    bytes += tab.file.content.length * 2
  }
  if (tab.image) {
    bytes += getProjectImageResidentBytes(tab.image)
  }
  if (tab.richPayload) {
    bytes += tab.richPayload.code.length * 2
  }
  return bytes
}

export function estimateWorkbenchResidentBytes(state: PreviewWorkbenchState): number {
  let total = 0
  for (const sessionId of state.sessionOrder) {
    const tabs = state.tabsBySession[sessionId]
    if (!tabs) continue
    for (const tab of tabs) {
      total += estimatePreviewTabPayloadBytes(tab)
    }
  }
  return total
}

export function isPreviewTabDehydrated(tab: PreviewTab): boolean {
  return (
    tab.kind !== 'rich-block' &&
    Boolean(tab.target) &&
    !tab.file &&
    !tab.image &&
    !tab.loading &&
    !tab.error
  )
}

function dehydrateTabPayload(tab: PreviewTab): PreviewTab {
  if (tab.kind === 'rich-block' || (!tab.file && !tab.image)) return tab
  return {
    ...tab,
    file: undefined,
    image: undefined,
  }
}

function pruneSessionMap(state: PreviewWorkbenchState): PreviewWorkbenchState {
  if (state.sessionOrder.length <= MAX_PREVIEW_TAB_SESSIONS) return state
  const keepSet = new Set(state.sessionOrder.slice(-MAX_PREVIEW_TAB_SESSIONS))
  const nextTabs: Record<string, readonly PreviewTab[]> = {}
  const nextActive: Record<string, string | undefined> = {}
  for (const id of keepSet) {
    const tabs = state.tabsBySession[id]
    if (tabs) nextTabs[id] = tabs
    const active = state.activeTabIdBySession[id]
    if (active) nextActive[id] = active
  }
  return {
    tabsBySession: nextTabs,
    activeTabIdBySession: nextActive,
    sessionOrder: state.sessionOrder.filter((id) => keepSet.has(id)),
  }
}

function enforceWorkbenchMemoryBudgets(
  state: PreviewWorkbenchState,
  activeSessionId: string | undefined,
  now: number,
): PreviewWorkbenchState {
  const nextTabsBySession: Record<string, PreviewTab[]> = {}
  const nextActiveBySession: Record<string, string | undefined> = { ...state.activeTabIdBySession }
  const sessionIds = state.sessionOrder.filter((id) => (state.tabsBySession[id]?.length ?? 0) > 0)
  let changed = false

  for (const sid of sessionIds) {
    const tabs = state.tabsBySession[sid] ?? []
    nextTabsBySession[sid] = [...tabs]
  }

  const displayedTabId = activeSessionId ? nextActiveBySession[activeSessionId] : undefined
  const isDisplayed = (sid: string, tab: PreviewTab): boolean =>
    sid === activeSessionId && tab.id === displayedTabId

  // 1. Idle TTL sweep: dehydrate reloadable payloads and evict non-displayed expired rich blocks.
  for (const sid of sessionIds) {
    const tabs = nextTabsBySession[sid]!
    for (let i = tabs.length - 1; i >= 0; i -= 1) {
      const tab = tabs[i]!
      if (isDisplayed(sid, tab)) continue
      if (now - tab.lastAccessedAt < PREVIEW_TAB_IDLE_TTL_MS) continue
      if (tab.kind === 'rich-block') {
        tabs.splice(i, 1)
        changed = true
      } else if (tab.file || tab.image) {
        tabs[i] = dehydrateTabPayload(tab)
        changed = true
      }
    }
  }

  // 2. Per-session byte cap: dehydrate oldest non-active reloadable tabs first, then evict rich blocks.
  for (const sid of sessionIds) {
    const tabs = nextTabsBySession[sid]!
    const activeId = nextActiveBySession[sid]
    let sessionBytes = tabs.reduce((sum, tab) => sum + estimatePreviewTabPayloadBytes(tab), 0)
    while (sessionBytes > MAX_PREVIEW_SESSION_RESIDENT_BYTES) {
      let bestIdx = -1
      let bestPinned = true
      let oldestTs = Number.POSITIVE_INFINITY
      // Pass A: reloadable non-active tabs with resident payload
      for (let i = 0; i < tabs.length; i += 1) {
        const candidate = tabs[i]!
        if (candidate.id === activeId || candidate.kind === 'rich-block') continue
        const bytes = estimatePreviewTabPayloadBytes(candidate)
        if (bytes <= 0) continue
        if (
          bestIdx < 0 ||
          (bestPinned && !candidate.pinned) ||
          (bestPinned === candidate.pinned && candidate.lastAccessedAt < oldestTs)
        ) {
          bestIdx = i
          bestPinned = candidate.pinned
          oldestTs = candidate.lastAccessedAt
        }
      }
      if (bestIdx >= 0) {
        const victim = tabs[bestIdx]!
        sessionBytes -= estimatePreviewTabPayloadBytes(victim)
        tabs[bestIdx] = dehydrateTabPayload(victim)
        changed = true
        continue
      }
      // Pass B: evict oldest non-active rich-block tab when rich blocks alone exceed session budget
      for (let i = 0; i < tabs.length; i += 1) {
        const candidate = tabs[i]!
        if (candidate.id === activeId || candidate.kind !== 'rich-block') continue
        if (
          bestIdx < 0 ||
          (bestPinned && !candidate.pinned) ||
          (bestPinned === candidate.pinned && candidate.lastAccessedAt < oldestTs)
        ) {
          bestIdx = i
          bestPinned = candidate.pinned
          oldestTs = candidate.lastAccessedAt
        }
      }
      if (bestIdx < 0) break
      const victim = tabs[bestIdx]!
      sessionBytes -= estimatePreviewTabPayloadBytes(victim)
      tabs.splice(bestIdx, 1)
      changed = true
    }
  }

  // 3. Global non-reloadable rich-block cap (prefer evicting background sessions, then unpinned).
  const computeTotalRichBytes = (): number => {
    let total = 0
    for (const sid of sessionIds) {
      for (const tab of nextTabsBySession[sid]!) {
        if (tab.kind === 'rich-block') total += estimatePreviewTabPayloadBytes(tab)
      }
    }
    return total
  }
  let totalRichBytes = computeTotalRichBytes()
  while (totalRichBytes > MAX_RICH_BLOCK_RESIDENT_BYTES) {
    let victim:
      | { sid: string; idx: number; isBgSession: boolean; pinned: boolean; ts: number }
      | undefined
    for (const sid of sessionIds) {
      const tabs = nextTabsBySession[sid]!
      const isBgSession = sid !== activeSessionId
      for (let i = 0; i < tabs.length; i += 1) {
        const tab = tabs[i]!
        if (tab.kind !== 'rich-block' || isDisplayed(sid, tab)) continue
        if (
          !victim ||
          (isBgSession && !victim.isBgSession) ||
          (isBgSession === victim.isBgSession && !tab.pinned && victim.pinned) ||
          (isBgSession === victim.isBgSession &&
            tab.pinned === victim.pinned &&
            tab.lastAccessedAt < victim.ts)
        ) {
          victim = { sid, idx: i, isBgSession, pinned: tab.pinned, ts: tab.lastAccessedAt }
        }
      }
    }
    if (!victim) break
    const tabs = nextTabsBySession[victim.sid]!
    totalRichBytes -= estimatePreviewTabPayloadBytes(tabs[victim.idx]!)
    tabs.splice(victim.idx, 1)
    changed = true
  }

  // 4. Global resident byte budget across all sessions: dehydrate reloadable payloads first,
  // prioritizing background sessions over the active session, then evict rich blocks if still over.
  let totalBytes = 0
  for (const sid of sessionIds) {
    for (const tab of nextTabsBySession[sid]!) {
      totalBytes += estimatePreviewTabPayloadBytes(tab)
    }
  }
  while (totalBytes > MAX_PREVIEW_WORKBENCH_RESIDENT_BYTES) {
    let reloadVictim:
      | { sid: string; idx: number; isBgSession: boolean; pinned: boolean; ts: number }
      | undefined
    for (const sid of sessionIds) {
      const tabs = nextTabsBySession[sid]!
      const isBgSession = sid !== activeSessionId
      for (let i = 0; i < tabs.length; i += 1) {
        const tab = tabs[i]!
        if (tab.kind === 'rich-block' || isDisplayed(sid, tab)) continue
        if (estimatePreviewTabPayloadBytes(tab) <= 0) continue
        if (
          !reloadVictim ||
          (isBgSession && !reloadVictim.isBgSession) ||
          (isBgSession === reloadVictim.isBgSession && !tab.pinned && reloadVictim.pinned) ||
          (isBgSession === reloadVictim.isBgSession &&
            tab.pinned === reloadVictim.pinned &&
            tab.lastAccessedAt < reloadVictim.ts)
        ) {
          reloadVictim = { sid, idx: i, isBgSession, pinned: tab.pinned, ts: tab.lastAccessedAt }
        }
      }
    }
    if (reloadVictim) {
      const tabs = nextTabsBySession[reloadVictim.sid]!
      const tab = tabs[reloadVictim.idx]!
      totalBytes -= estimatePreviewTabPayloadBytes(tab)
      tabs[reloadVictim.idx] = dehydrateTabPayload(tab)
      changed = true
      continue
    }

    let richVictim:
      | { sid: string; idx: number; isBgSession: boolean; pinned: boolean; ts: number }
      | undefined
    for (const sid of sessionIds) {
      const tabs = nextTabsBySession[sid]!
      const isBgSession = sid !== activeSessionId
      for (let i = 0; i < tabs.length; i += 1) {
        const tab = tabs[i]!
        if (tab.kind !== 'rich-block' || isDisplayed(sid, tab)) continue
        if (
          !richVictim ||
          (isBgSession && !richVictim.isBgSession) ||
          (isBgSession === richVictim.isBgSession && !tab.pinned && richVictim.pinned) ||
          (isBgSession === richVictim.isBgSession &&
            tab.pinned === richVictim.pinned &&
            tab.lastAccessedAt < richVictim.ts)
        ) {
          richVictim = { sid, idx: i, isBgSession, pinned: tab.pinned, ts: tab.lastAccessedAt }
        }
      }
    }
    if (!richVictim) break
    const tabs = nextTabsBySession[richVictim.sid]!
    totalBytes -= estimatePreviewTabPayloadBytes(tabs[richVictim.idx]!)
    tabs.splice(richVictim.idx, 1)
    changed = true
  }

  if (!changed) return state

  const cleanedTabs: Record<string, readonly PreviewTab[]> = {}
  const cleanedActive: Record<string, string | undefined> = {}
  const cleanedOrder: string[] = []
  for (const sid of sessionIds) {
    const tabs = nextTabsBySession[sid]!
    if (tabs.length === 0) continue
    cleanedTabs[sid] = tabs
    const prevActive = nextActiveBySession[sid]
    cleanedActive[sid] = tabs.some((tab) => tab.id === prevActive) ? prevActive : tabs.at(-1)?.id
    cleanedOrder.push(sid)
  }
  return {
    tabsBySession: cleanedTabs,
    activeTabIdBySession: cleanedActive,
    sessionOrder: cleanedOrder,
  }
}

/**
 * Returns true iff `tab` is a non-displayed reloadable tab whose payload has exceeded
 * `PREVIEW_TAB_IDLE_TTL_MS`. The currently displayed active tab is never considered idle-expired.
 */
export function isPreviewTabIdleExpired(
  state: PreviewWorkbenchState,
  displayedSessionId: string | undefined,
  sessionId: string,
  tab: PreviewTab,
  now: number,
): boolean {
  const displayedTabId = displayedSessionId
    ? state.activeTabIdBySession[displayedSessionId]
    : undefined
  if (sessionId === displayedSessionId && tab.id === displayedTabId) return false
  return (
    tab.kind !== 'rich-block' &&
    Boolean(tab.file || tab.image) &&
    now - tab.lastAccessedAt >= PREVIEW_TAB_IDLE_TTL_MS
  )
}

/**
 * Returns the earliest timestamp at which any non-displayed tab with resident payload (or a
 * non-displayed rich-block tab) reaches `PREVIEW_TAB_IDLE_TTL_MS`, or `undefined` if none exist.
 */
export function getNextPreviewTabIdleExpiryAt(
  state: PreviewWorkbenchState,
  activeSessionId: string | undefined,
): number | undefined {
  const displayedTabId = activeSessionId ? state.activeTabIdBySession[activeSessionId] : undefined
  let earliest: number | undefined
  for (const sid of state.sessionOrder) {
    const tabs = state.tabsBySession[sid]
    if (!tabs) continue
    for (const tab of tabs) {
      if (sid === activeSessionId && tab.id === displayedTabId) continue
      const hasEvictablePayload =
        tab.kind === 'rich-block' || Boolean(tab.file) || Boolean(tab.image)
      if (!hasEvictablePayload) continue
      const expiresAt = tab.lastAccessedAt + PREVIEW_TAB_IDLE_TTL_MS
      if (earliest === undefined || expiresAt < earliest) {
        earliest = expiresAt
      }
    }
  }
  return earliest
}

/**
 * Transitions a cancelled in-flight loading tab back to a recoverable non-loading state (matching
 * `requestId` strictly so a newer read for the same tab is never clobbered).
 */
export function cancelLoadingPreviewTab(
  state: PreviewWorkbenchState,
  sessionId: string,
  tabId: string,
  requestId: number,
): PreviewWorkbenchState {
  const tabs = state.tabsBySession[sessionId]
  if (!tabs) return state
  const idx = tabs.findIndex((tab) => tab.id === tabId)
  if (idx < 0) return state
  const current = tabs[idx]!
  if (current.requestId !== requestId || !current.loading) return state
  const updated: PreviewTab = {
    ...current,
    loading: false,
  }
  return {
    ...state,
    tabsBySession: { ...state.tabsBySession, [sessionId]: replaceTabAt(tabs, idx, updated) },
  }
}

/**
 * Releases reloadable file/image payloads from all background sessions (or all sessions when
 * `activeSessionId` is undefined, e.g., when switching away to Skill or Changes) while preserving
 * tab metadata so re-selecting a tab reloads cleanly on demand.
 */
export function dehydrateBackgroundPreviewPayloads(
  state: PreviewWorkbenchState,
  activeSessionId: string | undefined,
  now = Date.now(),
): PreviewWorkbenchState {
  let changed = false
  const nextTabsBySession: Record<string, readonly PreviewTab[]> = {}
  for (const sid of state.sessionOrder) {
    const tabs = state.tabsBySession[sid]
    if (!tabs) continue
    if (sid === activeSessionId) {
      nextTabsBySession[sid] = tabs
      continue
    }
    let sessionChanged = false
    const updated = tabs.map((tab) => {
      const dehydrated = dehydrateTabPayload(tab)
      if (dehydrated !== tab) sessionChanged = true
      return dehydrated
    })
    if (sessionChanged) changed = true
    nextTabsBySession[sid] = sessionChanged ? updated : tabs
  }
  const baseState = changed
    ? {
        ...state,
        tabsBySession: nextTabsBySession,
      }
    : state
  return enforceWorkbenchMemoryBudgets(baseState, activeSessionId, now)
}

function evictOverflowTabs(tabs: PreviewTab[], activeTabId: string): PreviewTab[] {
  const result = [...tabs]
  while (result.length > MAX_PREVIEW_TABS_PER_SESSION) {
    // 1. Prefer evicting oldest unpinned non-active tab.
    let evictIdx = -1
    let oldestTs = Number.POSITIVE_INFINITY
    for (let i = 0; i < result.length; i += 1) {
      const candidate = result[i]!
      if (candidate.id === activeTabId || candidate.pinned) continue
      if (candidate.lastAccessedAt < oldestTs) {
        oldestTs = candidate.lastAccessedAt
        evictIdx = i
      }
    }
    // 2. If all non-active tabs are pinned, evict oldest non-active tab so the cap is strictly honored.
    if (evictIdx < 0) {
      for (let i = 0; i < result.length; i += 1) {
        const candidate = result[i]!
        if (candidate.id === activeTabId) continue
        if (candidate.lastAccessedAt < oldestTs) {
          oldestTs = candidate.lastAccessedAt
          evictIdx = i
        }
      }
    }
    if (evictIdx < 0) break
    result.splice(evictIdx, 1)
  }
  return result
}

export interface OpenFilePreviewTabInput {
  readonly sessionId: string
  readonly kind: 'file' | 'image'
  readonly target: ProjectFileTarget
  readonly requestId: number
  readonly pin?: boolean | undefined
  readonly transient?: boolean | undefined
  readonly sideChatBackId?: string | undefined
  readonly now?: number | undefined
}

export function openFilePreviewTab(
  state: PreviewWorkbenchState,
  input: OpenFilePreviewTabInput,
): { readonly state: PreviewWorkbenchState; readonly tabId: string } {
  const now = input.now ?? Date.now()
  const tabId = buildFilePreviewTabId(
    input.sessionId,
    input.kind,
    input.target.path,
    input.target.rootScope,
  )
  const existingTabs = state.tabsBySession[input.sessionId] ?? []
  const existingIdx = existingTabs.findIndex((tab) => tab.id === tabId)
  const inferredMode = inferPreviewTabDefaultViewMode(input.target)

  let nextTabs: PreviewTab[]
  if (existingIdx >= 0) {
    const prev = existingTabs[existingIdx]!
    const nextPinned = prev.pinned || Boolean(input.pin)
    const nextTransient = nextPinned ? false : input.transient === false ? false : prev.transient
    const updated: PreviewTab = {
      ...prev,
      target: input.target,
      requestId: input.requestId,
      loading: true,
      error: undefined,
      pendingRemoteReconnect: undefined,
      pendingRemoteHostKey: undefined,
      pinned: nextPinned,
      ...(nextTransient ? { transient: true } : { transient: undefined }),
      lastAccessedAt: now,
      dirtyOnDisk: false,
      ...(inferredMode !== undefined ? { viewMode: inferredMode } : {}),
      ...(input.sideChatBackId !== undefined ? { sideChatBackId: input.sideChatBackId } : {}),
    }
    nextTabs = existingTabs.map((tab, idx) => (idx === existingIdx ? updated : tab))
  } else {
    const freshTab: PreviewTab = {
      id: tabId,
      sessionId: input.sessionId,
      kind: input.kind,
      title: baseNameOf(input.target.path),
      subtitle: input.target.path,
      pinned: Boolean(input.pin),
      ...(input.transient && !input.pin ? { transient: true } : {}),
      lastAccessedAt: now,
      requestId: input.requestId,
      loading: true,
      target: input.target,
      ...(inferredMode !== undefined ? { viewMode: inferredMode } : {}),
      htmlViewport: 'desktop',
      dirtyOnDisk: false,
      reloadNonce: 0,
      ...(input.sideChatBackId ? { sideChatBackId: input.sideChatBackId } : {}),
    }
    const transientReplaceIdx = freshTab.transient
      ? existingTabs.findIndex((tab) => tab.transient && !tab.pinned)
      : -1
    const mergedTabs =
      transientReplaceIdx >= 0
        ? existingTabs.map((tab, idx) => (idx === transientReplaceIdx ? freshTab : tab))
        : [...existingTabs, freshTab]
    nextTabs = evictOverflowTabs(mergedTabs, tabId)
  }

  const nextState = pruneSessionMap({
    tabsBySession: { ...state.tabsBySession, [input.sessionId]: nextTabs },
    activeTabIdBySession: { ...state.activeTabIdBySession, [input.sessionId]: tabId },
    sessionOrder: touchSessionOrder(state.sessionOrder, input.sessionId),
  })
  return {
    tabId,
    state: enforceWorkbenchMemoryBudgets(nextState, input.sessionId, now),
  }
}

export interface OpenRichBlockPreviewTabInput {
  readonly sessionId: string
  readonly payload: RichPreviewPayload
  readonly pin?: boolean | undefined
  readonly sideChatBackId?: string | undefined
  readonly now?: number | undefined
}

export function openRichBlockPreviewTab(
  state: PreviewWorkbenchState,
  input: OpenRichBlockPreviewTabInput,
): { readonly state: PreviewWorkbenchState; readonly tabId: string } {
  const now = input.now ?? Date.now()
  const tabId = buildRichPreviewTabId(input.sessionId, input.payload)
  const existingTabs = state.tabsBySession[input.sessionId] ?? []
  const existingIdx = existingTabs.findIndex((tab) => tab.id === tabId)
  const fallbackTitle =
    input.payload.title ??
    (input.payload.sourcePath ? baseNameOf(input.payload.sourcePath) : input.payload.kind)

  let nextTabs: PreviewTab[]
  if (existingIdx >= 0) {
    const prev = existingTabs[existingIdx]!
    const updated: PreviewTab = {
      ...prev,
      richPayload: input.payload,
      title: fallbackTitle,
      subtitle: input.payload.sourcePath ?? prev.subtitle,
      pinned: prev.pinned || Boolean(input.pin),
      lastAccessedAt: now,
      ...(input.sideChatBackId !== undefined ? { sideChatBackId: input.sideChatBackId } : {}),
    }
    nextTabs = existingTabs.map((tab, idx) => (idx === existingIdx ? updated : tab))
  } else {
    const freshTab: PreviewTab = {
      id: tabId,
      sessionId: input.sessionId,
      kind: 'rich-block',
      title: fallbackTitle,
      subtitle: input.payload.sourcePath ?? input.payload.kind,
      pinned: Boolean(input.pin),
      lastAccessedAt: now,
      loading: false,
      richPayload: input.payload,
      viewMode: 'preview',
      htmlViewport: 'desktop',
      dirtyOnDisk: false,
      reloadNonce: 0,
      ...(input.sideChatBackId ? { sideChatBackId: input.sideChatBackId } : {}),
    }
    nextTabs = evictOverflowTabs([...existingTabs, freshTab], tabId)
  }

  const nextState = pruneSessionMap({
    tabsBySession: { ...state.tabsBySession, [input.sessionId]: nextTabs },
    activeTabIdBySession: { ...state.activeTabIdBySession, [input.sessionId]: tabId },
    sessionOrder: touchSessionOrder(state.sessionOrder, input.sessionId),
  })
  return {
    tabId,
    state: enforceWorkbenchMemoryBudgets(nextState, input.sessionId, now),
  }
}

export function beginPreviewTabRehydrate(
  state: PreviewWorkbenchState,
  sessionId: string,
  tabId: string,
  requestId: number,
): PreviewWorkbenchState {
  const tabs = state.tabsBySession[sessionId]
  if (!tabs) return state
  const idx = tabs.findIndex((tab) => tab.id === tabId)
  if (idx < 0) return state
  const current = tabs[idx]!
  const updated: PreviewTab = {
    ...current,
    requestId,
    loading: true,
    error: undefined,
    pendingRemoteReconnect: undefined,
    pendingRemoteHostKey: undefined,
  }
  return {
    ...state,
    tabsBySession: { ...state.tabsBySession, [sessionId]: replaceTabAt(tabs, idx, updated) },
  }
}

export function resolvePreviewTabRequest(
  state: PreviewWorkbenchState,
  sessionId: string,
  tabId: string,
  requestId: number,
  resolution: {
    readonly file?: ProjectFile | undefined
    readonly image?: ProjectImage | undefined
    readonly error?: string | undefined
    readonly pendingRemoteReconnect?: boolean | undefined
    readonly pendingRemoteHostKey?: string | undefined
    readonly viewModeOverride?: PreviewTabViewMode | undefined
    readonly displayedSessionId?: string | undefined
    readonly now?: number | undefined
  },
): PreviewWorkbenchState {
  const tabs = state.tabsBySession[sessionId]
  if (!tabs) return state
  const idx = tabs.findIndex((tab) => tab.id === tabId)
  if (idx < 0) return state
  const current = tabs[idx]!
  if (current.requestId !== requestId) return state

  const nextLabel =
    resolution.image?.relativePath ??
    resolution.file?.relativePath ??
    current.target?.path ??
    current.subtitle
  const nextTitle = baseNameOf(nextLabel)
  const updated: PreviewTab = {
    ...current,
    title: nextTitle,
    subtitle: nextLabel,
    loading: false,
    dirtyOnDisk: false,
    error: resolution.error,
    pendingRemoteReconnect:
      resolution.error && resolution.pendingRemoteReconnect ? true : undefined,
    pendingRemoteHostKey:
      resolution.error && resolution.pendingRemoteReconnect
        ? resolution.pendingRemoteHostKey
        : undefined,
    file: resolution.error ? undefined : (resolution.file ?? current.file),
    image: resolution.error ? undefined : (resolution.image ?? current.image),
    ...(resolution.viewModeOverride !== undefined ? { viewMode: resolution.viewModeOverride } : {}),
  }
  const nextTabs = tabs.map((tab, i) => (i === idx ? updated : tab))
  return enforceWorkbenchMemoryBudgets(
    {
      ...state,
      tabsBySession: { ...state.tabsBySession, [sessionId]: nextTabs },
    },
    resolution.displayedSessionId !== undefined ? resolution.displayedSessionId : sessionId,
    resolution.now ?? Date.now(),
  )
}

function replaceTabAt(tabs: readonly PreviewTab[], idx: number, updated: PreviewTab): PreviewTab[] {
  const next = [...tabs]
  next[idx] = updated
  return next
}

export function activatePreviewTab(
  state: PreviewWorkbenchState,
  sessionId: string,
  tabId: string,
  now = Date.now(),
  displayedSessionId: string | undefined = sessionId,
): PreviewWorkbenchState {
  const tabs = state.tabsBySession[sessionId]
  if (!tabs) return state
  const idx = tabs.findIndex((tab) => tab.id === tabId)
  if (idx < 0) return state
  const current = tabs[idx]!
  // Check idle TTL BEFORE touching `lastAccessedAt`, excluding the already-displayed active tab
  // so clicking/double-clicking an active tab after 5 min preserves its loaded payload.
  const idleExpired = isPreviewTabIdleExpired(state, displayedSessionId, sessionId, current, now)
  const nextTab: PreviewTab = {
    ...(idleExpired ? dehydrateTabPayload(current) : current),
    lastAccessedAt: now,
  }
  const nextTabs = replaceTabAt(tabs, idx, nextTab)
  return enforceWorkbenchMemoryBudgets(
    {
      ...state,
      tabsBySession: { ...state.tabsBySession, [sessionId]: nextTabs },
      activeTabIdBySession: { ...state.activeTabIdBySession, [sessionId]: tabId },
      sessionOrder: touchSessionOrder(state.sessionOrder, sessionId),
    },
    sessionId,
    now,
  )
}

export function pinPreviewTab(
  state: PreviewWorkbenchState,
  sessionId: string,
  tabId: string,
  pinned?: boolean,
): PreviewWorkbenchState {
  const tabs = state.tabsBySession[sessionId]
  if (!tabs) return state
  const idx = tabs.findIndex((tab) => tab.id === tabId)
  if (idx < 0) return state
  const current = tabs[idx]!
  const nextPinned = pinned ?? !current.pinned
  if (nextPinned === current.pinned && !(nextPinned && current.transient)) return state
  const nextTabs = replaceTabAt(tabs, idx, {
    ...current,
    pinned: nextPinned,
    ...(nextPinned ? { transient: undefined } : {}),
  })
  return {
    ...state,
    tabsBySession: { ...state.tabsBySession, [sessionId]: nextTabs },
  }
}

export function updatePreviewTabUi(
  state: PreviewWorkbenchState,
  sessionId: string,
  tabId: string,
  patch: {
    readonly viewMode?: PreviewTabViewMode | undefined
    readonly htmlViewport?: HtmlViewportMode | undefined
    readonly dirtyOnDisk?: boolean | undefined
    readonly bumpReloadNonce?: boolean | undefined
  },
): PreviewWorkbenchState {
  const tabs = state.tabsBySession[sessionId]
  if (!tabs) return state
  const idx = tabs.findIndex((tab) => tab.id === tabId)
  if (idx < 0) return state
  const current = tabs[idx]!
  const updated: PreviewTab = {
    ...current,
    ...(patch.viewMode !== undefined ? { viewMode: patch.viewMode } : {}),
    ...(patch.htmlViewport !== undefined ? { htmlViewport: patch.htmlViewport } : {}),
    ...(patch.dirtyOnDisk !== undefined ? { dirtyOnDisk: patch.dirtyOnDisk } : {}),
    ...(patch.bumpReloadNonce ? { reloadNonce: current.reloadNonce + 1 } : {}),
  }
  const nextTabs = replaceTabAt(tabs, idx, updated)
  return {
    ...state,
    tabsBySession: { ...state.tabsBySession, [sessionId]: nextTabs },
  }
}

export function closePreviewTab(
  state: PreviewWorkbenchState,
  sessionId: string,
  tabId: string,
  now = Date.now(),
): PreviewWorkbenchState {
  const tabs = state.tabsBySession[sessionId]
  if (!tabs) return state
  const idx = tabs.findIndex((tab) => tab.id === tabId)
  if (idx < 0) return state
  let nextTabs = tabs.filter((tab) => tab.id !== tabId)
  if (nextTabs.length === 0) {
    return closeAllPreviewTabs(state, sessionId)
  }
  const currentActive = state.activeTabIdBySession[sessionId]
  let nextActive = currentActive
  let nextSessionOrder = state.sessionOrder
  if (currentActive === tabId) {
    const neighborIdx = Math.min(idx, nextTabs.length - 1)
    const neighbor = nextTabs[neighborIdx]!
    nextActive = neighbor.id
    nextTabs = replaceTabAt(nextTabs, neighborIdx, { ...neighbor, lastAccessedAt: now })
    nextSessionOrder = touchSessionOrder(state.sessionOrder, sessionId)
  }
  return {
    ...state,
    tabsBySession: { ...state.tabsBySession, [sessionId]: nextTabs },
    activeTabIdBySession: { ...state.activeTabIdBySession, [sessionId]: nextActive },
    sessionOrder: nextSessionOrder,
  }
}

export function closeOtherPreviewTabs(
  state: PreviewWorkbenchState,
  sessionId: string,
  keepTabId: string,
  now = Date.now(),
): PreviewWorkbenchState {
  const tabs = state.tabsBySession[sessionId]
  if (!tabs) return state
  const kept = tabs.find((tab) => tab.id === keepTabId)
  if (!kept) return state
  const promoted = state.activeTabIdBySession[sessionId] !== kept.id
  const nextKept = promoted ? { ...kept, lastAccessedAt: now } : kept
  return {
    ...state,
    tabsBySession: { ...state.tabsBySession, [sessionId]: [nextKept] },
    activeTabIdBySession: { ...state.activeTabIdBySession, [sessionId]: nextKept.id },
    sessionOrder: promoted ? touchSessionOrder(state.sessionOrder, sessionId) : state.sessionOrder,
  }
}

export function closePreviewTabsToRight(
  state: PreviewWorkbenchState,
  sessionId: string,
  anchorTabId: string,
  now = Date.now(),
): PreviewWorkbenchState {
  const tabs = state.tabsBySession[sessionId]
  if (!tabs) return state
  const idx = tabs.findIndex((tab) => tab.id === anchorTabId)
  if (idx < 0 || idx === tabs.length - 1) return state
  let nextTabs = tabs.slice(0, idx + 1)
  const currentActive = state.activeTabIdBySession[sessionId]
  const activeSurvived = nextTabs.some((tab) => tab.id === currentActive)
  const nextActive = activeSurvived ? currentActive : anchorTabId
  let nextSessionOrder = state.sessionOrder
  if (!activeSurvived) {
    const anchor = nextTabs[idx]!
    nextTabs = replaceTabAt(nextTabs, idx, { ...anchor, lastAccessedAt: now })
    nextSessionOrder = touchSessionOrder(state.sessionOrder, sessionId)
  }
  return {
    ...state,
    tabsBySession: { ...state.tabsBySession, [sessionId]: nextTabs },
    activeTabIdBySession: { ...state.activeTabIdBySession, [sessionId]: nextActive },
    sessionOrder: nextSessionOrder,
  }
}

export function closeAllPreviewTabs(
  state: PreviewWorkbenchState,
  sessionId: string,
): PreviewWorkbenchState {
  if (!state.tabsBySession[sessionId] && !state.activeTabIdBySession[sessionId]) return state
  const nextTabs = { ...state.tabsBySession }
  const nextActive = { ...state.activeTabIdBySession }
  delete nextTabs[sessionId]
  delete nextActive[sessionId]
  return {
    tabsBySession: nextTabs,
    activeTabIdBySession: nextActive,
    sessionOrder: state.sessionOrder.filter((id) => id !== sessionId),
  }
}

export function getSessionPreviewTabs(
  state: PreviewWorkbenchState,
  sessionId: string | undefined,
): { readonly tabs: readonly PreviewTab[]; readonly activeTab: PreviewTab | undefined } {
  if (!sessionId) return { tabs: [], activeTab: undefined }
  const tabs = state.tabsBySession[sessionId] ?? []
  if (tabs.length === 0) return { tabs, activeTab: undefined }
  const activeId = state.activeTabIdBySession[sessionId]
  const activeTab = tabs.find((tab) => tab.id === activeId) ?? tabs.at(-1)
  return { tabs, activeTab }
}

/**
 * Dehydrates connection-bound streamed image tabs (`image.mediaUrl`) across all sessions after a
 * remote transport disconnect/reconnect while marking them `pendingRemoteReconnect` and preserving
 * tab order, pin state, text previews, rich blocks, and inline `dataUrl` images.
 */
export function dehydrateStreamedImagePreviewPayloads(
  state: PreviewWorkbenchState,
  hostKey?: string,
): PreviewWorkbenchState {
  let changed = false
  const nextTabsBySession: Record<string, readonly PreviewTab[]> = {}
  for (const sid of state.sessionOrder) {
    const tabs = state.tabsBySession[sid]
    if (!tabs) continue
    let sessionChanged = false
    const nextTabs = tabs.map((tab) => {
      if (tab.kind !== 'image' || !tab.image || !isConnectionBoundProjectImage(tab.image)) {
        return tab
      }
      sessionChanged = true
      return {
        ...dehydrateTabPayload(tab),
        error: undefined,
        pendingRemoteReconnect: true,
        ...(hostKey ? { pendingRemoteHostKey: hostKey } : {}),
      }
    })
    if (sessionChanged) {
      changed = true
      nextTabsBySession[sid] = nextTabs
    } else {
      nextTabsBySession[sid] = tabs
    }
  }
  return changed ? { ...state, tabsBySession: nextTabsBySession } : state
}

export function needsRemoteReconnectRehydrate(tab: PreviewTab): boolean {
  return (
    tab.kind === 'image' &&
    Boolean(tab.target) &&
    !tab.loading &&
    !tab.image &&
    (Boolean(tab.pendingRemoteReconnect) || isPreviewTabDehydrated(tab))
  )
}
