import { useEffect, useMemo, useRef, useState } from 'react'

import type {
  AgentRun,
  AnchoredComment,
  CollaborationSession,
  CollaborationTask,
  ConversationMentionHit,
  RuntimeAgentId,
  SideChatSyncMainReceipt,
  ComposerSkillSelection,
  TerminalSummary,
  UserInformationDeclaration,
} from '@pact/contracts'

import {
  agentDisplayName,
  collaborationActor,
  isCollaborationOpenMode,
  MAX_CONVERSATION_ATTACHMENTS_PER_MESSAGE,
  MAX_TERMINAL_ATTACHMENT_TAIL_BYTES,
  MAX_TERMINAL_ATTACHMENTS_PER_MESSAGE,
  otherAgent,
  parseComposerCommandPrefix,
  resolveActiveRoles,
  resolveAdvisorRole,
  resolveLegacyCompatibleTaskStageRoles,
  resolveRoleById,
  resolveRoleBySlug,
  validateSideChatMainSyncContent,
} from '@pact/contracts'

import type { useI18n } from '../../i18n/LocaleProvider'
import type { ComposerEditorHandle } from './ComposerEditor'
import type { ComposerConversationAttachmentDraft } from './conversation-draft-helpers'
import type { ConversationViewProjection } from './conversation-window'
import type { DraftImage } from './image-client'
import type { MessageTextSelection } from './MessageSelectionSurface'
import type {
  ComposerTerminalAttachmentDraft,
  ConversationComposerMention,
  ConversationFlow,
  ConversationHistoryControls,
  DecisionReplyContext,
} from './useConversation'
import type { ComposerEdit, ComposerSkillOption, useSkillComposer } from './useSkillComposer'

import {
  composerDifference,
  composerHasContent,
  extractBtwSideChatDraft,
  extractMainSyncDraft,
  replaceComposerDocument,
  resolveComposerRoute,
  type ComposerDocument,
} from './composer-document'
import {
  buildResumableThreadSummaryForRun,
  deriveResumableThreadsForRole,
  rewriteDraftForFollowUpRole,
  type ComposerQuoteChip,
  type ComposerReadOnlyThreadControl,
  type ResumableReadOnlyThread,
} from './ComposerCleanBriefStrip'
import {
  localizeBuiltinAdvisorName,
  mentionQueryAt,
  resolveSessionRoleLabel,
  type MentionOption,
  type MentionQuery,
} from './conversation-view-helpers'
import { resolveTerminalCommandLabel, resolveTerminalDisplayTitle } from './TerminalAttachments'
import { useComposerWorkspaceActions } from './useWorkspaceFileMentionSearch'

export interface UseConversationComposerControllerOptions {
  hostKey?: string | undefined
  session: CollaborationSession
  snapshot?: ConversationViewProjection | undefined
  history: ConversationHistoryControls
  isSideChat: boolean
  activePair: readonly [RuntimeAgentId, RuntimeAgentId]
  defaultRecipient: RuntimeAgentId
  disabledAgentSet?: ReadonlySet<RuntimeAgentId> | undefined
  mainTargetAgentId?: RuntimeAgentId | undefined
  unfinishedTask?: CollaborationTask | undefined
  composer: string
  composerSkills: ComposerSkillSelection[]
  composerMention?: ConversationComposerMention | undefined
  composerRoute?: ComposerDocument['route']
  composerReturnedInputOperationId?: string | undefined
  composerUserInformation?: UserInformationDeclaration | undefined
  composerRevision: number
  composerImages: readonly DraftImage[]
  composerTerminals: readonly ComposerTerminalAttachmentDraft[]
  composerConversations?: readonly ComposerConversationAttachmentDraft[] | undefined
  draftComments: readonly AnchoredComment[]
  composerDisabled: boolean
  disabled: boolean
  resendFreshBlocked?: boolean | undefined
  commonComposerBlocked: boolean
  mainSyncComposerBlocked: boolean
  sending: boolean
  responseInProgress: boolean
  backgroundWorking?: boolean | undefined
  queueEnabled: boolean
  inputTakeover: boolean
  decisionKey?: string | undefined
  decisionReply?: DecisionReplyContext | undefined
  decisionAnswersReady: boolean
  questionDisabled: boolean
  hasStagedReviewSelection: boolean
  submitStagedReviewFix: (document: ComposerDocument) => Promise<unknown>
  composerRef: React.RefObject<ComposerEditorHandle | null>
  skillComposer: ReturnType<typeof useSkillComposer>
  mentionQuery: MentionQuery | undefined
  setMentionQuery: React.Dispatch<React.SetStateAction<MentionQuery | undefined>>
  setActiveMentionIndex: React.Dispatch<React.SetStateAction<number>>
  setAnsweredDecisionKey: React.Dispatch<React.SetStateAction<string | undefined>>
  setCommentEditorUndefined: () => void
  resetScrollForSubmit: () => void
  refreshTaskPlan: () => void
  onComposerChange: (value: string) => void
  onComposerDocumentChange?: ((value: ComposerDocument) => boolean | void) | undefined
  onComposerSkillsChange: (value: ComposerSkillSelection[]) => void
  onComposerMentionChange: (value: ConversationComposerMention | undefined) => void
  onAddComposerTerminalAttachment?: ConversationFlow['addComposerTerminalAttachment'] | undefined
  onUpdateComposerTerminalAttachment?:
    | ConversationFlow['updateComposerTerminalAttachment']
    | undefined
  onAddComposerConversationAttachment?:
    | ConversationFlow['addComposerConversationAttachment']
    | undefined
  onRemoveComposerConversationAttachment?:
    | ConversationFlow['removeComposerConversationAttachment']
    | undefined
  onResetMentionMode?: (() => void) | undefined
  onClearSubmittedDraft?: ((expectedRevision: number) => void) | undefined
  onOpenBtwSideChat?: ((draft: ComposerDocument) => Promise<boolean>) | undefined
  onSyncToMain?: ConversationFlow['syncToMain'] | undefined
  onSend: ConversationFlow['send']
  onNotice: (message: string) => void
  t: ReturnType<typeof useI18n>['t']
}

function roleKeyMatchesOrExtends(selectedKey: string, currentKey: string): boolean {
  if (selectedKey === currentKey) return true
  const currentSet = new Set(currentKey.split(','))
  return selectedKey.split(',').every((id) => currentSet.has(id))
}

export function useScopedCleanBriefState(
  sessionId: string,
  targetRoleId: string | undefined,
): {
  readonly enabled: boolean
  readonly toggle: () => void
  readonly enableFor: (roleKey: string) => void
  readonly reset: () => void
} {
  const [selection, setSelection] = useState<
    { readonly sessionId: string; readonly roleId: string } | undefined
  >(undefined)
  const enabled = Boolean(
    targetRoleId &&
    selection?.sessionId === sessionId &&
    roleKeyMatchesOrExtends(selection.roleId, targetRoleId),
  )
  const toggle = (): void => {
    if (!targetRoleId) return
    setSelection((current) =>
      current?.sessionId === sessionId && roleKeyMatchesOrExtends(current.roleId, targetRoleId)
        ? undefined
        : { sessionId, roleId: targetRoleId },
    )
  }
  const enableFor = (roleKey: string): void => {
    setSelection({ sessionId, roleId: roleKey })
  }
  const reset = (): void => {
    setSelection(undefined)
  }
  return { enabled, toggle, enableFor, reset }
}

const EMPTY_CONVERSATION_ATTACHMENTS: readonly ComposerConversationAttachmentDraft[] = []

export function useConversationComposerController({
  hostKey = 'local',
  session,
  snapshot,
  history,
  isSideChat,
  activePair,
  defaultRecipient,
  disabledAgentSet,
  mainTargetAgentId,
  unfinishedTask,
  composer,
  composerSkills,
  composerMention,
  composerRoute,
  composerReturnedInputOperationId,
  composerUserInformation,
  composerRevision,
  composerImages,
  composerTerminals,
  composerConversations = EMPTY_CONVERSATION_ATTACHMENTS,
  draftComments,
  composerDisabled,
  disabled,
  resendFreshBlocked,
  commonComposerBlocked,
  mainSyncComposerBlocked,
  sending,
  responseInProgress,
  backgroundWorking = false,
  queueEnabled,
  inputTakeover,
  decisionKey,
  decisionReply,
  decisionAnswersReady,
  questionDisabled,
  hasStagedReviewSelection,
  submitStagedReviewFix,
  composerRef,
  skillComposer,
  mentionQuery,
  setMentionQuery,
  setActiveMentionIndex,
  setAnsweredDecisionKey,
  setCommentEditorUndefined,
  resetScrollForSubmit,
  refreshTaskPlan,
  onComposerChange,
  onComposerDocumentChange,
  onComposerSkillsChange,
  onComposerMentionChange,
  onAddComposerTerminalAttachment,
  onUpdateComposerTerminalAttachment,
  onAddComposerConversationAttachment,
  onRemoveComposerConversationAttachment,
  onResetMentionMode,
  onClearSubmittedDraft,
  onOpenBtwSideChat,
  onSyncToMain,
  onSend,
  onNotice,
  t,
}: UseConversationComposerControllerOptions) {
  const dismissedMention = useRef<{ sessionId: string; query: MentionQuery } | undefined>(undefined)
  useEffect(() => {
    if (dismissedMention.current && dismissedMention.current.sessionId !== session.id) {
      dismissedMention.current = undefined
    }
  }, [session.id])
  const [btwSubmitting, setBtwSubmitting] = useState(false)
  const [lastMainSync, setLastMainSync] = useState<
    { sideChatId: string; receipt: SideChatSyncMainReceipt } | undefined
  >()
  const [replacement, setReplacement] = useState<{
    sessionId: string
    taskId: string
    command: 'plan' | 'build' | 'review'
    draftToken: object
  }>()
  const [replacementBusy, setReplacementBusy] = useState(false)
  const [replacementFailed, setReplacementFailed] = useState(false)
  // One frozen replacement reference per confirmation; uncertain acknowledgments retry the same proof.
  const replacementAttempt = useRef<{ taskId: string; revision: number } | undefined>(undefined)
  const replacementRestoreFocus = useRef(false)

  const replacementDraftToken = useMemo(
    () => ({}),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- Deliberate identity token over the draft inputs.
    [
      composer,
      composerSkills,
      composerMention,
      composerRoute,
      composerReturnedInputOperationId,
      composerImages,
      composerTerminals,
      composerConversations,
      snapshot?.commentsRevision,
    ],
  )
  const replacementTask =
    replacement && replacement.sessionId === session.id && unfinishedTask?.id === replacement.taskId
      ? unfinishedTask
      : undefined

  useEffect(() => {
    if (
      replacement &&
      (replacement.sessionId !== session.id ||
        replacement.taskId !== unfinishedTask?.id ||
        replacement.draftToken !== replacementDraftToken)
    ) {
      replacementAttempt.current = undefined
      setReplacement(undefined)
    }
  }, [replacement, session.id, unfinishedTask?.id, replacementDraftToken])

  useEffect(() => {
    if (replacement || !replacementRestoreFocus.current) return
    replacementRestoreFocus.current = false
    composerRef.current?.focus()
  }, [composerRef, replacement])

  const returnedInput = history.window?.view.rebuildInputRecovery
  const queue = snapshot?.queue
  const queuedInput = queue?.input
  const queueActions = history.queueActions

  const editorValue = useMemo<ComposerDocument>(
    () => ({
      text: composer,
      skills: composerSkills,
      mention: composerMention,
      route: composerRoute,
      returnedInputOperationId: composerReturnedInputOperationId,
    }),
    [composer, composerSkills, composerMention, composerRoute, composerReturnedInputOperationId],
  )

  const composerPrefix = parseComposerCommandPrefix(composer, composerSkills)
  const hasPriorMessages = Boolean((snapshot?.messages.length ?? 0) > 0 || history.window?.hasOlder)
  const readOnlyTargetRoles = useMemo(() => {
    if (
      isSideChat ||
      unfinishedTask ||
      composerPrefix.pact ||
      composerPrefix.btw ||
      composerPrefix.error
    ) {
      return []
    }
    const slugs =
      composerPrefix.roleSlugs && composerPrefix.roleSlugs.length >= 2
        ? composerPrefix.roleSlugs
        : composerPrefix.roleSlug
          ? [composerPrefix.roleSlug]
          : []
    if (slugs.length === 0) return []
    const activeRoles = resolveActiveRoles(session.settings.roles)
    const resolved = slugs
      .map((slug) => resolveRoleBySlug(activeRoles, slug))
      .filter((role): role is NonNullable<typeof role> => Boolean(role))
    if (resolved.length !== slugs.length) return []
    if (resolved.some((role) => role.capability !== 'read_only')) return []
    return resolved
  }, [
    isSideChat,
    unfinishedTask,
    composerPrefix.pact,
    composerPrefix.btw,
    composerPrefix.error,
    composerPrefix.roleSlug,
    composerPrefix.roleSlugs,
    session.settings.roles,
  ])
  const parallelReadOnlyRoleSlugs =
    readOnlyTargetRoles.length >= 2 ? readOnlyTargetRoles.map((role) => role.slug) : undefined
  const singleReadOnlyTargetRole =
    readOnlyTargetRoles.length === 1 ? readOnlyTargetRoles[0] : undefined
  const cleanBriefTargetRole = hasPriorMessages ? readOnlyTargetRoles[0] : undefined
  const cleanBriefRoleKey =
    hasPriorMessages && readOnlyTargetRoles.length > 0
      ? readOnlyTargetRoles
          .map((role) => role.id)
          .toSorted()
          .join(',')
      : undefined

  const {
    enabled: cleanBriefEnabled,
    toggle: toggleCleanBrief,
    enableFor: enableCleanBriefFor,
    reset: resetCleanBrief,
  } = useScopedCleanBriefState(session.id, cleanBriefRoleKey)

  const [scopedQuoteChip, setScopedQuoteChip] = useState<
    (ComposerQuoteChip & { readonly sessionId: string }) | undefined
  >(undefined)
  const [scopedResumeTarget, setScopedResumeTarget] = useState<
    | {
        readonly sessionId: string
        readonly roleId: string
        readonly agentId: RuntimeAgentId
        readonly runId: string
        readonly summary?: ResumableReadOnlyThread | undefined
      }
    | undefined
  >(undefined)
  const resumeStateEpochRef = useRef(0)
  const bumpResumeStateEpoch = (): void => {
    resumeStateEpochRef.current += 1
  }
  const [authoritativeResumeState, setAuthoritativeResumeState] = useState<
    | {
        readonly key: string
        readonly incarnation: string
        readonly observationSequence: number
        readonly threads: readonly ResumableReadOnlyThread[]
        readonly selectedRun?: ResumableReadOnlyThread | undefined
      }
    | undefined
  >(undefined)
  const acceptedAuthoritativeSeqRef = useRef<
    { readonly key: string; readonly incarnation: string; readonly sequence: number } | undefined
  >(undefined)
  const resumableReadOwnerRef = useRef<{
    active: boolean
    pending: boolean
    desired?:
      | {
          readonly sessionId: string
          readonly incarnation: string
          readonly roleId: string
          readonly agentId: RuntimeAgentId
          readonly runId?: string | undefined
          readonly lookupKey: string
          readonly refreshKey: string
        }
      | undefined
  }>({ active: true, pending: false })
  useEffect(() => {
    const owner = resumableReadOwnerRef.current
    owner.active = true
    return () => {
      owner.active = false
      owner.desired = undefined
    }
  }, [])
  const quoteChip: ComposerQuoteChip | undefined =
    scopedQuoteChip?.sessionId === session.id
      ? { messageId: scopedQuoteChip.messageId, quote: scopedQuoteChip.quote }
      : undefined
  const hasQuoteChip = Boolean(quoteChip)
  const clearQuoteChip = (): void => {
    bumpResumeStateEpoch()
    setScopedQuoteChip(undefined)
    resetCleanBrief()
  }
  useEffect(() => {
    if (
      scopedResumeTarget &&
      (scopedResumeTarget.sessionId !== session.id ||
        scopedResumeTarget.roleId !== singleReadOnlyTargetRole?.id ||
        scopedResumeTarget.agentId !== singleReadOnlyTargetRole?.agentId ||
        hasQuoteChip)
    ) {
      bumpResumeStateEpoch()
      setScopedResumeTarget(undefined)
    }
  }, [
    scopedResumeTarget,
    session.id,
    singleReadOnlyTargetRole?.id,
    singleReadOnlyTargetRole?.agentId,
    hasQuoteChip,
  ])
  const activeScopedResumeRunId =
    singleReadOnlyTargetRole &&
    !hasQuoteChip &&
    scopedResumeTarget?.sessionId === session.id &&
    scopedResumeTarget.roleId === singleReadOnlyTargetRole.id &&
    scopedResumeTarget.agentId === singleReadOnlyTargetRole.agentId
      ? scopedResumeTarget.runId
      : undefined
  const activeIncarnation =
    snapshot?.sessionId === session.id ? snapshot.observation.incarnation : ''
  const authoritativeLookupKey =
    !isSideChat && singleReadOnlyTargetRole && !hasQuoteChip
      ? `${session.id}:${activeIncarnation}:${singleReadOnlyTargetRole.id}:${singleReadOnlyTargetRole.agentId}:${activeScopedResumeRunId ?? ''}`
      : undefined
  const resumableEligibilitySignature = useMemo(() => {
    if (isSideChat || !singleReadOnlyTargetRole || hasQuoteChip) return ''
    const roleId = singleReadOnlyTargetRole.id
    const agentId = singleReadOnlyTargetRole.agentId
    const runParts: string[] = []
    for (const run of snapshot?.runs ?? []) {
      if (run.roleId === roleId || run.agentId === agentId) {
        runParts.push(
          `${run.id}:${run.status}:${run.resumable ? '1' : '0'}:${run.controlDisposition ?? ''}:${run.delegationId ?? ''}:${run.failureKind ?? ''}:${run.nativeEffectsState ?? ''}:${run.nativeSessionId ?? ''}:${run.resumeFromRunId ?? ''}`,
        )
      }
    }
    const delegationParts: string[] = []
    for (const del of snapshot?.delegations ?? []) {
      if (del.targetRoleId === roleId || del.targetAgentId === agentId) {
        delegationParts.push(`${del.id}:${del.status}:${del.specialistRunId ?? ''}`)
      }
    }
    const queuePart = snapshot?.queue
      ? `${snapshot.queue.revision}:${snapshot.queue.input?.id ?? ''}:${snapshot.queue.input?.revision ?? ''}:${snapshot.queue.input?.state ?? ''}`
      : ''
    return `${session.settingsRevision}|${runParts.join(',')}|${delegationParts.join(',')}|${queuePart}`
  }, [
    isSideChat,
    singleReadOnlyTargetRole,
    hasQuoteChip,
    session.settingsRevision,
    snapshot?.runs,
    snapshot?.delegations,
    snapshot?.queue,
  ])
  const resumableRefreshKey = authoritativeLookupKey
    ? `${authoritativeLookupKey}|${resumableEligibilitySignature}`
    : undefined
  useEffect(() => {
    const owner = resumableReadOwnerRef.current
    const pactApi = typeof window !== 'undefined' ? window.pact : undefined
    if (
      !authoritativeLookupKey ||
      !resumableRefreshKey ||
      !singleReadOnlyTargetRole ||
      !pactApi ||
      typeof pactApi.getConversation !== 'function'
    ) {
      owner.desired = undefined
      return
    }
    owner.desired = {
      sessionId: session.id,
      incarnation: activeIncarnation,
      roleId: singleReadOnlyTargetRole.id,
      agentId: singleReadOnlyTargetRole.agentId,
      runId: activeScopedResumeRunId,
      lookupKey: authoritativeLookupKey,
      refreshKey: resumableRefreshKey,
    }
    const invalidateStaleForKey = (lookupKey: string): void => {
      if (acceptedAuthoritativeSeqRef.current?.key === lookupKey) {
        acceptedAuthoritativeSeqRef.current = undefined
      }
      setAuthoritativeResumeState((current) => (current?.key === lookupKey ? undefined : current))
    }
    const runRead = async (): Promise<void> => {
      if (!owner.active || owner.pending || !owner.desired) return
      owner.pending = true
      const requested = owner.desired
      try {
        const result = await pactApi.getConversation({
          scope: 'resumable-readonly-threads',
          sessionId: requested.sessionId,
          roleId: requested.roleId,
          agentId: requested.agentId,
          ...(requested.runId ? { runId: requested.runId } : {}),
        })
        if (!owner.active || owner.desired !== requested) return
        if (
          !result ||
          !result.ok ||
          result.value.scope !== 'resumable-readonly-threads' ||
          result.value.sessionId !== requested.sessionId ||
          (requested.incarnation && result.value.observation.incarnation !== requested.incarnation)
        ) {
          invalidateStaleForKey(requested.lookupKey)
          return
        }
        const nextThreads: ResumableReadOnlyThread[] = result.value.threads.map((entry) => ({
          runId: entry.runId,
          title: entry.title,
          updatedAt: entry.updatedAt,
          ...(entry.unavailable ? { unavailable: true } : {}),
        }))
        const nextSelectedRun: ResumableReadOnlyThread | undefined = result.value.selectedRun
          ? {
              runId: result.value.selectedRun.runId,
              title: result.value.selectedRun.title,
              updatedAt: result.value.selectedRun.updatedAt,
              ...(result.value.selectedRun.unavailable ? { unavailable: true } : {}),
            }
          : undefined
        const responseIncarnation = result.value.observation.incarnation
        const responseSequence = result.value.observation.sequence
        const prevAccepted = acceptedAuthoritativeSeqRef.current
        if (
          prevAccepted &&
          prevAccepted.key === requested.lookupKey &&
          prevAccepted.incarnation === responseIncarnation &&
          responseSequence < prevAccepted.sequence
        ) {
          return
        }
        acceptedAuthoritativeSeqRef.current = {
          key: requested.lookupKey,
          incarnation: responseIncarnation,
          sequence: responseSequence,
        }
        setAuthoritativeResumeState({
          key: requested.lookupKey,
          incarnation: responseIncarnation,
          observationSequence: responseSequence,
          threads: nextThreads,
          selectedRun: nextSelectedRun,
        })
        if (requested.runId && (!nextSelectedRun || nextSelectedRun.unavailable)) {
          setScopedResumeTarget((current) => {
            if (
              current &&
              current.sessionId === requested.sessionId &&
              current.roleId === requested.roleId &&
              current.agentId === requested.agentId &&
              current.runId === requested.runId
            ) {
              bumpResumeStateEpoch()
              return undefined
            }
            return current
          })
        }
      } catch {
        if (owner.active && owner.desired === requested) {
          invalidateStaleForKey(requested.lookupKey)
        }
      } finally {
        owner.pending = false
        if (owner.active && owner.desired && owner.desired !== requested) {
          void runRead()
        }
      }
    }
    void runRead()
  }, [
    authoritativeLookupKey,
    resumableRefreshKey,
    session.id,
    activeIncarnation,
    singleReadOnlyTargetRole,
    activeScopedResumeRunId,
  ])
  const fallbackResumableThreads = useMemo(
    () =>
      singleReadOnlyTargetRole && !hasQuoteChip
        ? deriveResumableThreadsForRole({
            role: singleReadOnlyTargetRole,
            runs: snapshot?.runs,
            messages: snapshot?.messages,
            delegations: snapshot?.delegations,
          })
        : [],
    [
      singleReadOnlyTargetRole,
      hasQuoteChip,
      snapshot?.runs,
      snapshot?.messages,
      snapshot?.delegations,
    ],
  )
  const matchedAuthoritative =
    authoritativeLookupKey && authoritativeResumeState?.key === authoritativeLookupKey
      ? authoritativeResumeState
      : undefined
  const resumableThreads = matchedAuthoritative
    ? matchedAuthoritative.threads
    : fallbackResumableThreads
  const localSelectedRunSummary = useMemo(() => {
    if (!activeScopedResumeRunId || !singleReadOnlyTargetRole) return undefined
    const inList = resumableThreads.find((thread) => thread.runId === activeScopedResumeRunId)
    if (inList) return inList
    const localRun = snapshot?.runs.find((run) => run.id === activeScopedResumeRunId)
    if (!localRun) return undefined
    return buildResumableThreadSummaryForRun({
      run: localRun,
      roleSlug: singleReadOnlyTargetRole.slug,
      messages: snapshot?.messages,
      delegations: snapshot?.delegations,
    })
  }, [
    activeScopedResumeRunId,
    singleReadOnlyTargetRole,
    resumableThreads,
    snapshot?.runs,
    snapshot?.messages,
    snapshot?.delegations,
  ])
  const selectedResumeThread = activeScopedResumeRunId
    ? (matchedAuthoritative?.selectedRun ?? localSelectedRunSummary ?? scopedResumeTarget?.summary)
    : undefined
  // Keep an explicit binding active across pagination evictions until authoritative validation
  // confirms it is no longer eligible; never silently downgrade a bound follow-up to a fresh chat.
  const selectedResumeRunId =
    activeScopedResumeRunId &&
    (!matchedAuthoritative ||
      Boolean(matchedAuthoritative.selectedRun && !matchedAuthoritative.selectedRun.unavailable))
      ? activeScopedResumeRunId
      : undefined
  const selectResumeRunId = (runId: string | undefined): void => {
    bumpResumeStateEpoch()
    if (!runId || !singleReadOnlyTargetRole) {
      setScopedResumeTarget(undefined)
      return
    }
    const summary = resumableThreads.find((thread) => thread.runId === runId)
    if (summary?.unavailable) return
    setScopedQuoteChip(undefined)
    resetCleanBrief()
    setScopedResumeTarget({
      sessionId: session.id,
      roleId: singleReadOnlyTargetRole.id,
      agentId: singleReadOnlyTargetRole.agentId,
      runId,
      summary,
    })
  }
  const startFollowUpOnRun = (run: AgentRun): void => {
    if (isSideChat || unfinishedTask || sending || inputTakeover || !run.resumable || !run.roleId) {
      return
    }
    const linkedDelegation = run.delegationId
      ? snapshot?.delegations?.find((candidate) => candidate.id === run.delegationId)
      : undefined
    if (
      linkedDelegation &&
      (linkedDelegation.status !== 'completed' || linkedDelegation.specialistRunId !== run.id)
    ) {
      return
    }
    const activeRoles = resolveActiveRoles(session.settings.roles)
    const targetRole = resolveRoleById(activeRoles, run.roleId)
    if (
      !targetRole ||
      targetRole.capability !== 'read_only' ||
      targetRole.agentId !== run.agentId
    ) {
      return
    }
    const currentDocument = composerRef.current?.document() ?? editorValue
    const rewritten = rewriteDraftForFollowUpRole(currentDocument, targetRole)
    if (!rewritten.ok) {
      if (rewritten.reason === 'incompatible_command') {
        onNotice(t('conversation.context_mode.followup_incompatible_command'))
      } else if (rewritten.reason === 'capacity') {
        onNotice(t('conversation.composer.exceeds_capacity'))
      }
      return
    }
    const nextDocument = rewritten.document
    const caret = nextDocument.text.length
    const accepted = composerRef.current
      ? composerRef.current.apply(nextDocument, { start: caret, end: caret })
      : acceptComposerDocument(nextDocument, caret, false)
    if (!accepted) return
    const summary = buildResumableThreadSummaryForRun({
      run,
      roleSlug: targetRole.slug,
      messages: snapshot?.messages,
      delegations: snapshot?.delegations,
    })
    bumpResumeStateEpoch()
    setScopedQuoteChip(undefined)
    resetCleanBrief()
    setScopedResumeTarget({
      sessionId: session.id,
      roleId: targetRole.id,
      agentId: targetRole.agentId,
      runId: run.id,
      summary,
    })
    setMentionQuery(undefined)
    skillComposer.close()
    composerRef.current?.focus()
  }
  const resendFreshDisabled = Boolean(
    isSideChat ||
    unfinishedTask ||
    (resendFreshBlocked ?? disabled) ||
    sending ||
    responseInProgress ||
    inputTakeover,
  )
  const resendInFreshThread = async (failedRun: AgentRun): Promise<void> => {
    if (resendFreshDisabled) return
    const activeRoles = resolveActiveRoles(session.settings.roles)
    const targetRole = failedRun.roleId ? resolveRoleById(activeRoles, failedRun.roleId) : undefined
    if (!targetRole || targetRole.capability !== 'read_only') {
      onNotice(t('conversation.context_mode.resend_fresh_unavailable'))
      return
    }
    await onSend(
      '',
      [],
      { type: 'agent', agentId: targetRole.agentId },
      undefined,
      undefined,
      undefined,
      { standalone: true, resendFreshFromRunId: failedRun.id },
    )
  }
  const startIndependentCheck = (selection: MessageTextSelection, roleSlug: string): void => {
    const trimmedQuote = selection.quote.trim()
    if (!trimmedQuote) return
    const activeRoles = resolveActiveRoles(session.settings.roles)
    const targetRole = resolveRoleBySlug(activeRoles, roleSlug)
    if (!targetRole || targetRole.capability !== 'read_only') return
    const prefixText = `@${targetRole.slug} `
    const nextDocument: ComposerDocument = {
      text: prefixText,
      skills: [],
      mention: {
        route: { type: 'role', roleSlug: targetRole.slug, agentId: targetRole.agentId },
        token: `@${targetRole.slug}`,
        start: 0,
        end: targetRole.slug.length + 1,
      },
      route: { type: 'role', roleSlug: targetRole.slug, agentId: targetRole.agentId },
    }
    bumpResumeStateEpoch()
    setScopedResumeTarget(undefined)
    setScopedQuoteChip({
      sessionId: session.id,
      messageId: selection.messageId,
      quote: trimmedQuote,
    })
    if (hasPriorMessages) {
      enableCleanBriefFor(targetRole.id)
    }
    setMentionQuery(undefined)
    skillComposer.close()
    composerRef.current?.focus()
    if (composerRef.current) {
      composerRef.current.apply(nextDocument, {
        start: prefixText.length,
        end: prefixText.length,
      })
    } else {
      acceptComposerDocument(nextDocument, prefixText.length, false)
    }
  }
  const pactCommandHint = (() => {
    if (isSideChat || !composerPrefix.pact || composerPrefix.error) return undefined
    const activeRoles = resolveActiveRoles(session.settings.roles)
    const advisorRole = resolveAdvisorRole(activeRoles)
    const advisorLabel =
      (advisorRole
        ? localizeBuiltinAdvisorName(
            advisorRole.displayName,
            {
              roleId: advisorRole.id,
              roleSlug: advisorRole.slug,
              isBuiltin: advisorRole.isBuiltin,
            },
            t,
          )
        : undefined) ?? t('session_settings.builtin_advisor_name')
    const explicitRole = composerPrefix.roleSlug
      ? resolveRoleBySlug(activeRoles, composerPrefix.roleSlug)
      : undefined
    const explicitRoleLabel = explicitRole
      ? (localizeBuiltinAdvisorName(
          explicitRole.displayName,
          {
            roleId: explicitRole.id,
            roleSlug: explicitRole.slug,
            isBuiltin: explicitRole.isBuiltin,
          },
          t,
        ) ?? explicitRole.displayName)
      : undefined
    const inTaskReviewHint =
      composerPrefix.pact === 'review' &&
      unfinishedTask &&
      !unfinishedTask.ending &&
      isCollaborationOpenMode(unfinishedTask) &&
      (unfinishedTask.kind === 'plan' || unfinishedTask.kind === 'build')
    if (inTaskReviewHint) {
      if (explicitRole && explicitRoleLabel) {
        return t('conversation.hint.role_reviews_code_ro', {
          name: explicitRoleLabel,
          slug: explicitRole.slug,
        })
      }
      const taskRoles = resolveLegacyCompatibleTaskStageRoles(unfinishedTask)
      const taskPair: readonly [RuntimeAgentId, RuntimeAgentId] =
        unfinishedTask.owner !== unfinishedTask.reviewer
          ? [unfinishedTask.owner, unfinishedTask.reviewer]
          : [taskRoles.planAuthor, taskRoles.planReviewer]
      const fallbackReviewer = otherAgent(
        unfinishedTask.unreviewedCodeActor ??
          unfinishedTask.lastCodeActor ??
          collaborationActor(unfinishedTask, 'implement'),
        taskPair,
      )
      const fallbackLabel =
        advisorRole && advisorRole.agentId === fallbackReviewer
          ? advisorLabel
          : resolveSessionRoleLabel(
              session.settings,
              { agentId: fallbackReviewer },
              { preferAdvisor: true, t },
            )
      return t('conversation.hint.fallback_reviews_code', { label: fallbackLabel })
    }
    if (!composerPrefix.roleSlug) return undefined
    if (!explicitRole || !explicitRoleLabel) return undefined
    if (composerPrefix.pact === 'plan') {
      if (explicitRole.capability !== 'read_only') {
        return t('conversation.hint.plan_reviewer_ro', { slug: explicitRole.slug })
      }
      return t('conversation.hint.plan_draft_review', {
        name: explicitRoleLabel,
        slug: explicitRole.slug,
      })
    }
    return t('conversation.hint.role_reviews_code_ro', {
      name: explicitRoleLabel,
      slug: explicitRole.slug,
    })
  })()

  const dismissMentionMenu = (): void => {
    dismissedMention.current = mentionQuery
      ? { sessionId: session.id, query: mentionQuery }
      : undefined
    onResetMentionMode?.()
    setMentionQuery(undefined)
  }

  const updateMentionQuery = (text: string, cursor: number): void => {
    const next = mentionQueryAt(text, cursor)
    const dismissed =
      dismissedMention.current?.sessionId === session.id
        ? dismissedMention.current.query
        : undefined
    if (
      next &&
      dismissed &&
      next.start === dismissed.start &&
      next.end === dismissed.end &&
      next.query === dismissed.query
    )
      return
    dismissedMention.current = undefined
    setMentionQuery(next)
  }

  const acceptComposerDocument = (
    document: ComposerDocument,
    cursor: number,
    composing: boolean,
  ): boolean => {
    if (onComposerDocumentChange) {
      if (onComposerDocumentChange(document) === false) return false
    } else {
      onComposerChange(document.text)
      onComposerSkillsChange(document.skills)
      onComposerMentionChange(document.mention)
    }
    if (composing) {
      skillComposer.close()
      setMentionQuery(undefined)
      return true
    }
    skillComposer.update(document.text, cursor, document.skills)
    updateMentionQuery(document.text, cursor)
    setActiveMentionIndex(0)
    return true
  }

  const cursorChanged = (cursor: number): void => {
    const current = composerRef.current?.document() ?? editorValue
    skillComposer.update(current.text, cursor, current.skills)
    updateMentionQuery(current.text, cursor)
    setActiveMentionIndex(0)
  }

  const documentAfterEdits = (edits: ComposerEdit[]): ComposerDocument | undefined => {
    let next = composerRef.current?.document() ?? editorValue
    const nextChars =
      next.text.length +
      edits.reduce((sum, edit) => sum + edit.text.length - (edit.end - edit.start), 0)
    if (history.admitComposerEdit?.(nextChars) === false) return undefined
    for (const edit of edits.toSorted((a, b) => b.start - a.start))
      next = replaceComposerDocument(next, edit)
    return next
  }

  const updateComposer = (value: string, cursor: number, edits?: ComposerEdit[]): void => {
    try {
      const replacements = edits ?? [
        composerDifference((composerRef.current?.document() ?? editorValue).text, value),
      ]
      const next = documentAfterEdits(replacements)
      if (!next) return
      composerRef.current?.apply(next, { start: cursor, end: cursor }, replacements)
    } catch (editError) {
      composerRef.current?.refuseEdit(
        editError instanceof Error ? editError.message : t('conversation.composer.edit_failed'),
      )
    }
  }

  const chooseSkill = (entry: ComposerSkillOption): void => {
    const skillReplacement = skillComposer.choose(entry)
    if (!skillReplacement) return
    const current = composerRef.current?.document() ?? editorValue
    if (
      history.admitComposerEdit?.(
        current.text.length -
          (skillReplacement.end - skillReplacement.start) +
          skillReplacement.text.length,
      ) === false
    )
      return
    try {
      const next = replaceComposerDocument(current, skillReplacement)
      if (skillReplacement.skill)
        next.skills = [...next.skills, skillReplacement.skill].toSorted((a, b) => a.start - b.start)
      const cursor = skillReplacement.start + skillReplacement.text.length
      composerRef.current?.focus()
      composerRef.current?.apply(next, { start: cursor, end: cursor }, [skillReplacement])
    } catch (editError) {
      composerRef.current?.refuseEdit(
        editError instanceof Error ? editError.message : t('conversation.composer.skill_failed'),
      )
    }
  }

  const chooseMention = (option: MentionOption): void => {
    if (!mentionQuery) return
    const current = composerRef.current?.document() ?? editorValue
    const selectedMention = current.mention
    const overlaps =
      selectedMention &&
      mentionQuery.start < selectedMention.end &&
      mentionQuery.end > selectedMention.start
    const range = overlaps ? selectedMention : mentionQuery
    const suffix = current.text.slice(range.end)
    const needsSpace = suffix.length === 0 || !/^\s/u.test(suffix)
    const insertion = `${option.token}${needsSpace ? ' ' : ''}`
    const previewText = current.text.slice(0, range.start) + insertion + suffix
    const bindsLeadingRoute =
      option.route.type === 'main'
        ? isSideChat && /^[ \t]*@Main(?=\s|$)/iu.test(previewText)
        : option.route.type === 'role'
          ? parseComposerCommandPrefix(previewText, current.skills).roleSlug ===
            option.route.roleSlug
          : true
    const remove = bindsLeadingRoute && selectedMention && !overlaps ? selectedMention : undefined
    const start =
      range.start - (remove && remove.start < range.start ? remove.end - remove.start : 0)
    const edits: ComposerEdit[] = [{ start: range.start, end: range.end, text: insertion }]
    if (remove) edits.push({ start: remove.start, end: remove.end, text: '' })
    try {
      const nextDocument = documentAfterEdits(edits)
      if (!nextDocument) return
      if (bindsLeadingRoute) {
        nextDocument.mention = {
          route: option.route,
          token: option.token,
          start,
          end: start + option.token.length,
        }
        nextDocument.route = option.route
      }
      const cursor = start + insertion.length
      composerRef.current?.focus()
      composerRef.current?.apply(nextDocument, { start: cursor, end: cursor }, edits)
    } catch (editError) {
      composerRef.current?.refuseEdit(
        editError instanceof Error ? editError.message : t('conversation.composer.mention_failed'),
      )
      return
    }
    setMentionQuery(undefined)
    setActiveMentionIndex(0)
  }

  const chooseTerminalMention = (terminal: TerminalSummary): void => {
    if (!mentionQuery || !onAddComposerTerminalAttachment) return
    const targetSessionId = session.id
    const attachmentId = crypto.randomUUID()
    const displayTitle = resolveTerminalDisplayTitle(terminal, t)
    const command = resolveTerminalCommandLabel(terminal)
    const outcome = onAddComposerTerminalAttachment(
      {
        attachmentId,
        terminalId: terminal.id,
        title: displayTitle,
        ...(terminal.defaultTitleIndex ? { defaultTitleIndex: terminal.defaultTitleIndex } : {}),
        cwd: terminal.cwd,
        ...(terminal.worktreeBranch !== undefined
          ? { worktreeBranch: terminal.worktreeBranch }
          : {}),
        ...(command ? { command } : {}),
        state: terminal.state,
        exitCode: terminal.exitCode ?? null,
        inputEpoch: terminal.inputEpoch,
        tailStatus: 'loading',
      },
      targetSessionId,
    )
    if (outcome === 'limit') {
      onNotice(
        t('conversation.terminal.max_attached', { max: MAX_TERMINAL_ATTACHMENTS_PER_MESSAGE }),
      )
      setMentionQuery(undefined)
      setActiveMentionIndex(0)
      return
    }
    if (outcome === 'locked') {
      onNotice(t('scripts.error.draft_locked'))
      setMentionQuery(undefined)
      setActiveMentionIndex(0)
      return
    }

    const edits: ComposerEdit[] = [{ start: mentionQuery.start, end: mentionQuery.end, text: '' }]
    try {
      const nextDocument = documentAfterEdits(edits)
      if (nextDocument) {
        const cursor = mentionQuery.start
        composerRef.current?.focus()
        composerRef.current?.apply(nextDocument, { start: cursor, end: cursor }, edits)
      }
    } catch {
      composerRef.current?.focus()
    }
    setMentionQuery(undefined)
    setActiveMentionIndex(0)

    if (typeof window.pact?.readTerminalTail === 'function') {
      const capturedEpoch = terminal.inputEpoch
      void window.pact
        .readTerminalTail({
          terminalId: terminal.id,
          maxBytes: MAX_TERMINAL_ATTACHMENT_TAIL_BYTES,
        })
        .then((result) => {
          onUpdateComposerTerminalAttachment?.(
            terminal.id,
            (existing) => {
              if (existing.inputEpoch !== undefined && existing.inputEpoch !== capturedEpoch) {
                return existing
              }
              if (!result.ok) {
                return existing.capturedText !== undefined
                  ? { ...existing, tailStatus: 'ready' }
                  : { ...existing, tailStatus: 'unavailable' }
              }
              return {
                ...existing,
                exitCode: result.value.exitCode ?? existing.exitCode ?? null,
                capturedText: result.value.text,
                capturedTruncated: result.value.truncated,
                capturedAt: new Date().toISOString(),
                tailStatus: 'ready',
              }
            },
            targetSessionId,
            attachmentId,
          )
          return undefined
        })
        .catch(() => {
          onUpdateComposerTerminalAttachment?.(
            terminal.id,
            (existing) =>
              existing.capturedText !== undefined
                ? { ...existing, tailStatus: 'ready' }
                : { ...existing, tailStatus: 'unavailable' },
            targetSessionId,
            attachmentId,
          )
        })
    }
  }

  const chooseConversationMention = (hit: ConversationMentionHit): void => {
    if (!mentionQuery) return
    const targetSessionId = session.id
    const alreadyAttached = composerConversations.some((item) => item.sessionId === hit.sessionId)
    if (alreadyAttached) {
      onRemoveComposerConversationAttachment?.(hit.sessionId, targetSessionId)
    } else {
      if (!onAddComposerConversationAttachment) return
      const outcome = onAddComposerConversationAttachment(
        {
          sessionId: hit.sessionId,
          projectId: hit.projectId,
          projectName: hit.projectName,
          isCurrentProject: hit.isCurrentProject,
          title: hit.title,
          ...(hit.titlePlaceholderKind ? { titlePlaceholderKind: hit.titlePlaceholderKind } : {}),
          leadAgentId: hit.leadAgentId,
          updatedAt: hit.updatedAt,
        },
        targetSessionId,
      )
      if (outcome === 'limit') {
        onNotice(
          t('conversation.conversation_attachment.max_attached', {
            max: MAX_CONVERSATION_ATTACHMENTS_PER_MESSAGE,
          }),
        )
        dismissedMention.current = { sessionId: targetSessionId, query: mentionQuery }
        onResetMentionMode?.()
        setMentionQuery(undefined)
        setActiveMentionIndex(0)
        composerRef.current?.focus()
        return
      }
      if (outcome === 'locked') {
        onNotice(t('scripts.error.draft_locked'))
        dismissedMention.current = { sessionId: targetSessionId, query: mentionQuery }
        onResetMentionMode?.()
        setMentionQuery(undefined)
        setActiveMentionIndex(0)
        composerRef.current?.focus()
        return
      }
    }

    const edits: ComposerEdit[] = [{ start: mentionQuery.start, end: mentionQuery.end, text: '' }]
    try {
      const nextDocument = documentAfterEdits(edits)
      if (nextDocument) {
        const cursor = mentionQuery.start
        composerRef.current?.focus()
        composerRef.current?.apply(nextDocument, { start: cursor, end: cursor }, edits)
      } else {
        composerRef.current?.focus()
      }
    } catch {
      composerRef.current?.focus()
    }
    onResetMentionMode?.()
    setMentionQuery(undefined)
    setActiveMentionIndex(0)
  }

  const { chooseFileMention, triggerMentionButton } = useComposerWorkspaceActions({
    hostKey,
    sessionId: session.id,
    composerRef,
    editorValue,
    composerDisabled,
    inputTakeover,
    mentionQuery,
    dismissMentionMenu,
    clearMentionMenu: () => {
      setMentionQuery(undefined)
      setActiveMentionIndex(0)
    },
    documentAfterEdits,
    onNotice,
    t,
  })

  const submitAnswers = async (): Promise<void> => {
    if (!decisionReply || questionDisabled || !decisionAnswersReady) return
    resetScrollForSubmit()
    const submittedKey = decisionKey
    const sent = await onSend('', [], undefined, undefined, decisionReply)
    if (sent) setAnsweredDecisionKey(submittedKey)
    refreshTaskPlan()
  }

  const submit = async (): Promise<void> => {
    if (inputTakeover) return
    const document = composerRef.current?.document() ?? editorValue
    const prefix = parseComposerCommandPrefix(document.text, document.skills)
    if (isSideChat && (prefix.pact || prefix.btw)) {
      onNotice(t('conversation.composer.commands_main_only'))
      return
    }
    const { route: effectiveRoute, sendRoute } = resolveComposerRoute(document, defaultRecipient, {
      allowMainRoute: isSideChat,
      secondaryAgentId: activePair[1],
      roles: session.settings.roles,
    })
    if (effectiveRoute.type === 'all' || sendRoute?.type === 'all') {
      onNotice(t('conversation.skill.retired_all'))
      return
    }
    if (disabledAgentSet && disabledAgentSet.size > 0) {
      const targetAgents = new Set<RuntimeAgentId>()
      if (effectiveRoute.type === 'main') {
        if (mainTargetAgentId) targetAgents.add(mainTargetAgentId)
      } else if (prefix.pact === 'review' || prefix.pact === 'plan') {
        const activeRoles = resolveActiveRoles(session.settings.roles)
        const explicitReviewer = prefix.roleSlug
          ? resolveRoleBySlug(activeRoles, prefix.roleSlug)
          : undefined
        const resolvedReviewer =
          explicitReviewer?.agentId ?? resolveAdvisorRole(activeRoles)?.agentId ?? activePair[1]
        targetAgents.add(session.settings.lead.agentId)
        targetAgents.add(resolvedReviewer)
      } else {
        if (prefix.roleSlugs && prefix.roleSlugs.length > 0) {
          for (const slug of prefix.roleSlugs) {
            const matchedRole = resolveRoleBySlug(session.settings.roles, slug)
            if (matchedRole) targetAgents.add(matchedRole.agentId)
          }
        } else if (prefix.roleSlug) {
          const matchedRole = resolveRoleBySlug(session.settings.roles, prefix.roleSlug)
          if (matchedRole) targetAgents.add(matchedRole.agentId)
        }
        if (sendRoute?.type === 'agent') targetAgents.add(sendRoute.agentId)
        else if (effectiveRoute.type === 'agent') targetAgents.add(effectiveRoute.agentId)
      }
      const disabledTarget = [...targetAgents].find((agentId) => disabledAgentSet.has(agentId))
      if (disabledTarget) {
        onNotice(t('runtime.cli.error.agent_disabled', { agent: agentDisplayName(disabledTarget) }))
        return
      }
    }
    if (!isSideChat && hasStagedReviewSelection) {
      await submitStagedReviewFix(document)
      return
    }
    if (!isSideChat && prefix.btw && !prefix.error) {
      if (btwSubmitting || commonComposerBlocked || !onOpenBtwSideChat) return
      if (decisionReply) {
        onNotice(t('conversation.composer.btw_reply_first'))
        return
      }
      if (
        composerReturnedInputOperationId ||
        returnedInput?.state === 'installed' ||
        queue?.returnedInput?.operationId ||
        composerUserInformation
      ) {
        onNotice(t('conversation.composer.btw_clear_saved'))
        return
      }
      if (
        composerImages.length > 0 ||
        composerTerminals.length > 0 ||
        composerConversations.length > 0 ||
        draftComments.length > 0
      ) {
        onNotice(t('conversation.composer.btw_remove_attachments'))
        return
      }
      const btwDraft = extractBtwSideChatDraft(document)
      if (!btwDraft) return
      const submittedRevision = composerRevision
      setBtwSubmitting(true)
      try {
        const opened = await onOpenBtwSideChat(btwDraft)
        if (opened) {
          if (onClearSubmittedDraft) onClearSubmittedDraft(submittedRevision)
          else if (onComposerDocumentChange) onComposerDocumentChange({ text: '', skills: [] })
          else onComposerChange('')
          skillComposer.close()
          setMentionQuery(undefined)
        }
      } finally {
        setBtwSubmitting(false)
      }
      return
    }
    if (isSideChat && effectiveRoute.type === 'main') {
      if (mainSyncComposerBlocked || !onSyncToMain) return
      if (composerTerminals.length > 0 || composerConversations.length > 0) {
        onNotice(t('conversation.composer.btw_remove_attachments'))
        return
      }
      const syncDraft = extractMainSyncDraft(document)
      const trimmedLead = syncDraft.text.length - syncDraft.text.trimStart().length
      const syncContent = syncDraft.text.trim()
      if (
        syncContent.length === 0 &&
        composerImages.length === 0 &&
        draftComments.length === 0 &&
        !history.draftPage?.hasMore &&
        !history.draftPage?.hasEarlier
      ) {
        onNotice(t('conversation.composer.write_before_main'))
        return
      }
      const shiftedSkills = syncDraft.skills.map((entry) =>
        Object.assign({}, entry, {
          start: entry.start - trimmedLead,
          end: entry.end - trimmedLead,
        }),
      )
      const syncValidation = validateSideChatMainSyncContent(syncContent, shiftedSkills)
      if (!syncValidation.ok) {
        onNotice(syncValidation.message)
        return
      }
      const receipt = await onSyncToMain(
        syncContent,
        draftComments.map((comment) => comment.id),
        shiftedSkills,
      )
      if (receipt) {
        setLastMainSync({ sideChatId: session.id, receipt })
        skillComposer.close()
        setMentionQuery(undefined)
      }
      return
    }
    if (responseInProgress && !queueEnabled && !unfinishedTask) return
    if ((responseInProgress || backgroundWorking) && queuedInput) {
      onNotice(t('conversation.composer.queue_full'))
      return
    }
    if (
      (!composerHasContent(document.text) &&
        !quoteChip &&
        draftComments.length === 0 &&
        composerImages.length === 0 &&
        composerTerminals.length === 0 &&
        composerConversations.length === 0 &&
        !decisionAnswersReady) ||
      disabled
    )
      return
    const removed = document.text.length - document.text.trimStart().length
    if (decisionReply && prefix.pact) {
      onNotice(t('conversation.composer.send_answers_before_command'))
      return
    }
    if (replacement) return
    const inTaskReview = Boolean(
      prefix.pact === 'review' &&
      unfinishedTask &&
      !unfinishedTask.ending &&
      isCollaborationOpenMode(unfinishedTask) &&
      (unfinishedTask.kind === 'plan' || unfinishedTask.kind === 'build'),
    )
    if (prefix.pact && unfinishedTask && !inTaskReview) {
      setReplacementFailed(false)
      setReplacement({
        sessionId: session.id,
        taskId: unfinishedTask.id,
        command: prefix.pact,
        draftToken: replacementDraftToken,
      })
      return
    }
    resetScrollForSubmit()
    const submittedDecisionKey = decisionKey
    const targetRoute = sendRoute
    const submitCleanBrief = Boolean(
      quoteChip &&
      cleanBriefTargetRole &&
      cleanBriefEnabled &&
      !isSideChat &&
      !unfinishedTask &&
      !prefix.pact &&
      prefix.roleSlug === cleanBriefTargetRole.slug,
    )
    const submitResumeFromRunId =
      !submitCleanBrief &&
      selectedResumeRunId &&
      singleReadOnlyTargetRole &&
      !isSideChat &&
      !unfinishedTask &&
      !prefix.pact &&
      prefix.roleSlug === singleReadOnlyTargetRole.slug
        ? selectedResumeRunId
        : undefined
    let submittedText = document.text
    let submittedSkills = document.skills.map((entry) =>
      Object.assign({}, entry, { start: entry.start - removed, end: entry.end - removed }),
    )
    if (quoteChip) {
      const quotedLines = quoteChip.quote
        .split(/\r?\n/u)
        .map((line) => `> ${line}`)
        .join('\n')
      const prefixEnd = Math.max(0, Math.min(prefix.argumentsStart, document.text.length))
      const leadingPrefix = document.text.slice(0, prefixEnd)
      const userBody = document.text.slice(prefixEnd).trimStart()
      const insertion = userBody ? `${quotedLines}\n\n` : quotedLines
      const separator = leadingPrefix && !/\s$/u.test(leadingPrefix) ? ' ' : ''
      submittedText = `${leadingPrefix}${separator}${insertion}${userBody}`
      const delta = submittedText.length - document.text.length
      submittedSkills = submittedSkills.map((entry) =>
        entry.start + removed >= prefixEnd
          ? Object.assign({}, entry, { start: entry.start + delta, end: entry.end + delta })
          : entry,
      )
    }
    const submittedEpoch = resumeStateEpochRef.current
    const sent = submitCleanBrief
      ? await onSend(
          submittedText,
          draftComments.map((comment) => comment.id),
          targetRoute,
          submittedSkills,
          undefined,
          undefined,
          { independentReview: true },
        )
      : submitResumeFromRunId
        ? await onSend(
            submittedText,
            draftComments.map((comment) => comment.id),
            targetRoute,
            submittedSkills,
            undefined,
            undefined,
            { resumeFromRunId: submitResumeFromRunId },
          )
        : await onSend(
            submittedText,
            draftComments.map((comment) => comment.id),
            targetRoute,
            submittedSkills,
          )
    if (sent) {
      if (resumeStateEpochRef.current === submittedEpoch) {
        resetCleanBrief()
        setScopedQuoteChip(undefined)
        setScopedResumeTarget(undefined)
      }
      setAnsweredDecisionKey(submittedDecisionKey)
      refreshTaskPlan()
      skillComposer.close()
      setMentionQuery(undefined)
    } else if (decisionReply) refreshTaskPlan()
  }

  const cancelReplacement = (): void => {
    replacementAttempt.current = undefined
    replacementRestoreFocus.current = true
    setReplacementFailed(false)
    setReplacement(undefined)
  }

  const confirmReplacement = async (): Promise<void> => {
    const task = replacementTask
    if (
      !replacement ||
      !task ||
      replacementBusy ||
      disabled ||
      inputTakeover ||
      queuedInput ||
      sending
    )
      return
    setReplacementBusy(true)
    setReplacementFailed(false)
    try {
      const document = composerRef.current?.document() ?? editorValue
      const prefix = parseComposerCommandPrefix(document.text, document.skills)
      if (prefix.pact !== replacement.command || replacement.draftToken !== replacementDraftToken) {
        cancelReplacement()
        return
      }
      resetScrollForSubmit()
      replacementAttempt.current ??= { taskId: task.id, revision: task.revision }
      const removed = document.text.length - document.text.trimStart().length
      const { sendRoute } = resolveComposerRoute(document, defaultRecipient, {
        secondaryAgentId: activePair[1],
        roles: session.settings.roles,
      })
      const sent = await onSend(
        document.text,
        draftComments.map((comment) => comment.id),
        sendRoute,
        document.skills.map((entry) =>
          Object.assign({}, entry, { start: entry.start - removed, end: entry.end - removed }),
        ),
        undefined,
        replacementAttempt.current,
      )
      if (sent) {
        replacementAttempt.current = undefined
        setReplacement(undefined)
        refreshTaskPlan()
        skillComposer.close()
        setMentionQuery(undefined)
      } else {
        setReplacementFailed(true)
        refreshTaskPlan()
      }
    } finally {
      setReplacementBusy(false)
    }
  }

  const returnQueueMessageToComposer = async (restore: boolean): Promise<boolean> => {
    const restored = await (restore
      ? queueActions?.restoreReturned()
      : queueActions?.returnToComposer())
    if (restored) {
      bumpResumeStateEpoch()
      setScopedResumeTarget(undefined)
      setScopedQuoteChip(undefined)
      resetCleanBrief()
      setCommentEditorUndefined()
      setMentionQuery(undefined)
      skillComposer.close()
      composerRef.current?.focus()
    }
    return Boolean(restored)
  }

  const readOnlyThreadControl: ComposerReadOnlyThreadControl = {
    targetRoleSlug: singleReadOnlyTargetRole?.slug ?? cleanBriefTargetRole?.slug,
    parallelRoleSlugs: parallelReadOnlyRoleSlugs,
    showCleanBriefToggle: Boolean(quoteChip && cleanBriefTargetRole),
    cleanBriefEnabled: Boolean(quoteChip && cleanBriefTargetRole && cleanBriefEnabled),
    onToggleCleanBrief: toggleCleanBrief,
    quoteChip,
    onRemoveQuoteChip: clearQuoteChip,
    resumableThreads,
    selectedResumeRunId,
    selectedResumeThread,
    onSelectResumeRunId: selectResumeRunId,
  }

  const activeReadOnlyRoleAgentById = useMemo(() => {
    const map = new Map<string, RuntimeAgentId>()
    if (isSideChat || unfinishedTask) return map
    for (const role of resolveActiveRoles(session.settings.roles)) {
      if (role.capability === 'read_only') map.set(role.id, role.agentId)
    }
    return map
  }, [isSideChat, session.settings.roles, unfinishedTask])

  return {
    btwSubmitting,
    lastMainSync,
    setLastMainSync,
    replacement,
    replacementTask,
    replacementBusy,
    replacementFailed,
    editorValue,
    pactCommandHint,
    readOnlyThreadControl,
    activeReadOnlyRoleAgentById,
    selectedResumeRunId,
    startFollowUpOnRun,
    resendFreshDisabled,
    resendInFreshThread,
    startIndependentCheck,
    dismissMentionMenu,
    acceptComposerDocument,
    cursorChanged,
    updateComposer,
    chooseSkill,
    chooseMention,
    chooseTerminalMention,
    chooseConversationMention,
    chooseFileMention,
    triggerMentionButton,
    submitAnswers,
    submit,
    cancelReplacement,
    confirmReplacement,
    returnQueueMessageToComposer,
  }
}
