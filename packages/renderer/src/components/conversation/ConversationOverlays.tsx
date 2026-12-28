import { Globe, MessageSquareText, RefreshCw } from 'lucide-react'
import { createPortal } from 'react-dom'

import type {
  CollaborationSession,
  CollaborationTask,
  ConversationPage,
  RuntimeAgentId,
  SessionCatalogChange,
} from '@pact/contracts'
import type { ConversationImage } from '@pact/contracts/images'

import { collaborationActor } from '@pact/contracts'

import type { PlanTextSelection } from './CollaborationReview'
import type { CurrentPlanDocument } from './CurrentPlanPanel'
import type { ProjectFileTarget } from './MessageMarkdown'
import type { SessionForkOpening } from './SessionFork'

import { useI18n } from '../../i18n/LocaleProvider'
import { PanelErrorBoundary } from '../workspace/ConversationErrorBoundary'
import {
  resolvePlanStatusLabel,
  resolvePlanStatusTone,
  resolveSessionRoleLabel,
} from './conversation-view-helpers'
import { CurrentPlanPanel } from './CurrentPlanPanel'
import { ImageGallery } from './ImageGallery'
import { SessionForkDialog } from './SessionFork'
import { TaskReplacementConfirmation } from './TaskReplacementConfirmation'

export interface ConversationPlanPanelPortalProps {
  readonly planPanelHost: HTMLElement
  readonly sessionId: string
  readonly planPanelOpen: boolean
  readonly planPanelExpanded: boolean
  readonly onPlanPanelExpandedChange?: ((expanded: boolean) => void) | undefined
  readonly planSourceKey: string | undefined
  readonly planSourcePreview:
    | {
        readonly key: string
        readonly plan?: CurrentPlanDocument | undefined
        readonly error?: string | undefined
      }
    | undefined
  readonly planningTask: CollaborationTask | undefined
  readonly currentPlan:
    | {
        readonly sessionId: string
        readonly source?: { readonly runId: string; readonly messageId: string } | undefined
        readonly planSync?:
          | Extract<ConversationPage, { scope: 'collaboration' }>['view']['planSync']
          | undefined
        readonly error?: string | undefined
      }
    | undefined
  readonly latestPlanVersion: number | undefined
  readonly commentsNode: React.ReactNode | undefined
  readonly onShowCurrentPlan: () => void
  readonly onPlanReady?: ((host: HTMLElement) => (() => void) | undefined) | undefined
  readonly onRevealApplied: (key: string) => void
  readonly onClose: () => void
  readonly onRetry: () => void
  readonly onOpenProjectFile: (target: ProjectFileTarget) => void
  readonly onCreatePlanComment?: ((selection: PlanTextSelection) => void) | undefined
}

export function ConversationPlanPanelPortal({
  planPanelHost,
  sessionId,
  planPanelOpen,
  planPanelExpanded,
  onPlanPanelExpandedChange,
  planSourceKey,
  planSourcePreview,
  planningTask,
  currentPlan,
  latestPlanVersion,
  commentsNode,
  onShowCurrentPlan,
  onPlanReady,
  onRevealApplied,
  onClose,
  onRetry,
  onOpenProjectFile,
  onCreatePlanComment,
}: ConversationPlanPanelPortalProps): React.ReactPortal {
  const { t } = useI18n()

  return createPortal(
    <PanelErrorBoundary
      resetKey={`${sessionId}:${planPanelOpen ? 'open' : 'closed'}:plan:${planSourceKey ?? planningTask?.planVersion ?? ''}`}
      onClosePanel={onClose}
    >
      <CurrentPlanPanel
        expanded={planPanelExpanded}
        onExpandedChange={onPlanPanelExpandedChange}
        comments={commentsNode}
        plan={
          planSourceKey
            ? planSourcePreview?.key === planSourceKey
              ? planSourcePreview.plan
              : undefined
            : planningTask?.planReference && currentPlan?.source
              ? {
                  taskId: planningTask.id,
                  runId: currentPlan.source.runId,
                  messageId: currentPlan.source.messageId,
                  version: planningTask.planVersion,
                  author:
                    planningTask.planReference.author ??
                    planningTask.planAuthor ??
                    collaborationActor(planningTask, 'plan'),
                  content: '',
                  document: planningTask.planReference.document,
                  sessionId,
                  status: resolvePlanStatusLabel(planningTask, currentPlan.planSync, t),
                  statusTone: resolvePlanStatusTone(planningTask, currentPlan.planSync),
                }
              : undefined
        }
        source={Boolean(planSourceKey)}
        latestVersion={latestPlanVersion}
        onOpenLatest={onShowCurrentPlan}
        onPlanReady={onPlanReady}
        onRevealApplied={onRevealApplied}
        loading={
          planSourceKey
            ? planSourcePreview?.key !== planSourceKey
            : !currentPlan || currentPlan.sessionId !== sessionId
        }
        error={
          planSourceKey
            ? planSourcePreview?.key === planSourceKey
              ? planSourcePreview.error
              : undefined
            : currentPlan?.sessionId === sessionId
              ? currentPlan.error
              : undefined
        }
        onClose={onClose}
        onRetry={onRetry}
        onOpenProjectFile={onOpenProjectFile}
        onCreatePlanComment={onCreatePlanComment}
      />
    </PanelErrorBoundary>,
    planPanelHost,
  )
}

export interface ConversationTranscriptEmptyStateProps {
  readonly isRemoteSchemaMismatch?: boolean | undefined
  readonly remoteReadFailureKind?: 'incompatible' | 'invalid_response' | undefined
  readonly remoteHostName?: string | undefined
  readonly hasSnapshot: boolean
  readonly showSlowLoading: boolean
  readonly hasReadError: boolean
  readonly loading: boolean
  readonly emptyStateClass: string
  readonly isSideChat: boolean
  readonly sideChatSettingsState?: 'loading' | 'error' | undefined
  readonly primaryName: string
  readonly onRetryRead: () => void
}

export function ConversationTranscriptEmptyState({
  isRemoteSchemaMismatch = false,
  remoteReadFailureKind,
  remoteHostName,
  hasSnapshot,
  showSlowLoading,
  hasReadError,
  loading,
  emptyStateClass,
  isSideChat,
  sideChatSettingsState,
  primaryName,
  onRetryRead,
}: ConversationTranscriptEmptyStateProps): React.JSX.Element | null {
  const { t } = useI18n()

  const effectiveRemoteFailureKind =
    remoteReadFailureKind ?? (isRemoteSchemaMismatch ? 'incompatible' : undefined)
  if (effectiveRemoteFailureKind) {
    const isInvalidResponse = effectiveRemoteFailureKind === 'invalid_response'
    return (
      <div className="my-auto py-spacious">
        <div
          className="mx-auto max-w-[26rem] rounded-panel border border-status-warning-foreground/25 bg-status-warning-muted/60 px-5 py-5 text-center"
          role="alert"
          data-testid="remote-version-mismatch-notice"
          data-remote-read-failure-kind={effectiveRemoteFailureKind}
        >
          <div className="mx-auto mb-3 grid size-10 place-items-center rounded-xl bg-status-warning-muted text-status-warning-foreground">
            <Globe aria-hidden="true" className="size-5" strokeWidth={1.75} />
          </div>
          <h2 className="text-balance text-subtitle font-medium text-primary">
            {isInvalidResponse
              ? remoteHostName
                ? t('conversation.remote.invalid_response_title', { host: remoteHostName })
                : t('conversation.remote.invalid_response_title_generic')
              : remoteHostName
                ? t('conversation.remote.version_mismatch_title', { host: remoteHostName })
                : t('conversation.remote.version_mismatch_title_generic')}
          </h2>
          <p className="mx-auto mt-1.5 max-w-[38ch] text-caption leading-relaxed text-secondary">
            {isInvalidResponse
              ? t('conversation.remote.invalid_response_desc')
              : t('conversation.remote.version_mismatch_desc')}
          </p>
          <button
            className="pact-pressable mt-4 inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-control border border-border bg-surface-raised px-3 text-caption font-medium text-primary transition-colors hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50"
            type="button"
            aria-label={t('conversation.transcript.retry_loading_aria')}
            disabled={loading}
            onClick={onRetryRead}
          >
            <RefreshCw
              aria-hidden="true"
              className={`size-3.5 ${loading ? 'animate-spin' : ''}`}
              strokeWidth={1.8}
            />
            <span>{t('side_chats.retry')}</span>
          </button>
        </div>
      </div>
    )
  }

  if (!hasSnapshot) {
    if (showSlowLoading) {
      return (
        <div className="pact-transcript-loading-reveal space-y-group py-2" aria-busy="true">
          <div className="pact-transcript-loading-bar ml-auto h-11 w-2/5 rounded-message bg-surface-muted/80" />
          <div className="pact-transcript-loading-bar h-16 w-4/5 rounded-message bg-surface-muted/70" />
        </div>
      )
    }
    return hasReadError ? null : <div className="flex-1" aria-busy={loading || undefined} />
  }

  return (
    <div className={emptyStateClass}>
      <MessageSquareText
        aria-hidden="true"
        className="mx-auto size-9 text-tertiary"
        strokeWidth={1.5}
      />
      <h2 className="mt-section text-subtitle font-medium text-primary">
        {isSideChat
          ? sideChatSettingsState === 'loading'
            ? t('conversation.empty.loading_side_chat')
            : sideChatSettingsState === 'error'
              ? t('conversation.empty.side_chat_generic')
              : t('conversation.empty.ask_agent', { agent: primaryName })
          : t('conversation.empty.start_lead')}
      </h2>
      <p className="mx-auto mt-1 max-w-[46ch] text-caption leading-relaxed text-secondary">
        {isSideChat ? t('conversation.empty.side_chat_hint') : t('conversation.empty.main_hint')}
      </p>
    </div>
  )
}

export interface ConversationOverlaysProps {
  readonly session: CollaborationSession
  readonly archived: boolean
  readonly visible: boolean
  readonly disabled: boolean
  readonly sending: boolean
  readonly inputTakeover: boolean
  readonly hasQueuedInput: boolean
  readonly responseInProgress: boolean
  readonly nativePresentationSuspended: boolean
  readonly respondingAgentId?: RuntimeAgentId | undefined
  readonly respondingRoleLabel?: string | undefined
  readonly replacement: { readonly command: 'plan' | 'build' | 'review' } | undefined
  readonly replacementTask: CollaborationTask | undefined
  readonly replacementDetails:
    | { readonly summary?: string | undefined; readonly unreviewedChanges?: boolean | undefined }
    | undefined
  readonly replacementBusy: boolean
  readonly replacementFailed: boolean
  readonly error?: string | undefined
  readonly onCancelReplacement: () => void
  readonly onConfirmReplacement: () => void
  readonly forkPoint:
    | {
        readonly sourceSessionId: string
        readonly messageId: string
        readonly opening?: SessionForkOpening | undefined
      }
    | undefined
  readonly onCloseFork: () => void
  readonly onForkSessionCreated?:
    | ((change: SessionCatalogChange, enter: boolean, opening?: SessionForkOpening) => void)
    | undefined
  readonly gallery:
    | { readonly images: readonly ConversationImage[]; readonly initialId: string }
    | undefined
  readonly onCloseGallery: () => void
}

export function ConversationOverlays({
  session,
  archived,
  visible,
  disabled,
  sending,
  inputTakeover,
  hasQueuedInput,
  responseInProgress,
  nativePresentationSuspended,
  respondingAgentId,
  respondingRoleLabel,
  replacement,
  replacementTask,
  replacementDetails,
  replacementBusy,
  replacementFailed,
  error,
  onCancelReplacement,
  onConfirmReplacement,
  forkPoint,
  onCloseFork,
  onForkSessionCreated,
  gallery,
  onCloseGallery,
}: ConversationOverlaysProps): React.JSX.Element {
  const { t } = useI18n()

  return (
    <>
      {replacement && replacementTask ? (
        <TaskReplacementConfirmation
          task={replacementTask}
          command={replacement.command}
          running={responseInProgress}
          actor={respondingAgentId ?? collaborationActor(replacementTask, replacementTask.stage)}
          actorLabel={
            respondingRoleLabel ??
            resolveSessionRoleLabel(
              session.settings,
              { agentId: collaborationActor(replacementTask, replacementTask.stage) },
              {
                preferAdvisor:
                  replacementTask.stage === 'plan_review' ||
                  replacementTask.stage === 'code_review',
                t,
              },
            )
          }
          summary={replacementDetails?.summary}
          unreviewedChanges={replacementDetails?.unreviewedChanges ?? false}
          busy={replacementBusy}
          disabled={disabled || inputTakeover || hasQueuedInput || sending}
          suspended={nativePresentationSuspended || inputTakeover || !visible}
          error={
            replacementFailed ? error || t('conversation.replacement.start_failed') : undefined
          }
          onCancel={onCancelReplacement}
          onConfirm={onConfirmReplacement}
        />
      ) : null}
      {!archived && forkPoint?.sourceSessionId === session.id && onForkSessionCreated ? (
        <SessionForkDialog
          key={`${forkPoint.sourceSessionId}:${forkPoint.messageId}`}
          sourceSessionId={forkPoint.sourceSessionId}
          messageId={forkPoint.messageId}
          onClose={onCloseFork}
          onCreated={(change, enter) =>
            forkPoint.opening
              ? onForkSessionCreated(change, enter, forkPoint.opening)
              : onForkSessionCreated(change, enter)
          }
          suspended={nativePresentationSuspended}
        />
      ) : null}
      {gallery ? (
        <ImageGallery
          key={gallery.initialId}
          sessionId={session.id}
          images={gallery.images}
          initialId={gallery.initialId}
          onClose={onCloseGallery}
          suspended={nativePresentationSuspended}
        />
      ) : null}
    </>
  )
}
