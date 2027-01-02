import { Bot, CornerUpLeft } from 'lucide-react'
import { useEffect, useState } from 'react'

import type {
  AgentRun,
  AnchoredComment,
  CollaborationSession,
  CollaborationTask,
  CommentAnchor,
  ConversationPage,
  RoleCapability,
  RunProgressStep,
  RuntimeAgentId,
  SessionRole,
  SessionSettings,
  ComposerSkillSelection,
  SupportedUiLocale,
} from '@pact/contracts'
import type { I18nRuntime } from '@pact/i18n'

import {
  agentDisplayName,
  BUILTIN_ADVISOR_DEFAULT_NAME,
  BUILTIN_ADVISOR_DEFAULT_SPECIALTY,
  BUILTIN_ADVISOR_ROLE_ID,
  BUILTIN_ADVISOR_SLUG,
  collaborationContinuationLimit,
  counterpartAgent,
  DEFAULT_COLLABORATION_LIMITS,
  fanoutTerminationReason,
  isCollaborationOpenMode,
  isConversationBackgroundReport,
  isLeadProgressEligible,
  isStopFailure,
  LEAD_ROLE_ID,
  parseComposerCommandPrefix,
  resolveActiveRoles,
  resolveAdvisorRole,
  USER_SKIPPED_QUEUED_REASON,
} from '@pact/contracts'
import { getCachedDateTimeFormat } from '@pact/i18n/renderer'

import type { ComposerDocument } from './composer-document'
import type { ComposerEditorHandle } from './ComposerEditor'
import type { DraftImage } from './image-client'
import type { ConversationComposerMention } from './useConversation'
import type { WorkspaceChangesList } from './WorkspaceChangesCard'

import { assertComposerEditCapacity } from './composer-capacity'
import {
  composerHasContent,
  isMainMentionTrailingBoundary,
  isMentionLeadingBoundary,
  replaceComposerDocument,
  resolveComposerRoute,
} from './composer-document'

export const EMPTY_SKILLS: ComposerSkillSelection[] = []
export const EMPTY_IMAGES: readonly DraftImage[] = []
export const EMPTY_COMMENTS: AnchoredComment[] = []
export const ignoreSkillChanges = (_value: ComposerSkillSelection[]): void => undefined

export const TRANSCRIPT_OVERSCAN = 4
const SLOW_LOAD_INDICATOR_DELAY_MS = 180
const COLD_ARRIVE_DURATION_MS = 160
export const CONVERSATION_WIDTH = 'w-full max-w-[var(--pact-conversation-max-width)]'
export const OLDER_HISTORY_SCROLL_THRESHOLD = 160

/** Tracks delayed slow-load placeholder visibility and one-shot cold initial arrival. */
export function useTranscriptHandoff(options: {
  readonly hasSnapshot: boolean
  readonly hasRows: boolean
  readonly loading: boolean
  readonly hasReadError: boolean
  readonly visible: boolean
  readonly warmRefreshPending: boolean
}): {
  readonly showSlowLoading: boolean
  readonly listArriveClass: string | undefined
  readonly emptyStateClass: string
} {
  const { hasSnapshot, hasRows, loading, hasReadError, visible, warmRefreshPending } = options
  const [slowLoadingReady, setSlowLoadingReady] = useState(false)
  const [arrival, setArrival] = useState<'pending' | 'cold-list' | 'cold-empty' | 'settled'>(() =>
    hasSnapshot ? 'settled' : 'pending',
  )
  const waitingForColdSnapshot = !hasSnapshot && loading && !hasReadError && visible
  if (!waitingForColdSnapshot && slowLoadingReady) setSlowLoadingReady(false)
  if (arrival === 'pending' && hasSnapshot) {
    setArrival(warmRefreshPending ? 'settled' : hasRows ? 'cold-list' : 'cold-empty')
  } else if (arrival === 'cold-empty' && hasRows) {
    setArrival('settled')
  }
  useEffect(() => {
    if (!waitingForColdSnapshot) return undefined
    const timer = window.setTimeout(() => setSlowLoadingReady(true), SLOW_LOAD_INDICATOR_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [waitingForColdSnapshot])
  useEffect(() => {
    if (arrival !== 'cold-list' && arrival !== 'cold-empty') return undefined
    const timer = window.setTimeout(() => setArrival('settled'), COLD_ARRIVE_DURATION_MS)
    return () => window.clearTimeout(timer)
  }, [arrival])
  return {
    showSlowLoading: waitingForColdSnapshot && slowLoadingReady,
    listArriveClass: arrival === 'cold-list' ? 'pact-transcript-cold-arrive' : undefined,
    emptyStateClass:
      arrival === 'cold-empty'
        ? 'my-auto py-spacious text-center pact-transcript-cold-arrive'
        : 'my-auto py-spacious text-center',
  }
}

/**
 * Computes mounted virtual row indexes bounded by `maxItems`, ensuring visible viewport rows
 * and active selection/focus/anchor pins take precedence over ordinary overscan.
 */
export function buildTranscriptVirtualRange(
  rangeCount: number,
  defaultIndexes: readonly number[],
  pinnedIndexes: readonly number[],
  maxItems: number,
  preferInitialTail: boolean,
  coreViewportRange?: { readonly startIndex: number; readonly endIndex: number },
): number[] {
  if (rangeCount <= 0 || maxItems <= 0) return []
  const indexes = new Set<number>()
  const addValid = (index: number): boolean => {
    if (index < 0 || index >= rangeCount) return false
    if (indexes.size >= maxItems && !indexes.has(index)) return false
    indexes.add(index)
    return true
  }
  if (preferInitialTail) {
    const tailCount = Math.min(rangeCount, TRANSCRIPT_OVERSCAN * 2 + 4, maxItems)
    for (let index = rangeCount - tailCount; index < rangeCount; index += 1) {
      addValid(index)
    }
    for (const index of pinnedIndexes) {
      if (indexes.size >= maxItems) break
      addValid(index)
    }
    return [...indexes].toSorted((a, b) => a - b)
  }
  if (coreViewportRange) {
    const start = Math.max(0, coreViewportRange.startIndex)
    const end = Math.min(rangeCount - 1, coreViewportRange.endIndex)
    for (let index = start; index <= end; index += 1) {
      if (indexes.size >= maxItems) break
      addValid(index)
    }
  }
  for (const index of pinnedIndexes) {
    if (indexes.size >= maxItems) break
    addValid(index)
  }
  for (const index of defaultIndexes) {
    if (indexes.size >= maxItems) break
    addValid(index)
  }
  return [...indexes].toSorted((a, b) => a - b)
}
const WORKSPACE_FILES_LRU_LIMIT = 8
const MAX_CONCURRENT_WORKSPACE_FILE_LOADS = 2
const MAX_WORKSPACE_FILE_LOAD_WAITERS = 12

export interface WorkspaceFileLoadIntent {
  expand: boolean
  open: boolean
  contextGeneration?: number | undefined
  targetRevision: number
}

export function coalesceWorkspaceLoadIntent(
  previous: WorkspaceFileLoadIntent | undefined,
  next: WorkspaceFileLoadIntent,
  options?: { autoRefresh?: boolean | undefined },
): WorkspaceFileLoadIntent {
  if (!previous) return next
  const open = previous.open || next.open
  const contextGeneration =
    options?.autoRefresh && previous.open
      ? previous.contextGeneration
      : next.open
        ? next.contextGeneration
        : previous.open
          ? previous.contextGeneration
          : undefined
  return {
    expand: previous.expand || next.expand,
    open,
    contextGeneration,
    targetRevision: Math.max(previous.targetRevision, next.targetRevision),
  }
}

export interface WorkspaceFileLoadWaiterInput {
  ownerId: symbol
  changeSetId: string
  priority: boolean
  timeoutMs: number
  shouldDispatch: () => boolean
  onGrant: () => void
  onReject: (reason: 'queue_full' | 'timeout') => void
}

interface WorkspaceFileLoadWaiterEntry extends WorkspaceFileLoadWaiterInput {
  deadlineTimer: number | undefined
}

interface WorkspaceFileLoadCoordinator {
  physicalInFlight: number
  waitQueue: WorkspaceFileLoadWaiterEntry[]
}

const workspaceLoadCoordinators = new WeakMap<object, WorkspaceFileLoadCoordinator>()
const fallbackWorkspaceLoadCoordinator: WorkspaceFileLoadCoordinator = {
  physicalInFlight: 0,
  waitQueue: [],
}

function getWorkspaceLoadCoordinator(): WorkspaceFileLoadCoordinator {
  const key = typeof window !== 'undefined' ? window.pact : undefined
  if (!key || typeof key !== 'object') return fallbackWorkspaceLoadCoordinator
  let coordinator = workspaceLoadCoordinators.get(key)
  if (!coordinator) {
    coordinator = { physicalInFlight: 0, waitQueue: [] }
    workspaceLoadCoordinators.set(key, coordinator)
  }
  return coordinator
}

function drainWorkspaceFileLoadWaiters(coordinator: WorkspaceFileLoadCoordinator): void {
  while (
    coordinator.physicalInFlight < MAX_CONCURRENT_WORKSPACE_FILE_LOADS &&
    coordinator.waitQueue.length > 0
  ) {
    let index = coordinator.waitQueue.findIndex((entry) => entry.priority)
    if (index === -1) index = 0
    const [waiter] = coordinator.waitQueue.splice(index, 1)
    if (!waiter) break
    if (waiter.deadlineTimer !== undefined) {
      window.clearTimeout(waiter.deadlineTimer)
      waiter.deadlineTimer = undefined
    }
    if (!waiter.shouldDispatch()) continue
    waiter.onGrant()
  }
}

export function tryAcquireWorkspaceFileLoadSlot(): (() => void) | undefined {
  const coordinator = getWorkspaceLoadCoordinator()
  if (coordinator.physicalInFlight >= MAX_CONCURRENT_WORKSPACE_FILE_LOADS) return undefined
  coordinator.physicalInFlight += 1
  let released = false
  return () => {
    if (released) return
    released = true
    coordinator.physicalInFlight = Math.max(0, coordinator.physicalInFlight - 1)
    drainWorkspaceFileLoadWaiters(coordinator)
  }
}

export function enqueueWorkspaceFileLoadWaiter(
  input: WorkspaceFileLoadWaiterInput,
): 'queued' | 'updated' | 'queue_full' {
  const coordinator = getWorkspaceLoadCoordinator()
  const existing = coordinator.waitQueue.find(
    (entry) => entry.ownerId === input.ownerId && entry.changeSetId === input.changeSetId,
  )
  if (existing) {
    existing.priority = existing.priority || input.priority
    existing.shouldDispatch = input.shouldDispatch
    existing.onGrant = input.onGrant
    existing.onReject = input.onReject
    return 'updated'
  }
  for (let i = coordinator.waitQueue.length - 1; i >= 0; i -= 1) {
    const entry = coordinator.waitQueue[i]
    if (entry && !entry.shouldDispatch()) {
      if (entry.deadlineTimer !== undefined) {
        window.clearTimeout(entry.deadlineTimer)
        entry.deadlineTimer = undefined
      }
      coordinator.waitQueue.splice(i, 1)
    }
  }
  if (coordinator.waitQueue.length >= MAX_WORKSPACE_FILE_LOAD_WAITERS) {
    if (input.priority) {
      const victimIndex = coordinator.waitQueue.findIndex((entry) => !entry.priority)
      if (victimIndex >= 0) {
        const [victim] = coordinator.waitQueue.splice(victimIndex, 1)
        if (victim) {
          if (victim.deadlineTimer !== undefined) {
            window.clearTimeout(victim.deadlineTimer)
            victim.deadlineTimer = undefined
          }
          victim.onReject('queue_full')
        }
      } else {
        input.onReject('queue_full')
        return 'queue_full'
      }
    } else {
      input.onReject('queue_full')
      return 'queue_full'
    }
  }
  const entry: WorkspaceFileLoadWaiterEntry = {
    ...input,
    deadlineTimer: undefined,
  }
  entry.deadlineTimer = window.setTimeout(() => {
    entry.deadlineTimer = undefined
    const index = coordinator.waitQueue.indexOf(entry)
    if (index === -1) return
    coordinator.waitQueue.splice(index, 1)
    entry.onReject('timeout')
  }, input.timeoutMs)
  coordinator.waitQueue.push(entry)
  return 'queued'
}

export function promoteWorkspaceFileLoadWaiter(ownerId: symbol, changeSetId: string): void {
  const coordinator = getWorkspaceLoadCoordinator()
  const existing = coordinator.waitQueue.find(
    (entry) => entry.ownerId === ownerId && entry.changeSetId === changeSetId,
  )
  if (existing) {
    existing.priority = true
  }
}

export function cancelWorkspaceFileLoadWaiters(ownerId: symbol): void {
  const coordinator = getWorkspaceLoadCoordinator()
  for (let i = coordinator.waitQueue.length - 1; i >= 0; i -= 1) {
    const entry = coordinator.waitQueue[i]
    if (entry && entry.ownerId === ownerId) {
      if (entry.deadlineTimer !== undefined) {
        window.clearTimeout(entry.deadlineTimer)
        entry.deadlineTimer = undefined
      }
      coordinator.waitQueue.splice(i, 1)
    }
  }
}

const MESSAGE_TIME_OPTIONS: Intl.DateTimeFormatOptions = {
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
}

const MESSAGE_DATE_TIME_OPTIONS: Intl.DateTimeFormatOptions = {
  dateStyle: 'medium',
  timeStyle: 'short',
}

export function formatMessageTime(date: Date, locale: SupportedUiLocale = 'en'): string {
  return getCachedDateTimeFormat(locale, MESSAGE_TIME_OPTIONS).format(date)
}

export function formatMessageDateTime(date: Date, locale: SupportedUiLocale = 'en'): string {
  return getCachedDateTimeFormat(locale, MESSAGE_DATE_TIME_OPTIONS).format(date)
}

export const agentName = (id: RuntimeAgentId): string => agentDisplayName(id)

export function localizeBuiltinAdvisorName(
  displayName: string | null | undefined,
  hint: {
    roleId?: string | null | undefined
    roleSlug?: string | null | undefined
    isBuiltin?: boolean | undefined
  },
  t?: I18nRuntime['t'],
): string | undefined {
  const isBuiltinAdvisor =
    Boolean(hint.isBuiltin) ||
    hint.roleId === BUILTIN_ADVISOR_ROLE_ID ||
    hint.roleSlug === BUILTIN_ADVISOR_SLUG
  if (isBuiltinAdvisor && (!displayName || displayName === BUILTIN_ADVISOR_DEFAULT_NAME)) {
    return t ? t('session_settings.builtin_advisor_name') : BUILTIN_ADVISOR_DEFAULT_NAME
  }
  return displayName ?? undefined
}

export function resolveSessionRoleLabel(
  settings: Pick<SessionSettings, 'lead' | 'roles'> | undefined,
  input: {
    roleId?: string | null | undefined
    roleSlug?: string | null | undefined
    roleDisplayName?: string | null | undefined
    agentId?: RuntimeAgentId | undefined
  },
  options: {
    readonly style?: 'display' | 'badge'
    readonly preferAdvisor?: boolean
    readonly t?: I18nRuntime['t']
  } = {},
): string {
  const style = options.style ?? 'display'
  const leadLabel = options.t ? options.t('conversation.role.lead') : 'Lead'
  const formatRole = (role: {
    id?: string | null | undefined
    slug?: string | null | undefined
    displayName?: string | null | undefined
    isBuiltin?: boolean | undefined
  }): string | undefined => {
    const localizedName = localizeBuiltinAdvisorName(
      role.displayName,
      { roleId: role.id, roleSlug: role.slug, isBuiltin: role.isBuiltin },
      options.t,
    )
    if (style === 'badge') {
      if (role.slug) return `@${role.slug}`
      if (localizedName) return localizedName
      return undefined
    }
    if (localizedName) return localizedName
    if (role.slug) return `@${role.slug}`
    return undefined
  }

  if (input.roleId === LEAD_ROLE_ID) return leadLabel
  if (input.roleSlug || input.roleDisplayName) {
    const formatted = formatRole({
      id: input.roleId,
      slug: input.roleSlug,
      displayName: input.roleDisplayName,
    })
    if (formatted) return formatted
  }
  const roles = settings?.roles ?? []
  if (input.roleId) {
    const byId = roles.find((role) => role.id === input.roleId)
    const formatted = byId ? formatRole(byId) : undefined
    if (formatted) return formatted
  }
  if (input.agentId) {
    const activeRoles = resolveActiveRoles(roles)
    if (options.preferAdvisor) {
      const advisor = resolveAdvisorRole(activeRoles)
      if (advisor && advisor.agentId === input.agentId) {
        const formatted = formatRole(advisor)
        if (formatted) return formatted
      }
    }
    if (settings && input.agentId === settings.lead.agentId) return leadLabel
    const matchingActive = activeRoles.filter((role) => role.agentId === input.agentId)
    const matched =
      resolveAdvisorRole(matchingActive) ??
      (matchingActive.length === 1 ? matchingActive[0] : undefined) ??
      matchingActive[0] ??
      roles.find((role) => role.agentId === input.agentId)
    const formatted = matched ? formatRole(matched) : undefined
    if (formatted) return formatted
    return agentDisplayName(input.agentId)
  }
  return leadLabel
}

export const speakerCrestClasses = (id: RuntimeAgentId | undefined): string =>
  id === 'claude'
    ? 'bg-speaker-claude text-speaker-claude-foreground'
    : id === 'agy'
      ? 'bg-speaker-agy text-speaker-agy-foreground'
      : 'bg-speaker-codex text-speaker-codex-foreground'

export const speakerLineClass = (id: RuntimeAgentId | undefined): string =>
  id === 'claude'
    ? 'border-speaker-claude-line'
    : id === 'agy'
      ? 'border-speaker-agy-line'
      : 'border-speaker-codex-line'

export const speakerForegroundClass = (id: RuntimeAgentId | undefined): string =>
  id === 'claude'
    ? 'text-speaker-claude-foreground'
    : id === 'agy'
      ? 'text-speaker-agy-foreground'
      : 'text-speaker-codex-foreground'

export const speakerDotClass = (id: RuntimeAgentId | undefined): string =>
  id === 'claude'
    ? 'bg-speaker-claude-foreground'
    : id === 'agy'
      ? 'bg-speaker-agy-foreground'
      : 'bg-speaker-codex-foreground'

export function hidePopoverSafely(element: HTMLElement | null): void {
  if (!element || typeof element.hidePopover !== 'function') return
  try {
    element.hidePopover()
  } catch {
    // Already hidden or popover API unavailable.
  }
}

export function commentSourceLabel(
  anchor: CommentAnchor,
  currentSession?: Pick<CollaborationSession, 'id' | 'parentSessionId'>,
  t?: I18nRuntime['t'],
): string {
  return anchor.type === 'file'
    ? anchor.trail?.stepNumber !== undefined &&
      anchor.trail.totalSteps !== undefined &&
      anchor.trail.stepTitle
      ? t
        ? t('code_trail.comment_source_step', {
            current: anchor.trail.stepNumber,
            total: anchor.trail.totalSteps,
            title: anchor.trail.stepTitle,
          })
        : `Trail ${anchor.trail.stepNumber}/${anchor.trail.totalSteps} · ${anchor.trail.stepTitle}`
      : anchor.trail?.trailTitle
        ? t
          ? t('code_trail.comment_source_trail', { title: anchor.trail.trailTitle })
          : `Trail · ${anchor.trail.trailTitle}`
        : anchor.path
    : anchor.type === 'cutoff_message'
      ? (currentSession?.parentSessionId &&
          anchor.sourceSessionId === currentSession.parentSessionId) ||
        anchor.sourceSessionId === currentSession?.id
        ? t
          ? t('conversation.role.main_chat')
          : 'Main chat'
        : t
          ? t('conversation.role.side_chat')
          : 'Side chat'
      : anchor.plan
        ? t
          ? t('conversation.comment_source.plan_version', { version: anchor.plan.version })
          : `Plan v${anchor.plan.version}`
        : anchor.report
          ? t
            ? t('conversation.comment_source.review')
            : 'Review'
          : t
            ? t('conversation.comment_source.message')
            : 'Message'
}

export function hasVisibleChanges(run: AgentRun | undefined): boolean {
  return Boolean(
    run?.workspaceChanges &&
    run.workspaceChanges.fileCount > 0 &&
    (run.workspaceChanges.finalizedAt || run.dispatchPhase === 'ended'),
  )
}

export interface MentionQuery {
  start: number
  end: number
  query: string
  atLineStart?: boolean | undefined
}

export interface MentionOption {
  token: `@${string}`
  kind?: 'route' | 'main' | undefined
  label: string
  description: string
  capability?: RoleCapability | undefined
  roleId?: string | undefined
  agentId?: RuntimeAgentId | undefined
  route?: ConversationComposerMention['route'] | undefined
  icon: typeof Bot
}

export function buildMentionOptions(
  roles: readonly SessionRole[],
  isSideChat: boolean,
  t?: I18nRuntime['t'],
): MentionOption[] {
  const options: MentionOption[] = resolveActiveRoles(roles).map((role) => ({
    token: `@${role.slug}`,
    kind: 'route',
    label:
      localizeBuiltinAdvisorName(
        role.displayName,
        { roleId: role.id, roleSlug: role.slug, isBuiltin: role.isBuiltin },
        t,
      ) ?? role.displayName,
    description:
      role.isBuiltin && role.specialty === BUILTIN_ADVISOR_DEFAULT_SPECIALTY && t
        ? t('session_settings.builtin_advisor_specialty')
        : role.specialty,
    capability: role.capability,
    roleId: role.id,
    agentId: role.agentId,
    route: { type: 'role', roleSlug: role.slug, agentId: role.agentId },
    icon: Bot,
  }))
  if (isSideChat) {
    return [
      {
        token: '@Main',
        kind: 'main',
        label: t ? t('conversation.role.main_chat') : 'Main chat',
        description: t
          ? t('conversation.role.mention_main_desc')
          : 'Mention main chat so the agent can send a takeaway',
        icon: CornerUpLeft,
      },
      ...options,
    ]
  }
  return options
}

export function mentionQueryAt(value: string, cursor: number): MentionQuery | undefined {
  const prefix = value.slice(0, cursor)
  const at = prefix.lastIndexOf('@')
  if (at < 0) return undefined
  const query = prefix.slice(at + 1)
  if (/[\s@]/u.test(query)) return undefined
  if (!isMentionLeadingBoundary(at > 0 ? prefix[at - 1] : undefined)) return undefined
  if (at >= 2 && prefix[at - 1] === '/' && /[A-Za-z0-9._:-]/u.test(prefix[at - 2]!)) {
    return undefined
  }
  if (/^main/iu.test(query)) {
    const trailingChar = at + 5 < value.length ? value[at + 5] : undefined
    const afterTrailingChar = at + 6 < value.length ? value[at + 6] : undefined
    if (query.length > 4 && isMainMentionTrailingBoundary(trailingChar, afterTrailingChar)) {
      return undefined
    }
    if (
      query.length === 4 &&
      trailingChar !== undefined &&
      !/\s/u.test(trailingChar) &&
      isMainMentionTrailingBoundary(trailingChar, afterTrailingChar)
    ) {
      return undefined
    }
  }
  const atLineStart = !/\S/u.test(value.slice(0, at))
  return { start: at, end: cursor, query, atLineStart }
}

export async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * Maintains a bounded LRU Map of per-card workspace file lists (max 8 entries)
 * so expanding or inspecting one change card never evicts or overwrites another.
 */
export function upsertWorkspaceFilesLru(
  current: ReadonlyMap<string, WorkspaceChangesList>,
  changeSetId: string,
  entry: WorkspaceChangesList,
  maxEntries = WORKSPACE_FILES_LRU_LIMIT,
): Map<string, WorkspaceChangesList> {
  const next = new Map(current)
  if (next.has(changeSetId)) next.delete(changeSetId)
  next.set(changeSetId, entry)
  while (next.size > maxEntries) {
    const oldestKey = next.keys().next().value
    if (oldestKey === undefined) break
    next.delete(oldestKey)
  }
  return next
}

export type PlanStatusTone = 'ready' | 'warning' | 'info' | 'neutral'

export function resolvePlanStatusTone(
  planningTask: CollaborationTask,
  planSync: Extract<ConversationPage, { scope: 'collaboration' }>['view']['planSync'] | undefined,
): PlanStatusTone {
  if (planSync) return 'warning'
  if (planningTask.status === 'running' && planningTask.stage === 'plan') return 'info'
  if (planningTask.status === 'running' && planningTask.stage === 'plan_review') return 'info'
  const continuationLimit = collaborationContinuationLimit(
    planningTask,
    DEFAULT_COLLABORATION_LIMITS,
  )
  if (continuationLimit?.stage === 'plan_review' && planningTask.automation === 'paused') {
    return 'warning'
  }
  if (
    planningTask.review?.stage === 'plan_review' &&
    planningTask.planReference &&
    planningTask.review.planReference?.version === planningTask.planVersion &&
    planningTask.review.planReference?.document.sha256 ===
      planningTask.planReference.document.sha256
  ) {
    if (planningTask.review.verdict === 'accepted') return 'ready'
    if (planningTask.review.verdict === 'changes_requested') return 'warning'
    return isCollaborationOpenMode(planningTask) ? 'neutral' : 'info'
  }
  if (planningTask.unreviewedPlanActor) return 'neutral'
  if (isCollaborationOpenMode(planningTask)) return 'ready'
  return 'info'
}

export function resolvePlanStatusLabel(
  planningTask: CollaborationTask,
  planSync: Extract<ConversationPage, { scope: 'collaboration' }>['view']['planSync'] | undefined,
  t?: I18nRuntime['t'],
): string {
  if (planSync) return t ? t('conversation.plan_status.needs_restore') : 'Needs restore'
  if (planningTask.status === 'running' && planningTask.stage === 'plan')
    return t ? t('conversation.plan_status.drafting') : 'Drafting'
  if (planningTask.status === 'running' && planningTask.stage === 'plan_review')
    return t ? t('conversation.plan_status.in_review') : 'In review'
  const continuationLimit = collaborationContinuationLimit(
    planningTask,
    DEFAULT_COLLABORATION_LIMITS,
  )
  if (continuationLimit?.stage === 'plan_review' && planningTask.automation === 'paused') {
    return t
      ? t('conversation.plan_status.paused_rounds', { count: continuationLimit.used })
      : `Paused (${continuationLimit.used} ${continuationLimit.used === 1 ? 'round' : 'rounds'})`
  }
  if (
    planningTask.review?.stage === 'plan_review' &&
    planningTask.planReference &&
    planningTask.review.planReference?.version === planningTask.planVersion &&
    planningTask.review.planReference?.document.sha256 ===
      planningTask.planReference.document.sha256
  ) {
    if (planningTask.review.verdict === 'accepted')
      return t ? t('conversation.plan_status.approved') : 'Approved'
    if (planningTask.review.verdict === 'changes_requested')
      return t ? t('conversation.plan_status.changes_requested') : 'Changes requested'
    return isCollaborationOpenMode(planningTask)
      ? t
        ? t('conversation.plan_status.unreviewed')
        : 'Unreviewed'
      : t
        ? t('conversation.plan_status.in_review')
        : 'In review'
  }
  if (planningTask.unreviewedPlanActor)
    return t ? t('conversation.plan_status.unreviewed') : 'Unreviewed'
  if (isCollaborationOpenMode(planningTask))
    return t ? t('conversation.plan_status.approved') : 'Approved'
  return planningTask.stage === 'plan_review'
    ? t
      ? t('conversation.plan_status.in_review')
      : 'In review'
    : t
      ? t('conversation.plan_status.drafting')
      : 'Drafting'
}

export function validateReviewFixComposerDraft(input: {
  document: ComposerDocument
  targetActor: RuntimeAgentId
  targetActorLabel?: string | undefined
  defaultRecipient: RuntimeAgentId
  secondaryAgentId: RuntimeAgentId
  staged: boolean
  hasImages: boolean
  hasReturnedOrSavedInput: boolean
  hasUnsavedCommentEditor: boolean
  hasDraftComments: boolean
  t?: I18nRuntime['t']
}): { ok: true; note: string; attachDraftComments: boolean } | { ok: false; notice: string } {
  const { t } = input
  const prefix = parseComposerCommandPrefix(input.document.text, input.document.skills)
  if (prefix.error) return { ok: false, notice: prefix.error }
  if (prefix.btw) {
    return {
      ok: false,
      notice: input.staged
        ? t
          ? t('conversation.review_fix.validation.clear_before_btw')
          : 'Clear the selected review findings before starting a /btw side chat.'
        : t
          ? t('conversation.review_fix.validation.send_or_clear_btw')
          : 'Send or clear your /btw side chat draft before starting a Fix.',
    }
  }
  if (
    prefix.pact ||
    input.hasImages ||
    input.document.skills.length > 0 ||
    input.hasReturnedOrSavedInput
  ) {
    return {
      ok: false,
      notice: input.staged
        ? t
          ? t('conversation.review_fix.validation.clear_before_rich')
          : 'Clear the selected review findings before sending images, skills, or a Pact command.'
        : t
          ? t('conversation.review_fix.validation.send_or_clear_rich')
          : 'Send or clear images, skills, or Pact commands in Composer before starting a Fix.',
    }
  }
  if (input.hasUnsavedCommentEditor) {
    return {
      ok: false,
      notice: t
        ? t('conversation.review_fix.validation.save_open_comment')
        : 'Save or cancel your open comment before sending this fix.',
    }
  }
  const { sendRoute } = resolveComposerRoute(input.document, input.defaultRecipient, {
    secondaryAgentId: input.secondaryAgentId,
  })
  const targetLabel = input.targetActorLabel ?? agentDisplayName(input.targetActor)
  if (sendRoute?.type === 'all') {
    return {
      ok: false,
      notice: t
        ? t(
            input.staged
              ? 'conversation.review_fix.validation.target_all_staged'
              : 'conversation.review_fix.validation.target_all',
            { target: targetLabel },
          )
        : `Review fixes target ${targetLabel}. Remove @all${input.staged ? ' or clear the selected review findings' : ''}.`,
    }
  }
  if (sendRoute?.type === 'agent' && sendRoute.agentId !== input.targetActor) {
    return {
      ok: false,
      notice: t
        ? t(
            input.staged
              ? 'conversation.review_fix.validation.target_other_staged'
              : 'conversation.review_fix.validation.target_other',
            { target: targetLabel, agent: sendRoute.agentId },
          )
        : `Review fixes target ${targetLabel}. Remove @${sendRoute.agentId}${input.staged ? ' or clear the selected review findings' : ''}.`,
    }
  }
  const rawNote = composerHasContent(input.document.text) ? input.document.text.trim() : ''
  const normalizedNote =
    rawNote &&
    sendRoute?.type === 'agent' &&
    sendRoute.agentId === input.targetActor &&
    new RegExp(`^@${input.targetActor}\\b\\s*$`, 'iu').test(rawNote)
      ? ''
      : rawNote
  if (normalizedNote.length > 32_768) {
    return {
      ok: false,
      notice: t
        ? t('conversation.review_fix.validation.note_too_long')
        : 'Fix note is too long (maximum 32,768 characters).',
    }
  }
  return { ok: true, note: normalizedNote, attachDraftComments: input.hasDraftComments }
}

export function resolveUnresolvedReviewRepairActor(
  task: CollaborationTask | undefined,
  reviewActor: RuntimeAgentId | undefined,
): RuntimeAgentId | undefined {
  if (!task || !reviewActor) return undefined
  return counterpartAgent(task, reviewActor)
}

export function buildFindingsRefreshKey(input: {
  latestRun?: Pick<AgentRun, 'id' | 'status' | 'updatedAt'> | undefined
  taskRevision?: number | undefined
  worktreeStatus?: string | undefined
  runs?: readonly AgentRun[] | undefined
  messages?: readonly { id: string; role: string; workspaceRestore?: unknown }[] | undefined
}): string {
  const workspaceStamp = (input.runs ?? [])
    .filter((run) => run.workspaceChanges)
    .map(
      (run) =>
        `${run.id}:${run.workspaceChanges!.state}:${run.workspaceChanges!.revision ?? ''}:${run.workspaceChanges!.fileCount}`,
    )
    .join(',')
  const restoreStamp = (input.messages ?? [])
    .filter((message) => message.role === 'system' && Boolean(message.workspaceRestore))
    .map((message) => message.id)
    .join(',')
  return [
    input.latestRun?.id ?? '',
    input.latestRun?.status ?? '',
    input.latestRun?.updatedAt ?? '',
    input.taskRevision ?? '',
    input.worktreeStatus ?? '',
    workspaceStamp,
    restoreStamp,
  ].join('|')
}

export type AppendComposerDraftOutcome = 'applied' | 'locked' | 'too_large'
export type AppendTerminalDraftHandler = (
  block: string,
  options?: { preserveExternalFocus?: boolean | undefined },
) => AppendComposerDraftOutcome

export function appendTextToComposerEditor(
  editor: ComposerEditorHandle | null,
  block: string,
  allowed: boolean,
  options?: { preserveExternalFocus?: boolean | undefined },
): AppendComposerDraftOutcome {
  if (!allowed || !editor || editor.isComposing()) return 'locked'
  const current = editor.document()
  const separator = current.text.length > 0 ? (current.text.endsWith('\n') ? '\n' : '\n\n') : ''
  const inserted = `${separator}${block}`
  try {
    assertComposerEditCapacity(
      current.text,
      current.text.length,
      current.text.length,
      `${current.text}${inserted}`,
    )
    const nextDoc = replaceComposerDocument(current, {
      start: current.text.length,
      end: current.text.length,
      text: inserted,
    })
    const applied = editor.apply(
      nextDoc,
      { start: nextDoc.text.length, end: nextDoc.text.length },
      [{ start: current.text.length, end: current.text.length, text: inserted }],
      { preserveExternalFocus: options?.preserveExternalFocus, rethrowCapacity: true },
    )
    return applied ? 'applied' : 'locked'
  } catch {
    return 'too_large'
  }
}

export function isDelegatedSpecialistMessage(
  message: import('@pact/contracts').ConversationMessage,
  messageRun?: AgentRun,
): boolean {
  if (message.role !== 'assistant' || isConversationBackgroundReport(message)) return false
  const resolvedRoleId = message.roleId ?? messageRun?.roleId ?? LEAD_ROLE_ID
  const resolvedDelegationId = message.delegationId ?? messageRun?.delegationId
  return Boolean(resolvedDelegationId) && resolvedRoleId !== LEAD_ROLE_ID
}

export function buildLastAssistantMessageIdByRun(
  messages: readonly import('@pact/contracts').ConversationMessage[] | undefined,
): Map<string, string> {
  const owners = new Map<string, string>()
  for (const message of messages ?? []) {
    if (message.role === 'assistant' && message.runId) {
      owners.set(message.runId, message.id)
    }
  }
  return owners
}

export function isMessageForkEligible(input: {
  message: import('@pact/contracts').ConversationMessage
  messageRun?: AgentRun | undefined
  isLastAssistantInRun?: boolean | undefined
  isSideChat: boolean
  canFork: boolean
}): boolean {
  const isFinalSegment = !input.message.segmentFrozen && (input.isLastAssistantInRun ?? true)
  const runCompleted = !input.messageRun || input.messageRun.status === 'completed'
  return (
    !input.isSideChat &&
    input.canFork &&
    input.message.role === 'assistant' &&
    input.message.state === 'complete' &&
    runCompleted &&
    isFinalSegment &&
    !isConversationBackgroundReport(input.message) &&
    !isDelegatedSpecialistMessage(input.message, input.messageRun)
  )
}

export function findLatestForkableMessageId(input: {
  isSideChat: boolean
  canFork: boolean
  forkBlocked: boolean | undefined
  busy: boolean
  hasNewer: boolean
  messages: readonly import('@pact/contracts').ConversationMessage[] | undefined
  runsById?: ReadonlyMap<string, AgentRun> | undefined
}): string | undefined {
  if (
    input.isSideChat ||
    !input.canFork ||
    input.forkBlocked !== false ||
    input.busy ||
    input.hasNewer ||
    !input.messages?.length
  ) {
    return undefined
  }
  const lastAssistantByRun = buildLastAssistantMessageIdByRun(input.messages)
  return [...input.messages].toReversed().find((message) =>
    isMessageForkEligible({
      message,
      messageRun: message.runId ? input.runsById?.get(message.runId) : undefined,
      isLastAssistantInRun: !message.runId || lastAssistantByRun.get(message.runId) === message.id,
      isSideChat: input.isSideChat,
      canFork: input.canFork,
    }),
  )?.id
}

export function canAnswerIncompleteDecisionRun(
  inputGateState: string | undefined,
  previousDecisionRun: AgentRun | undefined,
): boolean {
  return (
    inputGateState !== 'incomplete' ||
    Boolean(
      previousDecisionRun &&
      ((previousDecisionRun.dispatchPhase === 'ended' &&
        previousDecisionRun.nativeEffectsState === 'settled') ||
        (!previousDecisionRun.nativeTurnId &&
          !previousDecisionRun.nativeOutcome &&
          ['not_sent', 'rejected'].includes(previousDecisionRun.dispatchPhase ?? '') &&
          ['not_dispatched', 'settled'].includes(previousDecisionRun.nativeEffectsState ?? ''))),
    )
  )
}

function isDelegatedSpecialistRow(
  row: import('./EditorialMessageItem').ConversationTranscriptRow,
  runsById: ReadonlyMap<string, AgentRun>,
): boolean {
  const { message } = row
  const run = row.run ?? (message?.runId ? runsById.get(message.runId) : undefined)
  if (message) {
    if (
      message.role === 'user' ||
      message.role === 'system' ||
      isConversationBackgroundReport(message)
    ) {
      return false
    }
    const roleId = message.roleId ?? run?.roleId ?? LEAD_ROLE_ID
    const delegationId = message.delegationId ?? run?.delegationId
    return Boolean(delegationId) && roleId !== LEAD_ROLE_ID
  }
  if (!row.key.startsWith('changes:') && run) {
    return Boolean(run.delegationId) && (run.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID
  }
  return false
}

function rowHasBottomHoverSlot(
  row: import('./EditorialMessageItem').ConversationTranscriptRow,
  runsById: ReadonlyMap<string, AgentRun>,
): boolean {
  const { message } = row
  if (!message || message.role === 'system') return false
  if (message.role === 'user' && message.workflowHandoff) return false
  return !isDelegatedSpecialistRow(row, runsById)
}

function isSubstantiveAssistantRow(
  row: import('./EditorialMessageItem').ConversationTranscriptRow,
  runsById: ReadonlyMap<string, AgentRun>,
): row is import('./EditorialMessageItem').ConversationTranscriptRow & {
  message: import('@pact/contracts').ConversationMessage
} {
  const { message } = row
  if (!message || message.role !== 'assistant' || isConversationBackgroundReport(message)) {
    return false
  }
  return !isDelegatedSpecialistRow(row, runsById)
}

function canShareAssistantTurnGroup(
  ownerMessage: import('@pact/contracts').ConversationMessage,
  candidateMessage: import('@pact/contracts').ConversationMessage,
  runsById: ReadonlyMap<string, AgentRun>,
): boolean {
  const ownerRun = ownerMessage.runId ? runsById.get(ownerMessage.runId) : undefined
  const candidateRun = candidateMessage.runId ? runsById.get(candidateMessage.runId) : undefined
  const ownerRoleId = ownerMessage.roleId ?? ownerRun?.roleId ?? LEAD_ROLE_ID
  const candidateRoleId = candidateMessage.roleId ?? candidateRun?.roleId ?? LEAD_ROLE_ID
  if (ownerRoleId === LEAD_ROLE_ID && candidateRoleId === LEAD_ROLE_ID) return true
  const ownerAgentId = ownerMessage.agentId ?? ownerRun?.agentId
  const candidateAgentId = candidateMessage.agentId ?? candidateRun?.agentId
  return ownerRoleId === candidateRoleId && ownerAgentId === candidateAgentId
}

export function canStopSpecialistIndividually(run: AgentRun | undefined): boolean {
  return Boolean(
    run &&
    ['starting', 'running', 'recovering'].includes(run.status) &&
    run.controlDisposition !== 'abandoned' &&
    ((run.delegationId && (run.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID) ||
      (run.fanoutBatchId && run.turnWriteAccess === 'read_only')),
  )
}

export function isDelegatedReadOnlyWorkerRun(
  run: Pick<AgentRun, 'delegationId' | 'roleId' | 'turnWriteAccess' | 'rolePersistence'>,
): boolean {
  if (!run.delegationId || run.turnWriteAccess !== 'read_only') return false
  return (run.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID || run.rolePersistence === 'ephemeral_cold'
}

export function isDelegatedWorkerRun(
  run: Pick<
    AgentRun,
    'delegationId' | 'roleId' | 'turnWriteAccess' | 'rolePersistence' | 'runPurpose'
  >,
): boolean {
  if (run.runPurpose === 'incremental_triage') return true
  if (!run.delegationId) return false
  return (run.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID || run.rolePersistence === 'ephemeral_cold'
}

export function needsStandaloneSpecialistPlaceholderRow(
  run: AgentRun,
  delegation: import('@pact/contracts').RoleDelegationSummary | undefined,
): boolean {
  if (run.runPurpose === 'incremental_triage') return false
  if (run.controlDisposition === 'abandoned' || !isDelegatedWorkerRun(run)) return false
  if (['starting', 'running', 'recovering'].includes(run.status)) return true
  if (run.status === 'failed' || run.status === 'interrupted') return true
  return Boolean(
    delegation &&
    (delegation.status === 'failed' ||
      delegation.status === 'cancelled' ||
      delegation.status === 'declined'),
  )
}

export function hasActiveDelegatedReadOnlyWorkers(
  snapshot:
    | Pick<import('./conversation-window').ConversationViewProjection, 'runs' | 'delegations'>
    | undefined,
): boolean {
  if (!snapshot) return false
  if (
    snapshot.runs.some(
      (run) =>
        run.controlDisposition !== 'abandoned' &&
        ['starting', 'running', 'recovering'].includes(run.status) &&
        isDelegatedReadOnlyWorkerRun(run),
    )
  ) {
    return true
  }
  return Boolean(
    snapshot.delegations?.some(
      (item) =>
        item.capability === 'read_only' &&
        (item.status === 'running' ||
          item.status === 'queued_on_turn' ||
          item.status === 'approved'),
    ),
  )
}

export function resolveComposerIdlePlaceholder(
  snapshot:
    | Pick<
        import('./conversation-window').ConversationViewProjection,
        'runs' | 'delegations' | 'writerActiveReadOnly' | 'sessionIssues' | 'queue'
      >
    | undefined,
  responseInProgress: boolean,
  t: I18nRuntime['t'],
): string {
  if (responseInProgress) {
    return t('conversation.composer.placeholder_default')
  }
  const issues = snapshot?.sessionIssues
  const leadDelivery = issues?.leadDelivery
  const hasBlockingBackgroundIssue = Boolean(
    issues?.agents.some(
      (issue) =>
        issue.phase === 'background_stopping' ||
        issue.phase === 'background_check' ||
        issue.phase === 'background_checking' ||
        (issue.phase === 'background_working' &&
          issue.reasonKey === 'conversation.background.strip_hint_queued'),
    ),
  )
  const queueInput = snapshot?.queue?.input
  const queueWaiting = Boolean(
    queueInput &&
    (queueInput.waitingForWriteLease ||
      (queueInput.waitingForBackground &&
        (issues === undefined ||
          issues.agents.some(
            (issue) =>
              issue.phase === 'background_working' ||
              issue.phase === 'background_stopping' ||
              issue.phase === 'background_check' ||
              issue.phase === 'background_checking',
          )))),
  )
  if (
    hasBlockingBackgroundIssue ||
    queueWaiting ||
    leadDelivery === 'queue' ||
    leadDelivery === 'checking' ||
    leadDelivery === 'blocked'
  ) {
    return t('conversation.composer.placeholder_default')
  }
  if (snapshot?.writerActiveReadOnly) {
    return t('conversation.composer.placeholder_writer_active')
  }
  if (hasActiveDelegatedReadOnlyWorkers(snapshot)) {
    return t('conversation.composer.placeholder_workers_active')
  }
  return t('conversation.composer.placeholder_default')
}

function compareIsoTimestamps(left: string, right: string): number {
  const leftMs = Date.parse(left)
  const rightMs = Date.parse(right)
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs)) {
    return leftMs - rightMs
  }
  return left.localeCompare(right)
}

function standaloneRowTimestamp(
  row: import('./EditorialMessageItem').ConversationTranscriptRow,
  runsById: ReadonlyMap<string, AgentRun>,
): string | undefined {
  if (row.postSteerTailRun) return row.postSteerTailRun.createdAt
  if (row.run) return row.run.createdAt
  if (row.message) {
    const msgRun = row.message.runId ? runsById.get(row.message.runId) : undefined
    return msgRun?.createdAt ?? row.message.createdAt
  }
  return undefined
}

function standaloneRowRootUserId(
  row: import('./EditorialMessageItem').ConversationTranscriptRow,
  runsById: ReadonlyMap<string, AgentRun>,
): string | undefined {
  if (row.postSteerTailRun) return row.postSteerTailRun.userMessageId
  if (row.run) return row.run.userMessageId
  if (row.message) {
    const msgRun = row.message.runId ? runsById.get(row.message.runId) : undefined
    return msgRun?.userMessageId ?? row.message.replyToMessageId
  }
  return undefined
}

export function findStandaloneSpecialistInsertIndex(
  rows: readonly import('./EditorialMessageItem').ConversationTranscriptRow[],
  run: AgentRun,
  runsById: ReadonlyMap<string, AgentRun>,
  parentRunId?: string,
): number {
  if (parentRunId) {
    const parentMsgIndex = rows.findLastIndex(
      (row) => row.message?.role === 'assistant' && row.message.runId === parentRunId,
    )
    const parentTailIndex = rows.findLastIndex((row) => row.postSteerTailRun?.id === parentRunId)
    const parentChangesIndex = rows.findLastIndex((row) => row.key === `changes:${parentRunId}`)
    const parentPlaceholderIndex = rows.findLastIndex(
      (row) => !row.message && !row.key.startsWith('changes:') && row.run?.id === parentRunId,
    )
    const parentIndex = Math.max(
      parentMsgIndex,
      parentTailIndex,
      parentChangesIndex,
      parentPlaceholderIndex,
    )
    if (parentIndex >= 0) {
      let index = parentIndex + 1
      while (index < rows.length) {
        const next = rows[index]!
        if (next.key === `changes:${parentRunId}`) {
          index += 1
          continue
        }
        const compatiblePeerParent =
          next.parentRunId === parentRunId ||
          (next.parentRunId === undefined &&
            standaloneRowRootUserId(next, runsById) === run.userMessageId)
        if (compatiblePeerParent && isDelegatedSpecialistRow(next, runsById)) {
          const nextTs = standaloneRowTimestamp(next, runsById)
          const nextId = next.run?.id ?? next.message?.runId ?? next.key
          const cmp = nextTs ? compareIsoTimestamps(nextTs, run.createdAt) : -1
          if (cmp < 0 || (cmp === 0 && nextId < run.id)) {
            index += 1
            continue
          }
        }
        break
      }
      return index
    }
  }
  const userIndex = rows.findIndex((row) => row.message?.id === run.userMessageId)
  if (userIndex >= 0) {
    let index = userIndex + 1
    while (index < rows.length) {
      const next = rows[index]!
      if (next.message?.role === 'user' && next.message.id !== run.userMessageId) break
      const nextRun =
        next.run ??
        next.postSteerTailRun ??
        (next.message?.runId ? runsById.get(next.message.runId) : undefined)
      const sameTurn =
        next.message?.replyToMessageId === run.userMessageId ||
        nextRun?.userMessageId === run.userMessageId
      if (!sameTurn) break
      const nextTs = standaloneRowTimestamp(next, runsById)
      const cmp = nextTs ? compareIsoTimestamps(nextTs, run.createdAt) : -1
      if (cmp > 0) break
      if (cmp === 0 && nextRun && nextRun.id > run.id && isDelegatedSpecialistRow(next, runsById)) {
        break
      }
      index += 1
    }
    return index
  }
  return -1
}

export function rowBelongsToTurnBeforeDelegation(
  candidate: import('./EditorialMessageItem').ConversationTranscriptRow,
  delegation: import('@pact/contracts').RoleDelegationSummary,
  runsById: ReadonlyMap<string, AgentRun>,
  parentRunCreatedAt: string | undefined,
): boolean {
  if (candidate.preStartDelegation) {
    if (candidate.preStartDelegation.parentRunId === delegation.parentRunId) return true
    if (candidate.preStartDelegation.rootUserMessageId !== delegation.rootUserMessageId)
      return false
    return (
      candidate.preStartDelegation.createdAt < delegation.createdAt ||
      (candidate.preStartDelegation.createdAt === delegation.createdAt &&
        candidate.preStartDelegation.turnSequenceOrdinal <= delegation.turnSequenceOrdinal)
    )
  }
  if (candidate.postSteerTailRun) {
    if (candidate.postSteerTailRun.id === delegation.parentRunId) return true
    if (candidate.postSteerTailRun.userMessageId !== delegation.rootUserMessageId) return false
    const cutoff = parentRunCreatedAt ?? delegation.createdAt
    return candidate.postSteerTailRun.createdAt <= cutoff
  }
  if (candidate.run) {
    if (candidate.key === `changes:${delegation.parentRunId}`) return true
    if (candidate.run.userMessageId !== delegation.rootUserMessageId) return false
    const cutoff = parentRunCreatedAt ?? delegation.createdAt
    return candidate.run.createdAt <= cutoff
  }
  if (candidate.message) {
    if (candidate.message.role === 'user') {
      const msgRun = candidate.message.runId ? runsById.get(candidate.message.runId) : undefined
      if (msgRun?.userMessageId !== delegation.rootUserMessageId) return false
      return candidate.message.createdAt <= delegation.createdAt
    }
    const msgRun = candidate.message.runId ? runsById.get(candidate.message.runId) : undefined
    const sameRoot =
      candidate.message.replyToMessageId === delegation.rootUserMessageId ||
      msgRun?.userMessageId === delegation.rootUserMessageId
    if (!sameRoot) return false
    const cutoff = parentRunCreatedAt ?? delegation.createdAt
    return (msgRun?.createdAt ?? candidate.message.createdAt) <= cutoff
  }
  return false
}

export function resolveActiveConversationRun(
  snapshot:
    | Pick<import('./conversation-window').ConversationViewProjection, 'runs' | 'nativeContexts'>
    | undefined,
  latestRun: AgentRun | undefined,
): AgentRun | undefined {
  const newestActiveSnapshotRun = [...(snapshot?.runs ?? [])]
    .toReversed()
    .find(
      (run) =>
        run.controlDisposition !== 'abandoned' &&
        ['starting', 'running', 'recovering'].includes(run.status) &&
        !isDelegatedWorkerRun(run),
    )
  const candidate =
    newestActiveSnapshotRun ??
    (latestRun && !isDelegatedWorkerRun(latestRun) ? latestRun : undefined)
  if (
    !candidate ||
    candidate.controlDisposition === 'abandoned' ||
    !['starting', 'running', 'recovering'].includes(candidate.status)
  ) {
    return undefined
  }
  const roleId = candidate.roleId ?? LEAD_ROLE_ID
  if (
    candidate.rolePersistence !== 'ephemeral_cold' &&
    (snapshot?.nativeContexts ?? []).some(
      (context) =>
        context.agentId === candidate.agentId &&
        (context.roleId ?? LEAD_ROLE_ID) === roleId &&
        (context.lastRunId === candidate.id || candidate.dispatchPhase === 'ended') &&
        context.continuationState &&
        !['responding', 'waiting_user'].includes(context.continuationState),
    )
  ) {
    return undefined
  }
  return candidate
}

export interface TranscriptTurnFooterPlacement {
  readonly turnKey?: string | undefined
  readonly suppressInlineActions: boolean
  readonly footerMessage?: import('@pact/contracts').ConversationMessage | undefined
  readonly hasBottomHoverActions: boolean
  readonly suppressLeadHeader?: boolean | undefined
}

export function buildTurnFooterPlacements(
  rows: readonly import('./EditorialMessageItem').ConversationTranscriptRow[],
  runsById: ReadonlyMap<string, AgentRun>,
): TranscriptTurnFooterPlacement[] {
  const placements: TranscriptTurnFooterPlacement[] = rows.map(() => ({
    suppressInlineActions: false,
    hasBottomHoverActions: false,
  }))

  let groupStart = -1
  let ownerIndex = -1
  let ownerMessage: import('@pact/contracts').ConversationMessage | undefined
  let seenLeadAgentInTurn: RuntimeAgentId | undefined

  const flushGroup = (groupEnd: number): void => {
    if (groupStart < 0 || groupEnd < groupStart) return
    if (ownerIndex < 0 || !ownerMessage) {
      groupStart = -1
      ownerIndex = -1
      ownerMessage = undefined
      return
    }
    if (groupStart === groupEnd) {
      const suppressLeadHeader = placements[groupStart]?.suppressLeadHeader ? true : undefined
      placements[groupStart] = {
        suppressInlineActions: false,
        hasBottomHoverActions: true,
        ...(suppressLeadHeader ? { suppressLeadHeader: true } : {}),
      }
    } else {
      const turnKey = rows[groupStart]!.key
      for (let index = groupStart; index <= groupEnd; index += 1) {
        const suppressLeadHeader = placements[index]?.suppressLeadHeader ? true : undefined
        if (index === groupEnd) {
          placements[index] =
            index === ownerIndex
              ? {
                  turnKey,
                  suppressInlineActions: false,
                  hasBottomHoverActions: true,
                  ...(suppressLeadHeader ? { suppressLeadHeader: true } : {}),
                }
              : {
                  turnKey,
                  suppressInlineActions: false,
                  footerMessage: ownerMessage,
                  hasBottomHoverActions: true,
                  ...(suppressLeadHeader ? { suppressLeadHeader: true } : {}),
                }
        } else {
          placements[index] = {
            turnKey,
            suppressInlineActions: isSubstantiveAssistantRow(rows[index]!, runsById),
            hasBottomHoverActions: false,
            ...(suppressLeadHeader ? { suppressLeadHeader: true } : {}),
          }
        }
      }
    }
    groupStart = -1
    ownerIndex = -1
    ownerMessage = undefined
  }

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!
    const { message } = row
    if (message?.role === 'user') {
      flushGroup(index - 1)
      seenLeadAgentInTurn = undefined
      placements[index] = {
        suppressInlineActions: false,
        hasBottomHoverActions: !message.workflowHandoff,
      }
      continue
    }
    if (message?.role === 'system') {
      flushGroup(index - 1)
      seenLeadAgentInTurn = undefined
      placements[index] = {
        suppressInlineActions: false,
        hasBottomHoverActions: false,
      }
      continue
    }
    if (message && isConversationBackgroundReport(message)) {
      flushGroup(index - 1)
      seenLeadAgentInTurn = undefined
      placements[index] = {
        suppressInlineActions: false,
        hasBottomHoverActions: true,
      }
      continue
    }

    // Track repeated same-agent Lead headers across the turn (including Lead placeholder rows).
    if (
      !row.fanout &&
      !row.preStartDelegation &&
      !row.postSteerTailRun &&
      !row.key.startsWith('changes:')
    ) {
      const rowRun = message?.runId ? runsById.get(message.runId) : row.run
      const rowRoleId = message?.roleId ?? rowRun?.roleId ?? LEAD_ROLE_ID
      const rowAgentId = message?.agentId ?? rowRun?.agentId
      const isCleanBrief =
        !rowRun?.resumeFromRunId &&
        (message?.contextMode === 'clean_brief' || rowRun?.contextMode === 'clean_brief')
      if (rowRoleId === LEAD_ROLE_ID && rowAgentId && !isCleanBrief) {
        if (seenLeadAgentInTurn === rowAgentId) {
          placements[index] = {
            ...placements[index]!,
            suppressLeadHeader: true,
          }
        } else {
          seenLeadAgentInTurn = rowAgentId
        }
      }
    }

    if (isSubstantiveAssistantRow(row, runsById)) {
      if (groupStart < 0) {
        groupStart = index
        ownerIndex = index
        ownerMessage = row.message
      } else if (ownerMessage && !canShareAssistantTurnGroup(ownerMessage, row.message, runsById)) {
        flushGroup(index - 1)
        groupStart = index
        ownerIndex = index
        ownerMessage = row.message
      } else {
        ownerIndex = index
        ownerMessage = row.message
      }
      continue
    }

    if (ownerMessage !== undefined && isDelegationClusterRow(row, runsById)) {
      const ownerRootUserId =
        ownerMessage.replyToMessageId ??
        (ownerMessage.runId ? runsById.get(ownerMessage.runId)?.userMessageId : undefined)
      const clusterOwner = delegationClusterOwner(row, runsById)
      const foreignParent =
        clusterOwner.parentRunId !== undefined &&
        ownerMessage.runId !== undefined &&
        clusterOwner.parentRunId !== ownerMessage.runId
      const foreignRoot =
        clusterOwner.rootUserMessageId !== undefined &&
        ownerRootUserId !== undefined &&
        clusterOwner.rootUserMessageId !== ownerRootUserId
      if (foreignParent || foreignRoot) {
        flushGroup(index - 1)
      }
    }

    if (groupStart < 0 && !isDelegationClusterRow(row, runsById)) {
      groupStart = index
    }
  }

  flushGroup(rows.length - 1)
  return placements
}

export function formatElapsedDuration(
  createdAt: string,
  updatedAt: string,
  t: I18nRuntime['t'],
): string | undefined {
  const start = Date.parse(createdAt)
  const end = Date.parse(updatedAt)
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return undefined
  const seconds = Math.max(1, Math.round((end - start) / 1000))
  if (seconds < 60) return t('conversation.duration.seconds', { seconds })
  const minutes = Math.floor(seconds / 60)
  const remaining = seconds % 60
  return remaining > 0
    ? t('conversation.duration.minutes_seconds', { minutes, seconds: remaining })
    : t('conversation.duration.minutes', { minutes })
}

function delegationClusterOwner(
  row: import('./EditorialMessageItem').ConversationTranscriptRow,
  runsById: ReadonlyMap<string, AgentRun>,
): {
  readonly parentRunId?: string | undefined
  readonly rootUserMessageId?: string | undefined
} {
  if (row.fanout) {
    return {
      parentRunId: row.fanout.parentRunId,
      rootUserMessageId: row.fanout.rootUserMessageId,
    }
  }
  if (row.preStartDelegation) {
    return {
      parentRunId: row.preStartDelegation.parentRunId,
      rootUserMessageId: row.preStartDelegation.rootUserMessageId,
    }
  }
  if (row.postSteerTailRun) {
    return {
      parentRunId: row.postSteerTailRun.id,
      rootUserMessageId: row.postSteerTailRun.userMessageId,
    }
  }
  if (isDelegatedSpecialistRow(row, runsById)) {
    const specUserId =
      row.run?.userMessageId ??
      (row.message?.runId ? runsById.get(row.message.runId)?.userMessageId : undefined) ??
      row.message?.replyToMessageId
    return {
      ...(row.parentRunId ? { parentRunId: row.parentRunId } : {}),
      rootUserMessageId: specUserId,
    }
  }
  return {}
}

function isDelegationClusterRow(
  row: import('./EditorialMessageItem').ConversationTranscriptRow | undefined,
  runsById: ReadonlyMap<string, AgentRun>,
): boolean {
  if (!row) return false
  return Boolean(
    row.fanout ||
    row.preStartDelegation ||
    row.postSteerTailRun ||
    isDelegatedSpecialistRow(row, runsById),
  )
}

export function transcriptRowSpacing(
  row: import('./EditorialMessageItem').ConversationTranscriptRow,
  nextRow: import('./EditorialMessageItem').ConversationTranscriptRow | undefined,
  runsById: ReadonlyMap<string, AgentRun>,
  placement?: TranscriptTurnFooterPlacement,
): string {
  if (!nextRow) return 'pb-4'

  const isUser = row.message?.role === 'user'
  const nextIsUser = nextRow.message?.role === 'user'
  const isSystem = row.message?.role === 'system'
  const nextIsSystem = nextRow.message?.role === 'system'
  const hasHoverSlot = placement
    ? placement.hasBottomHoverActions
    : rowHasBottomHoverSlot(row, runsById)

  // Clear round boundary: generous breathing room before the next user turn.
  if (nextIsUser) {
    if (isUser) return 'pb-5'
    return hasHoverSlot ? 'pb-8' : 'pb-9'
  }

  // User prompt coupled cleanly to the first assistant response of the same round.
  if (isUser) {
    return row.message?.workflowHandoff ? 'pb-4' : 'pb-5'
  }

  // System dividers keep neutral editorial rhythm.
  if (isSystem || nextIsSystem) {
    return 'pb-4'
  }

  const currentIsDelegationBlock = isDelegationClusterRow(row, runsById)
  const nextIsDelegationBlock = isDelegationClusterRow(nextRow, runsById)

  // Peer specialist/fanout cards remain tightly grouped.
  if (currentIsDelegationBlock && nextIsDelegationBlock) {
    const curOwner = delegationClusterOwner(row, runsById)
    const nextOwner = delegationClusterOwner(nextRow, runsById)
    if (
      (curOwner.parentRunId &&
        nextOwner.parentRunId &&
        curOwner.parentRunId !== nextOwner.parentRunId) ||
      (curOwner.rootUserMessageId &&
        nextOwner.rootUserMessageId &&
        curOwner.rootUserMessageId !== nextOwner.rootUserMessageId)
    ) {
      return 'pb-6'
    }
    return 'pb-2'
  }

  // Delegation handback separates role execution from Lead's next phase.
  if (currentIsDelegationBlock && !nextIsDelegationBlock) {
    return 'pb-6'
  }

  // Lead dispatch triggers sit compactly above the delegated Role row.
  if (!currentIsDelegationBlock && nextIsDelegationBlock) {
    return 'pb-3'
  }

  // Same-speaker Lead segments.
  return hasHoverSlot ? 'pb-3.5' : 'pb-3'
}

const EXTRA_INTERNAL_CANCEL_REASON_CODES = new Set([
  USER_SKIPPED_QUEUED_REASON,
  'waiting_write_cancelled',
])

export function formatLeadCancelLabel(
  rawReason: string | null | undefined,
  t: I18nRuntime['t'],
): string {
  const trimmed = rawReason?.trim()
  const lower = trimmed?.toLowerCase()
  const displayReason =
    trimmed &&
    lower &&
    !fanoutTerminationReason(lower) &&
    !EXTRA_INTERNAL_CANCEL_REASON_CODES.has(lower)
      ? trimmed
      : undefined
  return displayReason
    ? t('conversation.fanout.lead_cancelled_with_reason', { reason: displayReason })
    : t('conversation.fanout.lead_cancelled')
}

export function archivedLeadProgressSteps(
  run: AgentRun | undefined,
  isSideChat: boolean,
): readonly RunProgressStep[] | undefined {
  if (
    !run ||
    !isLeadProgressEligible({
      roleId: run.roleId,
      delegationId: run.delegationId,
      isSideChat,
    })
  )
    return undefined
  return run.progressSteps && run.progressSteps.length > 0 ? run.progressSteps : undefined
}

export function isUserStoppedRun(run: AgentRun | undefined): boolean {
  if (!run || run.status !== 'interrupted' || run.nativeOutcome === 'failed') return false
  if (
    !isStopFailure(run.failureKind) &&
    !(!run.failureKind && run.nativeOutcome === 'interrupted')
  ) {
    return false
  }
  if (run.dispatchPhase === 'ended') {
    return (
      (run.nativeOutcome === 'interrupted' || run.nativeOutcome === 'completed') &&
      (run.nativeEffectsState === 'settled' || run.nativeEffectsState === 'not_dispatched')
    )
  }
  if (run.dispatchPhase === 'not_sent' || run.dispatchPhase === 'rejected') {
    return (
      !run.nativeEffectsState ||
      run.nativeEffectsState === 'not_dispatched' ||
      run.nativeEffectsState === 'settled'
    )
  }
  return false
}

export function resolveRunSegmentOutcome(
  run: AgentRun | undefined,
): 'completed' | 'stopped' | 'interrupted' {
  if (!run) return 'completed'
  if (isUserStoppedRun(run)) return 'stopped'
  if (run.status === 'failed' || run.status === 'interrupted') return 'interrupted'
  return 'completed'
}
