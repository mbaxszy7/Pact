/* oxlint-disable jsx-a11y/prefer-tag-over-role -- Composer autocomplete follows the ARIA listbox pattern; native select/options cannot insert inline Mention tokens. */
import {
  ArrowUp,
  AtSign,
  BookOpen,
  Check,
  CornerUpLeft,
  ImagePlus,
  LoaderCircle,
  MessageSquarePlus,
  Square,
  SquareTerminal,
  TriangleAlert,
  X,
} from 'lucide-react'
import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'

import type { ConversationImage } from '@pact/contracts/images'

import {
  LEAD_ROLE_ID,
  type AgentRun,
  type AnchoredComment,
  type CollaborationSession,
  type CommentAnchor,
  type LoopBreakerActionInput,
  type LoopBreakerState,
  type NativeInputRespond,
  type NativePermissionDecision,
  type RuntimeAgentId,
  type SessionCreateWorktreeInput,
  type SessionPermissionSaveInput,
  type SessionSpeedSaveInput,
  type SessionUsageSnapshot,
  type SideChatSyncMainReceipt,
  type TerminalSummary,
  type WorkspaceFileSearchHit,
} from '@pact/contracts'

import type { ComposerEditorHandle } from './ComposerEditor'
import type { ConversationViewProjection, nativeInputRequests } from './conversation-window'
import type { DraftImage } from './image-client'
import type { ProjectFileTarget } from './MessageMarkdown'
import type {
  ComposerTerminalAttachmentDraft,
  ConversationComposerMention,
  ConversationFlow,
  ConversationHistoryControls,
  DecisionReplyContext,
} from './useConversation'
import type { ComposerEdit, ComposerSkillOption, useSkillComposer } from './useSkillComposer'

import { useI18n } from '../../i18n/LocaleProvider'
import { InputReplacement } from '../ui/InputReplacement'
import { CollaborationQuestionCard } from './CollaborationQuestionCard'
import { extractComposerFileMentions, type ComposerDocument } from './composer-document'
import {
  ComposerCleanBriefStrip,
  ComposerQuoteChipBar,
  type ComposerQuoteChip,
  type ComposerReadOnlyThreadControl,
} from './ComposerCleanBriefStrip'
import { ComposerEditor } from './ComposerEditor'
import { ComposerRoleStrip } from './ComposerRoleStrip'
import {
  agentName,
  commentSourceLabel,
  CONVERSATION_WIDTH,
  resolveComposerIdlePlaceholder,
  resolveSessionRoleLabel,
  speakerCrestClasses,
  type MentionOption,
  type MentionQuery,
} from './conversation-view-helpers'
import { ConversationImages } from './ConversationImages'
import { LoopBreakerBar } from './LoopBreakerBar'
import { NativeInputCard } from './NativeInputCard'
import { PermissionMenu } from './PermissionMenu'
import { ProjectContextMenu } from './ProjectContextMenu'
import { QueueMessageBar } from './QueueMessageBar'
import {
  formatReviewRepairScopeLabel,
  formatReviewRepairSendLabel,
  type ReviewRepairSelection,
} from './ReviewFindingsCard'
import { RunProgressChecklistDock } from './RunProgressChecklist'
import { SessionUsageControl } from './SessionUsageControl'
import { SessionWarningCard } from './SessionWarningCard'
import { SpeedMenu } from './SpeedMenu'
import {
  ComposerTerminalChips,
  resolveTerminalDisplayTitle,
  resolveTerminalMentionSubtitle,
  TerminalStatusBadge,
} from './TerminalAttachments'
import { hasDecisionAnswers } from './useConversation'

export interface CommentEditorState {
  commentId?: string
  draftId: string
  anchor: CommentAnchor
  quote: string
  body: string
}

export function CommentEditorCard({
  editor,
  session,
  textareaRef,
  recoveryLocked,
  disabled,
  saving,
  onChange,
  onSave,
  onClose,
}: {
  editor: CommentEditorState
  session: Pick<CollaborationSession, 'id' | 'parentSessionId'>
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  recoveryLocked: boolean
  disabled: boolean
  saving: boolean
  onChange: (next: CommentEditorState) => void
  onSave: () => Promise<void>
  onClose: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <section
      className="rounded-2xl border border-border bg-surface-raised p-3 shadow-sheet"
      aria-labelledby="comment-editor-title"
      data-pact-comment-editor
    >
      <header className="flex items-start justify-between gap-group">
        <div className="flex min-w-0 items-start gap-2.5">
          <span className="grid size-7 shrink-0 place-items-center rounded-control bg-status-info-muted text-status-info-foreground">
            <MessageSquarePlus aria-hidden="true" className="size-4" strokeWidth={1.75} />
          </span>
          <div className="min-w-0">
            <h2 id="comment-editor-title" className="text-caption font-medium text-primary">
              {editor.commentId
                ? t('conversation.comment_editor.edit_title')
                : t('conversation.comment_editor.new_title')}
            </h2>
            <p
              className="mt-0.5 line-clamp-2 text-caption leading-relaxed text-secondary"
              title={editor.quote}
            >
              {commentSourceLabel(editor.anchor, session, t)} · “{editor.quote}”
            </p>
            {editor.anchor.type === 'unavailable' ? (
              <p className="mt-1 text-caption text-secondary">{editor.anchor.reason}</p>
            ) : null}
          </div>
        </div>
        <button
          className="pact-pressable grid size-7 shrink-0 cursor-pointer place-items-center rounded-control text-secondary hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
          type="button"
          aria-label={t('conversation.comment_editor.close_aria')}
          title={t('common.close')}
          disabled={recoveryLocked}
          onClick={onClose}
        >
          <X aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
        </button>
      </header>
      <div className="mt-2 flex items-end gap-2 rounded-xl bg-surface-muted p-2 focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-focus">
        <textarea
          ref={textareaRef}
          className="field-sizing-content min-h-12 max-h-40 min-w-0 flex-1 resize-none bg-transparent px-1 py-1 text-composer leading-[1.58] text-primary outline-none placeholder:text-tertiary"
          value={editor.body}
          placeholder={t('file.comment.placeholder')}
          aria-label={t('conversation.comment_editor.comment_aria')}
          disabled={recoveryLocked}
          onChange={(event) => onChange({ ...editor, body: event.target.value })}
          onKeyDown={(event) => {
            if (event.key === 'Escape') onClose()
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              void onSave()
            }
          }}
        />
        <button
          className="pact-pressable h-8 shrink-0 cursor-pointer rounded-xl bg-surface-inverse px-3 text-caption font-medium text-inverse hover:opacity-90 disabled:cursor-default disabled:opacity-40"
          type="button"
          disabled={!editor.body.trim() || disabled || saving}
          onClick={() => void onSave()}
        >
          {editor.commentId
            ? saving
              ? t('common.saving')
              : t('file.comment.save')
            : saving
              ? t('conversation.comment_editor.adding')
              : t('file.comment.add')}
        </button>
      </div>
      <p className="mt-2.5 px-1 text-caption text-tertiary">
        {editor.commentId
          ? t('file.comment.shortcut_hint')
          : t('conversation.comment_editor.add_shortcut')}
      </p>
    </section>
  )
}

export function CommentDraftChips({
  draftComments,
  session,
  history,
  recoveryLocked,
  disabled,
  onEditComment,
  onOpenComment,
  onRemoveCommentDraft,
}: {
  draftComments: readonly AnchoredComment[]
  session: Pick<CollaborationSession, 'id' | 'parentSessionId'>
  history: ConversationHistoryControls
  recoveryLocked: boolean
  disabled: boolean
  onEditComment: (comment: AnchoredComment) => void
  onOpenComment: (comment: AnchoredComment) => void
  onRemoveCommentDraft: (commentId: string) => Promise<boolean>
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <>
      {draftComments.length > 0 ? (
        <div
          className="flex max-h-20 w-full flex-wrap gap-1.5 overflow-y-auto px-2 pt-1"
          aria-label={t('conversation.comment_editor.drafts_aria')}
        >
          {draftComments.map((comment) => {
            const collapsedQuote = comment.anchor.quote.replace(/\s+/gu, ' ').trim()
            const draftLabel =
              comment.body.trim() ||
              (collapsedQuote
                ? `“${collapsedQuote}”`
                : t('conversation.comment_editor.quoted_selection'))
            return (
              <span
                key={comment.id}
                className={`inline-flex max-w-64 items-center gap-1 rounded-pill bg-status-info-muted px-2.5 py-1 text-caption text-status-info-foreground ${recoveryLocked ? 'opacity-55' : ''}`}
              >
                <button
                  className="cursor-pointer truncate text-left"
                  type="button"
                  title={
                    comment.anchor.type === 'unavailable'
                      ? `${comment.anchor.reason}${comment.body ? `\n${comment.body}` : ''}`
                      : comment.body.trim() || comment.anchor.quote
                  }
                  disabled={recoveryLocked}
                  onClick={() => onEditComment(comment)}
                >
                  {commentSourceLabel(comment.anchor, session, t)} · {draftLabel}
                </button>
                {comment.anchor.type !== 'unavailable' ? (
                  <button
                    type="button"
                    aria-label={t('conversation.comment_editor.return_source_aria')}
                    title={t('conversation.comment_editor.return_source_title')}
                    disabled={recoveryLocked}
                    onClick={() => onOpenComment(comment)}
                    className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-control hover:bg-status-info/15 focus-visible:outline-2 focus-visible:outline-focus"
                  >
                    <CornerUpLeft aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                  </button>
                ) : null}
                <button
                  className="grid size-4 shrink-0 cursor-pointer place-items-center rounded-full hover:bg-status-info/15"
                  type="button"
                  aria-label={t('conversation.comment_editor.remove_draft_aria')}
                  disabled={disabled}
                  onClick={() => void onRemoveCommentDraft(comment.id)}
                >
                  <X aria-hidden="true" className="size-3" />
                </button>
              </span>
            )
          })}
        </div>
      ) : null}
      {history.draftPage?.hasMore || history.draftPage?.hasEarlier ? (
        <div
          aria-label={t('conversation.comment_editor.draft_pages_aria')}
          className="flex gap-2 px-2 text-caption text-secondary"
        >
          {history.draftPage.hasEarlier ? (
            <button
              type="button"
              disabled={history.draftsLoading}
              onClick={history.firstDraftPage}
              className="min-h-7 cursor-pointer rounded-control px-1.5 hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-45"
            >
              {t('conversation.comment_editor.first_drafts')}
            </button>
          ) : null}
          {history.draftPage.hasMore ? (
            <button
              type="button"
              disabled={history.draftsLoading}
              onClick={history.loadMoreDrafts}
              className="min-h-7 cursor-pointer rounded-control px-1.5 hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-45"
            >
              {t('conversation.comment_editor.more_drafts')}
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  )
}

export interface ArchiveRestoreAction {
  recreateWorktree: boolean
  busy: boolean
  error?: string | undefined
  onRestore: () => void
}

export interface ComposerIslandProps {
  archiveRestore?: ArchiveRestoreAction | undefined
  session: CollaborationSession
  snapshot?: ConversationViewProjection | undefined
  history: ConversationHistoryControls
  visible: boolean
  isSideChat: boolean
  platform?: string | undefined
  planPanelExpanded: boolean
  nativePresentationSuspended: boolean
  visibleSessionIssues?: ConversationViewProjection['sessionIssues']
  stoppingBackgroundRunId?: string | undefined
  stoppingBackgroundInQueue: boolean
  waitingBackgroundIssue?:
    | NonNullable<ConversationViewProjection['sessionIssues']>['agents'][number]
    | undefined
  activeRun?: AgentRun | undefined
  latestRun?: AgentRun | undefined
  runsById: ReadonlyMap<string, AgentRun>
  activePair?: readonly [RuntimeAgentId, RuntimeAgentId] | undefined
  respondingAgentId?: RuntimeAgentId | undefined
  responseInProgress: boolean
  continuationBlocked: boolean
  agentActionsEnabled: boolean
  effectiveMainSyncEnabled: boolean
  sideChatSettingsState?: 'loading' | 'error' | undefined
  composerDisabled: boolean
  disabled: boolean
  commonComposerBlocked: boolean
  mainSyncComposerBlocked: boolean
  recoveryLocked: boolean
  sending: boolean
  stopping: boolean
  showStop: boolean
  stopLabel: string
  showSend: boolean
  hasDraft: boolean
  isBtwReady: boolean
  btwSubmitting: boolean
  isMainRoute: boolean
  hasUnfinishedTask: boolean
  hasReplacement: boolean
  queueEnabled: boolean
  canSteerQueuedInput: boolean
  steerUnavailableReason: string
  inputTakeover: boolean
  decisionTakeover: boolean
  decisionSource?:
    | {
        runId: string
        actor?: RuntimeAgentId | undefined
        messageId?: string | undefined
      }
    | undefined
  decisionKey?: string | undefined
  decisionMessageId?: string | undefined
  decisionReply?: DecisionReplyContext | undefined
  decisionAnswersReady: boolean
  inputGateState?: string | undefined
  incompleteCanAnswer: boolean
  questionDisabled: boolean
  planRecovery?: { runId: string } | undefined
  nativeRequests: ReadonlyArray<ReturnType<typeof nativeInputRequests>[number]>
  nativeQuestions: ReadonlyArray<ReturnType<typeof nativeInputRequests>[number]>
  nativeInputDrafts: ConversationFlow['nativeInputDrafts']
  composer: string
  composerImages: readonly DraftImage[]
  composerTerminals?: readonly ComposerTerminalAttachmentDraft[] | undefined
  projectTerminals?: readonly TerminalSummary[] | undefined
  choosingImages: boolean
  composerMention?: ConversationComposerMention | undefined
  composerReturnedInputOperationId?: string | undefined
  editorValue: ComposerDocument
  pactCommandHint?: string | undefined
  handoffArriveKey?: string | number | undefined
  lastMainSync?: { sideChatId: string; receipt: SideChatSyncMainReceipt } | undefined
  draftComments: readonly AnchoredComment[]
  commentEditorView: ReactNode
  commentDraftsView: ReactNode
  skillComposer: ReturnType<typeof useSkillComposer>
  skillMenuOpen: boolean
  activeSkillId?: string | undefined
  mentionQuery?: MentionQuery | undefined
  filteredMentionOptions: readonly MentionOption[]
  filteredTerminalMentions?: readonly TerminalSummary[] | undefined
  fileMentionHits?: readonly WorkspaceFileSearchHit[] | undefined
  fileMentionsLoading?: boolean | undefined
  fileMentionsStale?: boolean | undefined
  fileMentionsSettled?: boolean | undefined
  mentionListOpen: boolean
  mentionListId: string
  activeMentionIndex: number
  activeMentionId?: string | undefined
  sessionSettingsSaving?: boolean | undefined
  queueDockRef: React.RefObject<HTMLDivElement | null>
  composerRef: React.RefObject<ComposerEditorHandle | null>
  onStopBackground?:
    | ((target: import('@pact/contracts').BackgroundStopTarget) => Promise<boolean>)
    | undefined
  onOpenSetup?: (() => void) | undefined
  onReturnQueueMessageToComposer: (restore: boolean) => Promise<boolean>
  onRespondNativeInput: (input: NativeInputRespond) => Promise<boolean>
  onNativeInputDraftChange: ConversationFlow['setNativeInputDraft']
  onSubmitAnswers: () => Promise<void>
  onRequestStop: () => Promise<boolean>
  onOpenProjectFile: (target: ProjectFileTarget) => void
  onOpenSkillDocument?: ((skill: import('@pact/contracts').SkillSelection) => void) | undefined
  onNotice: (message: string) => void
  onAddComposerImages?: ConversationFlow['addComposerImages'] | undefined
  onChooseComposerImages?: ConversationFlow['chooseComposerImages'] | undefined
  onRemoveComposerImage?: ConversationFlow['removeComposerImage'] | undefined
  onOpenImageGallery: (images: readonly DraftImage[], image: ConversationImage) => void
  onAcceptComposerDocument: (
    document: ComposerDocument,
    cursor: number,
    composing: boolean,
  ) => boolean
  onCursorChanged: (cursor: number) => void
  onUpdateComposer: (value: string, cursor: number, edits?: ComposerEdit[]) => void
  onChooseSkill: (entry: ComposerSkillOption) => void
  onChooseMention: (option: MentionOption) => void
  onChooseTerminalMention?: ((terminal: TerminalSummary) => void) | undefined
  onRemoveComposerTerminalAttachment?: ((terminalId: string) => void) | undefined
  onFocusTerminal?: ((terminalId: string) => void) | undefined
  onChooseFileMention?: ((hit: WorkspaceFileSearchHit) => void) | undefined
  onTriggerMention?: (() => void) | undefined
  onDismissMentionMenu: () => void
  onClearMentionQuery: () => void
  onActiveMentionIndexChange: (updater: number | ((index: number) => number)) => void
  onSubmit: () => Promise<void>
  onOpenBtwSideChat?: ((draft: ComposerDocument) => Promise<boolean>) | undefined
  onSyncToMain?: ConversationFlow['syncToMain'] | undefined
  onViewMainMessage?: ((receipt: SideChatSyncMainReceipt) => void) | undefined
  onDismissMainSync: () => void
  onSaveSessionPermission?: ((input: SessionPermissionSaveInput) => Promise<boolean>) | undefined
  onSaveSessionSpeed?: ((input: SessionSpeedSaveInput) => Promise<boolean>) | undefined
  onOpenSessionSettings?: (() => void) | undefined
  onInputHeightDelta?: ((delta: number) => void) | undefined
  workspaceRecoveryRequired?: boolean | undefined
  recoveringWorkspace?: boolean | undefined
  onRecoverWorkspace?: (() => void) | undefined
  projectName?: string | undefined
  onBindWorktree?:
    | ((sessionId: string, target: SessionCreateWorktreeInput) => Promise<void>)
    | undefined
  onRecreateWorktree?: ((sessionId: string) => Promise<void>) | undefined
  onArchiveSession?: ((sessionId: string) => void) | undefined
  onJumpToSession?: ((sessionId: string) => void) | undefined
  worktreeDelivery?:
    | {
        status?: import('@pact/contracts').WorktreeDeliveryStatus | undefined
        onRefresh?: (() => Promise<unknown>) | undefined
        onOpenModal: (
          mode: import('../project-file/WorktreeDeliveryBar').WorktreeDeliveryModalMode,
        ) => void
        onArchiveAndClean: () => void
      }
    | undefined
  onRespondNativePermission?: (
    operationId: string,
    permissionId: string,
    decision: NativePermissionDecision,
  ) => Promise<boolean>
  activeReviewDock?: ReactNode
  delegationProposalBar?: ReactNode
  collaborationActionBar?: ReactNode
  leadHandoffBar?: ReactNode
  planRecoveryCard?: ReactNode
  runtimePreparation?: import('@pact/contracts').RuntimePreparation | undefined
  runtimeRecoveryBar?: ReactNode
  reviewRepairSelection?: ReviewRepairSelection | undefined
  onClearReviewRepairSelection?: (() => void) | undefined
  fixSubmitting?: boolean | undefined
  sessionUsage?: SessionUsageSnapshot | undefined
  onRefreshSessionUsage?: (() => void) | undefined
  onForkFromUsage?: (() => void) | undefined
  loopBreaker?: LoopBreakerState | undefined
  onRespondLoopBreaker?: ((input: LoopBreakerActionInput) => Promise<boolean>) | undefined
  readOnlyThreadControl?: ComposerReadOnlyThreadControl | undefined
  cleanBriefTargetRoleSlug?: string | undefined
  parallelReadOnlyRoleSlugs?: readonly string[] | undefined
  cleanBriefEnabled?: boolean | undefined
  onToggleCleanBrief?: (() => void) | undefined
  quoteChip?: ComposerQuoteChip | undefined
  onRemoveQuoteChip?: (() => void) | undefined
  remoteConnectionNotice?: React.ReactNode | undefined
}

const EMPTY_FILE_MENTION_HITS: readonly WorkspaceFileSearchHit[] = []
const EMPTY_TERMINAL_ATTACHMENTS: readonly ComposerTerminalAttachmentDraft[] = []
const EMPTY_PROJECT_TERMINALS: readonly TerminalSummary[] = []

export function ComposerIsland(props: ComposerIslandProps): React.JSX.Element {
  return props.archiveRestore || props.session.status === 'archived' ? (
    <ArchivedComposer archiveRestore={props.archiveRestore} />
  ) : (
    <InteractiveComposerIsland {...props} />
  )
}

function ArchivedComposer({
  archiveRestore,
}: Pick<ComposerIslandProps, 'archiveRestore'>): React.JSX.Element {
  const { t } = useI18n()
  return (
    <section className="mx-section mb-section flex shrink-0 flex-wrap items-center justify-between gap-group rounded-card border border-border bg-surface-raised px-section py-3">
      <div className="min-w-0 flex-1 basis-48">
        <p className="font-medium text-primary">{t('conversation.archive.title')}</p>
        <p className="mt-1 text-caption text-secondary">
          {archiveRestore?.recreateWorktree
            ? t('conversation.archive.recreate_description')
            : t('conversation.archive.description')}
        </p>
        {archiveRestore?.error ? (
          <p role="alert" className="mt-1 text-caption text-danger">
            {archiveRestore.error}
          </p>
        ) : null}
      </div>
      {archiveRestore ? (
        <button
          type="button"
          onClick={archiveRestore.onRestore}
          disabled={archiveRestore.busy}
          className="pact-pressable min-h-9 rounded-control bg-surface-inverse px-3 text-caption font-medium text-inverse hover:opacity-85 focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50"
        >
          {archiveRestore.busy
            ? t('conversation.archive.restoring')
            : archiveRestore.recreateWorktree
              ? t('conversation.archive.recreate')
              : t('conversation.archive.restore')}
        </button>
      ) : null}
    </section>
  )
}

function InteractiveComposerIsland({
  session,
  snapshot,
  history,
  visible,
  isSideChat,
  platform,
  planPanelExpanded,
  nativePresentationSuspended,
  visibleSessionIssues,
  stoppingBackgroundRunId,
  stoppingBackgroundInQueue,
  waitingBackgroundIssue,
  activeRun,
  latestRun,
  runsById,
  respondingAgentId,
  responseInProgress,
  continuationBlocked,
  agentActionsEnabled,
  effectiveMainSyncEnabled,
  sideChatSettingsState,
  composerDisabled,
  disabled,
  commonComposerBlocked,
  mainSyncComposerBlocked,
  recoveryLocked,
  sending,
  stopping,
  showStop,
  stopLabel,
  showSend,
  hasDraft,
  isBtwReady,
  btwSubmitting,
  isMainRoute,
  hasUnfinishedTask,
  hasReplacement,
  queueEnabled,
  canSteerQueuedInput,
  steerUnavailableReason,
  inputTakeover,
  decisionTakeover,
  decisionSource,
  decisionKey,
  decisionMessageId,
  decisionReply,
  decisionAnswersReady,
  inputGateState,
  incompleteCanAnswer,
  questionDisabled,
  planRecovery,
  nativeRequests: _nativeRequests,
  nativeQuestions,
  nativeInputDrafts,
  composer,
  composerImages,
  composerTerminals = EMPTY_TERMINAL_ATTACHMENTS,
  projectTerminals = EMPTY_PROJECT_TERMINALS,
  choosingImages,
  composerMention,
  composerReturnedInputOperationId,
  editorValue,
  pactCommandHint,
  handoffArriveKey,
  lastMainSync,
  draftComments,
  commentEditorView,
  commentDraftsView,
  skillComposer,
  skillMenuOpen,
  activeSkillId,
  mentionQuery,
  filteredMentionOptions,
  filteredTerminalMentions = EMPTY_PROJECT_TERMINALS,
  fileMentionHits = EMPTY_FILE_MENTION_HITS,
  fileMentionsLoading = false,
  fileMentionsStale = false,
  fileMentionsSettled = false,
  mentionListOpen,
  mentionListId,
  activeMentionIndex,
  activeMentionId,
  sessionSettingsSaving,
  queueDockRef,
  composerRef,
  onStopBackground,
  onOpenSetup,
  onReturnQueueMessageToComposer,
  onRespondNativeInput,
  onNativeInputDraftChange,
  onSubmitAnswers,
  onRequestStop,
  onOpenProjectFile,
  onOpenSkillDocument,
  onNotice,
  onAddComposerImages,
  onChooseComposerImages,
  onRemoveComposerImage,
  onOpenImageGallery,
  onAcceptComposerDocument,
  onCursorChanged,
  onUpdateComposer,
  onChooseSkill,
  onChooseMention,
  onChooseTerminalMention,
  onRemoveComposerTerminalAttachment,
  onFocusTerminal,
  onChooseFileMention,
  onTriggerMention,
  onDismissMentionMenu,
  onClearMentionQuery,
  onActiveMentionIndexChange,
  onSubmit,
  onOpenBtwSideChat,
  onSyncToMain,
  onViewMainMessage,
  onDismissMainSync,
  onSaveSessionPermission,
  onSaveSessionSpeed,
  onOpenSessionSettings,
  onInputHeightDelta,
  workspaceRecoveryRequired = false,
  recoveringWorkspace = false,
  onRecoverWorkspace,
  projectName,
  onBindWorktree,
  onRecreateWorktree,
  onArchiveSession,
  onJumpToSession,
  worktreeDelivery,
  activeReviewDock,
  delegationProposalBar,
  collaborationActionBar,
  leadHandoffBar,
  planRecoveryCard,
  runtimePreparation,
  runtimeRecoveryBar,
  reviewRepairSelection,
  onClearReviewRepairSelection,
  fixSubmitting = false,
  sessionUsage,
  onRefreshSessionUsage,
  onForkFromUsage,
  loopBreaker,
  onRespondLoopBreaker,
  readOnlyThreadControl,
  cleanBriefTargetRoleSlug: propCleanBriefTargetRoleSlug,
  parallelReadOnlyRoleSlugs: propParallelReadOnlyRoleSlugs,
  cleanBriefEnabled: propCleanBriefEnabled = false,
  onToggleCleanBrief: propOnToggleCleanBrief,
  quoteChip: propQuoteChip,
  onRemoveQuoteChip: propOnRemoveQuoteChip,
  remoteConnectionNotice,
}: ComposerIslandProps): React.JSX.Element {
  const cleanBriefTargetRoleSlug =
    readOnlyThreadControl?.targetRoleSlug ?? propCleanBriefTargetRoleSlug
  const parallelReadOnlyRoleSlugs =
    readOnlyThreadControl?.parallelRoleSlugs ?? propParallelReadOnlyRoleSlugs
  const showCleanBriefToggle = readOnlyThreadControl
    ? readOnlyThreadControl.showCleanBriefToggle
    : Boolean(propCleanBriefTargetRoleSlug && propOnToggleCleanBrief)
  const cleanBriefEnabled = readOnlyThreadControl?.cleanBriefEnabled ?? propCleanBriefEnabled
  const onToggleCleanBrief = readOnlyThreadControl?.onToggleCleanBrief ?? propOnToggleCleanBrief
  const quoteChip = readOnlyThreadControl?.quoteChip ?? propQuoteChip
  const onRemoveQuoteChip = readOnlyThreadControl?.onRemoveQuoteChip ?? propOnRemoveQuoteChip
  const resumableThreads = readOnlyThreadControl?.resumableThreads
  const selectedResumeRunId = readOnlyThreadControl?.selectedResumeRunId
  const selectedResumeThread = readOnlyThreadControl?.selectedResumeThread
  const onSelectResumeRunId = readOnlyThreadControl?.onSelectResumeRunId
  const { t } = useI18n()
  const [imageDropActive, setImageDropActive] = useState(false)
  const [switchingWorkspace, setSwitchingWorkspace] = useState(false)
  const [recreatingWorktree, setRecreatingWorktree] = useState(false)
  const [dismissedArriveKey, setDismissedArriveKey] = useState<string | number | undefined>()
  const [prevMainRoute, setPrevMainRoute] = useState(isMainRoute)
  const [animateSendIcon, setAnimateSendIcon] = useState(false)
  if (prevMainRoute !== isMainRoute) {
    setPrevMainRoute(isMainRoute)
    setAnimateSendIcon(true)
  }
  const focusedArriveKeyRef = useRef<string | number | undefined>(undefined)
  const skillMenuRef = useRef<HTMLDivElement>(null)
  const skillPopoverOpen = useRef(false)
  const mentionMenuRef = useRef<HTMLDivElement>(null)
  const mentionPopoverOpen = useRef(false)
  const composerBoxRef = useRef<HTMLDivElement>(null)
  const composerMenuAnchor = `--pact-composer-menu-${useId().replaceAll(':', '')}`

  const returnedInput = history.window?.view.rebuildInputRecovery
  const queue = snapshot?.queue
  const queuedInput = queue?.input
  const queueActions = history.queueActions
  const effectiveWorktree = snapshot?.session.worktree ?? session.worktree
  const worktreeMissing = effectiveWorktree?.status === 'missing'
  const showRecoveryDim = recoveryLocked && (Boolean(snapshot) || Boolean(history.readError))
  const canSwitchWorkspace =
    !isSideChat &&
    !responseInProgress &&
    session.status !== 'archived' &&
    Boolean(snapshot) &&
    (snapshot?.messages.length ?? 0) === 0 &&
    (snapshot?.runs.length ?? 0) === 0
  const handleBindWorktree = async (target: SessionCreateWorktreeInput): Promise<void> => {
    if (!onBindWorktree || switchingWorkspace) return
    setSwitchingWorkspace(true)
    try {
      await onBindWorktree(session.id, target)
    } finally {
      setSwitchingWorkspace(false)
    }
  }
  const handleRecreateWorktree = async (): Promise<void> => {
    if (!onRecreateWorktree || recreatingWorktree) return
    setRecreatingWorktree(true)
    try {
      await onRecreateWorktree(session.id)
    } finally {
      setRecreatingWorktree(false)
    }
  }
  const handleInsertRoleMention = (slug: string): void => {
    if (composerDisabled || inputTakeover) return
    const currentDoc = composerRef.current?.document() ?? editorValue
    const currentText = currentDoc.text
    const token = `@${slug}`
    const prefixMatch = /^[ \t]*(?:@[a-z0-9][a-z0-9_-]*(?:[ \t]+|$))*/iu.exec(currentText)
    const leadingPrefix = prefixMatch?.[0] ?? ''
    const existingTokens = leadingPrefix.match(/@[a-z0-9][a-z0-9_-]*/giu) ?? []
    if (existingTokens.some((entry) => entry.toLowerCase() === token.toLowerCase())) {
      composerRef.current?.focus()
      return
    }
    const insertAt = leadingPrefix.length
    const needsLeadingSpace = insertAt > 0 && !/[ \t]$/u.test(leadingPrefix)
    const remainder = currentText.slice(insertAt)
    const needsTrailingSpace = remainder.length === 0 || !/^\s/u.test(remainder)
    const insertion = `${needsLeadingSpace ? ' ' : ''}${token}${needsTrailingSpace ? ' ' : ''}`
    const nextText = `${currentText.slice(0, insertAt)}${insertion}${remainder}`
    const nextCursor = insertAt + insertion.length
    composerRef.current?.focus()
    onUpdateComposer(nextText, nextCursor, [{ start: insertAt, end: insertAt, text: insertion }])
  }

  const isHandoffArriving =
    handoffArriveKey !== undefined && handoffArriveKey !== dismissedArriveKey

  useEffect(() => {
    if (handoffArriveKey === undefined || handoffArriveKey === dismissedArriveKey) {
      return undefined
    }
    const timer = window.setTimeout(() => setDismissedArriveKey(handoffArriveKey), 220)
    return () => window.clearTimeout(timer)
  }, [dismissedArriveKey, handoffArriveKey])

  useLayoutEffect(() => {
    if (
      handoffArriveKey === undefined ||
      !visible ||
      composerDisabled ||
      inputTakeover ||
      focusedArriveKeyRef.current === handoffArriveKey
    ) {
      return
    }
    focusedArriveKeyRef.current = handoffArriveKey
    const editor = composerRef.current
    if (!editor) return
    const end = editor.document().text.length
    editor.focus()
    editor.select(end, end)
  }, [composerDisabled, composerRef, handoffArriveKey, inputTakeover, visible])

  const composerMenuKind = skillMenuOpen ? 'skill' : mentionListOpen ? 'mention' : undefined
  useLayoutEffect(() => {
    const menu = composerMenuKind === 'skill' ? skillMenuRef.current : mentionMenuRef.current
    const open = composerMenuKind === 'skill' ? skillPopoverOpen : mentionPopoverOpen
    const box = composerBoxRef.current
    if (!composerMenuKind || !menu || !box) return undefined
    const fit = (): void => {
      menu.style.setProperty(
        '--pact-composer-menu-available-height',
        `${Math.max(0, box.getBoundingClientRect().top - 16)}px`,
      )
    }
    fit()
    menu.showPopover()
    const observer = new ResizeObserver(fit)
    observer.observe(box)
    window.addEventListener('resize', fit)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', fit)
      if (open.current && menu.isConnected) menu.hidePopover()
    }
  }, [composerMenuKind])

  useLayoutEffect(() => {
    if (activeSkillId && skillComposer.revealActive)
      skillMenuRef.current?.querySelector<HTMLElement>(`#skill-${activeSkillId}`)?.scrollIntoView({
        block: 'nearest',
        behavior: 'instant',
      })
  }, [activeSkillId, skillComposer.revealActive])

  const suppressedUnconfirmedRoleIds = useMemo(() => {
    if (isSideChat || !delegationProposalBar) return undefined
    const roleIds = new Set<string>()
    for (const entry of snapshot?.delegations ?? []) {
      if (
        entry.status === 'awaiting_approval' &&
        entry.clarification?.status !== 'pending_user' &&
        entry.approvalPrompt?.unconfirmedPriorWrite
      ) {
        roleIds.add(entry.targetRoleId)
      }
    }
    return roleIds.size > 0 ? roleIds : undefined
  }, [delegationProposalBar, isSideChat, snapshot?.delegations])

  return (
    <div
      data-pact-surface
      className="pact-conversation-input-dock relative shrink-0 bg-surface px-section pt-3 pb-4"
    >
      <div
        aria-hidden="true"
        className="pact-composer-dock-fade pointer-events-none absolute inset-x-0 -top-5 h-5"
      />
      <div className={`pact-input-dock-inner mx-auto flex ${CONVERSATION_WIDTH} flex-col gap-2`}>
        {remoteConnectionNotice}
        {runtimeRecoveryBar}
        {worktreeMissing && effectiveWorktree ? (
          <section
            aria-label={t('conversation.composer.worktree_recovery_aria')}
            data-pact-worktree-missing-banner
            className="rounded-control bg-status-warning-muted px-group py-3 text-caption text-status-warning-foreground"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <h3 className="flex items-center gap-2 font-medium">
                  <TriangleAlert
                    aria-hidden="true"
                    className="size-4 shrink-0"
                    strokeWidth={1.75}
                  />
                  {t('conversation.composer.worktree_missing_title')}
                </h3>
                <p className="mt-1 leading-relaxed opacity-90">
                  {(() => {
                    const [beforePath, afterPath = ''] = t(
                      'conversation.composer.worktree_missing_body',
                      { path: '\uE000', branch: '\uE001' },
                    ).split('\uE000')
                    const [between, afterBranch = ''] = afterPath.split('\uE001')
                    return (
                      <>
                        {beforePath}
                        <span className="font-mono">{effectiveWorktree.canonicalPath}</span>
                        {between}
                        <span className="font-mono">{effectiveWorktree.branchName}</span>
                        {afterBranch}
                      </>
                    )
                  })()}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {onArchiveSession && !isSideChat ? (
                  <button
                    type="button"
                    disabled={recreatingWorktree || responseInProgress}
                    onClick={() => onArchiveSession(session.id)}
                    className="h-8 cursor-pointer rounded-control border border-current/30 px-3 text-caption font-medium hover:bg-surface-raised/30 focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-45"
                  >
                    {t('conversation.composer.archive_session')}
                  </button>
                ) : null}
                {onRecreateWorktree ? (
                  <button
                    type="button"
                    disabled={recreatingWorktree || responseInProgress}
                    onClick={() => void handleRecreateWorktree()}
                    className="pact-pressable inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control bg-surface-inverse px-3 text-caption font-medium text-inverse hover:opacity-90 focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
                  >
                    {recreatingWorktree ? (
                      <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
                    ) : null}
                    {recreatingWorktree
                      ? t('conversation.composer.recreating')
                      : t('conversation.composer.recreate_worktree')}
                  </button>
                ) : null}
              </div>
            </div>
          </section>
        ) : null}
        {workspaceRecoveryRequired && onRecoverWorkspace ? (
          <section
            aria-label={t('conversation.composer.workspace_recovery_aria')}
            data-pact-workspace-recovery-banner
            className="rounded-control bg-status-warning-muted px-group py-3 text-caption text-status-warning-foreground"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h3 className="flex items-center gap-2 font-medium">
                  <TriangleAlert
                    aria-hidden="true"
                    className="size-4 shrink-0"
                    strokeWidth={1.75}
                  />
                  {t('conversation.composer.workspace_recovery_title')}
                </h3>
                <p className="mt-1 leading-relaxed opacity-90">
                  {t('conversation.composer.workspace_recovery_desc')}
                </p>
              </div>
              <button
                type="button"
                disabled={recoveringWorkspace || responseInProgress}
                onClick={onRecoverWorkspace}
                className="pact-pressable shrink-0 cursor-pointer rounded-lg bg-surface-inverse px-3 py-1.5 text-caption font-medium text-inverse hover:opacity-90 focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
              >
                {recoveringWorkspace
                  ? t('common.checking')
                  : t('conversation.composer.restore_snapshot')}
              </button>
            </div>
          </section>
        ) : null}

        {visibleSessionIssues && visibleSessionIssues.agents.length > 0 ? (
          <SessionWarningCard
            value={visibleSessionIssues}
            enabled={agentActionsEnabled}
            suppressedUnconfirmedRoleIds={suppressedUnconfirmedRoleIds}
            stoppingBackgroundRunId={stoppingBackgroundRunId}
            onStopBackground={onStopBackground}
            onOpenSetup={onOpenSetup}
            onNotice={onNotice}
          />
        ) : null}

        <div ref={queueDockRef} className="pact-queued-input flex min-h-0 flex-col">
          {queue && queueActions ? (
            <QueueMessageBar
              queue={queue}
              pending={queueActions.pending}
              disabled={composerDisabled || sending}
              canResume={!continuationBlocked}
              backgroundStatus={
                stoppingBackgroundInQueue
                  ? 'stopping'
                  : waitingBackgroundIssue?.resultDisposition === 'incomplete'
                    ? 'waiting_incomplete'
                    : waitingBackgroundIssue
                      ? 'waiting'
                      : undefined
              }
              showSteer={
                activeRun?.status === 'running' &&
                !activeRun.collaboration &&
                !hasUnfinishedTask &&
                !queuedInput?.workflowCommand
              }
              canSteer={!inputTakeover && !stopping && canSteerQueuedInput}
              steerUnavailableReason={
                inputTakeover ? t('conversation.steer.resolve_first') : steerUnavailableReason
              }
              respondingAgentId={respondingAgentId}
              sessionSettings={session.settings}
              respondingRoleLabel={
                activeRun ? resolveSessionRoleLabel(session.settings, activeRun, { t }) : undefined
              }
              onSteer={queueActions.steer}
              onRemove={queueActions.remove}
              onEdit={inputTakeover ? undefined : () => onReturnQueueMessageToComposer(false)}
              onResume={queueActions.resume}
              onSetEnabled={queueActions.setEnabled}
            />
          ) : null}

          {delegationProposalBar}

          <InputReplacement
            key={session.id}
            onHeightDelta={onInputHeightDelta}
            replacement={
              nativeQuestions.length
                ? {
                    key: `native:${nativeQuestions.map(({ request }) => `${request.operationId}:${request.id}`).join(':')}`,
                    content: (
                      <div className="max-h-[min(60vh,36rem)] space-y-2 overflow-auto">
                        {nativeQuestions.map((interaction) => {
                          const { agentId, request } = interaction
                          const requestRun =
                            (request.operationId ? runsById.get(request.operationId) : undefined) ??
                            (activeRun?.id === request.operationId ? activeRun : undefined)
                          return (
                            <NativeInputCard
                              key={`${request.operationId}:${request.id}`}
                              request={request}
                              agentId={agentId}
                              speakerLabel={resolveSessionRoleLabel(
                                session.settings,
                                {
                                  agentId,
                                  roleId: interaction.roleId ?? requestRun?.roleId,
                                  roleSlug: interaction.roleSlug ?? requestRun?.roleSlug,
                                  roleDisplayName:
                                    interaction.roleDisplayName ?? requestRun?.roleDisplayName,
                                },
                                { t },
                              )}
                              onRespond={onRespondNativeInput}
                              draft={nativeInputDrafts[request.id]}
                              onDraftChange={onNativeInputDraftChange}
                            />
                          )
                        })}
                      </div>
                    ),
                  }
                : decisionTakeover && decisionSource
                  ? {
                      key: planRecovery
                        ? `recovery:${planRecovery.runId}`
                        : decisionReply
                          ? `question:${decisionKey}`
                          : `processing:${decisionKey}`,
                      content: planRecovery ? (
                        (planRecoveryCard ?? (
                          <section
                            aria-label={t('conversation.composer.plan_recovery_required')}
                            className="rounded-2xl border border-border-strong bg-surface-raised px-group py-panel text-caption shadow-island"
                          >
                            <p className="font-medium text-primary">
                              {t('conversation.composer.plan_recovery_required')}
                            </p>
                            <p className="mt-1 text-secondary">
                              {t('conversation.composer.plan_recovery_desc')}
                            </p>
                          </section>
                        ))
                      ) : decisionReply ? (
                        <div className="space-y-2">
                          {inputGateState === 'incomplete' ? (
                            <p role="status" className="px-group text-caption text-secondary">
                              {incompleteCanAnswer
                                ? t('conversation.composer.reply_unconfirmed_can_answer')
                                : t('conversation.composer.reply_needs_recovery')}
                            </p>
                          ) : null}
                          <CollaborationQuestionCard
                            key={decisionKey}
                            sessionId={session.id}
                            runId={decisionSource.runId}
                            messageId={decisionMessageId}
                            actor={
                              decisionSource.actor ?? runsById.get(decisionSource.runId)?.agentId
                            }
                            speakerLabel={(() => {
                              const decisionRun = runsById.get(decisionSource.runId)
                              const decisionStage = decisionRun?.collaboration?.stage
                              return resolveSessionRoleLabel(
                                session.settings,
                                decisionRun ?? { agentId: decisionSource.actor },
                                {
                                  preferAdvisor:
                                    decisionStage === 'plan_review' ||
                                    decisionStage === 'code_review',
                                  t,
                                },
                              )
                            })()}
                            decision={decisionReply}
                            draft={history.decisionDraft}
                            onDraftChange={history.setDecisionDraft}
                            onClearDraft={history.clearDecisionDraft}
                            onSubmit={() => void onSubmitAnswers()}
                            canSubmit={decisionAnswersReady}
                            disabled={questionDisabled}
                            onOpenProjectFile={onOpenProjectFile}
                          />
                        </div>
                      ) : (
                        <section
                          aria-label={t('conversation.composer.answer_progress_aria')}
                          className="flex items-center gap-group rounded-2xl border border-border-strong bg-surface-raised px-group py-panel text-caption shadow-island"
                        >
                          <LoaderCircle
                            aria-hidden="true"
                            className="size-4 shrink-0 animate-spin text-secondary motion-reduce:animate-none"
                          />
                          <div className="min-w-0 flex-1">
                            <p className="font-medium text-primary">
                              {inputGateState === 'queued'
                                ? t('conversation.composer.answers_queued')
                                : responseInProgress
                                  ? t('conversation.composer.processing_answers')
                                  : t('conversation.composer.answers_sent')}
                            </p>
                            <p className="mt-1 text-secondary">
                              {t('conversation.composer.draft_kept_until_resolved')}
                            </p>
                          </div>
                          {showStop ? (
                            <button
                              type="button"
                              disabled={stopping}
                              onClick={() => void onRequestStop()}
                              className="pact-pressable min-h-8 cursor-pointer rounded-xl px-3 font-medium text-primary hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus"
                            >
                              {stopping
                                ? t('conversation.stop.stopping')
                                : t('conversation.composer.stop')}
                            </button>
                          ) : null}
                        </section>
                      ),
                    }
                  : undefined
            }
          >
            <div className="pact-ordinary-input-stack flex flex-col gap-2">
              {!isSideChat && !planPanelExpanded && !inputTakeover && activeRun ? (
                <RunProgressChecklistDock
                  run={activeRun}
                  hasPrioritySibling={Boolean(
                    commentEditorView ||
                    activeReviewDock ||
                    delegationProposalBar ||
                    collaborationActionBar ||
                    leadHandoffBar ||
                    (loopBreaker && loopBreaker.status !== 'healthy'),
                  )}
                />
              ) : null}

              {!planPanelExpanded ? commentEditorView : null}

              {!planPanelExpanded ? activeReviewDock : null}

              {!planPanelExpanded && !delegationProposalBar ? collaborationActionBar : null}

              {!planPanelExpanded && !delegationProposalBar && !collaborationActionBar
                ? leadHandoffBar
                : null}

              {skillComposer.warning ? (
                <div
                  id={`skill-warning-${session.id}`}
                  role="alert"
                  className="flex items-start gap-2 rounded-xl border border-status-danger/30 bg-status-danger-muted px-3 py-2 text-caption text-status-danger-foreground"
                >
                  <TriangleAlert
                    aria-hidden="true"
                    className="mt-0.5 size-3.5 shrink-0"
                    strokeWidth={1.75}
                  />
                  <span>{skillComposer.warning}</span>
                </div>
              ) : null}

              {queue?.returnedInput &&
              queueActions &&
              composerReturnedInputOperationId !== queue.returnedInput.operationId ? (
                <button
                  type="button"
                  className="pact-pressable min-h-7 cursor-pointer self-start rounded-control px-2 text-caption font-medium text-secondary hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
                  disabled={composerDisabled || sending || stopping || queueActions.pending}
                  title={t('conversation.composer.restore_returned_title')}
                  onClick={() => void onReturnQueueMessageToComposer(true)}
                >
                  {history.restoringInput
                    ? t('conversation.composer.restoring')
                    : t('conversation.composer.restore_returned')}
                </button>
              ) : null}

              {isSideChat && lastMainSync?.sideChatId === session.id ? (
                <div
                  role="status"
                  className="pact-side-chat-sync-bar flex items-center justify-between gap-2 rounded-xl border border-border bg-surface-raised px-3 py-1.5 text-caption"
                >
                  <span className="flex min-w-0 items-center gap-1.5 text-secondary">
                    <Check
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-status-ready"
                      strokeWidth={1.75}
                    />
                    <span className="truncate">
                      {lastMainSync.receipt.disposition === 'queued'
                        ? t('conversation.composer.sent_to_main_queued')
                        : t('conversation.composer.sent_to_main')}
                    </span>
                  </span>
                  <div className="flex shrink-0 items-center gap-2">
                    {onViewMainMessage ? (
                      <button
                        type="button"
                        className="cursor-pointer font-medium text-focus hover:underline focus-visible:outline-2 focus-visible:outline-focus"
                        onClick={() => onViewMainMessage(lastMainSync.receipt)}
                      >
                        {t('conversation.composer.view')}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      aria-label={t('conversation.composer.dismiss_main_sync_aria')}
                      className="grid size-5 cursor-pointer place-items-center rounded-control text-tertiary hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
                      onClick={onDismissMainSync}
                    >
                      <X aria-hidden="true" className="size-3" strokeWidth={1.75} />
                    </button>
                  </div>
                </div>
              ) : null}

              {!planPanelExpanded && loopBreaker && onRespondLoopBreaker ? (
                <LoopBreakerBar
                  sessionId={session.id}
                  state={loopBreaker}
                  responseInProgress={responseInProgress}
                  stopping={stopping}
                  disabled={recoveryLocked || inputTakeover || !agentActionsEnabled}
                  onSteer={() => composerRef.current?.focus()}
                  onStop={onRequestStop}
                  onRespond={onRespondLoopBreaker}
                />
              ) : null}

              {!planPanelExpanded &&
              (showCleanBriefToggle ||
                (parallelReadOnlyRoleSlugs && parallelReadOnlyRoleSlugs.length >= 2) ||
                (cleanBriefTargetRoleSlug &&
                  ((resumableThreads && resumableThreads.length > 0) || selectedResumeThread) &&
                  onSelectResumeRunId)) ? (
                <ComposerCleanBriefStrip
                  roleSlug={cleanBriefTargetRoleSlug}
                  parallelRoleSlugs={parallelReadOnlyRoleSlugs}
                  showCleanBriefToggle={showCleanBriefToggle}
                  enabled={cleanBriefEnabled}
                  disabled={composerDisabled || sending || inputTakeover}
                  onToggle={onToggleCleanBrief ?? (() => undefined)}
                  resumableThreads={resumableThreads}
                  selectedResumeRunId={selectedResumeRunId}
                  selectedResumeThread={selectedResumeThread}
                  onSelectResumeRunId={onSelectResumeRunId}
                />
              ) : null}

              <div
                ref={composerBoxRef}
                style={{ anchorName: composerMenuAnchor }}
                className={`pact-composer-box pact-silk-surface relative flex flex-col gap-1.5 rounded-2xl border border-border-strong bg-surface-raised p-2.5 shadow-island focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-focus ${isHandoffArriving ? 'pact-composer-handoff-arrive' : ''} ${showRecoveryDim ? 'opacity-60' : ''} ${imageDropActive ? 'outline-2 outline-focus outline-offset-4' : ''}`}
                onDragEnter={(event) => {
                  if (
                    !composerDisabled &&
                    !inputTakeover &&
                    event.dataTransfer.types.includes('Files')
                  ) {
                    event.preventDefault()
                    setImageDropActive(true)
                  }
                }}
                onDragOver={(event) => {
                  if (
                    !composerDisabled &&
                    !inputTakeover &&
                    event.dataTransfer.types.includes('Files')
                  ) {
                    event.preventDefault()
                    event.dataTransfer.dropEffect = 'copy'
                  }
                }}
                onDragLeave={(event) => {
                  if (
                    !event.currentTarget.contains(
                      event.relatedTarget instanceof Node ? event.relatedTarget : null,
                    )
                  )
                    setImageDropActive(false)
                }}
                onDropCapture={(event) => {
                  setImageDropActive(false)
                  if (
                    event.dataTransfer.files.length &&
                    onAddComposerImages &&
                    !composerDisabled &&
                    !inputTakeover
                  ) {
                    event.preventDefault()
                    event.stopPropagation()
                    void onAddComposerImages([...event.dataTransfer.files])
                  }
                }}
                aria-disabled={recoveryLocked}
              >
                <div className="pact-composer-editing flex min-h-16 w-full flex-col gap-1.5">
                  {!planPanelExpanded && reviewRepairSelection ? (
                    <div
                      className="flex w-full flex-wrap items-center gap-1.5 px-2 pt-1"
                      aria-label={t('conversation.composer.selected_findings_aria')}
                    >
                      <span
                        data-pact-repair-scope-chip
                        className={`inline-flex items-center gap-1.5 rounded-pill px-2.5 py-1 text-caption font-medium ${speakerCrestClasses(reviewRepairSelection.repairActor)}`}
                      >
                        <span>
                          {formatReviewRepairScopeLabel(reviewRepairSelection, t)} ·{' '}
                          {resolveSessionRoleLabel(
                            session.settings,
                            { agentId: reviewRepairSelection.repairActor },
                            { t },
                          )}
                        </span>
                        {onClearReviewRepairSelection ? (
                          <button
                            type="button"
                            aria-label={t('conversation.composer.clear_selected_findings_aria')}
                            disabled={disabled || fixSubmitting}
                            onClick={onClearReviewRepairSelection}
                            className="grid size-4 shrink-0 cursor-pointer place-items-center rounded-full hover:bg-black/10 dark:hover:bg-white/15"
                          >
                            <X aria-hidden="true" className="size-3" />
                          </button>
                        ) : null}
                      </span>
                    </div>
                  ) : null}
                  {!planPanelExpanded ? commentDraftsView : null}

                  {returnedInput ? (
                    <div className="mb-1 flex flex-wrap items-center gap-2 px-2 text-caption text-secondary">
                      <span>
                        {history.restoringInput
                          ? t('conversation.composer.restoring_unsent')
                          : returnedInput.state === 'installed' &&
                              (composer ||
                                composerImages.length ||
                                composerTerminals.length ||
                                draftComments.length)
                            ? t('conversation.composer.unsent_restored')
                            : t('conversation.composer.unsent_available')}
                      </span>
                      <span>
                        ·{' '}
                        {returnedInput.route.type === 'all'
                          ? `${resolveSessionRoleLabel(session.settings, { agentId: returnedInput.route.firstAgentId }, { t })} → ${resolveSessionRoleLabel(session.settings, { agentId: returnedInput.route.secondAgentId }, { t })}`
                          : resolveSessionRoleLabel(
                              session.settings,
                              { agentId: returnedInput.route.agentId },
                              { t },
                            )}
                      </span>
                      {returnedInput.state === 'pending' ||
                      (!composer &&
                        !composerImages.length &&
                        !composerTerminals.length &&
                        !hasDecisionAnswers(history.decisionDraft)) ? (
                        <>
                          <button
                            type="button"
                            className="cursor-pointer rounded-control px-2 py-1 text-primary hover:bg-surface-muted disabled:cursor-default disabled:opacity-40"
                            disabled={Boolean(
                              composer ||
                              hasDecisionAnswers(history.decisionDraft) ||
                              composerImages.length ||
                              composerTerminals.length ||
                              composerMention ||
                              draftComments.some(
                                (comment) => !returnedInput.commentIds.includes(comment.id),
                              ) ||
                              history.restoringInput ||
                              history.draftsLoading,
                            )}
                            onClick={() => void history.restoreReturnedInput?.()}
                          >
                            {t('conversation.composer.restore_to_input')}
                          </button>
                          {returnedInput.state === 'pending' ? (
                            <button
                              type="button"
                              className="cursor-pointer rounded-control px-2 py-1 hover:bg-surface-muted disabled:cursor-default disabled:opacity-40"
                              disabled={Boolean(history.restoringInput)}
                              onClick={() => void history.discardReturnedInput?.()}
                            >
                              {t('terminal.dismiss')}
                            </button>
                          ) : null}
                          {returnedInput.state === 'pending' &&
                          (composer ||
                            composerImages.length ||
                            composerTerminals.length ||
                            composerMention ||
                            draftComments.length) ? (
                            <span>{t('conversation.composer.sending_replaces_returned')}</span>
                          ) : null}
                        </>
                      ) : null}
                    </div>
                  ) : null}

                  <ComposerTerminalChips
                    attachments={composerTerminals}
                    projectTerminals={projectTerminals}
                    disabled={composerDisabled || sending}
                    onRemove={(terminalId) => onRemoveComposerTerminalAttachment?.(terminalId)}
                    onFocusTerminal={onFocusTerminal}
                  />

                  {!planPanelExpanded && quoteChip ? (
                    <ComposerQuoteChipBar
                      quoteChip={quoteChip}
                      disabled={composerDisabled || sending || inputTakeover}
                      onRemoveQuoteChip={onRemoveQuoteChip}
                    />
                  ) : null}

                  <ConversationImages
                    sessionId={session.id}
                    images={composerImages}
                    draft
                    disabled={composerDisabled}
                    onOpen={(image) => onOpenImageGallery(composerImages, image)}
                    onRemove={onRemoveComposerImage}
                  />

                  <ComposerEditor
                    editorRef={composerRef}
                    value={editorValue}
                    allowPactCommands={!isSideChat}
                    onChange={onAcceptComposerDocument}
                    admitEdit={history.admitComposerEdit}
                    onCursor={onCursorChanged}
                    onSkillOpen={(skill) => onOpenSkillDocument?.(skill)}
                    onFileMentionOpen={(path) => onOpenProjectFile({ path })}
                    onNotice={onNotice}
                    onImages={
                      onAddComposerImages ? (files) => void onAddComposerImages(files) : undefined
                    }
                    expanded={mentionListOpen || Boolean(skillComposer.query)}
                    controls={
                      skillComposer.query
                        ? `skills-${session.id}`
                        : mentionListOpen
                          ? mentionListId
                          : undefined
                    }
                    describedBy={skillComposer.warning ? `skill-warning-${session.id}` : undefined}
                    activeDescendant={
                      skillComposer.query && skillComposer.options[skillComposer.active]
                        ? `skill-${skillComposer.options[skillComposer.active]!.id}`
                        : activeMentionId
                    }
                    placeholder={
                      isSideChat && sideChatSettingsState === 'loading'
                        ? t('conversation.empty.loading_side_chat')
                        : reviewRepairSelection && agentActionsEnabled
                          ? t('conversation.composer.placeholder_repair', {
                              role: resolveSessionRoleLabel(
                                session.settings,
                                { agentId: reviewRepairSelection.repairActor },
                                { t },
                              ),
                            })
                          : agentActionsEnabled
                            ? resolveComposerIdlePlaceholder(snapshot, responseInProgress, t)
                            : isSideChat && effectiveMainSyncEnabled
                              ? t('conversation.composer.placeholder_main_only')
                              : t('conversation.composer.placeholder_paused')
                    }
                    disabled={composerDisabled || inputTakeover}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                        event.preventDefault()
                        void onSubmit()
                        return
                      }
                      const editingDocument = composerRef.current?.document() ?? editorValue
                      const selectedMention = editingDocument.mention
                      const range = composerRef.current?.selection() ?? { start: 0, end: 0 }
                      if (skillComposer.query) {
                        if (event.key === 'Escape') {
                          event.preventDefault()
                          skillComposer.close()
                          return
                        }
                        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                          event.preventDefault()
                          const next = skillComposer.active + (event.key === 'ArrowDown' ? 1 : -1)
                          const current = skillComposer.options[skillComposer.active]
                          if (
                            event.key === 'ArrowUp' &&
                            current &&
                            current.agentId !== 'pact' &&
                            (skillComposer.pages[current.agentId]?.startOffset ?? 0) > 0 &&
                            skillComposer.options[next]?.agentId !== current.agentId
                          ) {
                            void skillComposer.more(current.agentId, true)
                            return
                          }
                          if (
                            event.key === 'ArrowDown' &&
                            current &&
                            current.agentId !== 'pact' &&
                            skillComposer.pages[current.agentId]?.nextOffset != null &&
                            skillComposer.options[next]?.agentId !== current.agentId
                          )
                            void skillComposer.more(current.agentId)
                          else if (next >= skillComposer.options.length && skillComposer.hasMore)
                            void skillComposer.more()
                          else
                            skillComposer.setActive(
                              Math.max(0, Math.min(skillComposer.options.length - 1, next)),
                            )
                          return
                        }
                        if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey) {
                          // Keep keyboard intent in the Composer while a filtered page is arriving.
                          event.preventDefault()
                          const entry = skillComposer.options[skillComposer.active]
                          if (entry) onChooseSkill(entry)
                          return
                        }
                      }
                      if (
                        selectedMention &&
                        range.start === range.end &&
                        ((event.key === 'Backspace' && range.start === selectedMention.end) ||
                          (event.key === 'Delete' && range.start === selectedMention.start))
                      ) {
                        event.preventDefault()
                        const trailingSpace =
                          editingDocument.text[selectedMention.end] === ' ' ? 1 : 0
                        const next = `${editingDocument.text.slice(0, selectedMention.start)}${editingDocument.text.slice(selectedMention.end + trailingSpace)}`
                        const cursor = selectedMention.start
                        onUpdateComposer(next, cursor, [
                          {
                            start: selectedMention.start,
                            end: selectedMention.end + trailingSpace,
                            text: '',
                          },
                        ])
                        onClearMentionQuery()
                        return
                      }
                      if (
                        range.start === range.end &&
                        (event.key === 'Backspace' || event.key === 'Delete')
                      ) {
                        const fileAtoms = extractComposerFileMentions(editingDocument.text, {
                          requireTrailingSpace: true,
                        })
                        const hitAtom = fileAtoms.find((atom) => {
                          const hasTrailingSpace = editingDocument.text[atom.end] === ' '
                          if (event.key === 'Backspace') {
                            return (
                              range.start === atom.end ||
                              (hasTrailingSpace && range.start === atom.end + 1)
                            )
                          }
                          return range.start === atom.start
                        })
                        if (hitAtom) {
                          event.preventDefault()
                          const trailingSpace = editingDocument.text[hitAtom.end] === ' ' ? 1 : 0
                          const removeEnd = hitAtom.end + trailingSpace
                          const next = `${editingDocument.text.slice(0, hitAtom.start)}${editingDocument.text.slice(removeEnd)}`
                          onUpdateComposer(next, hitAtom.start, [
                            { start: hitAtom.start, end: removeEnd, text: '' },
                          ])
                          onClearMentionQuery()
                          return
                        }
                      }
                      const totalMentionItems =
                        filteredMentionOptions.length +
                        filteredTerminalMentions.length +
                        fileMentionHits.length
                      if (mentionQuery && mentionListOpen) {
                        if (event.key === 'Escape') {
                          event.preventDefault()
                          onDismissMentionMenu()
                          return
                        }
                        if (
                          (event.key === 'ArrowDown' || event.key === 'ArrowUp') &&
                          totalMentionItems > 0
                        ) {
                          event.preventDefault()
                          const direction = event.key === 'ArrowDown' ? 1 : -1
                          onActiveMentionIndexChange((index) => {
                            const next = (index + direction + totalMentionItems) % totalMentionItems
                            window.requestAnimationFrame(() => {
                              const el = mentionMenuRef.current?.querySelector<HTMLElement>(
                                `[data-mention-index="${next}"]`,
                              )
                              el?.scrollIntoView?.({ block: 'nearest' })
                            })
                            return next
                          })
                          return
                        }
                        if (
                          (event.key === 'Enter' || event.key === 'Tab') &&
                          !event.shiftKey &&
                          totalMentionItems > 0
                        ) {
                          event.preventDefault()
                          const terminalStart = filteredMentionOptions.length
                          const fileStart = terminalStart + filteredTerminalMentions.length
                          if (activeMentionIndex < terminalStart) {
                            const option = filteredMentionOptions[activeMentionIndex]
                            if (option) onChooseMention(option)
                          } else if (activeMentionIndex < fileStart) {
                            const terminalOption =
                              filteredTerminalMentions[activeMentionIndex - terminalStart]
                            if (terminalOption) onChooseTerminalMention?.(terminalOption)
                          } else if (!fileMentionsStale) {
                            const fileHit = fileMentionHits[activeMentionIndex - fileStart]
                            if (fileHit) onChooseFileMention?.(fileHit)
                          }
                          return
                        }
                      }
                      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
                        if (
                          !isBtwReady &&
                          !isMainRoute &&
                          responseInProgress &&
                          !queueEnabled &&
                          !hasUnfinishedTask
                        )
                          return
                        event.preventDefault()
                        void onSubmit()
                      }
                    }}
                  />
                </div>

                {pactCommandHint ? (
                  <p className="px-2 pb-1 text-caption text-tertiary">{pactCommandHint}</p>
                ) : null}

                <div className="pact-composer-send-row relative flex items-center justify-between">
                  <div
                    ref={skillMenuRef}
                    popover="auto"
                    style={{ positionAnchor: composerMenuAnchor }}
                    onBeforeToggle={(event) => {
                      skillPopoverOpen.current = event.newState === 'open'
                      if (event.newState === 'closed' && skillComposer.query) skillComposer.close()
                    }}
                    id={`skills-${session.id}`}
                    role="listbox"
                    aria-label={t('conversation.composer.native_skills_aria')}
                    aria-hidden={!skillMenuOpen}
                    aria-busy={skillComposer.loading}
                    inert={!skillMenuOpen}
                    data-open={skillMenuOpen}
                    className="pact-skill-menu overflow-y-auto rounded-panel border border-border bg-menu-surface p-1.5 shadow-popover"
                  >
                    {skillComposer.pactOptions.length > 0 ? (
                      <>
                        <p className="px-2.5 pt-2 pb-1 text-caption font-medium text-tertiary">
                          Pact
                        </p>
                        {skillComposer.pactOptions.map((entry) => {
                          const index = skillComposer.options.indexOf(entry)
                          return (
                            <button
                              key={entry.id}
                              id={`skill-${entry.id}`}
                              type="button"
                              role="option"
                              aria-selected={index === skillComposer.active}
                              className={`flex min-h-10 w-full cursor-pointer items-center gap-2 rounded-control px-2.5 py-1.5 text-left text-caption ${index === skillComposer.active ? 'bg-surface-muted text-primary' : 'text-secondary hover:bg-surface-muted'}`}
                              onMouseEnter={() => skillComposer.setActive(index, false)}
                              onMouseDown={(event) => event.preventDefault()}
                              onClick={() => onChooseSkill(entry)}
                            >
                              <BookOpen
                                aria-hidden="true"
                                className="size-4 shrink-0"
                                strokeWidth={1.75}
                              />
                              <span className="min-w-0 flex-1">
                                <span className="block font-medium text-primary">{entry.name}</span>
                                <span className="block text-tertiary">{entry.description}</span>
                              </span>
                              <span className="text-tertiary">Pact</span>
                            </button>
                          )
                        })}
                      </>
                    ) : null}
                    {skillComposer.agents.map((agent) => (
                      <Fragment key={agent}>
                        <p className="px-2.5 pt-2 pb-1 text-caption font-medium text-tertiary">
                          {agentName(agent)}
                        </p>
                        {skillComposer.visibleOptions
                          .filter((entry) => entry.agentId === agent)
                          .map((entry) => {
                            const index = skillComposer.options.indexOf(entry)
                            return (
                              <button
                                key={entry.id}
                                id={`skill-${entry.id}`}
                                type="button"
                                role="option"
                                aria-selected={index === skillComposer.active}
                                className={`flex min-h-10 w-full cursor-pointer items-center gap-2 rounded-control px-2.5 py-1.5 text-left text-caption ${index === skillComposer.active ? 'bg-surface-muted text-primary' : 'text-secondary hover:bg-surface-muted'}`}
                                onMouseEnter={() => skillComposer.setActive(index, false)}
                                onMouseDown={(event) => event.preventDefault()}
                                onClick={() => onChooseSkill(entry)}
                              >
                                <span className="min-w-0 flex-1">
                                  <span className="block truncate font-medium text-primary">
                                    /{entry.name}
                                    {entry.argumentHint ? (
                                      <span className="ml-2 font-normal text-tertiary">
                                        {entry.argumentHint}
                                      </span>
                                    ) : null}
                                  </span>
                                  <span
                                    className="block truncate text-tertiary"
                                    title={entry.description}
                                  >
                                    {entry.description}
                                  </span>
                                </span>
                                <span className="shrink-0 text-tertiary">
                                  {entry.source === 'native'
                                    ? t('conversation.composer.skill_source_native')
                                    : entry.source[0]!.toUpperCase() + entry.source.slice(1)}
                                </span>
                              </button>
                            )
                          })}
                        {skillComposer.errors[agent] ? (
                          <p className="px-2.5 py-2 text-caption text-secondary">
                            {skillComposer.errors[agent]}
                          </p>
                        ) : null}
                        {!skillComposer.loading &&
                        !skillComposer.errors[agent] &&
                        !skillComposer.pages[agent]?.skills.length ? (
                          <p className="px-2.5 py-2 text-caption text-tertiary">
                            {t('conversation.composer.no_matching_skills')}
                          </p>
                        ) : null}
                        {skillComposer.canPrevious(agent) || skillComposer.canMore(agent) ? (
                          <div className="flex items-center justify-between gap-2 px-2.5 py-1">
                            {skillComposer.canPrevious(agent) ? (
                              <button
                                type="button"
                                className="min-h-8 cursor-pointer rounded-control px-2 text-caption text-secondary hover:bg-surface-muted disabled:opacity-50"
                                aria-label={t('conversation.composer.prev_agent_skills_aria', {
                                  agent: agentName(agent),
                                })}
                                disabled={skillComposer.loading}
                                onMouseDown={(event) => event.preventDefault()}
                                onClick={() => {
                                  composerRef.current?.focus()
                                  void skillComposer.more(agent, true)
                                }}
                              >
                                {t('conversation.composer.prev_skills')}
                              </button>
                            ) : (
                              <span />
                            )}
                            <span role="status" className="text-caption text-tertiary">
                              {skillComposer.rangeLabel(agent)}
                            </span>
                            {skillComposer.canMore(agent) ? (
                              <button
                                type="button"
                                className="min-h-8 cursor-pointer rounded-control px-2 text-caption text-secondary hover:bg-surface-muted disabled:opacity-50"
                                aria-label={t('conversation.composer.more_agent_skills_aria', {
                                  agent: agentName(agent),
                                })}
                                disabled={skillComposer.loading}
                                onMouseDown={(event) => event.preventDefault()}
                                onClick={() => {
                                  composerRef.current?.focus()
                                  void skillComposer.more(agent)
                                }}
                              >
                                {t('conversation.composer.more_skills')}
                              </button>
                            ) : null}
                          </div>
                        ) : null}
                      </Fragment>
                    ))}
                    {skillComposer.loading && skillComposer.options.length === 0 ? (
                      <p
                        role="status"
                        className="flex items-center gap-2 px-2.5 py-2 text-caption text-tertiary"
                      >
                        <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
                        {t('conversation.composer.loading_skills')}
                      </p>
                    ) : null}
                  </div>

                  <div
                    ref={mentionMenuRef}
                    id={mentionListId}
                    popover="auto"
                    style={{ positionAnchor: composerMenuAnchor }}
                    data-open={mentionListOpen}
                    aria-hidden={!mentionListOpen}
                    inert={!mentionListOpen}
                    onBeforeToggle={(event) => {
                      mentionPopoverOpen.current = event.newState === 'open'
                      if (event.newState === 'closed' && mentionQuery) onDismissMentionMenu()
                    }}
                    className="pact-mention-menu overflow-y-auto rounded-panel border border-border bg-menu-surface p-1.5 shadow-popover"
                    role="listbox"
                    aria-label={t('conversation.composer.mention_menu_aria')}
                    aria-busy={fileMentionsLoading}
                  >
                    {filteredMentionOptions.length > 0 ? (
                      <div>
                        {filteredTerminalMentions.length > 0 ||
                        fileMentionHits.length > 0 ||
                        fileMentionsLoading ? (
                          <p className="px-2.5 pt-1 pb-1 text-[11px] font-medium text-tertiary">
                            {t('conversation.mention.roles_group')}
                          </p>
                        ) : null}
                        {filteredMentionOptions.map((option, index) => {
                          const Icon = option.icon
                          const active = index === activeMentionIndex
                          const isRoleOption = option.capability !== undefined
                          return (
                            <button
                              id={`${mentionListId}-${option.token.slice(1)}`}
                              key={option.token}
                              type="button"
                              role="option"
                              data-mention-index={index}
                              aria-selected={active}
                              className={`flex min-h-9 w-full cursor-pointer items-start justify-between gap-2.5 rounded-control px-2.5 py-1.5 text-left text-caption ${active ? 'bg-surface-muted text-primary' : 'text-secondary hover:bg-surface-muted/70 hover:text-primary'}`}
                              onMouseEnter={() => onActiveMentionIndexChange(index)}
                              onMouseDown={(event) => event.preventDefault()}
                              onClick={() => onChooseMention(option)}
                            >
                              {isRoleOption ? (
                                <>
                                  <span className="min-w-0 flex-1">
                                    <span className="flex flex-wrap items-center gap-1.5">
                                      <span className="font-mono font-medium text-primary">
                                        {option.token}
                                      </span>
                                      <span className="text-caption text-tertiary">
                                        {option.label}
                                      </span>
                                    </span>
                                    <span className="mt-0.5 block truncate text-caption text-secondary">
                                      {option.description}
                                    </span>
                                  </span>
                                  <span
                                    className={`mt-0.5 shrink-0 rounded-pill px-2 py-0.5 text-[11px] font-medium ${
                                      option.capability === 'write'
                                        ? 'bg-status-ready-muted text-status-ready-foreground'
                                        : 'bg-status-info-muted text-status-info-foreground'
                                    }`}
                                  >
                                    {option.capability === 'write'
                                      ? t('conversation.composer.capability_edit')
                                      : t('conversation.expert.read_only')}
                                  </span>
                                </>
                              ) : (
                                <>
                                  <span className="flex min-w-0 flex-1 items-center gap-2">
                                    <Icon
                                      aria-hidden="true"
                                      className="size-3.5 shrink-0"
                                      strokeWidth={1.75}
                                    />
                                    <span className="font-medium text-primary">{option.label}</span>
                                    <span className="truncate text-caption text-tertiary">
                                      {option.description}
                                    </span>
                                  </span>
                                  <span className="shrink-0 font-mono text-caption text-tertiary">
                                    {option.token}
                                  </span>
                                </>
                              )}
                            </button>
                          )
                        })}
                      </div>
                    ) : null}

                    {filteredTerminalMentions.length > 0 ? (
                      <div
                        className={
                          filteredMentionOptions.length > 0
                            ? 'mt-1 border-t border-border pt-1'
                            : undefined
                        }
                      >
                        <div className="flex items-center justify-between gap-2 px-2.5 pt-1 pb-1 text-[11px] font-medium text-tertiary">
                          <span>{t('conversation.mention.terminals_group')}</span>
                          <span className="tabular-nums">{filteredTerminalMentions.length}</span>
                        </div>
                        {filteredTerminalMentions.map((terminal, termIndex) => {
                          const index = filteredMentionOptions.length + termIndex
                          const active = index === activeMentionIndex
                          const displayTitle = resolveTerminalDisplayTitle(terminal, t)
                          const subtitle = resolveTerminalMentionSubtitle(terminal)
                          const alreadyAttached = composerTerminals.some(
                            (item) => item.terminalId === terminal.id,
                          )
                          return (
                            <button
                              id={`${mentionListId}-terminal-${termIndex}`}
                              key={terminal.id}
                              type="button"
                              role="option"
                              data-mention-index={index}
                              data-mention-terminal={terminal.id}
                              aria-selected={active}
                              className={`flex min-h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-control px-2.5 py-1.5 text-left text-caption ${active ? 'bg-surface-muted text-primary' : 'text-secondary hover:bg-surface-muted/70 hover:text-primary'}`}
                              onMouseEnter={() => onActiveMentionIndexChange(index)}
                              onMouseDown={(event) => event.preventDefault()}
                              onClick={() => onChooseTerminalMention?.(terminal)}
                            >
                              <span className="flex min-w-0 flex-1 items-center gap-2">
                                <SquareTerminal
                                  aria-hidden="true"
                                  className="size-3.5 shrink-0 text-focus"
                                  strokeWidth={1.85}
                                />
                                <span className="shrink-0 font-medium whitespace-nowrap text-primary">
                                  {displayTitle}
                                </span>
                                {subtitle ? (
                                  <span className="min-w-0 truncate font-mono text-[11px] text-tertiary">
                                    {subtitle}
                                  </span>
                                ) : null}
                              </span>
                              <span className="flex shrink-0 items-center gap-1.5">
                                {terminal.worktreeBranch ? (
                                  <span className="max-w-28 truncate rounded-[5px] border border-border bg-surface-raised px-1.5 py-0.5 font-mono text-[10.5px] leading-none text-secondary">
                                    {terminal.worktreeBranch}
                                  </span>
                                ) : null}
                                <TerminalStatusBadge
                                  state={terminal.state}
                                  exitCode={terminal.exitCode}
                                  hasActiveChild={terminal.hasActiveChild}
                                />
                                {alreadyAttached ? (
                                  <span
                                    className="inline-flex text-focus"
                                    title={t('conversation.terminal.attached')}
                                  >
                                    <Check
                                      aria-hidden="true"
                                      className="size-3.5"
                                      strokeWidth={2.2}
                                    />
                                  </span>
                                ) : null}
                              </span>
                            </button>
                          )
                        })}
                      </div>
                    ) : null}

                    {fileMentionHits.length > 0 || fileMentionsLoading ? (
                      <div
                        className={
                          filteredMentionOptions.length > 0 || filteredTerminalMentions.length > 0
                            ? 'mt-1 border-t border-border pt-1'
                            : undefined
                        }
                      >
                        <div className="flex items-center justify-between gap-2 px-2.5 pt-1 pb-1 text-[11px] font-medium text-tertiary">
                          <span>{t('conversation.mention.files_group')}</span>
                          {fileMentionsLoading ? (
                            <span className="inline-flex items-center gap-1">
                              <LoaderCircle aria-hidden="true" className="size-3 animate-spin" />
                              {t('conversation.mention.searching')}
                            </span>
                          ) : null}
                        </div>
                        <div className={fileMentionsStale ? 'pointer-events-none opacity-45' : ''}>
                          {fileMentionHits.map((hit, fileIndex) => {
                            const index =
                              filteredMentionOptions.length +
                              filteredTerminalMentions.length +
                              fileIndex
                            const active = index === activeMentionIndex
                            const shortDir = hit.parentDir
                              ? hit.parentDir.split('/').length > 2
                                ? `…/${hit.parentDir.split('/').slice(-2).join('/')}/`
                                : `${hit.parentDir}/`
                              : ''
                            const hasHighlight =
                              hit.matchStart !== undefined &&
                              hit.matchLength !== undefined &&
                              hit.matchLength > 0 &&
                              hit.matchStart >= 0 &&
                              hit.matchStart + hit.matchLength <= hit.name.length
                            const statusBadgeClass =
                              hit.gitStatus === 'A'
                                ? 'bg-diff-added-muted text-diff-added-foreground'
                                : hit.gitStatus === 'D'
                                  ? 'bg-diff-removed-muted text-diff-removed-foreground'
                                  : 'bg-status-warning-muted text-status-warning-foreground'
                            const statusLabel =
                              hit.gitStatus === 'A'
                                ? t('conversation.mention.status_added')
                                : hit.gitStatus === 'R'
                                  ? t('conversation.mention.status_renamed')
                                  : hit.gitStatus === 'D'
                                    ? t('conversation.mention.status_deleted')
                                    : t('conversation.mention.status_modified')
                            return (
                              <button
                                id={`${mentionListId}-file-${fileIndex}`}
                                key={hit.path}
                                type="button"
                                role="option"
                                data-mention-index={index}
                                aria-selected={active}
                                title={hit.path}
                                className={`flex min-h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-control px-2.5 py-1.5 text-left text-caption ${active ? 'bg-surface-muted text-primary' : 'text-secondary hover:bg-surface-muted/70 hover:text-primary'}`}
                                onMouseEnter={() => onActiveMentionIndexChange(index)}
                                onMouseDown={(event) => event.preventDefault()}
                                onClick={() => {
                                  if (!fileMentionsStale) onChooseFileMention?.(hit)
                                }}
                              >
                                <span className="flex min-w-0 flex-1 items-baseline gap-2">
                                  <span className="shrink-0 font-mono font-medium text-primary">
                                    {hasHighlight ? (
                                      <>
                                        {hit.name.slice(0, hit.matchStart)}
                                        <strong className="font-semibold text-focus">
                                          {hit.name.slice(
                                            hit.matchStart,
                                            hit.matchStart! + hit.matchLength!,
                                          )}
                                        </strong>
                                        {hit.name.slice(hit.matchStart! + hit.matchLength!)}
                                      </>
                                    ) : (
                                      hit.name
                                    )}
                                  </span>
                                  {shortDir ? (
                                    <span className="min-w-0 truncate font-mono text-[11px] text-tertiary">
                                      {shortDir}
                                    </span>
                                  ) : null}
                                </span>
                                {hit.gitStatus ? (
                                  <span
                                    aria-label={statusLabel}
                                    title={statusLabel}
                                    className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${statusBadgeClass}`}
                                  >
                                    {hit.gitStatus}
                                  </span>
                                ) : null}
                              </button>
                            )
                          })}
                        </div>
                      </div>
                    ) : null}

                    {filteredMentionOptions.length === 0 &&
                    filteredTerminalMentions.length === 0 &&
                    fileMentionHits.length === 0 &&
                    !fileMentionsLoading &&
                    fileMentionsSettled ? (
                      <p className="px-2.5 py-3 text-center text-caption text-tertiary">
                        {t('conversation.mention.empty')}
                      </p>
                    ) : null}
                  </div>

                  {onTriggerMention ? (
                    <button
                      type="button"
                      className="pact-pressable grid size-8 shrink-0 cursor-pointer place-items-center rounded-lg text-secondary hover:bg-surface-muted hover:text-primary disabled:cursor-default disabled:opacity-40"
                      aria-label={t('conversation.composer.mention_button_aria')}
                      title={t('conversation.composer.mention_button_aria')}
                      disabled={composerDisabled || inputTakeover}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={onTriggerMention}
                    >
                      <AtSign className="size-4" aria-hidden="true" strokeWidth={1.75} />
                    </button>
                  ) : null}

                  {onChooseComposerImages ? (
                    <button
                      type="button"
                      className="pact-pressable grid size-8 shrink-0 cursor-pointer place-items-center rounded-lg text-secondary hover:bg-surface-muted hover:text-primary disabled:cursor-default disabled:opacity-40"
                      aria-label={t('conversation.composer.add_images_aria')}
                      title={t('conversation.composer.add_images_title')}
                      disabled={composerDisabled || choosingImages}
                      aria-busy={choosingImages}
                      onClick={() => void onChooseComposerImages()}
                    >
                      {choosingImages ? (
                        <LoaderCircle
                          className="size-4 animate-spin"
                          aria-hidden="true"
                          strokeWidth={1.75}
                        />
                      ) : (
                        <ImagePlus className="size-4" aria-hidden="true" strokeWidth={1.75} />
                      )}
                    </button>
                  ) : null}

                  {!isSideChat ? (
                    <ComposerRoleStrip
                      sessionId={session.id}
                      settings={session.settings}
                      runtimePreparation={runtimePreparation}
                      disabled={sessionSettingsSaving || recoveryLocked}
                      insertDisabled={composerDisabled || inputTakeover}
                      visible={visible && !nativePresentationSuspended && !inputTakeover}
                      onOpenSessionSettings={onOpenSessionSettings}
                      onOpenSetup={onOpenSetup}
                      onInsertRoleMention={handleInsertRoleMention}
                    />
                  ) : null}

                  <div className="ml-auto flex shrink-0 items-center gap-1.5 pl-2">
                    <SessionUsageControl
                      sessionId={session.id}
                      usage={sessionUsage}
                      isSideChat={isSideChat}
                      visible={visible && !nativePresentationSuspended && !inputTakeover}
                      onRefresh={onRefreshSessionUsage}
                      onForkLatest={onForkFromUsage}
                    />
                    {showStop ? (
                      <button
                        type="button"
                        aria-label={stopLabel}
                        title={stopLabel}
                        disabled={stopping || !agentActionsEnabled}
                        onClick={() => void onRequestStop()}
                        className={`pact-pressable grid size-9 cursor-pointer place-items-center rounded-xl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-default ${showSend ? 'border border-border bg-surface-muted text-secondary enabled:hover:border-border-strong enabled:hover:text-primary' : 'bg-surface-inverse text-inverse hover:opacity-85'}`}
                      >
                        {stopping ? (
                          <LoaderCircle
                            aria-hidden="true"
                            className="size-4 animate-spin motion-reduce:animate-none"
                            strokeWidth={1.8}
                          />
                        ) : (
                          <Square
                            aria-hidden="true"
                            className="size-3.5"
                            fill="currentColor"
                            strokeWidth={1.5}
                          />
                        )}
                      </button>
                    ) : null}
                    {showSend
                      ? (() => {
                          const explicitMentionSlug =
                            cleanBriefTargetRoleSlug ??
                            /^[ \t]*@([a-z0-9][a-z0-9_-]*)(?=[ \t\r\n]|$)/iu
                              .exec(composer)?.[1]
                              ?.toLowerCase()
                          const targetedRole = explicitMentionSlug
                            ? session.settings.roles.find(
                                (role) => !role.retiredAt && role.slug === explicitMentionSlug,
                              )
                            : undefined
                          const targetRoleId = targetedRole ? targetedRole.id : LEAD_ROLE_ID
                          const showSendAgainLabel = Boolean(
                            !isMainRoute &&
                            !reviewRepairSelection &&
                            hasDraft &&
                            visibleSessionIssues?.agents.some(
                              (issue) =>
                                issue.phase === 'notice' &&
                                issue.titleKey ===
                                  'conversation.notice.context_carryover_pending' &&
                                (issue.roleId ?? LEAD_ROLE_ID) === targetRoleId,
                            ),
                          )
                          return (
                            <button
                              className={`pact-pressable cursor-pointer rounded-xl bg-surface-inverse text-inverse hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-40 ${
                                (reviewRepairSelection && !isMainRoute) || showSendAgainLabel
                                  ? 'inline-flex h-9 items-center gap-1.5 px-3 text-caption font-medium'
                                  : 'grid size-9 place-items-center'
                              }`}
                              type="button"
                              aria-label={
                                isMainRoute
                                  ? t('conversation.composer.send_to_main')
                                  : reviewRepairSelection
                                    ? t('conversation.composer.send_repair_with', {
                                        action: formatReviewRepairSendLabel(
                                          reviewRepairSelection,
                                          t,
                                        ),
                                        role: resolveSessionRoleLabel(
                                          session.settings,
                                          { agentId: reviewRepairSelection.repairActor },
                                          { t },
                                        ),
                                      })
                                    : showSendAgainLabel
                                      ? t('conversation.composer.send_again')
                                      : t('conversation.composer.send_message')
                              }
                              title={
                                isMainRoute
                                  ? t('conversation.composer.send_to_main')
                                  : reviewRepairSelection
                                    ? t('conversation.composer.send_repair_with', {
                                        action: formatReviewRepairSendLabel(
                                          reviewRepairSelection,
                                          t,
                                        ),
                                        role: resolveSessionRoleLabel(
                                          session.settings,
                                          { agentId: reviewRepairSelection.repairActor },
                                          { t },
                                        ),
                                      })
                                    : showSendAgainLabel
                                      ? t('conversation.composer.send_again')
                                      : t('conversation.composer.send_message')
                              }
                              disabled={
                                worktreeMissing ||
                                switchingWorkspace ||
                                recreatingWorktree ||
                                fixSubmitting ||
                                (reviewRepairSelection && !isMainRoute
                                  ? disabled || hasReplacement || responseInProgress
                                  : isBtwReady
                                    ? commonComposerBlocked || btwSubmitting || !onOpenBtwSideChat
                                    : isMainRoute
                                      ? mainSyncComposerBlocked || !onSyncToMain
                                      : disabled ||
                                        !hasDraft ||
                                        hasReplacement ||
                                        (responseInProgress && !queueEnabled && !hasUnfinishedTask))
                              }
                              onClick={() => void onSubmit()}
                            >
                              {isMainRoute ? (
                                <span
                                  key="send-main"
                                  data-animate={animateSendIcon ? 'true' : undefined}
                                  className="pact-send-icon inline-flex items-center justify-center"
                                >
                                  <CornerUpLeft
                                    aria-hidden="true"
                                    className="size-4"
                                    strokeWidth={1.9}
                                  />
                                </span>
                              ) : reviewRepairSelection ? (
                                <>
                                  <span>
                                    {fixSubmitting
                                      ? t('conversation.composer.sending')
                                      : formatReviewRepairSendLabel(reviewRepairSelection, t)}
                                  </span>
                                  {fixSubmitting ? (
                                    <LoaderCircle
                                      aria-hidden="true"
                                      className="size-3.5 animate-spin"
                                      strokeWidth={2}
                                    />
                                  ) : (
                                    <ArrowUp
                                      aria-hidden="true"
                                      className="size-3.5"
                                      strokeWidth={2.1}
                                    />
                                  )}
                                </>
                              ) : showSendAgainLabel ? (
                                <>
                                  <span>{t('conversation.composer.send_again')}</span>
                                  <ArrowUp
                                    aria-hidden="true"
                                    className="size-3.5"
                                    strokeWidth={2.1}
                                  />
                                </>
                              ) : (
                                <span
                                  key="send-normal"
                                  data-animate={animateSendIcon ? 'true' : undefined}
                                  className="pact-send-icon inline-flex items-center justify-center"
                                >
                                  <ArrowUp
                                    aria-hidden="true"
                                    className="size-4"
                                    strokeWidth={1.9}
                                  />
                                </span>
                              )}
                            </button>
                          )
                        })()
                      : null}
                  </div>
                </div>
              </div>

              {!isSideChat ? (
                <div className="pact-composer-controls flex min-w-0 items-center gap-2">
                  {onSaveSessionPermission ? (
                    <div
                      key={`${session.id}-${session.settings.lead.agentId}`}
                      role="group"
                      aria-label={t('conversation.composer.agent_settings_aria', {
                        agent: agentName(session.settings.lead.agentId),
                      })}
                      className="pact-agent-controls text-caption"
                    >
                      <PermissionMenu
                        session={session}
                        agent={session.settings.lead.agentId}
                        run={
                          activeRun && (activeRun.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID
                            ? activeRun
                            : latestRun && (latestRun.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID
                              ? latestRun
                              : undefined
                        }
                        busy={responseInProgress}
                        disabled={sessionSettingsSaving}
                        visible={visible && !nativePresentationSuspended && !inputTakeover}
                        onSave={onSaveSessionPermission}
                        onNotice={onNotice}
                        onOpenSessionSettings={onOpenSessionSettings}
                      />
                      {onSaveSessionSpeed ? (
                        <>
                          <span className="pact-agent-divider" aria-hidden="true" />
                          <SpeedMenu
                            session={session}
                            agent={session.settings.lead.agentId}
                            run={
                              activeRun && (activeRun.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID
                                ? activeRun
                                : latestRun && (latestRun.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID
                                  ? latestRun
                                  : undefined
                            }
                            busy={responseInProgress}
                            disabled={sessionSettingsSaving}
                            visible={visible && !nativePresentationSuspended && !inputTakeover}
                            onSave={onSaveSessionSpeed}
                            onNotice={onNotice}
                          />
                        </>
                      ) : null}
                    </div>
                  ) : null}
                  <ProjectContextMenu
                    key={`${session.id}-${session.projectId}`}
                    projectId={session.projectId}
                    projectName={projectName}
                    sessionId={session.id}
                    worktree={effectiveWorktree}
                    canSwitchWorkspace={canSwitchWorkspace}
                    switchingWorkspace={switchingWorkspace}
                    onBindWorktree={onBindWorktree ? handleBindWorktree : undefined}
                    onJumpToSession={onJumpToSession}
                    worktreeDelivery={worktreeDelivery}
                    platform={platform}
                    visible={visible && !inputTakeover}
                    refreshKey={`${latestRun?.id ?? ''}:${latestRun?.status ?? ''}:${effectiveWorktree?.id ?? 'main'}:${effectiveWorktree?.status ?? ''}`}
                    onNotice={onNotice}
                  />
                </div>
              ) : null}

              {history.draftError && snapshot ? (
                <p
                  className="flex items-center gap-2 px-2 text-caption text-secondary"
                  role="alert"
                >
                  {t('conversation.composer.comments_load_failed')}
                  <button
                    className="min-h-8 cursor-pointer font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-focus"
                    type="button"
                    onClick={() => history.retryDrafts()}
                  >
                    {t('side_chats.retry')}
                  </button>
                </p>
              ) : null}
            </div>
          </InputReplacement>
        </div>
      </div>
    </div>
  )
}
