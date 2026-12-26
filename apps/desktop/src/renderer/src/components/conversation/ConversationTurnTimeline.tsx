import { ChevronDown, ChevronUp } from 'lucide-react'
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
} from 'react'

import type { AgentRun, CollaborationSession, ConversationTimelineTurn } from '@pact/contracts'
import type { I18nRuntime } from '@pact/i18n'

import {
  CONVERSATION_TIMELINE_MAX_ITEMS,
  CONVERSATION_TIMELINE_PROMPT_CHARS,
  CONVERSATION_TIMELINE_REPLY_CHARS,
  isConversationBackgroundReport,
  LEAD_ROLE_ID,
  projectAssistantDisplayText,
} from '@pact/contracts'

import type { ConversationViewProjection, ConversationWindow } from './conversation-window'
import type {
  ConversationTimelineAnchor,
  ConversationTimelineBindings,
} from './useConversationTranscriptVirtualizer'

import { useI18n } from '../../i18n/LocaleProvider'
import { formatMessageDateTime } from './conversation-view-helpers'

const DEFAULT_TIMELINE_ANCHOR: ConversationTimelineAnchor = { atLatestTail: true }
const NOOP_JUMP = (): void => undefined

export interface ConversationTurnTimelineProps {
  readonly session: CollaborationSession
  readonly bindings?: ConversationTimelineBindings | undefined
  readonly visible?: boolean | undefined
  readonly snapshot?: ConversationViewProjection | undefined
  readonly latestRun?: AgentRun | undefined
  readonly latestCompleteAssistantSequence?: number | undefined
  readonly sourceMessageId?: string | undefined
  readonly messageMeta?: ConversationWindow['messageMeta'] | undefined
  readonly removedMessageSequences?: ReadonlyMap<string, number> | undefined
  readonly removedMessagesVersion?: number | undefined
  readonly hasPageError?: boolean | undefined
  readonly hasNewerHistory?: boolean | undefined
  readonly activeAnchor?: ConversationTimelineAnchor | undefined
  readonly transcriptRef?: React.RefObject<HTMLElement | null> | undefined
  readonly transcriptContentRef?: React.RefObject<HTMLElement | null> | undefined
  readonly onJumpToTurn?: ((userMessageId: string) => void) | undefined
}

interface TimelineState {
  readonly sessionId: string
  readonly incarnation: string
  readonly observationSequence: number
  readonly turns: readonly ConversationTimelineTurn[]
  readonly hasOlderTurns: boolean
  readonly degraded: boolean
}

const ACTIVE_RUN_STATUSES = new Set<AgentRun['status']>(['starting', 'running', 'recovering'])
const POPOVER_FALLBACK_HEIGHT_PX = 112
const cachedPreviewByMessage = new WeakMap<ConversationViewProjection['messages'][number], string>()

function getCachedMessagePreview(
  message: ConversationViewProjection['messages'][number],
  maxChars: number,
): string {
  const hit = cachedPreviewByMessage.get(message)
  if (hit !== undefined) return hit
  const source =
    message.role === 'assistant'
      ? projectAssistantDisplayText(message.content, {
          phase: message.state === 'streaming' ? 'streaming' : 'preview',
        })
      : message.content
  const preview = normalizePreview(source, maxChars)
  cachedPreviewByMessage.set(message, preview)
  return preview
}

function normalizePreview(text: string | undefined, maxChars: number): string {
  if (!text) return ''
  const sample = text.trimStart().slice(0, maxChars * 4 + 64)
  if (!sample) return ''
  const collapsed = sample.replace(/\s+/gu, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  let end = maxChars
  const last = collapsed.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return collapsed.slice(0, end)
}

function resolvePromptCopy(turn: ConversationTimelineTurn, t: I18nRuntime['t']): string {
  if (turn.promptPreview) return turn.promptPreview
  if (turn.promptKind === 'image') return t('conversation.timeline.prompt_image')
  if (turn.promptKind === 'terminal') return t('conversation.timeline.prompt_terminal')
  if (turn.promptKind === 'conversation') return t('conversation.timeline.prompt_conversation')
  if (turn.promptKind === 'comment') return t('conversation.timeline.prompt_comment')
  return t('conversation.timeline.prompt_empty')
}

function resolveReplyCopy(
  turn: ConversationTimelineTurn,
  t: I18nRuntime['t'],
): { readonly text: string; readonly muted: boolean } | undefined {
  if (turn.replyPreview) return { text: turn.replyPreview, muted: false }
  if (turn.replyState === 'streaming') {
    return { text: t('conversation.timeline.reply_streaming'), muted: true }
  }
  if (turn.replyState === 'failed') {
    return { text: t('conversation.timeline.reply_failed'), muted: true }
  }
  if (turn.replyState === 'stopped') {
    return { text: t('conversation.timeline.reply_stopped'), muted: true }
  }
  if (turn.replyState === 'interrupted') {
    return { text: t('conversation.timeline.reply_interrupted'), muted: true }
  }
  if (turn.replyState === 'complete') {
    return { text: t('conversation.timeline.reply_completed_no_text'), muted: true }
  }
  return undefined
}

function isUserStoppedRun(run: AgentRun | undefined): boolean {
  return Boolean(
    run &&
    run.status === 'interrupted' &&
    (run.failureKind === 'user_stopped' || run.nativeOutcome === 'interrupted'),
  )
}

function findActiveTurnIndex(
  turns: readonly ConversationTimelineTurn[],
  anchor: ConversationTimelineAnchor,
  hasOlderTurns: boolean,
): number {
  if (turns.length === 0) return -1
  if (anchor.atLatestTail) return turns.length - 1
  if (anchor.userMessageId) {
    const exact = turns.findIndex((turn) => turn.userMessageId === anchor.userMessageId)
    if (exact >= 0) return exact
  }
  if (anchor.sequence !== undefined) {
    if (hasOlderTurns && anchor.sequence < turns[0]!.sequence) return -1
    let low = 0
    let high = turns.length - 1
    let matched = 0
    while (low <= high) {
      const mid = (low + high) >> 1
      if (turns[mid]!.sequence <= anchor.sequence) {
        matched = mid
        low = mid + 1
      } else {
        high = mid - 1
      }
    }
    return matched
  }
  if (hasOlderTurns && anchor.userMessageId) return -1
  return turns.length - 1
}

function deriveResidentUserKind(
  message: ConversationViewProjection['messages'][number],
  promptPreview: string,
): ConversationTimelineTurn['promptKind'] {
  if (promptPreview.length > 0) return 'text'
  if (message.images?.length) return 'image'
  if (message.terminalAttachments?.length) return 'terminal'
  if (message.conversationAttachments?.length) return 'conversation'
  return 'empty'
}

interface ConversationTurnTimelineViewProps {
  readonly session: CollaborationSession
  readonly visible: boolean
  readonly snapshot: ConversationViewProjection | undefined
  readonly latestRun: AgentRun | undefined
  readonly latestCompleteAssistantSequence: number | undefined
  readonly sourceMessageId?: string | undefined
  readonly messageMeta?: ConversationWindow['messageMeta'] | undefined
  readonly removedMessageSequences?: ReadonlyMap<string, number> | undefined
  readonly removedMessagesVersion?: number | undefined
  readonly hasPageError?: boolean | undefined
  readonly hasNewerHistory: boolean
  readonly activeAnchor: ConversationTimelineAnchor
  readonly transcriptRef: React.RefObject<HTMLElement | null>
  readonly transcriptContentRef: React.RefObject<HTMLElement | null>
  readonly onJumpToTurn: (userMessageId: string) => void
}

export function ConversationTurnTimeline(
  props: ConversationTurnTimelineProps,
): React.JSX.Element | null {
  const { session, bindings } = props
  const fallbackRef = useRef<HTMLElement | null>(null)
  if (bindings?.isSideChat) return null
  const sessionWindow =
    bindings?.history.window?.view.sessionId === session.id ? bindings.history.window : undefined
  return (
    <ConversationTurnTimelineView
      session={session}
      visible={Boolean(props.visible ?? bindings?.visible)}
      snapshot={props.snapshot ?? bindings?.snapshot}
      latestRun={props.latestRun ?? sessionWindow?.latestRun}
      latestCompleteAssistantSequence={
        props.latestCompleteAssistantSequence ?? sessionWindow?.latestCompleteAssistantSequence
      }
      sourceMessageId={props.sourceMessageId ?? sessionWindow?.sourceMessageId}
      messageMeta={props.messageMeta ?? sessionWindow?.messageMeta}
      removedMessageSequences={
        props.removedMessageSequences ??
        (sessionWindow ? bindings?.history.removedMessageSequences : undefined)
      }
      removedMessagesVersion={
        props.removedMessagesVersion ??
        (sessionWindow ? (bindings?.history.removedMessagesVersion ?? 0) : 0)
      }
      hasPageError={props.hasPageError ?? Boolean(bindings?.history.pageError)}
      hasNewerHistory={props.hasNewerHistory ?? bindings?.hasNewerHistory ?? false}
      activeAnchor={props.activeAnchor ?? bindings?.activeAnchor ?? DEFAULT_TIMELINE_ANCHOR}
      transcriptRef={props.transcriptRef ?? bindings?.transcriptRef ?? fallbackRef}
      transcriptContentRef={
        props.transcriptContentRef ?? bindings?.transcriptContentRef ?? fallbackRef
      }
      onJumpToTurn={props.onJumpToTurn ?? bindings?.onJumpToTurn ?? NOOP_JUMP}
    />
  )
}

function ConversationTurnTimelineView({
  session,
  visible,
  snapshot,
  latestRun,
  latestCompleteAssistantSequence,
  sourceMessageId,
  messageMeta,
  removedMessageSequences,
  removedMessagesVersion = 0,
  hasPageError = false,
  hasNewerHistory,
  activeAnchor,
  transcriptRef,
  transcriptContentRef,
  onJumpToTurn,
}: ConversationTurnTimelineViewProps): React.JSX.Element | null {
  const { t, locale } = useI18n()
  const popoverId = useId()
  const anchorRef = useRef<HTMLElement>(null)
  const trackRef = useRef<HTMLOListElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const dotButtonsRef = useRef(new Map<string, HTMLButtonElement>())
  const railHoveredRef = useRef(false)
  const popoverHoveredRef = useRef(false)
  const isPopoverOpenRef = useRef(false)
  const canOpenHoverRef = useRef(false)
  const turnsRef = useRef<readonly ConversationTimelineTurn[]>([])
  const openPopoverTurnIdRef = useRef<string | undefined>(undefined)
  const userScrolledRailRef = useRef(false)
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const scrollSuppressTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const prevTrackHeightRef = useRef(0)
  const activeTurnIdRef = useRef<string | undefined>(undefined)
  const centeredSessionRef = useRef<string | undefined>(undefined)
  const unsupportedKeyRef = useRef<string | undefined>(undefined)

  const [fetched, setFetched] = useState<TimelineState | undefined>()
  const [railLayout, setRailLayout] = useState<{
    readonly maxHeight: number
    readonly fits: boolean
    readonly popoverFits: boolean
  }>({ maxHeight: 0, fits: false, popoverFits: false })
  const [overflow, setOverflow] = useState<{ readonly top: boolean; readonly bottom: boolean }>({
    top: false,
    bottom: false,
  })
  const [isRailScrolling, setIsRailScrolling] = useState(false)
  const [hoverState, setHoverState] = useState<
    | { readonly sessionId: string; readonly userMessageId: string; readonly open: boolean }
    | undefined
  >()
  const [focusState, setFocusState] = useState<
    { readonly sessionId: string; readonly userMessageId: string } | undefined
  >()
  const hoveredUserMessageId =
    visible && hoverState?.sessionId === session.id && hoverState.open
      ? hoverState.userMessageId
      : undefined
  const popoverUserMessageId =
    visible && hoverState?.sessionId === session.id ? hoverState.userMessageId : undefined
  const focusedUserMessageId =
    focusState?.sessionId === session.id ? focusState.userMessageId : undefined

  const setHoveredUserMessageId = useCallback(
    (userMessageId: string | undefined): void => {
      if (userMessageId) {
        setHoverState({ sessionId: session.id, userMessageId, open: true })
      } else {
        setHoverState((prev) =>
          !prev || prev.sessionId !== session.id
            ? undefined
            : prev.open
              ? { ...prev, open: false }
              : prev,
        )
      }
    },
    [session.id],
  )
  const setFocusedUserMessageId = useCallback(
    (userMessageId: string): void => {
      setFocusState({ sessionId: session.id, userMessageId })
    },
    [session.id],
  )

  const activeSnapshot = snapshot?.sessionId === session.id ? snapshot : undefined
  const hasActiveSnapshot = Boolean(activeSnapshot)
  const incarnation = activeSnapshot?.observation.incarnation ?? ''

  const residentUserSignature = useMemo(() => {
    const messages = activeSnapshot?.messages
    if (!messages) return ''
    let count = 0
    let firstId = ''
    let lastId = ''
    for (const candidate of messages) {
      if (candidate.role === 'user' && !candidate.workflowHandoff) {
        if (!firstId) firstId = candidate.id
        lastId = candidate.id
        count += 1
      }
    }
    return `${hasNewerHistory ? 'h' : 't'}:${count}:${firstId}:${lastId}`
  }, [activeSnapshot?.messages, hasNewerHistory])

  const rebuildSignal = useMemo(() => {
    const ops = activeSnapshot?.rebuildOperations
    if (!ops?.length) return activeSnapshot?.rebuildInputRecovery?.operationId ?? ''
    return `${activeSnapshot?.rebuildInputRecovery?.operationId ?? ''}:${ops
      .map((entry) => `${entry.operation.id}:${entry.operation.stage}`)
      .join(',')}`
  }, [activeSnapshot?.rebuildInputRecovery?.operationId, activeSnapshot?.rebuildOperations])

  const runStatusKey = !latestRun
    ? ''
    : ACTIVE_RUN_STATUSES.has(latestRun.status)
      ? 'active'
      : `${latestRun.status}:${latestRun.failureKind ?? ''}:${latestRun.nativeOutcome ?? ''}`

  const steerKey = latestRun?.steerSummary
    ? `${latestRun.steerSummary.lastInputMessageId ?? ''}:${latestRun.steerSummary.activeSegmentOrdinal}:${latestRun.steerSummary.hasActiveSegmentBody ? '1' : '0'}`
    : ''

  const capabilityScopeKey = `${session.id}:${incarnation}`
  const readKey = `${capabilityScopeKey}:${latestRun?.id ?? ''}:${runStatusKey}:${steerKey}:${latestCompleteAssistantSequence ?? ''}:${residentUserSignature}:${rebuildSignal}:${removedMessagesVersion}:${hasPageError ? 'e' : ''}`

  const readOwner = useRef<{
    active: boolean
    pending: boolean
    desired?:
      | { readonly sessionId: string; readonly key: string; readonly scopeKey: string }
      | undefined
  }>({ active: true, pending: false })

  useEffect(() => {
    const owner = readOwner.current
    owner.active = true
    return () => {
      owner.active = false
      owner.desired = undefined
    }
  }, [])

  useEffect(() => {
    const owner = readOwner.current
    if (!visible || !hasActiveSnapshot || typeof window.pact?.getConversation !== 'function') {
      owner.desired = undefined
      return
    }
    if (unsupportedKeyRef.current === capabilityScopeKey) {
      owner.desired = undefined
      return
    }
    owner.desired = { sessionId: session.id, key: readKey, scopeKey: capabilityScopeKey }
    const runRead = async (): Promise<void> => {
      if (!owner.active || owner.pending || !owner.desired) return
      owner.pending = true
      const requested = owner.desired
      try {
        const result = await window.pact.getConversation({
          scope: 'timeline',
          sessionId: requested.sessionId,
        })
        if (!owner.active || owner.desired !== requested) return
        if (
          !result.ok ||
          result.value.scope !== 'timeline' ||
          result.value.sessionId !== requested.sessionId
        ) {
          if (!result.ok && result.error.code === 'VALIDATION') {
            unsupportedKeyRef.current = requested.scopeKey
          }
          setFetched({
            sessionId: requested.sessionId,
            incarnation: '',
            observationSequence: 0,
            turns: [],
            hasOlderTurns: false,
            degraded: true,
          })
          return
        }
        setFetched({
          sessionId: requested.sessionId,
          incarnation: result.value.observation.incarnation,
          observationSequence: result.value.observation.sequence,
          turns: result.value.turns,
          hasOlderTurns: result.value.hasOlderTurns,
          degraded: false,
        })
      } catch {
        if (owner.active && owner.desired === requested) {
          setFetched({
            sessionId: requested.sessionId,
            incarnation: '',
            observationSequence: 0,
            turns: [],
            hasOlderTurns: false,
            degraded: true,
          })
        }
      } finally {
        owner.pending = false
        if (owner.active && owner.desired && owner.desired !== requested) void runRead()
      }
    }
    void runRead()
  }, [capabilityScopeKey, hasActiveSnapshot, readKey, session.id, visible])

  const effective = useMemo<{
    readonly turns: readonly ConversationTimelineTurn[]
    readonly hasOlderTurns: boolean
  }>(() => {
    const currentFetched =
      fetched?.sessionId === session.id && fetched.incarnation === incarnation ? fetched : undefined
    if (!activeSnapshot || !currentFetched || currentFetched.degraded) {
      return { turns: [], hasOlderTurns: false }
    }

    const messages = activeSnapshot.messages
    const runs = activeSnapshot.runs
    const fetchedUserIds = new Set(currentFetched.turns.map((turn) => turn.userMessageId))
    const fetchedReplyIds = new Set<string>()
    for (const turn of currentFetched.turns) {
      if (turn.replyMessageId) fetchedReplyIds.add(turn.replyMessageId)
    }
    const messageSeqById = new Map<string, number>()
    const userRunIdByMessageId = new Map<string, string>()

    const residentAssistantById = new Map<
      string,
      { readonly message: ConversationViewProjection['messages'][number]; readonly preview: string }
    >()
    const directReplyByTargetId = new Map<
      string,
      { readonly message: ConversationViewProjection['messages'][number]; readonly preview: string }
    >()
    const intervalAssistants: Array<{
      readonly message: ConversationViewProjection['messages'][number]
      readonly preview: string
    }> = []

    const isRetracted = (id: string | undefined): boolean =>
      Boolean(id && removedMessageSequences?.has(id))
    const isFetchedRetracted = (id: string | undefined): boolean =>
      Boolean(id && (removedMessageSequences?.get(id) ?? 0) > currentFetched.observationSequence)
    const isUnverifiedResident = (id: string): boolean =>
      isRetracted(id) || Boolean(messageMeta?.[id]?.bodyResync)

    const runById = new Map(runs.map((run) => [run.id, run]))
    const isSilentClarificationMessage = (
      message: ConversationViewProjection['messages'][number],
    ): boolean => {
      if (message.role !== 'assistant' || !message.delegationId) return false
      if (message.roleId === LEAD_ROLE_ID) return true
      if (message.roleId != null) return false
      const owningRun = message.runId ? runById.get(message.runId) : undefined
      return (
        owningRun?.rolePersistence === 'ephemeral_cold' &&
        (owningRun.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID
      )
    }

    for (const message of messages) {
      if (isUnverifiedResident(message.id)) continue
      messageSeqById.set(message.id, message.sequence)
      if (message.role === 'user' && !message.workflowHandoff) {
        if (sourceMessageId && message.id === sourceMessageId && !fetchedUserIds.has(message.id)) {
          continue
        }
        if (message.runId) userRunIdByMessageId.set(message.id, message.runId)
        continue
      }
      if (
        message.role !== 'assistant' ||
        isConversationBackgroundReport(message) ||
        isSilentClarificationMessage(message)
      ) {
        continue
      }
      const preview = getCachedMessagePreview(message, CONVERSATION_TIMELINE_REPLY_CHARS)
      if (!preview) continue
      const entry = { message, preview }
      residentAssistantById.set(message.id, entry)
      if (sourceMessageId && message.id === sourceMessageId && !fetchedReplyIds.has(message.id)) {
        continue
      }
      intervalAssistants.push(entry)
      if (message.replyToMessageId) {
        const existing = directReplyByTargetId.get(message.replyToMessageId)
        const better =
          !existing ||
          (Boolean(existing.message.delegationId) && !message.delegationId) ||
          (Boolean(existing.message.delegationId) === Boolean(message.delegationId) &&
            message.sequence > existing.message.sequence)
        if (better) directReplyByTargetId.set(message.replyToMessageId, entry)
      }
    }

    if (messages.length === 0 && !hasNewerHistory) {
      return { turns: [], hasOlderTurns: false }
    }
    const baseTurns: ConversationTimelineTurn[] = []
    for (const turn of currentFetched.turns) {
      if (isFetchedRetracted(turn.userMessageId)) continue
      baseTurns.push(turn)
    }

    let hasOlderTurns = currentFetched.hasOlderTurns
    if (!hasNewerHistory && messages.length > 0) {
      const seenIds = new Set(baseTurns.map((turn) => turn.userMessageId))
      const lastSequence = baseTurns.at(-1)?.sequence ?? -1
      for (const message of messages) {
        if (
          message.role !== 'user' ||
          message.workflowHandoff ||
          isUnverifiedResident(message.id)
        ) {
          continue
        }
        if (sourceMessageId && message.id === sourceMessageId && !fetchedUserIds.has(message.id)) {
          continue
        }
        if (seenIds.has(message.id) || message.sequence <= lastSequence) continue
        const promptPreview = getCachedMessagePreview(message, CONVERSATION_TIMELINE_PROMPT_CHARS)
        baseTurns.push({
          userMessageId: message.id,
          sequence: message.sequence,
          createdAt: message.createdAt,
          promptPreview,
          promptKind: deriveResidentUserKind(message, promptPreview),
          replyState: 'none',
        })
        seenIds.add(message.id)
      }
      if (baseTurns.length > CONVERSATION_TIMELINE_MAX_ITEMS) {
        baseTurns.splice(0, baseTurns.length - CONVERSATION_TIMELINE_MAX_ITEMS)
        hasOlderTurns = true
      }
    }

    if (baseTurns.length === 0) return { turns: [], hasOlderTurns }

    const runsById = new Map<string, AgentRun>()
    const latestRunByUserId = new Map<string, AgentRun>()
    for (const run of runs) {
      if (run.controlDisposition === 'abandoned') continue
      runsById.set(run.id, run)
      const existing = latestRunByUserId.get(run.userMessageId)
      if (
        !existing ||
        (Boolean(existing.delegationId) && !run.delegationId) ||
        (Boolean(existing.delegationId) === Boolean(run.delegationId) &&
          run.createdAt >= existing.createdAt)
      ) {
        latestRunByUserId.set(run.userMessageId, run)
      }
    }

    const resolvedRuns: Array<AgentRun | undefined> = Array.from({ length: baseTurns.length })
    for (let index = 0; index < baseTurns.length; index += 1) {
      const turn = baseTurns[index]!
      const isTail = index === baseTurns.length - 1
      const userRunId = userRunIdByMessageId.get(turn.userMessageId)
      resolvedRuns[index] =
        latestRunByUserId.get(turn.userMessageId) ??
        (userRunId ? runsById.get(userRunId) : undefined) ??
        (isTail &&
        latestRun &&
        latestRun.controlDisposition !== 'abandoned' &&
        (latestRun.userMessageId === turn.userMessageId || latestRun.id === userRunId)
          ? latestRun
          : undefined)
    }

    const laterSameRun = Array.from({ length: baseTurns.length }, () => false)
    const seenRunIds = new Set<string>()
    for (let index = baseTurns.length - 1; index >= 0; index -= 1) {
      const runId =
        resolvedRuns[index]?.id ?? userRunIdByMessageId.get(baseTurns[index]!.userMessageId)
      if (runId) {
        if (seenRunIds.has(runId)) laterSameRun[index] = true
        else seenRunIds.add(runId)
      }
    }

    const turns: ConversationTimelineTurn[] = []
    let assistCursor = 0
    for (let index = 0; index < baseTurns.length; index += 1) {
      const turn = baseTurns[index]!
      const isTail = index === baseTurns.length - 1
      const nextSeq = baseTurns[index + 1]?.sequence ?? Number.MAX_SAFE_INTEGER

      while (
        assistCursor < intervalAssistants.length &&
        intervalAssistants[assistCursor]!.message.sequence <= turn.sequence
      ) {
        assistCursor += 1
      }
      let bestLead:
        | {
            readonly message: ConversationViewProjection['messages'][number]
            readonly preview: string
          }
        | undefined
      let bestDelegation:
        | {
            readonly message: ConversationViewProjection['messages'][number]
            readonly preview: string
          }
        | undefined
      let scan = assistCursor
      while (
        scan < intervalAssistants.length &&
        intervalAssistants[scan]!.message.sequence < nextSeq
      ) {
        const entry = intervalAssistants[scan]!
        scan += 1
        const replyTargetId = entry.message.replyToMessageId
        if (replyTargetId && replyTargetId !== turn.userMessageId) {
          const targetSeq = messageSeqById.get(replyTargetId)
          if (targetSeq === undefined || targetSeq <= turn.sequence || targetSeq >= nextSeq) {
            continue
          }
        }
        if (!entry.message.delegationId) bestLead = entry
        else bestDelegation = entry
      }
      assistCursor = scan

      const direct = directReplyByTargetId.get(turn.userMessageId)
      const replyRetracted = isFetchedRetracted(turn.replyMessageId)
      const persistedReplyId = replyRetracted ? undefined : turn.replyMessageId
      const persistedReplyPreview = replyRetracted ? undefined : turn.replyPreview
      const matched = persistedReplyId
        ? residentAssistantById.get(persistedReplyId)
        : (bestLead ?? direct ?? bestDelegation)
      const run = resolvedRuns[index]

      if (!replyRetracted && !matched && !run) {
        turns.push(turn)
        continue
      }

      const liveReplyPreview = matched ? matched.preview : persistedReplyPreview
      const liveReplyMessageId = matched ? matched.message.id : persistedReplyId
      const stopped = isUserStoppedRun(run)
      const isActiveRun =
        !laterSameRun[index] &&
        Boolean(
          isTail &&
          run &&
          run.controlDisposition !== 'abandoned' &&
          ACTIVE_RUN_STATUSES.has(run.status),
        )
      let replyState: ConversationTimelineTurn['replyState']
      if (matched) {
        replyState =
          matched.message.state === 'streaming'
            ? 'streaming'
            : matched.message.state === 'incomplete'
              ? stopped
                ? 'stopped'
                : 'interrupted'
              : 'complete'
      } else if (isActiveRun) {
        replyState = 'streaming'
      } else if (!replyRetracted && turn.replyState === 'streaming') {
        replyState =
          run?.status === 'failed'
            ? 'failed'
            : run?.status === 'interrupted'
              ? stopped
                ? 'stopped'
                : 'interrupted'
              : run?.status === 'completed'
                ? 'complete'
                : 'streaming'
      } else if (persistedReplyPreview) {
        replyState = turn.replyState
      } else if (laterSameRun[index]) {
        replyState = 'none'
      } else if (run?.status === 'failed') {
        replyState = 'failed'
      } else if (run?.status === 'interrupted') {
        replyState = stopped ? 'stopped' : 'interrupted'
      } else if (run?.status === 'completed') {
        replyState = 'complete'
      } else {
        replyState = replyRetracted ? 'none' : turn.replyState
      }

      const agentId = matched?.message.agentId ?? run?.agentId ?? turn.agentId
      const roleId = matched?.message.roleId ?? run?.roleId ?? turn.roleId
      const roleSlug = matched?.message.roleSlug ?? run?.roleSlug ?? turn.roleSlug
      const roleDisplayName =
        matched?.message.roleDisplayName ?? run?.roleDisplayName ?? turn.roleDisplayName

      if (
        !replyRetracted &&
        liveReplyMessageId === turn.replyMessageId &&
        liveReplyPreview === turn.replyPreview &&
        replyState === turn.replyState &&
        agentId === turn.agentId &&
        roleId === turn.roleId &&
        roleSlug === turn.roleSlug &&
        roleDisplayName === turn.roleDisplayName
      ) {
        turns.push(turn)
        continue
      }

      const nextTurn: ConversationTimelineTurn = {
        userMessageId: turn.userMessageId,
        sequence: turn.sequence,
        createdAt: turn.createdAt,
        promptPreview: turn.promptPreview,
        promptKind: turn.promptKind,
        replyState,
      }
      if (liveReplyMessageId) nextTurn.replyMessageId = liveReplyMessageId
      if (liveReplyPreview) nextTurn.replyPreview = liveReplyPreview
      if (agentId) nextTurn.agentId = agentId
      if (roleId) nextTurn.roleId = roleId
      if (roleSlug) nextTurn.roleSlug = roleSlug
      if (roleDisplayName) nextTurn.roleDisplayName = roleDisplayName
      turns.push(nextTurn)
    }

    return { turns, hasOlderTurns }
  }, [
    activeSnapshot,
    fetched,
    hasNewerHistory,
    incarnation,
    latestRun,
    messageMeta,
    removedMessageSequences,
    session.id,
    sourceMessageId,
  ])

  const { turns, hasOlderTurns } = effective
  const activeIndex = useMemo(
    () => findActiveTurnIndex(turns, activeAnchor, hasOlderTurns),
    [turns, activeAnchor, hasOlderTurns],
  )
  const activeTurnId = activeIndex >= 0 ? turns[activeIndex]?.userMessageId : undefined

  useLayoutEffect(() => {
    activeTurnIdRef.current = activeTurnId
  }, [activeTurnId])

  const rovingTargetId = useMemo(() => {
    if (focusedUserMessageId && turns.some((turn) => turn.userMessageId === focusedUserMessageId)) {
      return focusedUserMessageId
    }
    return activeTurnId ?? turns.at(-1)?.userMessageId
  }, [activeTurnId, focusedUserMessageId, turns])

  const popoverIndex = useMemo(
    () =>
      popoverUserMessageId
        ? turns.findIndex((turn) => turn.userMessageId === popoverUserMessageId)
        : -1,
    [popoverUserMessageId, turns],
  )
  const popoverTurn = popoverIndex >= 0 ? turns[popoverIndex] : undefined
  const canOpenHover = visible && railLayout.fits && railLayout.popoverFits && turns.length >= 2
  const canShowPopover = canOpenHover && Boolean(popoverTurn)
  const [prevCanShowPopover, setPrevCanShowPopover] = useState(canShowPopover)
  if (prevCanShowPopover !== canShowPopover) {
    setPrevCanShowPopover(canShowPopover)
    if (!canShowPopover && hoverState?.open) {
      setHoverState((prev) => (prev?.open ? { ...prev, open: false } : prev))
    }
  }
  const popoverOpen = Boolean(hoveredUserMessageId && canShowPopover && !isRailScrolling)

  useLayoutEffect(() => {
    canOpenHoverRef.current = canOpenHover
    turnsRef.current = turns
    isPopoverOpenRef.current = popoverOpen
    openPopoverTurnIdRef.current = popoverOpen ? popoverTurn?.userMessageId : undefined
  }, [canOpenHover, popoverOpen, popoverTurn, turns])

  const clearHoverTimers = useCallback((): void => {
    if (openTimerRef.current !== undefined) {
      clearTimeout(openTimerRef.current)
      openTimerRef.current = undefined
    }
    if (closeTimerRef.current !== undefined) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = undefined
    }
  }, [])

  const containsTimelineFocus = useCallback((node: EventTarget | null): boolean => {
    if (!(node instanceof Node)) return false
    return Boolean(trackRef.current?.contains(node) || popoverRef.current?.contains(node))
  }, [])

  const suppressHoverDuringRailScroll = useCallback((): void => {
    if (scrollSuppressTimerRef.current === undefined) setIsRailScrolling(true)
    else clearTimeout(scrollSuppressTimerRef.current)
    scrollSuppressTimerRef.current = setTimeout(() => {
      scrollSuppressTimerRef.current = undefined
      setIsRailScrolling(false)
    }, 150)
  }, [])

  useEffect(() => {
    return () => {
      clearHoverTimers()
      if (scrollSuppressTimerRef.current !== undefined) {
        clearTimeout(scrollSuppressTimerRef.current)
        scrollSuppressTimerRef.current = undefined
      }
    }
  }, [clearHoverTimers])

  useEffect(() => {
    if (!canOpenHover || !canShowPopover) {
      clearHoverTimers()
      if (!canOpenHover) {
        railHoveredRef.current = false
        popoverHoveredRef.current = false
      }
    }
  }, [canOpenHover, canShowPopover, clearHoverTimers])

  const updateTrackMasks = useCallback((): void => {
    const track = trackRef.current
    if (!track) return
    const overflows = track.scrollHeight > track.clientHeight + 2
    const nextTop = overflows && track.scrollTop > 4
    const nextBottom = overflows && track.scrollTop + track.clientHeight < track.scrollHeight - 4
    track.dataset.overflowTop = String(nextTop)
    track.dataset.overflowBottom = String(nextBottom)
    setOverflow((prev) =>
      prev.top === nextTop && prev.bottom === nextBottom
        ? prev
        : { top: nextTop, bottom: nextBottom },
    )
  }, [])

  const centerActiveDot = useCallback((behavior: ScrollBehavior, forceCenter: boolean): void => {
    const track = trackRef.current
    const targetId = activeTurnIdRef.current
    const button = targetId ? dotButtonsRef.current.get(targetId) : undefined
    if (
      !track ||
      !button ||
      track.clientHeight <= 0 ||
      track.scrollHeight <= track.clientHeight + 2
    ) {
      return
    }
    const maxScroll = Math.max(0, track.scrollHeight - track.clientHeight)
    const itemTop = button.offsetTop
    const itemHeight = button.offsetHeight
    if (!forceCenter) {
      const topSafe = track.scrollTop + (track.scrollTop > 0 ? 20 : 0)
      const bottomSafe =
        track.scrollTop + track.clientHeight - (track.scrollTop < maxScroll ? 20 : 0)
      if (itemTop >= topSafe && itemTop + itemHeight <= bottomSafe) return
    }
    const targetTop = Math.min(
      maxScroll,
      Math.max(0, Math.round(itemTop + itemHeight / 2 - track.clientHeight / 2)),
    )
    track.scrollTo({ top: targetTop, behavior })
  }, [])

  const positionPopover = useCallback(
    (targetUserMessageId: string): void => {
      const stage = anchorRef.current
      const card = popoverRef.current
      const button = dotButtonsRef.current.get(targetUserMessageId)
      if (!stage || !card || !button) return
      const stageRect = stage.getBoundingClientRect()
      if (stageRect.height <= 0) return
      const dotRect = button.getBoundingClientRect()
      const dotCenterY = dotRect.top - stageRect.top + dotRect.height / 2
      const cardHeight = card.offsetHeight || POPOVER_FALLBACK_HEIGHT_PX
      const transcriptEl = transcriptRef.current
      const maxBottom = transcriptEl
        ? Math.min(
            stageRect.height - 12,
            transcriptEl.getBoundingClientRect().bottom - stageRect.top - 8,
          )
        : stageRect.height - 12
      const clampedTop = Math.max(
        12,
        Math.min(Math.max(12, maxBottom - cardHeight), dotCenterY - cardHeight / 2),
      )
      card.style.transform = `translate3d(0, ${Math.round(clampedTop)}px, 0)`
    },
    [transcriptRef],
  )

  useLayoutEffect(() => {
    if (!visible || turns.length < 2) return undefined
    const anchorEl = anchorRef.current
    const transcriptEl = transcriptRef.current
    const contentEl = transcriptContentRef.current
    if (!anchorEl || !transcriptEl || !contentEl) return undefined
    const measure = (): void => {
      const paneRect = anchorEl.getBoundingClientRect()
      const paneHeight = anchorEl.clientHeight
      const transcriptRect = transcriptEl.getBoundingClientRect()
      const contentRect = contentEl.getBoundingClientRect()
      const halfClearance = transcriptRect.bottom - (paneRect.top + paneHeight / 2)
      const nextMaxHeight =
        paneHeight > 0
          ? Math.max(
              0,
              Math.min(
                paneHeight - 48,
                Math.round(paneHeight * 0.45),
                400,
                Math.floor((halfClearance - 24) * 2),
              ),
            )
          : 0
      const nextFits = nextMaxHeight >= 104 && contentRect.left - paneRect.left >= 36
      const availablePopoverHeight =
        Math.min(paneRect.height - 12, transcriptRect.bottom - paneRect.top - 8) - 12
      const popoverEl = popoverRef.current
      const cardHeight = popoverEl?.firstElementChild
        ? popoverEl.offsetHeight || POPOVER_FALLBACK_HEIGHT_PX
        : POPOVER_FALLBACK_HEIGHT_PX
      const nextPopoverFits = nextFits && availablePopoverHeight >= cardHeight
      setRailLayout((prev) =>
        prev.maxHeight === nextMaxHeight &&
        prev.fits === nextFits &&
        prev.popoverFits === nextPopoverFits
          ? prev
          : { maxHeight: nextMaxHeight, fits: nextFits, popoverFits: nextPopoverFits },
      )
      if (nextPopoverFits && openPopoverTurnIdRef.current) {
        positionPopover(openPopoverTurnIdRef.current)
      }
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(measure)
    observer.observe(anchorEl)
    observer.observe(transcriptEl)
    observer.observe(contentEl)
    if (trackRef.current) observer.observe(trackRef.current)
    if (popoverRef.current) observer.observe(popoverRef.current)
    return () => observer.disconnect()
  }, [positionPopover, transcriptContentRef, transcriptRef, turns.length, visible])

  useLayoutEffect(() => {
    if (!visible || !railLayout.fits || turns.length < 2 || railLayout.maxHeight <= 0) return
    updateTrackMasks()
  }, [railLayout.fits, railLayout.maxHeight, turns.length, visible, updateTrackMasks])

  useLayoutEffect(() => {
    if (!visible || !popoverOpen || !popoverTurn || railLayout.maxHeight <= 0) return
    positionPopover(popoverTurn.userMessageId)
  }, [popoverOpen, popoverTurn, positionPopover, railLayout.maxHeight, visible])

  useEffect(() => {
    if (!visible || turns.length < 2) return undefined
    const track = trackRef.current
    if (!track || typeof ResizeObserver === 'undefined') return undefined
    prevTrackHeightRef.current = track.clientHeight
    const observer = new ResizeObserver(() => {
      const nextHeight = track.clientHeight
      const prevHeight = prevTrackHeightRef.current
      prevTrackHeightRef.current = nextHeight
      updateTrackMasks()
      if (
        nextHeight > 0 &&
        !railHoveredRef.current &&
        !userScrolledRailRef.current &&
        (prevHeight <= 0 || Math.abs(nextHeight - prevHeight) > 1)
      ) {
        centerActiveDot('auto', prevHeight <= 0)
        updateTrackMasks()
      }
    })
    observer.observe(track)
    return () => observer.disconnect()
  }, [centerActiveDot, turns.length, updateTrackMasks, visible])

  useLayoutEffect(() => {
    if (
      !visible ||
      !railLayout.fits ||
      !activeTurnId ||
      turns.length < 2 ||
      railLayout.maxHeight <= 0
    )
      return
    userScrolledRailRef.current = false
    if (railHoveredRef.current || popoverHoveredRef.current) return
    const firstCenter = centeredSessionRef.current !== session.id
    if (firstCenter) {
      centeredSessionRef.current = session.id
      centerActiveDot('auto', true)
      updateTrackMasks()
      return
    }
    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    centerActiveDot(reducedMotion ? 'auto' : 'smooth', false)
    updateTrackMasks()
  }, [
    activeTurnId,
    centerActiveDot,
    railLayout.fits,
    railLayout.maxHeight,
    session.id,
    turns.length,
    updateTrackMasks,
    visible,
  ])

  useEffect(() => {
    const scrollEl = transcriptRef.current
    if (!visible || !scrollEl) return undefined
    const onScroll = (): void => {
      if (!railHoveredRef.current && !popoverHoveredRef.current) {
        clearHoverTimers()
        setHoveredUserMessageId(undefined)
      }
    }
    scrollEl.addEventListener('scroll', onScroll, { passive: true })
    return () => scrollEl.removeEventListener('scroll', onScroll)
  }, [clearHoverTimers, setHoveredUserMessageId, transcriptRef, visible])

  const scheduleOpenHover = useCallback(
    (userMessageId: string, immediate = false): void => {
      clearHoverTimers()
      if (immediate || isPopoverOpenRef.current) {
        setHoveredUserMessageId(userMessageId)
        return
      }
      openTimerRef.current = setTimeout(() => {
        openTimerRef.current = undefined
        if (
          !canOpenHoverRef.current ||
          !turnsRef.current.some((turn) => turn.userMessageId === userMessageId)
        ) {
          return
        }
        setHoveredUserMessageId(userMessageId)
      }, 75)
    },
    [clearHoverTimers, setHoveredUserMessageId],
  )

  const scheduleCloseHover = useCallback((): void => {
    clearHoverTimers()
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = undefined
      if (
        !railHoveredRef.current &&
        !popoverHoveredRef.current &&
        !containsTimelineFocus(document.activeElement)
      ) {
        setHoveredUserMessageId(undefined)
      }
    }, 180)
  }, [clearHoverTimers, containsTimelineFocus, setHoveredUserMessageId])

  const handleTrackPointerEnter = useCallback((): void => {
    railHoveredRef.current = true
    if (closeTimerRef.current !== undefined) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = undefined
    }
  }, [])

  const handleTrackPointerLeave = useCallback((): void => {
    railHoveredRef.current = false
    scheduleCloseHover()
  }, [scheduleCloseHover])

  const handlePopoverPointerEnter = useCallback((): void => {
    popoverHoveredRef.current = true
    if (closeTimerRef.current !== undefined) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = undefined
    }
  }, [])

  const handlePopoverPointerLeave = useCallback((): void => {
    popoverHoveredRef.current = false
    scheduleCloseHover()
  }, [scheduleCloseHover])

  const handleTrackFocusCapture = useCallback((): void => {
    if (closeTimerRef.current !== undefined) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = undefined
    }
  }, [])

  const handleTrackBlurCapture = useCallback(
    (event: FocusEvent<HTMLElement>): void => {
      if (!containsTimelineFocus(event.relatedTarget) && !popoverHoveredRef.current) {
        clearHoverTimers()
        setHoveredUserMessageId(undefined)
      }
    },
    [clearHoverTimers, containsTimelineFocus, setHoveredUserMessageId],
  )

  const handleTrackScroll = useCallback((): void => {
    updateTrackMasks()
    if (scrollSuppressTimerRef.current !== undefined) {
      userScrolledRailRef.current = true
      suppressHoverDuringRailScroll()
    } else if (hoveredUserMessageId) {
      positionPopover(hoveredUserMessageId)
    }
  }, [hoveredUserMessageId, positionPopover, suppressHoverDuringRailScroll, updateTrackMasks])

  const handleTrackWheel = useCallback((): void => {
    const track = trackRef.current
    if (!track || track.scrollHeight <= track.clientHeight + 2) return
    userScrolledRailRef.current = true
    suppressHoverDuringRailScroll()
  }, [suppressHoverDuringRailScroll])

  const scrollRailBy = useCallback(
    (delta: number): void => {
      const track = trackRef.current
      if (!track) return
      userScrolledRailRef.current = true
      suppressHoverDuringRailScroll()
      const reducedMotion =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches
      track.scrollBy({ top: delta, behavior: reducedMotion ? 'auto' : 'smooth' })
    },
    [suppressHoverDuringRailScroll],
  )

  const handleSelectTurn = useCallback(
    (userMessageId: string): void => {
      clearHoverTimers()
      popoverHoveredRef.current = false
      setHoveredUserMessageId(undefined)
      onJumpToTurn(userMessageId)
    },
    [clearHoverTimers, onJumpToTurn, setHoveredUserMessageId],
  )

  const handleDotKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        clearHoverTimers()
        railHoveredRef.current = false
        popoverHoveredRef.current = false
        setHoveredUserMessageId(undefined)
        event.currentTarget.blur()
        return
      }
      let nextIndex = -1
      if (event.key === 'ArrowDown') nextIndex = Math.min(turns.length - 1, index + 1)
      else if (event.key === 'ArrowUp') nextIndex = Math.max(0, index - 1)
      else if (event.key === 'Home') nextIndex = 0
      else if (event.key === 'End') nextIndex = turns.length - 1
      if (nextIndex >= 0 && nextIndex !== index) {
        event.preventDefault()
        userScrolledRailRef.current = true
        const target = turns[nextIndex]
        const nextBtn = target ? dotButtonsRef.current.get(target.userMessageId) : undefined
        if (target && nextBtn) {
          setFocusedUserMessageId(target.userMessageId)
          nextBtn.focus()
          nextBtn.scrollIntoView({ block: 'nearest' })
        }
      }
    },
    [clearHoverTimers, setFocusedUserMessageId, setHoveredUserMessageId, turns],
  )

  if (!visible || turns.length < 2) return null

  const hoveredPrompt = popoverTurn ? resolvePromptCopy(popoverTurn, t) : ''
  const hoveredReply = popoverTurn ? resolveReplyCopy(popoverTurn, t) : undefined
  const hoveredTimestamp = (() => {
    if (!popoverTurn) return ''
    const date = new Date(popoverTurn.createdAt)
    return Number.isNaN(date.getTime()) ? '' : formatMessageDateTime(date, locale)
  })()
  const counterCopy = popoverTurn
    ? hasOlderTurns
      ? t('conversation.timeline.counter_recent', {
          index: popoverIndex + 1,
          total: turns.length,
        })
      : t('conversation.timeline.counter', {
          index: popoverIndex + 1,
          total: turns.length,
        })
    : ''
  const popoverAriaLabel = popoverTurn
    ? hasOlderTurns
      ? t('conversation.timeline.turn_aria_recent', {
          index: popoverIndex + 1,
          total: turns.length,
          prompt: hoveredPrompt.slice(0, 64),
        })
      : t('conversation.timeline.turn_aria', {
          index: popoverIndex + 1,
          total: turns.length,
          prompt: hoveredPrompt.slice(0, 64),
        })
    : undefined

  return (
    <>
      <nav
        ref={anchorRef}
        data-pact-turn-timeline
        data-fits={String(railLayout.fits)}
        data-card-open={String(popoverOpen)}
        aria-hidden={!railLayout.fits || undefined}
        aria-label={t('conversation.timeline.nav_aria')}
        className={`pact-timeline-anchor${railLayout.fits ? '' : ' invisible'}`}
      >
        <div className="relative flex min-h-0 flex-col items-center">
          {overflow.top ? (
            <button
              type="button"
              tabIndex={-1}
              aria-label={t('conversation.timeline.scroll_up_aria')}
              className="pact-timeline-scroll-btn pact-timeline-scroll-btn-up"
              onClick={() => scrollRailBy(-132)}
            >
              <ChevronUp size={13} strokeWidth={2} aria-hidden="true" />
            </button>
          ) : null}
          <ol
            ref={trackRef}
            data-pact-turn-timeline-track
            data-overflow-top={String(overflow.top)}
            data-overflow-bottom={String(overflow.bottom)}
            style={{
              maxHeight: railLayout.maxHeight > 0 ? `${railLayout.maxHeight}px` : undefined,
            }}
            className="pact-timeline-track m-0 list-none"
            onPointerEnter={handleTrackPointerEnter}
            onPointerLeave={handleTrackPointerLeave}
            onFocusCapture={handleTrackFocusCapture}
            onBlurCapture={handleTrackBlurCapture}
            onScroll={handleTrackScroll}
            onWheel={handleTrackWheel}
          >
            {railLayout.fits
              ? turns.map((turn, index) => {
                  const isActive = index === activeIndex
                  const isHovered = turn.userMessageId === hoveredUserMessageId
                  const isStreaming = turn.replyState === 'streaming'
                  const promptLabel = resolvePromptCopy(turn, t).slice(0, 64)
                  const ariaLabel = hasOlderTurns
                    ? t('conversation.timeline.turn_aria_recent', {
                        index: index + 1,
                        total: turns.length,
                        prompt: promptLabel,
                      })
                    : t('conversation.timeline.turn_aria', {
                        index: index + 1,
                        total: turns.length,
                        prompt: promptLabel,
                      })
                  return (
                    <li
                      key={turn.userMessageId}
                      className="flex shrink-0 items-center"
                      style={{ height: 11 }}
                    >
                      <button
                        ref={(el) => {
                          if (el) dotButtonsRef.current.set(turn.userMessageId, el)
                          else dotButtonsRef.current.delete(turn.userMessageId)
                        }}
                        type="button"
                        tabIndex={turn.userMessageId === rovingTargetId ? 0 : -1}
                        data-pact-timeline-dot={index + 1}
                        data-active={String(isActive)}
                        data-hovered={String(isHovered)}
                        data-streaming={String(isStreaming)}
                        aria-label={ariaLabel}
                        aria-current={isActive ? 'location' : undefined}
                        aria-describedby={isHovered ? popoverId : undefined}
                        className="pact-timeline-dot-btn"
                        onPointerEnter={() => scheduleOpenHover(turn.userMessageId)}
                        onFocus={() => {
                          setFocusedUserMessageId(turn.userMessageId)
                          scheduleOpenHover(turn.userMessageId, true)
                        }}
                        onKeyDown={(event) => handleDotKeyDown(event, index)}
                        onClick={() => handleSelectTurn(turn.userMessageId)}
                      >
                        <span className="pact-timeline-dot" aria-hidden="true" />
                      </button>
                    </li>
                  )
                })
              : null}
          </ol>
          {overflow.bottom ? (
            <button
              type="button"
              tabIndex={-1}
              aria-label={t('conversation.timeline.scroll_down_aria')}
              className="pact-timeline-scroll-btn pact-timeline-scroll-btn-down"
              onClick={() => scrollRailBy(132)}
            >
              <ChevronDown size={13} strokeWidth={2} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </nav>

      <div
        ref={popoverRef}
        id={popoverId}
        role="tooltip"
        data-pact-turn-timeline-popover
        data-open={String(popoverOpen)}
        aria-hidden={!popoverOpen}
        className={`pact-timeline-popover${railLayout.fits ? '' : ' invisible'}`}
        onPointerEnter={handlePopoverPointerEnter}
        onPointerLeave={handlePopoverPointerLeave}
        onFocusCapture={handleTrackFocusCapture}
        onBlurCapture={handleTrackBlurCapture}
      >
        {popoverTurn ? (
          <button
            type="button"
            data-pact-turn-timeline-card
            tabIndex={-1}
            aria-label={popoverAriaLabel}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault()
                clearHoverTimers()
                railHoveredRef.current = false
                popoverHoveredRef.current = false
                setHoveredUserMessageId(undefined)
                event.currentTarget.blur()
              }
            }}
            onClick={() => {
              if (window.getSelection()?.isCollapsed !== false) {
                handleSelectTurn(popoverTurn.userMessageId)
              }
            }}
            className="-m-1.5 flex w-[calc(100%+0.75rem)] min-w-0 cursor-pointer flex-col gap-1.5 rounded-lg p-1.5 text-left outline-none transition-colors hover:bg-row-hover focus-visible:bg-row-hover"
          >
            <span className="line-clamp-2 break-words text-[13.5px] leading-[19px] font-medium text-primary">
              {hoveredPrompt}
            </span>
            {hoveredReply ? (
              <span
                className={`line-clamp-3 break-words text-[13px] leading-[16.5px] ${
                  hoveredReply.muted ? 'text-tertiary italic' : 'text-secondary'
                }`}
              >
                {hoveredReply.text}
              </span>
            ) : null}
            <span className="flex items-center justify-between gap-2 pt-0.5 text-[11px] leading-none text-tertiary tabular-nums">
              <span className="shrink-0">{counterCopy}</span>
              {hoveredTimestamp ? <span className="shrink-0">{hoveredTimestamp}</span> : null}
            </span>
          </button>
        ) : null}
      </div>
    </>
  )
}
