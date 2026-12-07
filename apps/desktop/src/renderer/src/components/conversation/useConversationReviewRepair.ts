import { useMemo, useState } from 'react'

import type {
  AgentRun,
  AnchoredComment,
  CollaborationAction,
  CollaborationSession,
  CollaborationTask,
  ReviewFindingsSummary,
  RuntimeAgentId,
} from '@pact/contracts'

import { activeUnresolvedReview, MAX_COMMENTS_PER_MESSAGE } from '@pact/contracts'

import type { ComposerDocument } from './composer-document'
import type { ConversationViewProjection } from './conversation-window'
import type { ReviewRepairSelection } from './ReviewFindingsCard'
import type { ConversationHistoryControls } from './useConversation'

import { useI18n } from '../../i18n/LocaleProvider'
import {
  buildFindingsRefreshKey,
  resolveSessionRoleLabel,
  resolveUnresolvedReviewRepairActor,
  validateReviewFixComposerDraft,
} from './conversation-view-helpers'

export interface UseConversationReviewRepairOptions {
  session: CollaborationSession
  snapshot: ConversationViewProjection | undefined
  history: ConversationHistoryControls
  latestRun: AgentRun | undefined
  currentPlan:
    | {
        sessionId: string
        task?: CollaborationTask | undefined
        actionable?: boolean | undefined
        availableActions?: readonly CollaborationAction[] | undefined
        reviewFindings?: ReviewFindingsSummary | undefined
      }
    | undefined
  isSideChat: boolean
  planPanelExpanded: boolean
  responseInProgress: boolean
  inputTakeover: boolean
  disabled: boolean
  draftComments: readonly AnchoredComment[]
  composerRevision: number
  defaultRecipient: RuntimeAgentId
  secondaryAgentId: RuntimeAgentId
  hasImages: boolean
  hasReturnedOrSavedInput: boolean
  hasUnsavedCommentEditor: boolean
  getComposerDocument: () => ComposerDocument
  resetScrollForSubmit: () => void
  onClearComposerText: (submittedRevision: number) => void
  onAfterFixSubmitted: () => void
  onNotice: (message: string) => void
  refreshTaskPlan: () => void
}

/**
 * Cohesive hook owning structured review-finding triage selection, ActiveReviewDock
 * visibility, live findings refresh watermark, and atomic `fix` submission (with optional
 * note and anchored comment drafts).
 */
export function useConversationReviewRepair({
  session,
  snapshot,
  history,
  latestRun,
  currentPlan,
  isSideChat,
  planPanelExpanded,
  responseInProgress,
  inputTakeover,
  disabled,
  draftComments,
  composerRevision,
  defaultRecipient,
  secondaryAgentId,
  hasImages,
  hasReturnedOrSavedInput,
  hasUnsavedCommentEditor,
  getComposerDocument,
  resetScrollForSubmit,
  onClearComposerText,
  onAfterFixSubmitted,
  onNotice,
  refreshTaskPlan,
}: UseConversationReviewRepairOptions) {
  const { t } = useI18n()
  const [selectionState, setSelectionState] = useState<ReviewRepairSelection | undefined>(undefined)
  const [fixSubmitting, setFixSubmitting] = useState(false)

  const activeTaskForReview = currentPlan?.sessionId === session.id ? currentPlan.task : undefined
  const unresolvedReview =
    activeTaskForReview && currentPlan?.actionable && currentPlan.availableActions?.includes('fix')
      ? activeUnresolvedReview(activeTaskForReview)
      : undefined
  const unresolvedReviewRepairActor = resolveUnresolvedReviewRepairActor(
    activeTaskForReview,
    unresolvedReview?.actor,
  )
  const storedReviewSelection: ReviewRepairSelection | undefined =
    selectionState &&
    unresolvedReview &&
    activeTaskForReview &&
    selectionState.sessionId === session.id &&
    selectionState.taskId === activeTaskForReview.id &&
    selectionState.reviewRunId === unresolvedReview.runId
      ? {
          ...selectionState,
          taskRevision: activeTaskForReview.revision,
          ...(unresolvedReviewRepairActor ? { repairActor: unresolvedReviewRepairActor } : {}),
        }
      : undefined
  const activeReviewSelection = planPanelExpanded ? undefined : storedReviewSelection
  const liveWorktreeStatus = (snapshot?.session.worktree ?? session.worktree)?.status
  const findingsRefreshKey = useMemo(
    () =>
      buildFindingsRefreshKey({
        latestRun,
        taskRevision: activeTaskForReview?.revision,
        worktreeStatus: liveWorktreeStatus,
        runs: snapshot?.runs,
        messages: snapshot?.messages,
      }),
    [
      latestRun,
      activeTaskForReview?.revision,
      liveWorktreeStatus,
      snapshot?.runs,
      snapshot?.messages,
    ],
  )
  const showActiveReviewDock = Boolean(
    !isSideChat &&
    !planPanelExpanded &&
    !responseInProgress &&
    !inputTakeover &&
    activeTaskForReview &&
    unresolvedReview &&
    unresolvedReviewRepairActor &&
    (unresolvedReview.stage === 'code_review' || unresolvedReview.stage === 'plan_review') &&
    latestRun?.id &&
    latestRun.id !== unresolvedReview.runId &&
    currentPlan?.reviewFindings &&
    currentPlan.reviewFindings.totalCount > 0,
  )

  const dispatchReviewFix = async (options: {
    selectedFindingIds?: readonly string[]
    totalCount?: number
    truncatedOrDropped?: boolean
    note?: string
    clearComposerText?: boolean
    attachDraftComments?: boolean
  }): Promise<boolean> => {
    if (
      !snapshot ||
      !activeTaskForReview ||
      !unresolvedReview ||
      fixSubmitting ||
      disabled ||
      responseInProgress
    ) {
      return false
    }
    const submittedRevision = composerRevision
    const trimmedNote = options.note?.trim() ?? ''
    const includeComments = Boolean(options.attachDraftComments)
    if (includeComments && history.draftsLoading) {
      onNotice(t('conversation.review_fix.drafts_loading'))
      return false
    }
    const isSubset = Boolean(
      options.selectedFindingIds?.length &&
      (options.truncatedOrDropped ||
        options.totalCount === undefined ||
        options.selectedFindingIds.length < options.totalCount),
    )
    const paginatedDrafts = Boolean(history.draftPage?.hasMore || history.draftPage?.hasEarlier)
    const explicitCommentIds =
      includeComments && !paginatedDrafts && draftComments.length <= MAX_COMMENTS_PER_MESSAGE
        ? draftComments.map((comment) => comment.id)
        : undefined
    resetScrollForSubmit()
    setFixSubmitting(true)
    try {
      const response = await window.pact.actOnCollaboration({
        sessionId: session.id,
        taskId: activeTaskForReview.id,
        revision: activeTaskForReview.revision,
        clientMessageId: crypto.randomUUID(),
        action: 'fix',
        ...(isSubset && options.selectedFindingIds
          ? { selectedFindingIds: [...options.selectedFindingIds] }
          : {}),
        ...(trimmedNote ? { note: trimmedNote } : {}),
        ...(includeComments
          ? {
              ...(explicitCommentIds ? { commentIds: explicitCommentIds } : {}),
              expectedCommentsRevision: snapshot.commentsRevision,
              freezeDrafts: true,
            }
          : {}),
      })
      if (!response.ok) {
        onNotice(
          response.error.code === 'INTERNAL'
            ? t('conversation.review_fix.start_failed_internal')
            : response.error.message,
        )
        if (response.error.code === 'CONFLICT' && includeComments) {
          history.retryDrafts()
        }
        refreshTaskPlan()
        return false
      }
      history.cachePatch?.(response.value)
      setSelectionState(undefined)
      if (trimmedNote || options.clearComposerText) {
        onClearComposerText(submittedRevision)
      }
      onAfterFixSubmitted()
      refreshTaskPlan()
      return true
    } catch {
      onNotice(t('conversation.review_fix.start_failed'))
      refreshTaskPlan()
      return false
    } finally {
      setFixSubmitting(false)
    }
  }

  const validateComposerDraft = (
    document: ComposerDocument,
    targetActor: RuntimeAgentId,
    staged: boolean,
  ): { ok: true; note: string; attachDraftComments: boolean } | { ok: false } => {
    const result = validateReviewFixComposerDraft({
      document,
      targetActor,
      targetActorLabel: resolveSessionRoleLabel(session.settings, { agentId: targetActor }, { t }),
      defaultRecipient,
      secondaryAgentId,
      staged,
      hasImages,
      hasReturnedOrSavedInput,
      hasUnsavedCommentEditor,
      hasDraftComments:
        draftComments.length > 0 ||
        Boolean(history.draftPage?.hasMore || history.draftPage?.hasEarlier),
      t,
    })
    if (!result.ok) {
      onNotice(result.notice)
      return { ok: false }
    }
    return result
  }

  const dispatchFixAllWithDraft = async (): Promise<boolean> => {
    if (!unresolvedReviewRepairActor || disabled || responseInProgress || fixSubmitting) {
      return false
    }
    const document = getComposerDocument()
    const checked = validateComposerDraft(document, unresolvedReviewRepairActor, false)
    if (!checked.ok) return false
    return dispatchReviewFix({
      note: checked.note,
      clearComposerText: document.text.trim().length > 0,
      attachDraftComments: checked.attachDraftComments,
    })
  }

  const submitStagedReviewFix = async (document: ComposerDocument): Promise<boolean> => {
    if (!activeReviewSelection || disabled || responseInProgress || fixSubmitting) return false
    const checked = validateComposerDraft(document, activeReviewSelection.repairActor, true)
    if (!checked.ok) return false
    return dispatchReviewFix({
      selectedFindingIds: activeReviewSelection.findingIds,
      totalCount: activeReviewSelection.totalCount,
      truncatedOrDropped: activeReviewSelection.truncatedOrDropped,
      note: checked.note,
      clearComposerText: document.text.trim().length > 0,
      attachDraftComments: checked.attachDraftComments,
    })
  }

  return {
    activeTaskForReview,
    unresolvedReview,
    unresolvedReviewRepairActor,
    storedReviewSelection,
    activeReviewSelection,
    findingsRefreshKey,
    showActiveReviewDock,
    fixSubmitting,
    setSelectionState,
    clearSelection: () => setSelectionState(undefined),
    dispatchFixAllWithDraft,
    submitStagedReviewFix,
  }
}
