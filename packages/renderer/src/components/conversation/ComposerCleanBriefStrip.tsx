import { Check, ChevronDown, Quote, RotateCcw, Sparkles, X } from 'lucide-react'
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'

import type { I18nRuntime, LocaleFormatters } from '@pact/i18n'

import {
  isReservedRoleSlug,
  LEAD_ROLE_ID,
  parseComposerCommandPrefix,
  projectAssistantDisplayText,
  ROLE_SLUG_PATTERN,
  type AgentRun,
  type ConversationMessage,
  type RoleDelegationSummary,
  type RuntimeAgentId,
  type SessionRole,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'
import { replaceComposerDocument, type ComposerDocument } from './composer-document'

export interface ComposerQuoteChip {
  readonly messageId: string
  readonly quote: string
}

export interface ResumableReadOnlyThread {
  readonly runId: string
  readonly title: string
  readonly updatedAt: string
  readonly unavailable?: boolean | undefined
}

export interface ComposerReadOnlyThreadControl {
  readonly targetRoleSlug?: string | undefined
  readonly parallelRoleSlugs?: readonly string[] | undefined
  readonly showCleanBriefToggle: boolean
  readonly cleanBriefEnabled: boolean
  readonly onToggleCleanBrief: () => void
  readonly quoteChip?: ComposerQuoteChip | undefined
  readonly onRemoveQuoteChip?: (() => void) | undefined
  readonly resumableThreads: readonly ResumableReadOnlyThread[]
  readonly selectedResumeRunId?: string | undefined
  readonly selectedResumeThread?: ResumableReadOnlyThread | undefined
  readonly onSelectResumeRunId: (runId: string | undefined) => void
}

export interface ComposerCleanBriefStripProps {
  readonly roleSlug?: string | undefined
  readonly parallelRoleSlugs?: readonly string[] | undefined
  readonly showCleanBriefToggle?: boolean | undefined
  readonly enabled: boolean
  readonly disabled?: boolean | undefined
  readonly onToggle: () => void
  readonly quoteChip?: ComposerQuoteChip | undefined
  readonly onRemoveQuoteChip?: (() => void) | undefined
  readonly resumableThreads?: readonly ResumableReadOnlyThread[] | undefined
  readonly selectedResumeRunId?: string | undefined
  readonly selectedResumeThread?: ResumableReadOnlyThread | undefined
  readonly onSelectResumeRunId?: ((runId: string | undefined) => void) | undefined
}

const MAX_RESUMABLE_THREAD_OPTIONS = 5
const MAX_THREAD_TITLE_CHARS = 72
const LEADING_ROLE_MENTIONS_RE = /^(?:@[a-z0-9][a-z0-9_-]*[ \t]+)+/iu

function collapseThreadTitle(raw: string): string {
  const collapsed = raw.replace(/\s+/gu, ' ').trim()
  if (!collapsed) return ''
  return collapsed.length > MAX_THREAD_TITLE_CHARS
    ? `${collapsed.slice(0, MAX_THREAD_TITLE_CHARS - 1).trimEnd()}…`
    : collapsed
}

function extractResumableThreadTitle(
  run: AgentRun,
  delegation: RoleDelegationSummary | undefined,
  messagesById: ReadonlyMap<string, ConversationMessage>,
  assistantMessageByRunId: ReadonlyMap<string, ConversationMessage>,
  roleSlug: string,
): string {
  if (delegation?.goal) {
    const goal = collapseThreadTitle(delegation.goal)
    if (goal) return goal
  }
  const userMessage = run.userMessageId ? messagesById.get(run.userMessageId) : undefined
  if (userMessage?.content) {
    const stripped = userMessage.content.replace(LEADING_ROLE_MENTIONS_RE, '').trim()
    const userTitle = collapseThreadTitle(stripped || userMessage.content)
    if (userTitle) return userTitle
  }
  const assistantMessage = assistantMessageByRunId.get(run.id)
  if (assistantMessage?.content) {
    const firstLine = projectAssistantDisplayText(assistantMessage.content, { phase: 'preview' })
      .split(/\r?\n/u)
      .map((line) => line.replace(/^#+\s*/u, '').trim())
      .find((line) => line.length > 0)
    if (firstLine) {
      const assistantTitle = collapseThreadTitle(firstLine)
      if (assistantTitle) return assistantTitle
    }
  }
  return `@${roleSlug}`
}

function collectLeadingRoleSpans(
  text: string,
  skills: ComposerDocument['skills'],
): Array<{ readonly slug: string; readonly start: number; readonly end: number }> {
  const atomByStart = new Map(skills.map((entry) => [entry.start, entry]))
  const spans: Array<{ readonly slug: string; readonly start: number; readonly end: number }> = []
  let offset = 0
  while (offset < text.length) {
    offset += /^\s*/u.exec(text.slice(offset))![0].length
    const atom = atomByStart.get(offset)
    if (atom) {
      offset = atom.end
      if (offset < text.length && !/\s/u.test(text[offset]!) && !atomByStart.has(offset)) break
      continue
    }
    const token = /^(?:@([a-z0-9][a-z0-9-]{0,31})|\/([\p{L}\p{N}_.:-]+))(?=\s|$)/iu.exec(
      text.slice(offset),
    )
    if (!token) break
    if (token[1]) {
      const slug = token[1].toLowerCase()
      if (isReservedRoleSlug(slug) || !ROLE_SLUG_PATTERN.test(slug)) break
      spans.push({ slug, start: offset, end: offset + token[0].length })
    }
    offset += token[0].length
  }
  return spans
}

/**
 * Rewrites ONLY the leading `@role` mention token(s) of a ComposerDocument so follow-up routes
 * to `targetRole`, preserving existing draft text, leading whitespace, and native `/skill`
 * selection ranges via `replaceComposerDocument`. Refuses incompatible `/plan`, `/review`, `/btw`
 * commands without mutating the draft.
 */
export function rewriteDraftForFollowUpRole(
  doc: ComposerDocument,
  targetRole: { readonly slug: string; readonly agentId: RuntimeAgentId },
):
  | { readonly ok: true; readonly document: ComposerDocument }
  | {
      readonly ok: false
      readonly reason: 'incompatible_command' | 'invalid_prefix' | 'capacity'
      readonly message?: string | undefined
    } {
  const initialPrefix = parseComposerCommandPrefix(doc.text, doc.skills)
  if (initialPrefix.pact || initialPrefix.btw) {
    return { ok: false, reason: 'incompatible_command' }
  }
  if (initialPrefix.error && doc.text.trim().length > 0 && !/^\s*@/u.test(doc.text)) {
    return { ok: false, reason: 'invalid_prefix' }
  }

  const targetSlugLower = targetRole.slug.toLowerCase()
  const existingSpans = collectLeadingRoleSpans(doc.text, doc.skills)
  let nextDoc = doc

  try {
    if (
      existingSpans.length === 1 &&
      existingSpans[0]!.slug === targetSlugLower &&
      !initialPrefix.error
    ) {
      nextDoc = doc
    } else if (existingSpans.length > 0) {
      // Apply edits from right to left via replaceComposerDocument so every SkillSelection range
      // shifts accurately without losing leading/trailing `/skill` selections or draft text.
      const edits: Array<{ readonly start: number; readonly end: number; readonly text: string }> =
        []
      for (let i = existingSpans.length - 1; i >= 1; i -= 1) {
        const span = existingSpans[i]!
        const removeEnd =
          span.end < doc.text.length && /[ \t]/u.test(doc.text[span.end]!) ? span.end + 1 : span.end
        edits.push({ start: span.start, end: removeEnd, text: '' })
      }
      const first = existingSpans[0]!
      edits.push({
        start: first.start,
        end: first.end,
        text: `@${targetRole.slug}`,
      })
      for (const edit of edits) {
        nextDoc = replaceComposerDocument(nextDoc, edit)
      }
    } else {
      const insertText =
        doc.text.length === 0 || !/^\s/u.test(doc.text)
          ? `@${targetRole.slug} `
          : `@${targetRole.slug}`
      nextDoc = replaceComposerDocument(doc, { start: 0, end: 0, text: insertText })
    }

    let verified = parseComposerCommandPrefix(nextDoc.text, nextDoc.skills)
    if (
      verified.error ||
      verified.pact ||
      verified.btw ||
      verified.roleSlug !== targetSlugLower ||
      (verified.roleSlugs?.length ?? 1) !== 1
    ) {
      return { ok: false, reason: 'invalid_prefix' }
    }
    let finalSpans = collectLeadingRoleSpans(nextDoc.text, nextDoc.skills)
    let mentionSpan = finalSpans.find((span) => span.slug === targetSlugLower)
    if (!mentionSpan) {
      return { ok: false, reason: 'invalid_prefix' }
    }
    // Always append a trailing separator space when the active role mention terminates right at
    // the end of the draft (e.g. `@security`, `@SECURITY`, `/lint @security`, or switched role),
    // so immediate CJK or Latin typing keeps the role token boundary intact.
    if (mentionSpan.end === nextDoc.text.length) {
      nextDoc = replaceComposerDocument(nextDoc, {
        start: mentionSpan.end,
        end: mentionSpan.end,
        text: ' ',
      })
      verified = parseComposerCommandPrefix(nextDoc.text, nextDoc.skills)
      if (
        verified.error ||
        verified.pact ||
        verified.btw ||
        verified.roleSlug !== targetSlugLower ||
        (verified.roleSlugs?.length ?? 1) !== 1
      ) {
        return { ok: false, reason: 'invalid_prefix' }
      }
      finalSpans = collectLeadingRoleSpans(nextDoc.text, nextDoc.skills)
      mentionSpan = finalSpans.find((span) => span.slug === targetSlugLower)
      if (!mentionSpan) {
        return { ok: false, reason: 'invalid_prefix' }
      }
    }
    const route = { type: 'role' as const, roleSlug: targetRole.slug, agentId: targetRole.agentId }
    const rawToken = nextDoc.text.slice(mentionSpan.start, mentionSpan.end)
    const mentionToken: `@${string}` = rawToken.startsWith('@')
      ? `@${rawToken.slice(1)}`
      : `@${targetRole.slug}`
    return {
      ok: true,
      document: {
        ...nextDoc,
        mention: {
          route,
          token: mentionToken,
          start: mentionSpan.start,
          end: mentionSpan.end,
        },
        route,
      },
    }
  } catch (error) {
    return {
      ok: false,
      reason: 'capacity',
      message: error instanceof Error ? error.message : undefined,
    }
  }
}

/**
 * Derives up to 5 newest deduplicated resumable review threads for a single active read-only role.
 * Groups runs by authoritative `nativeSessionId` when available (or cycle-safe root ancestor
 * traversal via `resumeFromRunId` / `resumeFromDelegationId`) so linear chains AND branched
 * follow-ups collapse to one latest valid tip per thread. Driven strictly by capability.
 */
export function deriveResumableThreadsForRole(params: {
  readonly role: Pick<SessionRole, 'id' | 'slug' | 'agentId' | 'capability'> | undefined
  readonly runs: readonly AgentRun[] | undefined
  readonly messages: readonly ConversationMessage[] | undefined
  readonly delegations: readonly RoleDelegationSummary[] | undefined
}): ResumableReadOnlyThread[] {
  const { role, runs, messages, delegations } = params
  if (!role || role.capability !== 'read_only' || role.id === LEAD_ROLE_ID || !runs?.length) {
    return []
  }

  const delegationById = new Map<string, RoleDelegationSummary>()
  const delegationByRunId = new Map<string, RoleDelegationSummary>()
  for (const delegation of delegations ?? []) {
    delegationById.set(delegation.id, delegation)
    if (delegation.specialistRunId) {
      delegationByRunId.set(delegation.specialistRunId, delegation)
    }
  }

  const abandonedNativeSessions = new Set<string>()
  for (const run of runs) {
    if (
      run.agentId === role.agentId &&
      run.controlDisposition === 'abandoned' &&
      run.nativeSessionId?.trim()
    ) {
      abandonedNativeSessions.add(run.nativeSessionId.trim())
    }
  }

  const eligibleRuns = runs.filter((run) => {
    if (
      run.resumable !== true ||
      run.roleId !== role.id ||
      run.agentId !== role.agentId ||
      run.roleCapability !== 'read_only' ||
      run.roleId === LEAD_ROLE_ID
    ) {
      return false
    }
    const nativeId = run.nativeSessionId?.trim()
    if (nativeId && abandonedNativeSessions.has(nativeId)) return false
    if (run.delegationId) {
      const linked = delegationById.get(run.delegationId)
      if (linked && (linked.status !== 'completed' || linked.specialistRunId !== run.id)) {
        return false
      }
    }
    return true
  })
  if (eligibleRuns.length === 0) return []

  const runsById = new Map<string, AgentRun>()
  for (const run of runs) runsById.set(run.id, run)

  const resolveThreadGroupKey = (run: AgentRun): string => {
    const nativeId = run.nativeSessionId?.trim()
    if (nativeId) return `native:${nativeId}`
    const visited = new Set<string>([run.id])
    let cursor: AgentRun | undefined = run
    let rootId = run.id
    while (cursor) {
      const parentRunId: string | null | undefined =
        cursor.resumeFromRunId ??
        (() => {
          const priorDelId =
            cursor.resumeFromDelegationId ??
            (cursor.delegationId
              ? delegationById.get(cursor.delegationId)?.resumeFromDelegationId
              : undefined)
          return priorDelId ? delegationById.get(priorDelId)?.specialistRunId : undefined
        })()
      if (!parentRunId || visited.has(parentRunId)) break
      visited.add(parentRunId)
      rootId = parentRunId
      cursor = runsById.get(parentRunId)
    }
    return `chain:${rootId}`
  }

  const messagesById = new Map<string, ConversationMessage>()
  const assistantMessageByRunId = new Map<string, ConversationMessage>()
  for (const message of messages ?? []) {
    messagesById.set(message.id, message)
    if (
      message.role === 'assistant' &&
      message.runId &&
      !assistantMessageByRunId.has(message.runId)
    ) {
      assistantMessageByRunId.set(message.runId, message)
    }
  }

  const sortedEligible = eligibleRuns.toSorted((a, b) => {
    const updatedDiff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
    if (Number.isFinite(updatedDiff) && updatedDiff !== 0) return updatedDiff
    const createdDiff = Date.parse(b.createdAt) - Date.parse(a.createdAt)
    if (Number.isFinite(createdDiff) && createdDiff !== 0) return createdDiff
    return b.id.localeCompare(a.id)
  })

  const seenThreadKeys = new Set<string>()
  const selectedRuns: AgentRun[] = []
  for (const run of sortedEligible) {
    const groupKey = resolveThreadGroupKey(run)
    if (seenThreadKeys.has(groupKey)) continue
    seenThreadKeys.add(groupKey)
    selectedRuns.push(run)
    if (selectedRuns.length >= MAX_RESUMABLE_THREAD_OPTIONS) break
  }

  return selectedRuns.map((run) => {
    const delegation =
      (run.delegationId ? delegationById.get(run.delegationId) : undefined) ??
      delegationByRunId.get(run.id)
    return {
      runId: run.id,
      title: extractResumableThreadTitle(
        run,
        delegation,
        messagesById,
        assistantMessageByRunId,
        role.slug,
      ),
      updatedAt: run.updatedAt || run.createdAt,
    }
  })
}

export function buildResumableThreadSummaryForRun(params: {
  readonly run: AgentRun
  readonly roleSlug: string
  readonly messages: readonly ConversationMessage[] | undefined
  readonly delegations: readonly RoleDelegationSummary[] | undefined
}): ResumableReadOnlyThread {
  const { run, roleSlug, messages, delegations } = params
  const delegation = delegations?.find(
    (candidate) =>
      candidate.specialistRunId === run.id ||
      (run.delegationId !== undefined && candidate.id === run.delegationId),
  )
  const messagesById = new Map<string, ConversationMessage>()
  const assistantMessageByRunId = new Map<string, ConversationMessage>()
  for (const message of messages ?? []) {
    messagesById.set(message.id, message)
    if (
      message.role === 'assistant' &&
      message.runId === run.id &&
      !assistantMessageByRunId.has(run.id)
    ) {
      assistantMessageByRunId.set(run.id, message)
    }
  }
  return {
    runId: run.id,
    title: extractResumableThreadTitle(
      run,
      delegation,
      messagesById,
      assistantMessageByRunId,
      roleSlug,
    ),
    updatedAt: run.updatedAt || run.createdAt,
  }
}

function formatCompactRelativeAge(
  isoDate: string,
  formatters: LocaleFormatters,
  t: I18nRuntime['t'],
): string {
  const timestamp = Date.parse(isoDate)
  if (!Number.isFinite(timestamp)) return ''
  const diffSec = Math.max(0, Math.round((Date.now() - timestamp) / 1000))
  if (diffSec < 45) return t('conversation.context_mode.just_now')
  const diffMin = Math.round(diffSec / 60)
  if (diffMin < 60) return formatters.formatRelativeTime(-diffMin, 'minute', { style: 'short' })
  const diffHours = Math.round(diffMin / 60)
  if (diffHours < 24) return formatters.formatRelativeTime(-diffHours, 'hour', { style: 'short' })
  const diffDays = Math.round(diffHours / 24)
  return formatters.formatRelativeTime(-diffDays, 'day', { style: 'short' })
}

export function ComposerReadOnlyThreadPicker({
  roleSlug,
  threads,
  selectedRunId,
  selectedThread: explicitSelectedThread,
  disabled = false,
  onSelect,
}: {
  readonly roleSlug: string
  readonly threads: readonly ResumableReadOnlyThread[]
  readonly selectedRunId?: string | undefined
  readonly selectedThread?: ResumableReadOnlyThread | undefined
  readonly disabled?: boolean | undefined
  readonly onSelect: (runId: string | undefined) => void
}): React.JSX.Element | null {
  const { t, formatters } = useI18n()
  const [open, setOpen] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const focusLastOnOpenRef = useRef(false)
  const menuId = useId()
  const supportsNativePopover =
    typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.showPopover === 'function'
  const selectedThread =
    explicitSelectedThread ??
    (selectedRunId ? threads.find((thread) => thread.runId === selectedRunId) : undefined)

  const closeMenu = useCallback((restoreFocus = false): void => {
    setOpen(false)
    const menu = menuRef.current
    if (menu && typeof menu.hidePopover === 'function') {
      try {
        menu.hidePopover()
      } catch {
        /* Popover may already be closed or disconnected. */
      }
    }
    if (restoreFocus) {
      triggerRef.current?.focus()
    }
  }, [])

  const focusMenuItem = useCallback((mode: 'first' | 'last' | 'checked' = 'checked'): void => {
    const menu = menuRef.current
    if (!menu) return
    const items = [
      ...menu.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]:not(:disabled)'),
    ]
    if (items.length === 0) return
    if (mode === 'last') {
      items.at(-1)?.focus()
      return
    }
    if (mode === 'first') {
      items[0]?.focus()
      return
    }
    const checked = items.find((item) => item.getAttribute('aria-checked') === 'true')
    ;(checked ?? items[0])?.focus()
  }, [])

  useEffect(() => {
    if (disabled && open) {
      closeMenu(false)
    }
  }, [disabled, open, closeMenu])

  useEffect(() => {
    if (open) {
      closeMenu(false)
    }
    // Close the menu whenever the target role switches.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [roleSlug])

  useLayoutEffect(() => {
    const menu = menuRef.current
    const trigger = triggerRef.current
    if (!open || !menu || !trigger) return undefined

    const positionMenu = (): void => {
      const rect = trigger.getBoundingClientRect()
      const viewportW = window.innerWidth
      const viewportH = window.innerHeight
      const margin = 12
      const gap = 6
      const width = Math.min(340, Math.max(220, viewportW - margin * 2))
      const left = Math.max(margin, Math.min(rect.left, viewportW - width - margin))
      const spaceAbove = Math.max(0, rect.top - margin - gap)
      const spaceBelow = Math.max(0, viewportH - rect.bottom - margin - gap)
      const openBelow = spaceAbove < 112 && spaceBelow > spaceAbove
      menu.style.position = 'fixed'
      menu.style.margin = '0'
      menu.style.left = `${left}px`
      menu.style.width = `${width}px`
      if (openBelow) {
        menu.style.top = `${rect.bottom + gap}px`
        menu.style.bottom = 'auto'
        menu.style.maxHeight = `${Math.max(88, Math.min(340, spaceBelow))}px`
      } else {
        menu.style.top = 'auto'
        menu.style.bottom = `${Math.max(margin, viewportH - rect.top + gap)}px`
        menu.style.maxHeight = `${Math.max(88, Math.min(340, spaceAbove))}px`
      }
    }

    positionMenu()
    if (typeof menu.showPopover === 'function') {
      try {
        menu.showPopover()
      } catch {
        /* Ignore if already open in top-layer. */
      }
    }
    const mode = focusLastOnOpenRef.current ? 'last' : 'checked'
    focusLastOnOpenRef.current = false
    focusMenuItem(mode)

    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(positionMenu) : null
    observer?.observe(trigger)
    if (document.body) observer?.observe(document.body)
    window.addEventListener('resize', positionMenu)
    document.addEventListener('scroll', positionMenu, true)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', positionMenu)
      document.removeEventListener('scroll', positionMenu, true)
      if (typeof menu.hidePopover === 'function' && menu.isConnected) {
        try {
          menu.hidePopover()
        } catch {
          /* Ignore if already dismissed. */
        }
      }
    }
  }, [open, focusMenuItem])

  useEffect(() => {
    if (!open) return undefined
    const handlePointerDown = (event: PointerEvent): void => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (!containerRef.current?.contains(target) && !menuRef.current?.contains(target)) {
        closeMenu(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        event.preventDefault()
        closeMenu(true)
      }
    }
    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [open, closeMenu])

  const handleMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    const menu = menuRef.current
    if (!menu) return
    const items = [
      ...menu.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]:not(:disabled)'),
    ]
    if (items.length === 0) return
    const currentIndex = items.findIndex((item) => item === document.activeElement)
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      items[(currentIndex + 1 + items.length) % items.length]?.focus()
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      items[(currentIndex - 1 + items.length) % items.length]?.focus()
    } else if (event.key === 'Home') {
      event.preventDefault()
      items[0]?.focus()
    } else if (event.key === 'End') {
      event.preventDefault()
      items.at(-1)?.focus()
    } else if (event.key === 'Tab') {
      closeMenu(false)
    }
  }

  if (threads.length === 0 && !selectedThread) return null
  const isBound = Boolean(selectedThread)

  return (
    <div className="flex min-w-0 items-center">
      <div
        ref={containerRef}
        data-pact-readonly-thread-picker={roleSlug}
        className="relative max-w-[min(380px,100%)]"
      >
        <div
          className={`inline-flex h-[26px] max-w-full items-center overflow-hidden rounded-pill border transition-colors ${
            isBound
              ? 'border-focus/40 bg-accent-soft text-focus'
              : 'border-border bg-surface-raised text-secondary hover:border-border-strong'
          }`}
        >
          <button
            ref={triggerRef}
            type="button"
            disabled={disabled}
            data-pact-readonly-thread-trigger
            data-pact-readonly-thread-bound={isBound ? 'true' : 'false'}
            aria-haspopup="menu"
            aria-expanded={open}
            aria-controls={open ? menuId : undefined}
            aria-label={t('conversation.context_mode.thread_picker_aria', { role: roleSlug })}
            title={selectedThread?.title}
            onClick={() => setOpen((current) => !current)}
            onKeyDown={(event) => {
              if (disabled) return
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault()
                focusLastOnOpenRef.current = event.key === 'ArrowUp'
                setOpen(true)
              }
            }}
            className={`inline-flex h-full min-w-0 max-w-full cursor-pointer items-center gap-1.5 text-[11.5px] font-medium leading-none transition-colors focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45 ${
              isBound ? 'pl-2.5 pr-1.5 text-focus' : 'px-2.5 text-secondary hover:text-primary'
            }`}
          >
            {isBound ? (
              <>
                <RotateCcw aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.9} />
                <span className="min-w-0 truncate">{selectedThread!.title}</span>
              </>
            ) : (
              <>
                <span className="truncate">{t('conversation.context_mode.new_chat')}</span>
                <ChevronDown aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.9} />
              </>
            )}
          </button>
          {isBound ? (
            <button
              type="button"
              disabled={disabled}
              data-pact-readonly-thread-clear
              aria-label={t('conversation.context_mode.thread_clear_aria')}
              onClick={() => {
                onSelect(undefined)
                closeMenu(false)
              }}
              className="grid h-full w-6 shrink-0 cursor-pointer place-items-center text-focus/80 transition-colors hover:bg-focus/15 hover:text-focus focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
            >
              <X aria-hidden="true" className="size-3" strokeWidth={2} />
            </button>
          ) : null}
        </div>

        {open ? (
          <div
            ref={menuRef}
            id={menuId}
            popover={supportsNativePopover ? 'auto' : undefined}
            role="menu"
            tabIndex={-1}
            data-pact-readonly-thread-menu
            aria-label={t('conversation.context_mode.thread_picker_aria', { role: roleSlug })}
            onKeyDown={handleMenuKeyDown}
            onToggle={(event) => {
              if (event.newState === 'closed') setOpen(false)
            }}
            onBlur={(event) => {
              const nextFocus = event.relatedTarget
              if (
                nextFocus instanceof Node &&
                (menuRef.current?.contains(nextFocus) || containerRef.current?.contains(nextFocus))
              ) {
                return
              }
              closeMenu(false)
            }}
            className="z-50 overflow-hidden rounded-xl border border-border-strong bg-surface-raised shadow-popover"
          >
            <ScrollArea axis="y" inset="compact" className="max-h-[inherit] p-1.5">
              <button
                type="button"
                role="menuitemradio"
                aria-checked={!isBound}
                disabled={disabled}
                data-pact-readonly-thread-option="new"
                onClick={() => {
                  onSelect(undefined)
                  closeMenu(true)
                }}
                className={`flex w-full cursor-pointer items-center justify-between gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45 ${
                  !isBound ? 'font-medium text-primary' : 'text-secondary'
                }`}
              >
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="truncate text-[12.5px] leading-snug">
                    {t('conversation.context_mode.new_chat')}
                  </span>
                  <span className="truncate text-[11px] font-normal text-tertiary">
                    {t('conversation.context_mode.new_chat_desc')}
                  </span>
                </span>
                {!isBound ? (
                  <Check
                    aria-hidden="true"
                    className="size-3.5 shrink-0 text-focus"
                    strokeWidth={2.2}
                  />
                ) : null}
              </button>

              {threads.length > 0 ? <hr className="mx-1.5 my-1 h-px border-0 bg-border" /> : null}

              {threads.map((thread) => {
                const selected = selectedRunId === thread.runId
                const threadUnavailable = Boolean(thread.unavailable)
                const relativeAge = formatCompactRelativeAge(thread.updatedAt, formatters, t)
                return (
                  <button
                    key={thread.runId}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    aria-disabled={threadUnavailable ? 'true' : undefined}
                    disabled={disabled || threadUnavailable}
                    data-pact-readonly-thread-option={thread.runId}
                    data-pact-readonly-thread-unavailable={threadUnavailable ? 'true' : undefined}
                    title={thread.title}
                    onClick={() => {
                      if (threadUnavailable) return
                      onSelect(thread.runId)
                      closeMenu(true)
                    }}
                    className={`flex w-full items-center justify-between gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition-colors focus-visible:outline-2 focus-visible:outline-focus ${
                      threadUnavailable
                        ? 'cursor-not-allowed opacity-55 text-secondary'
                        : `cursor-pointer hover:bg-row-hover hover:text-primary disabled:cursor-default disabled:opacity-45 ${
                            selected ? 'font-medium text-primary' : 'text-secondary'
                          }`
                    }`}
                  >
                    <span className="min-w-0 flex-1 truncate text-[12.5px] leading-snug">
                      {thread.title}
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5">
                      {threadUnavailable ? (
                        <span
                          data-pact-readonly-thread-unavailable-badge
                          className="rounded-pill border border-status-warning/30 bg-status-warning-muted px-2 py-0.5 text-[11px] font-medium text-status-warning-foreground"
                        >
                          {t('conversation.context_mode.thread_unavailable')}
                        </span>
                      ) : null}
                      {relativeAge ? (
                        <span className="text-[11px] font-normal tabular-nums text-tertiary">
                          {relativeAge}
                        </span>
                      ) : null}
                      {selected ? (
                        <Check
                          aria-hidden="true"
                          className="size-3.5 shrink-0 text-focus"
                          strokeWidth={2.2}
                        />
                      ) : null}
                    </span>
                  </button>
                )
              })}
            </ScrollArea>
          </div>
        ) : null}
      </div>
    </div>
  )
}

export function ComposerQuoteChipBar({
  quoteChip,
  disabled = false,
  onRemoveQuoteChip,
}: {
  readonly quoteChip?: ComposerQuoteChip | undefined
  readonly disabled?: boolean | undefined
  readonly onRemoveQuoteChip?: (() => void) | undefined
}): React.JSX.Element | null {
  const { t } = useI18n()
  const collapsedQuote = quoteChip?.quote.replace(/\s+/gu, ' ').trim()
  if (!quoteChip || !collapsedQuote) return null
  return (
    <div className="flex min-w-0 items-center px-2 pt-0.5 text-caption">
      <span
        data-pact-quote-chip
        className="inline-flex max-w-full items-center gap-1.5 rounded-pill border border-border bg-surface-muted/80 px-2.5 py-0.5 text-[11.5px] text-secondary"
        title={quoteChip.quote}
      >
        <Quote aria-hidden="true" className="size-3 shrink-0 text-tertiary" strokeWidth={1.8} />
        <span className="min-w-0 truncate text-primary">
          “{collapsedQuote.length > 96 ? `${collapsedQuote.slice(0, 95)}…` : collapsedQuote}”
        </span>
        {onRemoveQuoteChip ? (
          <button
            type="button"
            disabled={disabled}
            aria-label={t('conversation.context_mode.quote_chip_remove_aria')}
            onClick={onRemoveQuoteChip}
            className="grid size-4 shrink-0 cursor-pointer place-items-center rounded-full text-tertiary hover:bg-surface hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-45"
          >
            <X aria-hidden="true" className="size-3" strokeWidth={2} />
          </button>
        ) : null}
      </span>
    </div>
  )
}

/**
 * Compact per-message control shown directly above the composer box for read-only `@role`:
 * - Single read-only `@role` with resumable threads: floating `New chat ⌄` / bound `↻ <title> ×` pill.
 * - Text-selection independent check (`quoteChip`) or parallel multi-`@`: compact status strip.
 * - Zero resumable threads or writable roles: renders nothing.
 */
export function ComposerCleanBriefStrip({
  roleSlug,
  parallelRoleSlugs,
  showCleanBriefToggle = false,
  enabled,
  disabled = false,
  onToggle,
  quoteChip,
  onRemoveQuoteChip,
  resumableThreads,
  selectedResumeRunId,
  selectedResumeThread,
  onSelectResumeRunId,
}: ComposerCleanBriefStripProps): React.JSX.Element | null {
  const { t } = useI18n()
  const isParallel = Boolean(parallelRoleSlugs && parallelRoleSlugs.length >= 2)
  const effectiveRoleSlug = roleSlug ?? parallelRoleSlugs?.[0]
  const showToggle = Boolean(showCleanBriefToggle && effectiveRoleSlug)
  const collapsedQuote = quoteChip?.quote.replace(/\s+/gu, ' ').trim()

  if (
    !showToggle &&
    !isParallel &&
    !quoteChip &&
    roleSlug &&
    ((resumableThreads && resumableThreads.length > 0) || selectedResumeThread) &&
    onSelectResumeRunId
  ) {
    return (
      <ComposerReadOnlyThreadPicker
        roleSlug={roleSlug}
        threads={resumableThreads ?? []}
        selectedRunId={selectedResumeRunId}
        selectedThread={selectedResumeThread}
        disabled={disabled}
        onSelect={onSelectResumeRunId}
      />
    )
  }

  if (!quoteChip && !showToggle && !isParallel) return null

  const formattedParallelRoles = parallelRoleSlugs?.map((slug) => `@${slug}`).join(' ') ?? ''

  return (
    <div
      data-pact-clean-brief-strip
      className="flex min-w-0 flex-col gap-1.5 rounded-xl border border-border bg-surface-raised px-2.5 py-1.5 text-caption"
    >
      {quoteChip && collapsedQuote ? (
        <ComposerQuoteChipBar
          quoteChip={quoteChip}
          disabled={disabled}
          onRemoveQuoteChip={onRemoveQuoteChip}
        />
      ) : null}

      {showToggle || isParallel ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {showToggle && effectiveRoleSlug ? (
            <button
              type="button"
              data-pact-clean-brief-toggle
              data-pact-clean-brief-active={enabled ? 'true' : 'false'}
              aria-pressed={enabled}
              aria-label={t('conversation.context_mode.toggle_aria')}
              disabled={disabled}
              onClick={onToggle}
              className={`pact-pressable inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-pill border px-2 text-[11.5px] leading-none transition-colors focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45 ${
                enabled
                  ? 'border-focus/40 bg-accent-soft font-medium text-focus'
                  : 'border-border bg-surface-muted/70 text-secondary hover:border-border-strong hover:text-primary'
              }`}
            >
              <Sparkles aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.85} />
              <span>
                {enabled
                  ? t('conversation.context_mode.clean_on')
                  : t('conversation.context_mode.clean_off')}
              </span>
            </button>
          ) : null}
          <span className="min-w-0 truncate text-[11.5px] text-tertiary">
            {isParallel
              ? t('conversation.context_mode.parallel_hint', { roles: formattedParallelRoles })
              : enabled && effectiveRoleSlug
                ? t('conversation.context_mode.clean_on_note', { role: effectiveRoleSlug })
                : t('conversation.context_mode.clean_off_note')}
          </span>
        </div>
      ) : null}
    </div>
  )
}
