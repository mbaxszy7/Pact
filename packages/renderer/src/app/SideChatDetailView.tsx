import { GitBranch } from 'lucide-react'

import {
  isConfirmedHardRuntimeFailure,
  isRuntimeAgentEnabled,
  type AnchoredComment,
  type CollaborationSession,
  type RuntimeAgentId,
  type RuntimePreparation,
  type SideChatSyncMainReceipt,
} from '@pact/contracts'

import type { ArchiveRestoreAction } from '../components/conversation/ComposerIsland'
import type { ProjectFileTarget } from '../components/conversation/MessageMarkdown'
import type { RichPreviewPayload } from '../components/conversation/rich-media/rich-media-types'
import type { ConversationFlow } from '../components/conversation/useConversation'
import type { SideChatSettingsState } from './useSideChatFlow'
import type { MessageNavigationState } from './useWorkspacePanels'

import {
  ConversationView,
  type ConversationViewProps,
} from '../components/conversation/ConversationView'
import { RuntimeInlineRecoveryBar } from '../components/runtime-preparation/RuntimePreparationView'
import { ConversationErrorBoundary } from '../components/workspace/ConversationErrorBoundary'
import { RemoteComposerConnectionNotice } from '../components/workspace/RemoteWorkspaceBanner'
import { useI18n } from '../i18n/LocaleProvider'
import { requiredAgentsForSession, resolveComposerTargetAgents } from './session-issues'

interface ActiveWorkspaceDiffTarget {
  sessionId: string
  changeSetId: string
  path: string
}

const ConversationViewWithDiff: React.ComponentType<
  ConversationViewProps & { activeWorkspaceDiff?: ActiveWorkspaceDiffTarget | undefined }
> = ConversationView

export interface SideChatDetailViewProps {
  archiveRestore?: ArchiveRestoreAction | undefined
  sideChatId: string
  mainParentSessionId: string
  activeSideChatId: string | undefined
  sideSession: CollaborationSession | undefined
  lockedSettingsLoaded: boolean
  sideChatSettingsState: SideChatSettingsState
  onRetrySideChatSettings: (sideChatId: string) => void
  sideChatConversation: ConversationFlow
  sideChatVisible: boolean
  sideChatHandoffKey: string | undefined
  mainTargetAgentId: RuntimeAgentId | undefined
  mainActionsEnabled: boolean
  preparation: RuntimePreparation | undefined
  readyAgentSet: Set<RuntimeAgentId>
  remoteAgentReadinessKnown?: boolean | undefined
  isRemoteActive?: boolean | undefined
  remoteActiveHost?: import('@pact/contracts').RemoteActiveHostContext | undefined
  onReconnectRemoteHost?: ((hostId: string) => void) | undefined
  remoteImmediateRevealToken?: number | undefined
  recoveryGeneration?: number | undefined
  onRemoteConnectionBlocked?: (() => void) | undefined
  mainComposerVisible?: boolean | undefined
  nativePresentationSuspended: boolean
  platform: string | undefined
  messageNavigation: MessageNavigationState | undefined
  onViewMainMessage: (receipt: SideChatSyncMainReceipt) => void
  onOpenComment: (comment: AnchoredComment) => void
  onNotice: (message: string) => void
  onOpenSkillDocument: (
    sideChatId: string,
    skill: import('../components/conversation/SkillDocumentPanel').SkillDocumentTarget,
  ) => void
  onOpenWorkspaceChanges: (
    sideChatId: string,
    changeSetId: string,
    path: string,
    expectedGeneration?: number,
    revision?: number,
  ) => void
  onPrepareWorkspaceChanges: () => number
  onOpenProjectFile: (target: ProjectFileTarget, sideChatId: string) => void
  onOpenRichPreview?: ((payload: RichPreviewPayload, sideChatId: string) => void) | undefined
  onUndoWorkspaceChanges: (changeSetId: string, path?: string) => Promise<boolean>
  onOpenSetup?: (() => void) | undefined
  onRetryRuntime?: (() => void) | undefined
  onUndoWorkspaceFile?: ((changeSetId: string, path: string) => Promise<boolean>) | undefined
  onRecreateWorktree?: ((sessionId: string) => Promise<void>) | undefined
  activeWorkspaceDiff?: ActiveWorkspaceDiffTarget | undefined
  activeWorkspaceFilePath?: string | undefined
}

export function SideChatDetailView({
  archiveRestore,
  sideChatId,
  mainParentSessionId,
  activeSideChatId,
  sideSession,
  lockedSettingsLoaded,
  sideChatSettingsState,
  onRetrySideChatSettings,
  sideChatConversation,
  sideChatVisible,
  sideChatHandoffKey,
  mainTargetAgentId,
  mainActionsEnabled,
  preparation,
  readyAgentSet,
  remoteAgentReadinessKnown,
  isRemoteActive,
  remoteActiveHost,
  onReconnectRemoteHost,
  remoteImmediateRevealToken = 0,
  recoveryGeneration = 0,
  onRemoteConnectionBlocked,
  mainComposerVisible = true,
  nativePresentationSuspended,
  platform,
  messageNavigation,
  onViewMainMessage,
  onOpenComment,
  onNotice,
  onOpenSkillDocument,
  onOpenWorkspaceChanges,
  onPrepareWorkspaceChanges,
  onOpenProjectFile,
  onOpenRichPreview,
  onUndoWorkspaceChanges,
  onOpenSetup,
  onRetryRuntime,
  onUndoWorkspaceFile,
  onRecreateWorktree,
  activeWorkspaceDiff,
  activeWorkspaceFilePath,
}: SideChatDetailViewProps): React.JSX.Element | null {
  const { t } = useI18n()
  if (!sideSession || sideSession.parentSessionId !== mainParentSessionId) {
    return null
  }
  const sideChatSettingsError =
    !lockedSettingsLoaded && sideChatSettingsState.sideChatId === sideChatId
      ? sideChatSettingsState.error
      : undefined
  const sideChatSettingsLoading = !lockedSettingsLoaded && !sideChatSettingsError
  const sideSnapshot =
    sideChatConversation.snapshot?.session.id === sideSession.id
      ? sideChatConversation.snapshot
      : undefined
  const sideChatInTakeoverOrRecovering =
    sideSession.activity.state === 'recovering' ||
    Boolean(sideSnapshot?.runs.some((run) => run.status === 'recovering')) ||
    (sideSnapshot?.pendingNativeInteractions?.length ?? 0) > 0 ||
    Boolean(
      sideSnapshot?.rebuildOperations?.some((entry) =>
        ['preparing', 'creating', 'seeding', 'unconfirmed'].includes(entry.operation.stage),
      ),
    ) ||
    (sideSnapshot?.sessionIssues?.inputGate ?? 'open') === 'read_only' ||
    Boolean(
      sideSnapshot?.nativeContexts.some(
        (ctx) =>
          (ctx.permissionRequests?.length ?? 0) > 0 ||
          ['waiting_user', 'checking', 'rebuilding'].includes(ctx.continuationState ?? ''),
      ),
    )
  const sideBaseRequiredAgents = requiredAgentsForSession(
    sideSession,
    sideSnapshot?.sessionIssues,
    {
      collaborationTask: sideSnapshot?.collaborationTask,
    },
  )
  const sideComposerTargetAgents = resolveComposerTargetAgents(
    sideSession,
    sideChatConversation.composerMention,
    sideChatConversation.composer,
    sideChatConversation.composerSkills,
  )
  const sideRequiredAgents = requiredAgentsForSession(sideSession, sideSnapshot?.sessionIssues, {
    collaborationTask: sideSnapshot?.collaborationTask,
    mentionAgentIds: sideComposerTargetAgents,
  })
  const unavailableAgentSet = new Set(
    (preparation?.agents ?? [])
      .filter((agent) => !isRuntimeAgentEnabled(agent) || isConfirmedHardRuntimeFailure(agent))
      .map((agent) => agent.agentId),
  )
  const sideChatHardFailedAgents = preparation
    ? preparation.agents.filter(
        (agent) =>
          isConfirmedHardRuntimeFailure(agent) && sideRequiredAgents.includes(agent.agentId),
      )
    : []
  const sideChatDisabledAgents = preparation
    ? preparation.agents.filter(
        (agent) => !isRuntimeAgentEnabled(agent) && sideRequiredAgents.includes(agent.agentId),
      )
    : []
  const showSideChatRuntimeRecovery = Boolean(
    preparation &&
    sideSession.status !== 'archived' &&
    (!isRemoteActive || remoteActiveHost?.connectionState === 'connected') &&
    (sideChatHardFailedAgents.length > 0 || sideChatDisabledAgents.length > 0),
  )
  const sideChatRuntimeRecoveryAuthAgentIds =
    showSideChatRuntimeRecovery && sideChatHardFailedAgents.length > 0
      ? new Set<RuntimeAgentId>(
          sideChatHardFailedAgents
            .filter((agent) => agent.state === 'authentication_required')
            .map((agent) => agent.agentId),
        )
      : undefined
  const sideChatAgentActionsEnabled =
    lockedSettingsLoaded &&
    !sideChatSettingsLoading &&
    (isRemoteActive
      ? !remoteAgentReadinessKnown ||
        sideBaseRequiredAgents.every((agentId) => readyAgentSet.has(agentId))
      : Boolean(preparation) &&
        sideBaseRequiredAgents.every((agentId) => !unavailableAgentSet.has(agentId))) &&
    sideSession.status !== 'archived'
  const sideSendTargetBlocked =
    sideComposerTargetAgents.length > 0 &&
    (isRemoteActive
      ? remoteAgentReadinessKnown &&
        sideComposerTargetAgents.some((agentId) => !readyAgentSet.has(agentId))
      : Boolean(preparation) &&
        sideComposerTargetAgents.some((agentId) => unavailableAgentSet.has(agentId)))
  const effectiveSideWorktree = sideSnapshot?.session.worktree ?? sideSession.worktree
  const sideChatMainSyncEnabled =
    lockedSettingsLoaded &&
    !sideChatSettingsLoading &&
    mainActionsEnabled &&
    sideSession.status !== 'archived' &&
    !sideChatInTakeoverOrRecovering

  return (
    <ConversationErrorBoundary key={sideChatId}>
      <div className="flex h-full min-h-0 flex-1 flex-col">
        {sideChatSettingsError ? (
          <div
            className="mx-section mt-group flex shrink-0 items-center justify-between gap-group rounded-card bg-danger-muted p-group text-caption text-danger"
            role="alert"
          >
            <span>{sideChatSettingsError}</span>
            <button
              className="shrink-0 font-medium underline underline-offset-4"
              type="button"
              onClick={() => onRetrySideChatSettings(sideChatId)}
            >
              {t('common.retry')}
            </button>
          </div>
        ) : null}
        {effectiveSideWorktree ? (
          <div className="mx-section mt-2 flex shrink-0 items-center justify-between gap-2 text-caption text-tertiary">
            <span
              className={`inline-flex max-w-full items-center gap-1 rounded-pill border px-2 py-0.5 font-mono text-[11px] ${
                effectiveSideWorktree.status === 'missing'
                  ? 'border-status-warning/40 bg-status-warning-muted text-status-warning-foreground'
                  : 'border-border bg-surface-muted text-secondary'
              }`}
              title={
                effectiveSideWorktree.status === 'missing'
                  ? t('side_chats.worktree.missing', {
                      path: effectiveSideWorktree.canonicalPath,
                    })
                  : t('side_chats.worktree.inherited', {
                      branch: effectiveSideWorktree.branchName,
                      path: effectiveSideWorktree.canonicalPath,
                    })
              }
            >
              <GitBranch
                aria-hidden="true"
                className={`size-3 shrink-0 ${
                  effectiveSideWorktree.status === 'missing' ? '' : 'text-focus'
                }`}
                strokeWidth={1.9}
              />
              <span className="truncate">{effectiveSideWorktree.branchName}</span>
            </span>
          </div>
        ) : null}
        <div className="flex min-h-0 flex-1 flex-col">
          <ConversationViewWithDiff
            archiveRestore={archiveRestore}
            nativePresentationSuspended={nativePresentationSuspended}
            platform={platform}
            session={sideSession}
            visible={sideChatVisible && sideChatId === activeSideChatId}
            snapshot={sideChatConversation.snapshot}
            history={sideChatConversation.history}
            composer={sideChatConversation.composer}
            composerImages={sideChatConversation.composerImages}
            choosingImages={sideChatConversation.choosingImages}
            onAddComposerImages={sideChatConversation.addComposerImages}
            onChooseComposerImages={sideChatConversation.chooseComposerImages}
            onRemoveComposerImage={sideChatConversation.removeComposerImage}
            onComposerChange={(value) => sideChatConversation.setComposer(value)}
            onComposerDocumentChange={(value) => sideChatConversation.setComposerDocument(value)}
            onOpenSkillDocument={(skill) => onOpenSkillDocument(sideChatId, skill)}
            composerSkills={sideChatConversation.composerSkills}
            onComposerSkillsChange={(values) => sideChatConversation.setComposerSkills(values)}
            composerMention={sideChatConversation.composerMention}
            composerRoute={sideChatConversation.composerRoute}
            composerReturnedInputOperationId={sideChatConversation.composerReturnedInputOperationId}
            composerQueueReturnOperationId={sideChatConversation.composerQueueReturnOperationId}
            composerRevision={sideChatConversation.composerRevision}
            onClearSubmittedDraft={(expectedRevision) =>
              sideChatConversation.clearSubmittedComposerDraft(sideChatId, expectedRevision)
            }
            handoffArriveKey={sideChatId === activeSideChatId ? sideChatHandoffKey : undefined}
            mainTargetAgentId={mainTargetAgentId}
            onSyncToMain={sideChatConversation.syncToMain}
            onViewMainMessage={onViewMainMessage}
            onComposerMentionChange={(value) => sideChatConversation.setComposerMention(value)}
            loading={sideChatConversation.loading}
            sending={sideChatConversation.sending}
            stopping={sideChatConversation.stopping}
            agentActionsEnabled={
              !archiveRestore && sideSession.status !== 'archived' && sideChatAgentActionsEnabled
            }
            sendTargetBlocked={sideSendTargetBlocked}
            runtimePreparation={preparation}
            runtimeRecoveryBar={
              showSideChatRuntimeRecovery && preparation ? (
                <RuntimeInlineRecoveryBar
                  preparation={preparation}
                  relevantAgentIds={sideRequiredAgents}
                  includeHardFailed
                  readOnlyRemote={isRemoteActive}
                  onReview={isRemoteActive ? undefined : onOpenSetup}
                  onRetry={isRemoteActive ? undefined : onRetryRuntime}
                />
              ) : undefined
            }
            runtimeRecoveryAuthAgentIds={sideChatRuntimeRecoveryAuthAgentIds}
            mainSyncEnabled={sideChatMainSyncEnabled}
            sideChatSettingsState={
              sideChatSettingsLoading ? 'loading' : sideChatSettingsError ? 'error' : undefined
            }
            error={sideChatConversation.error}
            onClearError={sideChatConversation.clearError}
            recoveryGeneration={recoveryGeneration}
            onRemoteConnectionBlocked={onRemoteConnectionBlocked}
            remoteHostName={isRemoteActive ? remoteActiveHost?.hostName : undefined}
            remoteConnectionNotice={
              isRemoteActive && remoteActiveHost ? (
                <RemoteComposerConnectionNotice
                  activeHost={remoteActiveHost}
                  onReconnect={onReconnectRemoteHost}
                  immediateRevealToken={remoteImmediateRevealToken}
                  announce={!mainComposerVisible}
                />
              ) : undefined
            }
            onSend={(...args) => sideChatConversation.send(...args)}
            onSaveCommentDraft={(input) => sideChatConversation.saveCommentDraft(input)}
            onRemoveCommentDraft={(commentId) => sideChatConversation.removeCommentDraft(commentId)}
            onOpenComment={onOpenComment}
            onNotice={onNotice}
            onStop={(background, dispatchQueuedInput) =>
              sideChatConversation.stop(background, dispatchQueuedInput)
            }
            onOpenSetup={onOpenSetup}
            onUndoWorkspaceChanges={onUndoWorkspaceChanges}
            onUndoWorkspaceFile={onUndoWorkspaceFile}
            activeWorkspaceDiff={activeWorkspaceDiff}
            activeWorkspaceFilePath={activeWorkspaceFilePath}
            onRespondNativePermission={(operationId, permissionId, decision) =>
              sideChatConversation.respondNativePermission(operationId, permissionId, decision)
            }
            onRespondNativeInput={(input) => sideChatConversation.respondNativeInput(input)}
            nativeInputDrafts={sideChatConversation.nativeInputDrafts}
            onNativeInputDraftChange={sideChatConversation.setNativeInputDraft}
            onOpenWorkspaceChanges={(changeSetId, path, expectedGeneration, revision) =>
              onOpenWorkspaceChanges(sideChatId, changeSetId, path, expectedGeneration, revision)
            }
            onPrepareWorkspaceChanges={onPrepareWorkspaceChanges}
            onOpenProjectFile={(target) => onOpenProjectFile(target, sideChatId)}
            onExpandPreview={
              onOpenRichPreview ? (payload) => onOpenRichPreview(payload, sideChatId) : undefined
            }
            onRecreateWorktree={onRecreateWorktree}
            messageNavigation={
              messageNavigation?.sessionId === sideChatId ? messageNavigation : undefined
            }
          />
        </div>
      </div>
    </ConversationErrorBoundary>
  )
}
