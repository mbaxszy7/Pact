import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  CircleMinus,
  RotateCcw,
  Sparkles,
  Square,
  X,
  XCircle,
} from 'lucide-react'
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'

import {
  LEAD_ROLE_ID,
  projectAssistantDisplayText,
  type AgentActivity,
  type AgentRun,
  type ConversationMessage,
  type ConversationPageActivity,
  type DelegationClarification,
  type FanoutMemberProjection,
  type RoleDelegationSummary,
  type RuntimeAgentId,
  type WorkLogSegmentSummary,
  type WorkspaceChangeSet,
} from '@pact/contracts'

import type { ConversationViewProjection, ConversationWindow } from './conversation-window'
import type { MessageTextSelection } from './MessageSelectionSurface'
import type { SkillDocumentTarget } from './SkillDocumentPanel'
import type { ConversationHistoryControls } from './useConversation'
import type { ConversationMessageNavigation } from './useConversationPlanPreview'

import { useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'
import { AgentActivityList } from './AgentActivityList'
import {
  agentName,
  canStopSpecialistIndividually,
  formatElapsedDuration,
  hasVisibleChanges,
  speakerCrestClasses,
  speakerForegroundClass,
} from './conversation-view-helpers'
import { activitySegmentKey, getValidHydratedRunMessage } from './conversation-window'
import {
  matchDelegationSettlementForRun,
  resolveSpecialistOutcomePresentation,
} from './delegation-outcome-presentation'
import { LargeMessagePreview } from './LargeBodyPreview'
import { focusProjectionRange } from './message-selection'
import { MessageMarkdown, type ProjectFileTarget } from './MessageMarkdown'
import { ReadOnlyRepoChangedStrip } from './ParallelFanoutCard'
import { formatCompactDuration, formatCompactTokens } from './SessionUsageControl'

export interface SpecialistInteractionHandlers {
  readonly createMessageComment?: ((selection: MessageTextSelection) => void) | undefined
  readonly independentCheckRoleSlug?: string | undefined
  readonly onIndependentCheck?: ((selection: MessageTextSelection) => void) | undefined
  readonly activeReadOnlyRoleAgentById?: ReadonlyMap<string, RuntimeAgentId> | undefined
  readonly selectedResumeRunId?: string | undefined
  readonly onFollowUpSpecialistRun?: ((run: AgentRun) => void) | undefined
}

export interface SpecialistSelectionOptions {
  readonly messageId?: string | undefined
  readonly navigation?: ConversationMessageNavigation | undefined
  readonly onNavigationApplied?: ((navigation: ConversationMessageNavigation) => void) | undefined
}

export function formatSpecialistRoleLabel(run: AgentRun): string {
  return run.roleSlug
    ? `@${run.roleSlug}`
    : run.roleDisplayName ||
        (run.agentId === 'codex' ? 'Codex' : run.agentId === 'claude' ? 'Claude' : 'Antigravity')
}

export function deriveSpecialistSegmentOutcome(
  run: AgentRun,
  message?: ConversationMessage,
): 'completed' | 'stopped' | 'interrupted' {
  if (message?.segmentFrozen) return 'completed'
  if (
    run.status === 'interrupted' &&
    (run.failureKind === 'user_stopped' ||
      run.failureKind === 'lead_cancelled' ||
      run.nativeOutcome === 'interrupted')
  ) {
    return 'stopped'
  }
  return run.status === 'failed' || run.status === 'interrupted' ? 'interrupted' : 'completed'
}

export function useSpecialistInspectorRegistration({
  onRegister,
  canComment,
  independentCheckRoleSlug,
  createMessageComment,
  onIndependentCheck,
  activeReadOnlyRoleAgentById,
  selectedResumeRunId,
  onFollowUpSpecialistRun,
}: {
  readonly onRegister?: ((handlers: SpecialistInteractionHandlers | undefined) => void) | undefined
  readonly canComment: boolean
  readonly independentCheckRoleSlug?: string | undefined
  readonly createMessageComment: (selection: MessageTextSelection) => void
  readonly onIndependentCheck: (selection: MessageTextSelection) => void
  readonly activeReadOnlyRoleAgentById?: ReadonlyMap<string, RuntimeAgentId> | undefined
  readonly selectedResumeRunId?: string | undefined
  readonly onFollowUpSpecialistRun?: ((run: AgentRun) => void) | undefined
}): void {
  const callbacksRef = useRef({
    createMessageComment,
    onIndependentCheck,
    onFollowUpSpecialistRun,
  })
  useLayoutEffect(() => {
    callbacksRef.current = { createMessageComment, onIndependentCheck, onFollowUpSpecialistRun }
  })
  const stableCreateComment = useCallback(
    (selection: MessageTextSelection) => callbacksRef.current.createMessageComment(selection),
    [],
  )
  const stableIndependentCheck = useCallback(
    (selection: MessageTextSelection) => callbacksRef.current.onIndependentCheck(selection),
    [],
  )
  const stableFollowUp = useCallback(
    (run: AgentRun) => callbacksRef.current.onFollowUpSpecialistRun?.(run),
    [],
  )
  const hasFollowUp = Boolean(onFollowUpSpecialistRun && activeReadOnlyRoleAgentById?.size)
  useEffect(() => {
    if (!onRegister) return undefined
    onRegister({
      createMessageComment: canComment ? stableCreateComment : undefined,
      independentCheckRoleSlug,
      onIndependentCheck: independentCheckRoleSlug ? stableIndependentCheck : undefined,
      activeReadOnlyRoleAgentById: hasFollowUp ? activeReadOnlyRoleAgentById : undefined,
      selectedResumeRunId,
      onFollowUpSpecialistRun: hasFollowUp ? stableFollowUp : undefined,
    })
    return () => onRegister(undefined)
  }, [
    onRegister,
    canComment,
    independentCheckRoleSlug,
    activeReadOnlyRoleAgentById,
    selectedResumeRunId,
    hasFollowUp,
    stableCreateComment,
    stableIndependentCheck,
    stableFollowUp,
  ])
}

export interface SpecialistDetailPanelProps {
  readonly run: AgentRun
  readonly message?: ConversationMessage | undefined
  readonly messageMeta?: ConversationWindow['messageMeta'][string] | undefined
  readonly segmentOrdinal?: number | undefined
  readonly segmentOutcome?: 'completed' | 'stopped' | 'interrupted' | undefined
  readonly navigation?: ConversationMessageNavigation | undefined
  readonly onNavigationApplied?: ((navigation: ConversationMessageNavigation) => void) | undefined
  readonly delegation?: RoleDelegationSummary | undefined
  readonly member?: FanoutMemberProjection | undefined
  readonly previousReviewRunId?: string | undefined
  readonly onSelectSpecialistRun?: ((runId: string) => void) | undefined
  readonly activities: readonly AgentActivity[]
  readonly activitiesLoading?: boolean | undefined
  readonly activityError?: string | undefined
  readonly activitiesTruncated?: boolean | undefined
  readonly isHydratingRun?: boolean | undefined
  readonly reportHydrationPending?: boolean | undefined
  readonly onRetryReport?: (() => void) | undefined
  readonly oversizedActivities?: ConversationWindow['activityMeta'] | undefined
  readonly expandedActivityBody?: ConversationHistoryControls['expandedActivityBody'] | undefined
  readonly onLoadMoreActivityBody?: ConversationHistoryControls['loadMoreActivityBody'] | undefined
  readonly onRetryActivities?: (() => void) | undefined
  readonly disabled?: boolean | undefined
  readonly followUpDisabled?: boolean | undefined
  readonly renderWorkspaceChanges?:
    | ((changeSet: WorkspaceChangeSet) => React.JSX.Element)
    | undefined
  readonly onClose: () => void
  readonly onOpenProjectFile: (target: ProjectFileTarget) => void
  readonly onOpenSkillDocument?: ((skill: SkillDocumentTarget) => void) | undefined
  readonly onCreateComment?: ((selection: MessageTextSelection) => void) | undefined
  readonly onAskInSideChat?: ((selection: MessageTextSelection) => void) | undefined
  readonly independentCheckRoleSlug?: string | undefined
  readonly onIndependentCheck?: ((selection: MessageTextSelection) => void) | undefined
  readonly onStopSpecialist?: ((runId: string) => Promise<boolean> | void) | undefined
  readonly selectedResumeRunId?: string | undefined
  readonly onFollowUpSpecialistRun?: ((run: AgentRun) => void) | undefined
}

const ACTIVE_RUN_STATUSES = new Set<AgentRun['status']>(['starting', 'running', 'recovering'])

interface PriorSpecialistAttempt {
  readonly runId: string
  readonly run?: AgentRun | undefined
  readonly messageContent?: string | undefined
  readonly oversizedPreview?: string | undefined
  readonly workLogSummary?: WorkLogSegmentSummary | undefined
  readonly activities: readonly AgentActivity[]
  readonly oversizedActivities?:
    | Record<string, Extract<ConversationPageActivity, { kind: 'oversized' }>>
    | undefined
  readonly truncated: boolean
}

function synthesizeHydratingRun(
  sessionId: string,
  conversation: ConversationViewProjection,
  targetRunId: string,
): AgentRun | undefined {
  for (const batch of conversation.fanoutBatches ?? []) {
    const member = batch.members.find(
      (candidate) =>
        candidate.specialistRunId === targetRunId &&
        candidate.status !== 'running' &&
        candidate.status !== 'queued_on_turn' &&
        candidate.status !== 'approved' &&
        candidate.status !== 'awaiting_approval',
    )
    if (!member) continue
    const timestamp = conversation.session.updatedAt
    return {
      id: targetRunId,
      sessionId,
      userMessageId: batch.rootUserMessageId,
      agentId: member.agentId,
      roleId: member.roleId,
      roleSlug: member.roleSlug,
      delegationId: member.delegationId,
      fanoutBatchId: batch.batchId,
      runPurpose: 'delegated_specialist',
      contextMode: 'clean_brief',
      status:
        member.status === 'completed'
          ? 'completed'
          : member.status === 'cancelled'
            ? 'interrupted'
            : 'failed',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
  }
  return undefined
}

export function useInspectedSpecialistState(
  selectedSessionId: string | undefined,
  inspectedSpecialist:
    | {
        readonly sessionId: string
        readonly runId: string
        readonly messageId?: string | undefined
      }
    | undefined,
  conversation: ConversationViewProjection | undefined,
  conversationHistory: Pick<ConversationHistoryControls, 'window'>,
): {
  readonly run: AgentRun | undefined
  readonly isHydratingRun: boolean
  readonly message: ConversationMessage | undefined
  readonly segmentOrdinal: number
  readonly incarnation: string | undefined
} {
  const [trackedDelegation, setTrackedDelegation] = useState<
    | { readonly sessionId: string; readonly runId: string; readonly delegationId: string }
    | undefined
  >(undefined)
  const targetRunId =
    selectedSessionId && inspectedSpecialist?.sessionId === selectedSessionId
      ? inspectedSpecialist.runId
      : undefined
  const directResidentRun = targetRunId
    ? conversation?.runs.find((candidate) => candidate.id === targetRunId)
    : undefined
  const directDelegationId = directResidentRun?.delegationId

  if (!targetRunId || !selectedSessionId) {
    if (trackedDelegation !== undefined) {
      setTrackedDelegation(undefined)
    }
  } else if (
    directDelegationId &&
    (trackedDelegation?.sessionId !== selectedSessionId ||
      trackedDelegation.runId !== targetRunId ||
      trackedDelegation.delegationId !== directDelegationId)
  ) {
    setTrackedDelegation({
      sessionId: selectedSessionId,
      runId: targetRunId,
      delegationId: directDelegationId,
    })
  }

  const trackedDelegationId =
    directDelegationId ??
    (targetRunId &&
    selectedSessionId &&
    trackedDelegation?.sessionId === selectedSessionId &&
    trackedDelegation.runId === targetRunId
      ? trackedDelegation.delegationId
      : undefined)

  const effectiveTargetRunId = (() => {
    if (!targetRunId || inspectedSpecialist?.messageId || !trackedDelegationId || !conversation) {
      return targetRunId
    }
    const matchingDelegation = conversation.delegations?.find(
      (candidate) => candidate.id === trackedDelegationId,
    )
    const matchingMember = conversation.fanoutBatches
      ?.flatMap((batch) => batch.members)
      .find((candidate) => candidate.delegationId === trackedDelegationId)
    const latestRunId =
      matchingDelegation?.specialistRunId ??
      matchingMember?.specialistRunId ??
      conversation.runs.findLast(
        (candidate) =>
          candidate.delegationId === trackedDelegationId &&
          (candidate.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID &&
          candidate.controlDisposition !== 'abandoned',
      )?.id
    if (latestRunId && latestRunId !== targetRunId) {
      return latestRunId
    }
    return targetRunId
  })()

  const residentRun = effectiveTargetRunId
    ? conversation?.runs.find((candidate) => candidate.id === effectiveTargetRunId)
    : undefined
  const run =
    residentRun ??
    (effectiveTargetRunId && selectedSessionId && conversation
      ? synthesizeHydratingRun(selectedSessionId, conversation, effectiveTargetRunId)
      : undefined)
  const isHydratingRun = Boolean(run && !residentRun)
  const incarnation = conversation?.observation.incarnation
  const validHydratedMessage = getValidHydratedRunMessage(
    conversationHistory.window,
    residentRun,
  )?.message
  const message = residentRun
    ? ((inspectedSpecialist?.messageId
        ? conversation?.messages.find(
            (candidate) =>
              candidate.id === inspectedSpecialist.messageId && candidate.runId === residentRun.id,
          )
        : undefined) ??
      conversation?.messages.findLast(
        (candidate) => candidate.role === 'assistant' && candidate.runId === residentRun.id,
      ) ??
      validHydratedMessage)
    : undefined
  const segmentOrdinal = message?.segmentOrdinal ?? run?.steerSummary?.activeSegmentOrdinal ?? 0
  return {
    run,
    isHydratingRun,
    message,
    segmentOrdinal,
    incarnation: run ? incarnation : undefined,
  }
}

export function SpecialistInspectorPane({
  canLoadActivities,
  run,
  isHydratingRun = false,
  selectionEpoch = 0,
  message,
  segmentOrdinal,
  incarnation,
  conversation,
  conversationHistory,
  navigation,
  onNavigationApplied,
  disabled,
  followUpDisabled,
  renderWorkspaceChanges,
  onClose,
  onOpenProjectFile,
  onOpenSkillDocument,
  onCreateComment,
  onAskInSideChat,
  independentCheckRoleSlug,
  onIndependentCheck,
  onStopSpecialist,
  onSelectSpecialistRun,
  activeReadOnlyRoleAgentById,
  selectedResumeRunId,
  onFollowUpSpecialistRun,
}: {
  readonly canLoadActivities: boolean
  readonly run: AgentRun
  readonly isHydratingRun?: boolean | undefined
  readonly selectionEpoch?: number | undefined
  readonly message?: ConversationMessage | undefined
  readonly segmentOrdinal: number
  readonly incarnation: string | undefined
  readonly conversation?: ConversationViewProjection | undefined
  readonly conversationHistory: ConversationHistoryControls
  readonly navigation?: ConversationMessageNavigation | undefined
  readonly onNavigationApplied?: ((navigation: ConversationMessageNavigation) => void) | undefined
  readonly disabled?: boolean | undefined
  readonly followUpDisabled?: boolean | undefined
  readonly renderWorkspaceChanges?:
    | ((changeSet: WorkspaceChangeSet) => React.JSX.Element)
    | undefined
  readonly onClose: () => void
  readonly onOpenProjectFile: (target: ProjectFileTarget) => void
  readonly onOpenSkillDocument?: ((skill: SkillDocumentTarget) => void) | undefined
  readonly onCreateComment?: ((selection: MessageTextSelection) => void) | undefined
  readonly onAskInSideChat?: ((selection: MessageTextSelection) => void) | undefined
  readonly independentCheckRoleSlug?: string | undefined
  readonly onIndependentCheck?: ((selection: MessageTextSelection) => void) | undefined
  readonly onStopSpecialist?: ((runId: string) => Promise<boolean> | void) | undefined
  readonly onSelectSpecialistRun?: ((runId: string) => void) | undefined
  readonly activeReadOnlyRoleAgentById?: ReadonlyMap<string, RuntimeAgentId> | undefined
  readonly selectedResumeRunId?: string | undefined
  readonly onFollowUpSpecialistRun?: ((run: AgentRun) => void) | undefined
}): React.JSX.Element {
  const { tKey } = useI18n()
  const needsHydration = isHydratingRun || Boolean(run.responseMessageId && !message)
  const acquireActivities = useEffectEvent(
    (targetRunId: string, targetSegment: number, _epoch: number, _needsHydration: boolean) => {
      void conversationHistory.loadActivities(targetRunId, targetSegment, false)
      return () => {
        conversationHistory.setActivityReading?.(targetRunId, false, targetSegment)
      }
    },
  )
  useEffect(() => {
    if (!canLoadActivities || !incarnation) return undefined
    return acquireActivities(run.id, segmentOrdinal, selectionEpoch, needsHydration)
  }, [canLoadActivities, run.id, segmentOrdinal, incarnation, selectionEpoch, needsHydration])

  const segKey = activitySegmentKey(run.id, segmentOrdinal)
  const hydratedEntry = conversationHistory.window?.hydratedRunMessages?.[run.id]
  const messageMeta = message
    ? (conversationHistory.window?.messageMeta[message.id] ??
      (hydratedEntry?.message.id === message.id && hydratedEntry.oversized
        ? { hasComments: false, oversized: hydratedEntry.oversized }
        : undefined))
    : undefined
  const segmentMeta = conversationHistory.window?.activitySegments[segKey]
  const reportHydrationPending = isHydratingRun || Boolean(run.responseMessageId && !message)
  const reportFetchSettledWithoutMessage = Boolean(
    !isHydratingRun &&
    run.responseMessageId &&
    !message &&
    segmentMeta &&
    conversationHistory.loadingActivityKey !== segKey &&
    conversationHistory.activityError?.key !== segKey,
  )
  const delegation = conversation?.delegations?.find(
    (candidate) =>
      candidate.specialistRunId === run.id ||
      (run.delegationId !== undefined && candidate.id === run.delegationId),
  )
  const member = conversation?.fanoutBatches
    ?.flatMap((batch) => batch.members)
    .find(
      (candidate) =>
        candidate.specialistRunId === run.id ||
        (run.delegationId !== undefined && candidate.delegationId === run.delegationId),
    )
  const priorDelegationId = run.resumeFromDelegationId ?? delegation?.resumeFromDelegationId
  const priorRunId =
    run.resumeFromRunId ??
    (priorDelegationId
      ? conversation?.delegations?.find((candidate) => candidate.id === priorDelegationId)
          ?.specialistRunId
      : undefined)
  const previousReviewRunId =
    priorRunId &&
    conversation?.runs.some(
      (candidate) => candidate.id === priorRunId && candidate.roleId !== LEAD_ROLE_ID,
    )
      ? priorRunId
      : undefined
  const delegationAllowsResume =
    !run.delegationId ||
    ((!delegation ||
      (delegation.status === 'completed' && delegation.specialistRunId === run.id)) &&
      (!member || (member.status === 'completed' && member.specialistRunId === run.id)))
  const followUpEligible = Boolean(
    !isHydratingRun &&
    run.resumable &&
    delegationAllowsResume &&
    run.roleId &&
    run.roleId !== LEAD_ROLE_ID &&
    activeReadOnlyRoleAgentById?.get(run.roleId) === run.agentId &&
    onFollowUpSpecialistRun,
  )
  return (
    <SpecialistDetailPanel
      run={run}
      isHydratingRun={isHydratingRun}
      reportHydrationPending={reportHydrationPending}
      onRetryReport={
        reportFetchSettledWithoutMessage && run.responseMessageId
          ? () =>
              void conversationHistory.ensureMessage(run.responseMessageId!, {
                historicalSource: false,
              })
          : () => void conversationHistory.loadActivities(run.id, segmentOrdinal)
      }
      message={message}
      messageMeta={messageMeta}
      segmentOrdinal={segmentOrdinal}
      segmentOutcome={deriveSpecialistSegmentOutcome(run, message)}
      navigation={navigation}
      onNavigationApplied={onNavigationApplied}
      delegation={delegation}
      member={member}
      previousReviewRunId={previousReviewRunId}
      onSelectSpecialistRun={onSelectSpecialistRun}
      selectedResumeRunId={selectedResumeRunId}
      onFollowUpSpecialistRun={followUpEligible ? onFollowUpSpecialistRun : undefined}
      activities={(conversation?.activities ?? []).filter(
        (activity) =>
          activity.runId === run.id && (activity.segmentOrdinal ?? 0) === segmentOrdinal,
      )}
      activitiesLoading={conversationHistory.loadingActivityKey === segKey}
      activityError={
        conversationHistory.activityError?.key === segKey
          ? conversationHistory.activityError.messageKey
            ? (tKey(conversationHistory.activityError.messageKey) ??
              conversationHistory.activityError.message)
            : conversationHistory.activityError.message
          : undefined
      }
      activitiesTruncated={Boolean(segmentMeta?.truncated)}
      oversizedActivities={conversationHistory.oversizedActivities}
      expandedActivityBody={conversationHistory.expandedActivityBody}
      onLoadMoreActivityBody={conversationHistory.loadMoreActivityBody}
      onRetryActivities={() => void conversationHistory.loadActivities(run.id, segmentOrdinal)}
      disabled={disabled}
      followUpDisabled={followUpDisabled}
      renderWorkspaceChanges={renderWorkspaceChanges}
      onClose={onClose}
      onOpenProjectFile={onOpenProjectFile}
      onOpenSkillDocument={onOpenSkillDocument}
      onCreateComment={onCreateComment}
      onAskInSideChat={!messageMeta?.oversized ? onAskInSideChat : undefined}
      independentCheckRoleSlug={independentCheckRoleSlug}
      onIndependentCheck={onIndependentCheck}
      onStopSpecialist={onStopSpecialist}
    />
  )
}

/**
 * Right-pane inspector for one specialist run inside a parallel fan-out batch.
 * Renders inside Pact's existing ContextInspector without adding any topbar icon.
 */
export function SpecialistDetailPanel({
  run,
  message,
  messageMeta,
  segmentOrdinal = 0,
  segmentOutcome = 'completed',
  navigation,
  onNavigationApplied,
  delegation,
  member,
  previousReviewRunId,
  onSelectSpecialistRun,
  activities,
  activitiesLoading = false,
  activityError,
  activitiesTruncated = false,
  isHydratingRun = false,
  reportHydrationPending = false,
  onRetryReport,
  oversizedActivities,
  expandedActivityBody,
  onLoadMoreActivityBody,
  onRetryActivities,
  disabled = false,
  followUpDisabled = false,
  renderWorkspaceChanges,
  onClose,
  onOpenProjectFile,
  onOpenSkillDocument,
  onCreateComment,
  onAskInSideChat,
  independentCheckRoleSlug,
  onIndependentCheck,
  onStopSpecialist,
  selectedResumeRunId,
  onFollowUpSpecialistRun,
}: SpecialistDetailPanelProps): React.JSX.Element {
  const { t } = useI18n()
  const [stopping, setStopping] = useState(false)
  const [expandedBriefDelegationId, setExpandedBriefDelegationId] = useState<string | undefined>(
    undefined,
  )
  const [briefState, setBriefState] = useState<
    | { readonly delegationId: string; readonly status: 'loading' }
    | { readonly delegationId: string; readonly status: 'ready'; readonly brief: string | null }
    | { readonly delegationId: string; readonly status: 'error' }
    | undefined
  >(undefined)
  const briefRequestSeqRef = useRef(0)
  const clarificationRequestSeqRef = useRef(0)
  const [clarificationDetail, setClarificationDetail] = useState<
    | {
        readonly key: string
        readonly clarification: DelegationClarification | null
        readonly rawPriorRunIds: readonly string[]
        readonly priorAttempts: readonly PriorSpecialistAttempt[]
      }
    | undefined
  >(undefined)
  const findingsRef = useRef<HTMLDivElement>(null)
  const lastAppliedNavRef = useRef<ConversationMessageNavigation | undefined>(undefined)

  const delegationId = delegation?.id
  const delegationStatus = delegation?.status ?? member?.status
  const isDelegationTerminal =
    delegationStatus === 'completed' ||
    delegationStatus === 'failed' ||
    delegationStatus === 'cancelled' ||
    delegationStatus === 'declined'
  const clarificationDelegationId = delegation?.id ?? member?.delegationId ?? run.delegationId
  const rawSummaryClarification = delegation?.clarification ?? undefined
  const summaryClarification =
    rawSummaryClarification &&
    !(
      isDelegationTerminal &&
      (rawSummaryClarification.status === 'pending_lead' ||
        rawSummaryClarification.status === 'pending_user')
    )
      ? rawSummaryClarification
      : undefined
  const rawClarificationStatus = summaryClarification?.status ?? member?.clarificationStatus
  const clarificationStatus =
    rawClarificationStatus &&
    !(
      isDelegationTerminal &&
      (rawClarificationStatus === 'pending_lead' || rawClarificationStatus === 'pending_user')
    )
      ? rawClarificationStatus
      : undefined
  const clarificationFetchKey =
    clarificationDelegationId && clarificationStatus
      ? `${run.sessionId}:${run.id}:${clarificationDelegationId}:${clarificationStatus}`
      : undefined
  const hasBrief = Boolean(delegation?.hasBrief && delegationId)
  const briefExpanded = Boolean(delegationId && expandedBriefDelegationId === delegationId)

  useEffect(() => {
    if (
      !clarificationFetchKey ||
      !clarificationDelegationId ||
      typeof window.pact?.getConversation !== 'function'
    ) {
      return undefined
    }
    let cancelled = false
    const seq = (clarificationRequestSeqRef.current += 1)
    void (async () => {
      try {
        const res = await window.pact.getConversation({
          scope: 'delegation-clarification',
          sessionId: run.sessionId,
          delegationId: clarificationDelegationId,
          includeResolved: true,
        })
        if (cancelled || clarificationRequestSeqRef.current !== seq) return
        if (
          !res.ok ||
          res.value.scope !== 'delegation-clarification' ||
          res.value.sessionId !== run.sessionId ||
          res.value.delegationId !== clarificationDelegationId
        ) {
          setClarificationDetail({
            key: clarificationFetchKey,
            clarification: summaryClarification ?? null,
            rawPriorRunIds: [],
            priorAttempts: [],
          })
          return
        }
        const loadedClarification = res.value.clarification
        const rawPriorRunIds = res.value.priorSpecialistRunIds ?? []
        const priorIds = rawPriorRunIds.filter((id) => id !== run.id)
        let priorAttemptsLoaded: PriorSpecialistAttempt[] = []
        if (loadedClarification && priorIds.length > 0) {
          const priorPages = await Promise.all(
            priorIds.map(async (priorRunId): Promise<PriorSpecialistAttempt | undefined> => {
              try {
                const pageRes = await window.pact.getConversation({
                  scope: 'activities',
                  sessionId: run.sessionId,
                  runId: priorRunId,
                  segmentOrdinal: 0,
                })
                if (
                  !pageRes.ok ||
                  pageRes.value.scope !== 'activities' ||
                  pageRes.value.sessionId !== run.sessionId
                ) {
                  return undefined
                }
                const page = pageRes.value
                const unwrappedActivities: AgentActivity[] = []
                let oversizedMap:
                  | Record<string, Extract<ConversationPageActivity, { kind: 'oversized' }>>
                  | undefined
                for (const entry of page.activities) {
                  if (entry.kind === 'complete') {
                    unwrappedActivities.push(entry.activity)
                  } else {
                    unwrappedActivities.push(entry.activity)
                    if (!oversizedMap) oversizedMap = {}
                    oversizedMap[entry.activity.id] = entry
                  }
                }
                const resp = page.responseMessage
                return {
                  runId: priorRunId,
                  run: page.run,
                  messageContent: resp?.kind === 'complete' ? resp.message.content : undefined,
                  oversizedPreview: resp?.kind === 'oversized' ? resp.preview : undefined,
                  workLogSummary: resp?.workLogSummary ?? page.run?.steerSummary?.workLogSummary,
                  activities: unwrappedActivities,
                  oversizedActivities: oversizedMap,
                  truncated: page.truncated,
                }
              } catch {
                return undefined
              }
            }),
          )
          if (cancelled || clarificationRequestSeqRef.current !== seq) return
          priorAttemptsLoaded = priorPages.filter((item): item is PriorSpecialistAttempt =>
            Boolean(item),
          )
        }
        setClarificationDetail({
          key: clarificationFetchKey,
          clarification: loadedClarification,
          rawPriorRunIds,
          priorAttempts: priorAttemptsLoaded,
        })
      } catch {
        if (!cancelled && clarificationRequestSeqRef.current === seq) {
          setClarificationDetail({
            key: clarificationFetchKey,
            clarification: summaryClarification ?? null,
            rawPriorRunIds: [],
            priorAttempts: [],
          })
        }
      }
    })()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed deterministically by clarificationFetchKey
  }, [clarificationFetchKey, clarificationDelegationId, run.sessionId, run.id])

  const activeClarificationDetail =
    clarificationDetail?.key === clarificationFetchKey ? clarificationDetail : undefined
  const effectiveClarification = activeClarificationDetail
    ? (activeClarificationDetail.clarification ?? undefined)
    : summaryClarification
  const priorAttempts = activeClarificationDetail?.priorAttempts ?? []
  const rawPriorRunIds = activeClarificationDetail?.rawPriorRunIds ?? []
  const activeSpecialistRunId = delegation?.specialistRunId ?? member?.specialistRunId
  const isCurrentRunPreClarification =
    effectiveClarification?.status === 'answered' &&
    (rawPriorRunIds.includes(run.id) ||
      delegationStatus === 'approved' ||
      (delegationStatus === 'awaiting_approval' && !activeSpecialistRunId))

  const toggleBrief = (): void => {
    if (!delegationId || !hasBrief) return
    if (briefExpanded) {
      setExpandedBriefDelegationId(undefined)
      return
    }
    setExpandedBriefDelegationId(delegationId)
    if (briefState?.delegationId === delegationId && briefState.status === 'ready') return
    if (typeof window.pact?.getConversation !== 'function') {
      setBriefState({ delegationId, status: 'error' })
      return
    }
    const seq = (briefRequestSeqRef.current += 1)
    setBriefState({ delegationId, status: 'loading' })
    void (async () => {
      try {
        const res = await window.pact.getConversation({
          scope: 'delegation-brief',
          sessionId: run.sessionId,
          delegationId,
        })
        if (briefRequestSeqRef.current !== seq) return
        if (res.ok && res.value.scope === 'delegation-brief') {
          setBriefState({ delegationId, status: 'ready', brief: res.value.brief })
        } else {
          setBriefState({ delegationId, status: 'error' })
        }
      } catch {
        if (briefRequestSeqRef.current === seq) {
          setBriefState({ delegationId, status: 'error' })
        }
      }
    })()
  }

  const active = ACTIVE_RUN_STATUSES.has(run.status)
  const slug = run.roleSlug ?? delegation?.targetRoleSlug ?? run.agentId
  const crestLabel = run.roleSlug
    ? `@${run.roleSlug}`
    : delegation?.targetRoleSlug
      ? `@${delegation.targetRoleSlug}`
      : (run.roleDisplayName ?? agentName(run.agentId))
  const isResumedReview = Boolean(
    run.resumeFromDelegationId ?? delegation?.resumeFromDelegationId ?? run.resumeFromRunId,
  )
  const isWriteRole = (run.roleCapability ?? delegation?.capability) === 'write'
  const showNoPriorChatBadge = !isResumedReview && !isWriteRole && run.contextMode === 'clean_brief'
  const delegationAllowsResume =
    !isCurrentRunPreClarification &&
    (!run.delegationId ||
      ((!delegation ||
        (delegation.status === 'completed' && delegation.specialistRunId === run.id)) &&
        (!member || (member.status === 'completed' && member.specialistRunId === run.id))))
  const showFollowUpAction = Boolean(
    !active &&
    !canStopSpecialistIndividually(run) &&
    run.resumable &&
    delegationAllowsResume &&
    !isWriteRole &&
    run.roleId !== LEAD_ROLE_ID &&
    onFollowUpSpecialistRun,
  )
  const isFollowUpSelected = showFollowUpAction && selectedResumeRunId === run.id
  const displayPhase =
    message?.state === 'streaming'
      ? ('streaming' as const)
      : message?.state === 'incomplete'
        ? ('incomplete' as const)
        : ('complete' as const)
  const content = message?.content
    ? projectAssistantDisplayText(message.content, { phase: displayPhase })
    : ''

  const clarificationHydrationPending = Boolean(
    clarificationFetchKey &&
    typeof window.pact?.getConversation === 'function' &&
    clarificationDetail?.key !== clarificationFetchKey,
  )

  useEffect(() => {
    if (
      !navigation ||
      clarificationHydrationPending ||
      lastAppliedNavRef.current === navigation ||
      message?.id !== navigation.messageId ||
      (!content && !messageMeta?.oversized)
    ) {
      return undefined
    }
    const expectsRange = !messageMeta?.oversized && navigation.endOffset > navigation.startOffset
    if (expectsRange && messageMeta?.bodyResync) {
      return undefined
    }
    const findingsEl = findingsRef.current
    if (!findingsEl) return undefined
    const frame = requestAnimationFrame(() => {
      const focused =
        expectsRange &&
        focusProjectionRange(findingsEl, navigation.startOffset, navigation.endOffset, {
          scroll: true,
        })
      if (!focused) {
        if (expectsRange) return
        findingsEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
      }
      lastAppliedNavRef.current = navigation
      onNavigationApplied?.(navigation)
    })
    return () => cancelAnimationFrame(frame)
  }, [
    navigation,
    clarificationHydrationPending,
    message?.id,
    messageMeta?.oversized,
    messageMeta?.bodyResync,
    content,
    onNavigationApplied,
  ])
  const settlementDelegation = matchDelegationSettlementForRun(run.id, delegation)
  const settlementMember = matchDelegationSettlementForRun(run.id, member)
  const presentation = resolveSpecialistOutcomePresentation(
    isCurrentRunPreClarification
      ? { run: undefined, delegation, member }
      : { run, delegation: settlementDelegation, member: settlementMember },
    t,
  )
  const headerBadgeClass =
    presentation.tone === 'info'
      ? 'bg-status-info-muted text-status-info-foreground'
      : presentation.tone === 'ready'
        ? 'bg-status-ready-muted text-status-ready-foreground'
        : presentation.tone === 'warning'
          ? 'bg-status-warning-muted text-status-warning-foreground'
          : presentation.tone === 'danger'
            ? 'bg-status-danger-muted text-status-danger-foreground'
            : 'bg-surface-muted text-secondary'
  const reasonStripClass =
    presentation.tone === 'warning'
      ? 'border-status-warning/35 bg-status-warning-muted/60 text-status-warning-foreground'
      : presentation.tone === 'danger'
        ? 'border-status-danger/35 bg-status-danger-muted/65 text-status-danger-foreground'
        : 'border-border bg-surface-muted/70 text-secondary'
  const activeBriefState = briefState?.delegationId === delegationId ? briefState : undefined
  const workTokens = run.usage
    ? (run.usage.inputTokens ?? 0) +
      (run.usage.outputTokens ?? 0) +
      (run.usage.cacheWriteTokens ?? 0)
    : 0
  const durationLabel =
    run.usage?.durationMs !== undefined && run.usage.durationMs > 0
      ? formatCompactDuration(run.usage.durationMs)
      : formatElapsedDuration(run.createdAt, run.updatedAt, t)
  const metadataParts = [
    run.agentId,
    run.model,
    run.effort,
    run.observedSpeed === 'fast' ? t('conversation.speed.fast') : undefined,
    workTokens > 0
      ? t('conversation.usage.total_tokens', { total: formatCompactTokens(workTokens) })
      : undefined,
    durationLabel,
  ].filter((part): part is string => Boolean(part))

  const handleStop = (): void => {
    if (!onStopSpecialist || disabled || stopping) return
    setStopping(true)
    void Promise.resolve(onStopSpecialist(run.id)).finally(() => setStopping(false))
  }

  const currentActivityTruncationNotice = activitiesTruncated
    ? messageMeta?.workLogSummary &&
      messageMeta.workLogSummary.toolSteps > activities.filter((a) => a.kind === 'tool').length
      ? t('conversation.work_log.latest_50_of_total', {
          total: messageMeta.workLogSummary.toolSteps,
        })
      : t('conversation.work_log.latest_50')
    : undefined

  const renderCurrentActivityList = (showEmptyWhenIdle: boolean): React.JSX.Element | null => {
    if (activities.length > 0 || activityError) {
      return (
        <AgentActivityList
          activities={[...activities]}
          summary={messageMeta?.workLogSummary}
          segmentOrdinal={segmentOrdinal}
          segmentOutcome={segmentOutcome}
          active={active}
          agentId={run.agentId}
          defaultExpanded
          preserveExpanded
          loading={activitiesLoading}
          error={activityError}
          onRetry={onRetryActivities}
          truncationNotice={currentActivityTruncationNotice}
          oversizedActivities={oversizedActivities}
          expandedBody={expandedActivityBody}
          onLoadMoreBody={onLoadMoreActivityBody}
          onOpenSkillDocument={onOpenSkillDocument}
        />
      )
    }
    if (!showEmptyWhenIdle && !activitiesLoading && !active) return null
    return (
      <p className="text-caption text-tertiary">
        {activitiesLoading
          ? t('conversation.specialist_pane.loading_steps')
          : active
            ? t('conversation.specialist_pane.no_steps')
            : t('conversation.specialist_pane.no_steps_completed')}
      </p>
    )
  }

  const renderCurrentFindingsBody = (): React.JSX.Element => {
    if (messageMeta?.oversized) {
      return (
        <LargeMessagePreview
          preview={projectAssistantDisplayText(messageMeta.oversized.preview, {
            phase: 'preview',
          })}
        />
      )
    }
    if (content.trim()) {
      return (
        <MessageMarkdown
          content={content}
          streaming={message?.state === 'streaming'}
          onOpenProjectFile={onOpenProjectFile}
          messageId={message?.id}
          onCreateComment={message?.state === 'streaming' ? undefined : onCreateComment}
          onAskInSideChat={message?.state === 'streaming' ? undefined : onAskInSideChat}
          independentCheckRoleSlug={independentCheckRoleSlug}
          onIndependentCheck={message?.state === 'streaming' ? undefined : onIndependentCheck}
        />
      )
    }
    if (reportHydrationPending) {
      if (activityError) {
        return (
          <div className="space-y-1.5" role="alert">
            <p className="text-caption text-status-warning-foreground">{activityError}</p>
            {onRetryReport ? (
              <button
                type="button"
                onClick={onRetryReport}
                className="pact-pressable inline-flex min-h-7 cursor-pointer items-center rounded-control border border-border px-2.5 text-caption font-medium text-primary hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus"
              >
                {t('common.retry')}
              </button>
            ) : null}
          </div>
        )
      }
      if (!activitiesLoading && !isHydratingRun && onRetryReport) {
        return (
          <div className="space-y-1.5">
            <p className="text-caption text-tertiary">
              {t('conversation.specialist_pane.loading_findings')}
            </p>
            <button
              type="button"
              onClick={onRetryReport}
              className="pact-pressable inline-flex min-h-7 cursor-pointer items-center rounded-control border border-border px-2.5 text-caption font-medium text-primary hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus"
            >
              {t('common.retry')}
            </button>
          </div>
        )
      }
      return (
        <p data-pact-specialist-loading-findings className="text-caption text-tertiary">
          {t('conversation.specialist_pane.loading_findings')}
        </p>
      )
    }
    return (
      <p data-pact-specialist-empty-findings className="text-caption text-tertiary">
        {active
          ? t('conversation.specialist_pane.no_findings_running')
          : presentation.isAbnormalTerminal
            ? t('conversation.specialist_pane.no_findings_ended')
            : t('conversation.specialist_pane.no_findings')}
      </p>
    )
  }

  return (
    <section
      aria-label={t('conversation.specialist_pane.aria')}
      data-pact-specialist-panel={run.id}
      className="flex h-full min-h-0 flex-col bg-surface text-primary"
    >
      <header className="flex shrink-0 items-start justify-between gap-2 border-b border-border px-4 py-3">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className={`inline-flex h-5 shrink-0 items-center gap-1.5 rounded-pill px-2 text-[11.5px] font-medium ${speakerCrestClasses(run.agentId)}`}
            >
              <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
              <span>{crestLabel}</span>
            </span>
            {run.roleDisplayName && run.roleDisplayName !== crestLabel ? (
              <span className="truncate text-caption font-medium text-primary">
                {run.roleDisplayName}
              </span>
            ) : null}
            <span
              data-pact-specialist-outcome={presentation.state}
              className={`inline-flex items-center gap-1 rounded-pill px-2 py-0.5 text-[11px] font-medium ${headerBadgeClass}`}
            >
              {presentation.state === 'running' ? (
                <span
                  aria-hidden="true"
                  className="size-1.5 shrink-0 animate-pulse rounded-full bg-current"
                />
              ) : presentation.tone === 'ready' ? (
                <Check aria-hidden="true" className="size-3 shrink-0" strokeWidth={2.2} />
              ) : presentation.tone === 'warning' ? (
                <AlertTriangle aria-hidden="true" className="size-3 shrink-0" strokeWidth={2} />
              ) : presentation.tone === 'danger' ? (
                <XCircle aria-hidden="true" className="size-3 shrink-0" strokeWidth={2} />
              ) : (
                <CircleMinus aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.85} />
              )}
              <span>{presentation.badgeLabel}</span>
            </span>
          </div>
          {isResumedReview || showNoPriorChatBadge || metadataParts.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-tertiary">
              {isResumedReview ? (
                previousReviewRunId && onSelectSpecialistRun ? (
                  <button
                    type="button"
                    data-pact-resumed-review-badge="interactive"
                    title={t('conversation.context_mode.view_previous_review')}
                    aria-label={`${t('conversation.context_mode.resumed_review')} — ${t('conversation.context_mode.view_previous_review')}`}
                    onClick={() => onSelectSpecialistRun(previousReviewRunId)}
                    className="pact-pressable inline-flex cursor-pointer items-center gap-1 rounded-pill border border-focus/35 bg-accent-soft px-2 py-0.5 font-medium text-focus transition-colors hover:border-focus/55 focus-visible:outline-2 focus-visible:outline-focus"
                  >
                    <RotateCcw aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.85} />
                    <span>{t('conversation.context_mode.resumed_review')}</span>
                    <ArrowUpRight aria-hidden="true" className="size-3 shrink-0" strokeWidth={2} />
                  </button>
                ) : (
                  <span
                    data-pact-resumed-review-badge="static"
                    className="inline-flex items-center gap-1 rounded-pill border border-focus/35 bg-accent-soft px-2 py-0.5 font-medium text-focus"
                  >
                    <RotateCcw aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.85} />
                    <span>{t('conversation.context_mode.resumed_review')}</span>
                  </span>
                )
              ) : showNoPriorChatBadge ? (
                <span className="inline-flex items-center gap-1 rounded-pill border border-border bg-surface-muted/70 px-2 py-0.5 text-secondary">
                  <Sparkles aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.75} />
                  <span>{t('conversation.context_mode.clean_on')}</span>
                </span>
              ) : null}
              {metadataParts.length > 0 ? (
                <span className="truncate font-mono text-[11px] tabular-nums text-tertiary">
                  {metadataParts.join(' · ')}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('conversation.specialist_pane.close_aria')}
          className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-control text-secondary transition-colors hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
        >
          <X aria-hidden="true" className="size-4" strokeWidth={1.75} />
        </button>
      </header>

      <ScrollArea
        axis="y"
        inset="sheet"
        className="min-h-0 flex-1 px-4 py-3.5"
        viewportClassName="space-y-4"
      >
        {delegation?.goal ? (
          <div className="space-y-1.5">
            {hasBrief ? (
              <h3 className="text-[11px] font-medium tracking-wide text-tertiary uppercase">
                {t('conversation.specialist_pane.brief_heading')}
              </h3>
            ) : null}
            <div className="overflow-hidden rounded-control border border-border/75 bg-surface-raised">
              <div className="px-3 py-2 text-caption leading-relaxed text-secondary">
                {delegation.goal}
              </div>
              {hasBrief ? (
                <>
                  <button
                    type="button"
                    data-pact-specialist-brief-toggle
                    aria-expanded={briefExpanded}
                    onClick={toggleBrief}
                    className="flex w-full cursor-pointer items-center justify-between border-t border-border/70 px-3 py-1.5 text-[11.5px] font-medium text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
                  >
                    <span>
                      {briefExpanded
                        ? t('conversation.specialist_pane.collapse_brief')
                        : t('conversation.specialist_pane.expand_brief')}
                    </span>
                    {briefExpanded ? (
                      <ChevronDown aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                    ) : (
                      <ChevronRight aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                    )}
                  </button>
                  {briefExpanded ? (
                    <ScrollArea
                      axis="y"
                      inset="compact"
                      data-pact-specialist-brief-body
                      className="max-h-56 border-t border-border/70 bg-code-surface px-3 py-2"
                      viewportClassName="font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words text-secondary"
                    >
                      {activeBriefState?.status === 'loading'
                        ? t('conversation.specialist_pane.brief_loading')
                        : activeBriefState?.status === 'ready' && activeBriefState.brief
                          ? activeBriefState.brief
                          : t('conversation.specialist_pane.brief_unavailable')}
                    </ScrollArea>
                  ) : null}
                </>
              ) : null}
            </div>
          </div>
        ) : null}

        {presentation.isAbnormalTerminal && presentation.reasonText ? (
          <div
            data-pact-specialist-reason-strip={presentation.state}
            className={`flex items-start gap-2 rounded-control border px-3 py-2 text-caption ${reasonStripClass}`}
          >
            {presentation.tone === 'warning' ? (
              <AlertTriangle
                aria-hidden="true"
                className="mt-0.5 size-3.5 shrink-0"
                strokeWidth={2}
              />
            ) : presentation.tone === 'danger' ? (
              <XCircle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" strokeWidth={2} />
            ) : (
              <CircleMinus
                aria-hidden="true"
                className="mt-0.5 size-3.5 shrink-0"
                strokeWidth={1.85}
              />
            )}
            <div className="min-w-0 flex-1 space-y-0.5">
              {presentation.stripTitle ? (
                <div className="font-medium">{presentation.stripTitle}</div>
              ) : null}
              <p className="break-words leading-snug text-primary">{presentation.reasonText}</p>
              {presentation.diagnosticDetail ? (
                <p className="break-words pt-0.5 font-mono text-[11px] leading-snug text-tertiary">
                  {t('conversation.specialist_pane.diagnostic_detail')}:{' '}
                  {presentation.diagnosticDetail}
                </p>
              ) : null}
            </div>
          </div>
        ) : null}

        {hasVisibleChanges(run) && run.workspaceChanges && renderWorkspaceChanges ? (
          <div data-pact-specialist-changes={run.id}>
            {renderWorkspaceChanges(run.workspaceChanges)}
          </div>
        ) : null}

        {(delegation?.capability === 'read_only' ||
          delegation?.turnWriteAccess === 'read_only' ||
          run.turnWriteAccess === 'read_only') &&
        (delegation?.repoModifiedPaths?.length || (delegation?.repoModifiedCount ?? 0) > 0) ? (
          <ReadOnlyRepoChangedStrip
            paths={delegation?.repoModifiedPaths ?? []}
            totalCount={delegation?.repoModifiedCount}
          />
        ) : null}

        {effectiveClarification ? (
          <div
            data-pact-specialist-clarification-thread={effectiveClarification.status}
            className="border-t border-border/75 divide-y divide-border/70"
          >
            {effectiveClarification.status === 'answered' ? (
              (() => {
                const replyBlock = (
                  <div
                    data-pact-specialist-clarification-reply={
                      effectiveClarification.resolvedBy ?? 'lead'
                    }
                    className="py-3"
                  >
                    <div className="space-y-1.5 rounded-control bg-accent-soft/25 px-3 py-2.5">
                      <div className="flex items-center gap-1.5 text-caption">
                        <span
                          className={`inline-flex items-center gap-1.5 font-semibold ${
                            effectiveClarification.resolvedBy === 'user'
                              ? 'text-primary'
                              : 'text-focus'
                          }`}
                        >
                          <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
                          <span>
                            {effectiveClarification.resolvedBy === 'user'
                              ? t('conversation.specialist_pane.clarification_user_speaker')
                              : t('conversation.specialist_pane.clarification_lead_speaker')}
                          </span>
                        </span>
                        {effectiveClarification.resolvedBy !== 'user' ? (
                          <span className="text-tertiary">
                            · {t('conversation.specialist_pane.clarification_lead_silent_tag')}
                          </span>
                        ) : null}
                      </div>
                      {effectiveClarification.answer ? (
                        <p
                          data-pact-specialist-clarification-answer
                          className="whitespace-pre-wrap break-words text-body leading-[1.66] text-primary"
                        >
                          {effectiveClarification.answer}
                        </p>
                      ) : null}
                    </div>
                  </div>
                )
                if (isCurrentRunPreClarification) {
                  return (
                    <>
                      <div className="space-y-2.5 py-3.5">
                        <div className="flex items-center justify-between gap-2">
                          <span
                            className={`inline-flex items-center gap-1.5 text-caption font-semibold ${speakerForegroundClass(run.agentId)}`}
                          >
                            <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
                            <span>{crestLabel}</span>
                          </span>
                          {durationLabel ? (
                            <span className="font-mono text-[11px] tabular-nums text-tertiary">
                              {durationLabel}
                            </span>
                          ) : null}
                        </div>
                        {renderCurrentActivityList(false)}
                        <div ref={findingsRef} className="space-y-2">
                          {messageMeta?.oversized ? (
                            <LargeMessagePreview
                              preview={projectAssistantDisplayText(messageMeta.oversized.preview, {
                                phase: 'preview',
                              })}
                            />
                          ) : content.trim() ? (
                            <MessageMarkdown
                              content={content}
                              streaming={message?.state === 'streaming'}
                              onOpenProjectFile={onOpenProjectFile}
                              messageId={message?.id}
                            />
                          ) : null}
                          <p
                            data-pact-specialist-clarification-question
                            className={`whitespace-pre-wrap break-words text-body leading-[1.66] text-primary ${
                              messageMeta?.oversized || content.trim()
                                ? 'border-l-2 border-border-strong pl-2.5'
                                : ''
                            }`}
                          >
                            {effectiveClarification.question}
                          </p>
                        </div>
                      </div>
                      {replyBlock}
                      <div
                        data-pact-specialist-clarification-requeued
                        className="space-y-1.5 py-3.5"
                      >
                        <span
                          className={`inline-flex items-center gap-1.5 text-caption font-semibold ${speakerForegroundClass(run.agentId)}`}
                        >
                          <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
                          <span>{crestLabel}</span>
                        </span>
                        <p className="text-caption text-tertiary">
                          {delegationStatus === 'awaiting_approval'
                            ? t('conversation.fanout.status.needs_approval')
                            : t('conversation.fanout.default_queued_summary')}
                        </p>
                      </div>
                    </>
                  )
                }
                return (
                  <>
                    {priorAttempts.length > 0 ? (
                      priorAttempts.map((attempt, attemptIndex) => {
                        const isLastPrior = attemptIndex === priorAttempts.length - 1
                        const priorAgentId = attempt.run?.agentId ?? run.agentId
                        const priorDuration =
                          attempt.run?.usage?.durationMs !== undefined &&
                          attempt.run.usage.durationMs > 0
                            ? formatCompactDuration(attempt.run.usage.durationMs)
                            : attempt.run
                              ? formatElapsedDuration(
                                  attempt.run.createdAt,
                                  attempt.run.updatedAt,
                                  t,
                                )
                              : undefined
                        const priorText = attempt.messageContent
                          ? projectAssistantDisplayText(attempt.messageContent, {
                              phase: 'complete',
                              audience: 'delegated',
                            })
                          : ''
                        const hasPriorProse = Boolean(attempt.oversizedPreview || priorText.trim())
                        return (
                          <div
                            key={attempt.runId}
                            data-pact-specialist-prior-attempt={attempt.runId}
                            className="space-y-2.5 py-3.5"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span
                                className={`inline-flex items-center gap-1.5 text-caption font-semibold ${speakerForegroundClass(priorAgentId)}`}
                              >
                                <span
                                  aria-hidden="true"
                                  className="size-1.5 rounded-full bg-current"
                                />
                                <span>{crestLabel}</span>
                              </span>
                              {priorDuration ? (
                                <span className="font-mono text-[11px] tabular-nums text-tertiary">
                                  {priorDuration}
                                </span>
                              ) : null}
                            </div>
                            {attempt.activities.length > 0 || attempt.workLogSummary ? (
                              <AgentActivityList
                                activities={[...attempt.activities]}
                                summary={attempt.workLogSummary}
                                segmentOrdinal={0}
                                segmentOutcome="completed"
                                active={false}
                                agentId={priorAgentId}
                                defaultExpanded={false}
                                truncationNotice={
                                  attempt.truncated
                                    ? attempt.workLogSummary &&
                                      attempt.workLogSummary.toolSteps >
                                        attempt.activities.filter((a) => a.kind === 'tool').length
                                      ? t('conversation.work_log.latest_50_of_total', {
                                          total: attempt.workLogSummary.toolSteps,
                                        })
                                      : t('conversation.work_log.latest_50')
                                    : undefined
                                }
                                oversizedActivities={attempt.oversizedActivities}
                                expandedBody={expandedActivityBody}
                                onLoadMoreBody={onLoadMoreActivityBody}
                                onOpenSkillDocument={onOpenSkillDocument}
                              />
                            ) : null}
                            {attempt.oversizedPreview ? (
                              <LargeMessagePreview
                                preview={projectAssistantDisplayText(attempt.oversizedPreview, {
                                  phase: 'preview',
                                  audience: 'delegated',
                                })}
                              />
                            ) : priorText.trim() ? (
                              <MessageMarkdown
                                content={priorText}
                                onOpenProjectFile={onOpenProjectFile}
                              />
                            ) : null}
                            {isLastPrior ? (
                              <p
                                data-pact-specialist-clarification-question
                                className={`whitespace-pre-wrap break-words text-body leading-[1.66] text-primary ${
                                  hasPriorProse ? 'border-l-2 border-border-strong pl-2.5' : ''
                                }`}
                              >
                                {effectiveClarification.question}
                              </p>
                            ) : null}
                          </div>
                        )
                      })
                    ) : (
                      <div className="space-y-2 py-3.5">
                        <span
                          className={`inline-flex items-center gap-1.5 text-caption font-semibold ${speakerForegroundClass(run.agentId)}`}
                        >
                          <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
                          <span>{crestLabel}</span>
                        </span>
                        <p
                          data-pact-specialist-clarification-question
                          className="whitespace-pre-wrap break-words text-body leading-[1.66] text-primary"
                        >
                          {effectiveClarification.question}
                        </p>
                      </div>
                    )}
                    {replyBlock}
                    <div className="space-y-2.5 py-3.5">
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={`inline-flex items-center gap-1.5 text-caption font-semibold ${speakerForegroundClass(run.agentId)}`}
                        >
                          <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
                          <span>{crestLabel}</span>
                        </span>
                        {durationLabel ? (
                          <span className="font-mono text-[11px] tabular-nums text-tertiary">
                            {durationLabel}
                          </span>
                        ) : null}
                      </div>
                      {renderCurrentActivityList(false)}
                      <div ref={findingsRef} className="space-y-1.5">
                        {renderCurrentFindingsBody()}
                      </div>
                    </div>
                  </>
                )
              })()
            ) : (
              <>
                <div className="space-y-2.5 py-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={`inline-flex items-center gap-1.5 text-caption font-semibold ${speakerForegroundClass(run.agentId)}`}
                    >
                      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
                      <span>{crestLabel}</span>
                    </span>
                    {durationLabel ? (
                      <span className="font-mono text-[11px] tabular-nums text-tertiary">
                        {durationLabel}
                      </span>
                    ) : null}
                  </div>
                  {renderCurrentActivityList(false)}
                  <div ref={findingsRef} className="space-y-2">
                    {messageMeta?.oversized ? (
                      <LargeMessagePreview
                        preview={projectAssistantDisplayText(messageMeta.oversized.preview, {
                          phase: 'preview',
                        })}
                      />
                    ) : content.trim() ? (
                      <MessageMarkdown
                        content={content}
                        streaming={message?.state === 'streaming'}
                        onOpenProjectFile={onOpenProjectFile}
                        messageId={message?.id}
                      />
                    ) : null}
                    <p
                      data-pact-specialist-clarification-question
                      className={`whitespace-pre-wrap break-words text-body leading-[1.66] text-primary ${
                        messageMeta?.oversized || content.trim()
                          ? 'border-l-2 border-border-strong pl-2.5'
                          : ''
                      }`}
                    >
                      {effectiveClarification.question}
                    </p>
                    {effectiveClarification.options?.length ? (
                      <ul className="space-y-1 pl-3 text-caption text-secondary">
                        {(() => {
                          const seenLabels = new Map<string, number>()
                          return effectiveClarification.options.map((opt) => {
                            const occurrence = (seenLabels.get(opt.label) ?? 0) + 1
                            seenLabels.set(opt.label, occurrence)
                            return (
                              <li
                                key={`${opt.label}#${occurrence}`}
                                className="flex flex-wrap items-center gap-1.5"
                              >
                                <span>· {opt.label}</span>
                                {opt.recommended ? (
                                  <span className="rounded-pill bg-accent-soft px-1.5 py-0.5 text-[11px] font-medium text-focus">
                                    {t('conversation.specialist_pane.clarification_recommended')}
                                  </span>
                                ) : null}
                              </li>
                            )
                          })
                        })()}
                      </ul>
                    ) : null}
                  </div>
                </div>

                <div
                  data-pact-specialist-clarification-pending={effectiveClarification.status}
                  className="py-3"
                >
                  <div className="space-y-1.5 rounded-control bg-accent-soft/25 px-3 py-2.5">
                    <div className="flex items-center gap-1.5 text-caption font-semibold text-focus">
                      <span
                        aria-hidden="true"
                        className="size-1.5 animate-pulse rounded-full bg-current"
                      />
                      <span>
                        {effectiveClarification.status === 'pending_user'
                          ? t('conversation.specialist_pane.clarification_user_speaker')
                          : t('conversation.specialist_pane.clarification_lead_speaker')}
                      </span>
                    </div>
                    <p className="text-caption text-secondary">
                      {effectiveClarification.status === 'pending_user'
                        ? t('conversation.specialist_pane.clarification_pending_user')
                        : t('conversation.fanout.silent_qa_pending')}
                    </p>
                  </div>
                </div>
              </>
            )}
          </div>
        ) : (
          <>
            <div className="space-y-1.5">
              <h3 className="text-[11px] font-medium tracking-wide text-tertiary uppercase">
                {t('conversation.specialist_pane.steps_heading')}
              </h3>
              {renderCurrentActivityList(true)}
            </div>

            <div ref={findingsRef} className="space-y-1.5">
              <h3 className="text-[11px] font-medium tracking-wide text-tertiary uppercase">
                {t('conversation.specialist_pane.findings_heading')}
              </h3>
              {renderCurrentFindingsBody()}
            </div>
          </>
        )}
      </ScrollArea>

      {!isHydratingRun && canStopSpecialistIndividually(run) && onStopSpecialist ? (
        <footer className="shrink-0 border-t border-border px-4 py-2.5">
          <button
            type="button"
            data-pact-specialist-stop={run.id}
            disabled={disabled || stopping}
            onClick={handleStop}
            className="pact-pressable inline-flex h-8 w-full cursor-pointer items-center justify-center gap-1.5 rounded-control border border-danger/35 bg-status-danger-muted/70 px-3 text-caption font-medium text-status-danger-foreground transition-colors hover:bg-status-danger-muted focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
          >
            <Square aria-hidden="true" className="size-3 fill-current" />
            <span>{t('conversation.specialist_pane.stop_only', { slug })}</span>
          </button>
        </footer>
      ) : showFollowUpAction && onFollowUpSpecialistRun ? (
        <footer className="shrink-0 border-t border-border px-4 py-2.5">
          <button
            type="button"
            data-pact-specialist-follow-up={run.id}
            data-pact-specialist-follow-up-selected={isFollowUpSelected ? 'true' : 'false'}
            disabled={disabled || followUpDisabled}
            onClick={() => onFollowUpSpecialistRun(run)}
            className={`pact-pressable inline-flex h-8 w-full cursor-pointer items-center justify-center gap-1.5 rounded-control border px-3 text-caption font-medium transition-colors focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45 ${
              isFollowUpSelected
                ? 'border-focus/45 bg-accent-soft text-focus'
                : 'border-border-strong bg-surface-raised text-primary hover:border-focus/45 hover:bg-accent-soft/70 hover:text-focus'
            }`}
          >
            <RotateCcw aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.85} />
            <span>
              {isFollowUpSelected
                ? t('conversation.specialist_pane.follow_up_selected', { slug })
                : t('conversation.specialist_pane.follow_up', { slug })}
            </span>
          </button>
        </footer>
      ) : null}
    </section>
  )
}
