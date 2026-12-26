import { memo, type ReactNode } from 'react'

import type {
  CollaborationSession,
  Project,
  SessionControlActionSummary,
  TerminalSummary,
} from '@pact/contracts'

import type { ConversationViewProps } from '../conversation/ConversationView'
import type {
  SpecialistInteractionHandlers,
  SpecialistSelectionOptions,
} from '../conversation/SpecialistDetailPanel'
import type { RenderWorkspaceChangesFn } from '../conversation/useConversationWorkspaceChanges'
import type { WorktreeDeliveryController } from '../project-file/WorktreeDeliveryModals'
import type { ActiveWorkspaceDiffTarget, WorkspaceViewProps } from './WorkspaceView'

import { WorkspaceHostScope } from '../../app/remote-host-scope'
import { useI18n } from '../../i18n/LocaleProvider'
import { ConversationView } from '../conversation/ConversationView'
import { ScrollArea } from '../ui/ScrollArea'
import { ConversationErrorBoundary } from './ConversationErrorBoundary'
import { RemoteComposerConnectionNotice } from './RemoteWorkspaceBanner'
import { SessionCreationView } from './SessionCreationView'
import { ProjectEmptyState, ProjectReadyState } from './WorkspaceEmptyStates'

const ConversationViewWithDiff: React.ComponentType<
  ConversationViewProps & { activeWorkspaceDiff?: ActiveWorkspaceDiffTarget | undefined }
> = ConversationView

function WorkspaceContent({
  props,
  selectedSession,
  creatingProject,
  activeProject,
  isChangesActive,
  terminalMaximized,
  onRegisterShowCurrentPlan,
  onRegisterCanAttachTerminal,
  onRegisterSpecialistInteractions,
  sharedRenderWorkspaceChanges,
  projectTerminals,
  onFocusTerminal,
  onRequestRestoreCheckpoint,
  onUndoWorkspaceChanges,
  onUndoWorkspaceFile,
  planPane,
  selectedSpecialistRunId,
  onSelectSpecialistRun,
  selectedLinkedActionId,
  onInspectLinkedWorktree,
  worktreeDelivery,
  onArchiveAndCleanWorktree,
}: {
  props: WorkspaceViewProps
  selectedSession: CollaborationSession | undefined
  creatingProject: Project | undefined
  activeProject: Project | undefined
  isChangesActive: boolean
  terminalMaximized: boolean
  onRegisterShowCurrentPlan: (fn: (() => void) | undefined) => void
  onRegisterCanAttachTerminal: (fn: (() => boolean) | undefined) => void
  onRegisterSpecialistInteractions?:
    | ((handlers: SpecialistInteractionHandlers | undefined) => void)
    | undefined
  sharedRenderWorkspaceChanges?: RenderWorkspaceChangesFn | undefined
  projectTerminals?: readonly TerminalSummary[] | undefined
  onFocusTerminal?: ((terminalId: string) => void) | undefined
  onRequestRestoreCheckpoint: (
    checkpointId: string,
    options?: { fromForkedDivider?: boolean },
  ) => void
  onUndoWorkspaceChanges: (changeSetId: string) => Promise<boolean>
  onUndoWorkspaceFile?: ((changeSetId: string, path: string) => Promise<boolean>) | undefined
  planPane: {
    host: HTMLElement | null
    available: boolean
    open: boolean
    expanded: boolean
    onExpandedChange: (expanded: boolean) => void
    onAvailable: (sessionId: string, taskId?: string) => void
    onOpen: () => void
    onClose: () => void
    restoreFocusRef: React.RefObject<HTMLButtonElement | null>
  }
  selectedSpecialistRunId?: string | undefined
  onSelectSpecialistRun?:
    | ((runId: string, options?: SpecialistSelectionOptions) => void)
    | undefined
  selectedLinkedActionId?: string | undefined
  onInspectLinkedWorktree?: ((action: SessionControlActionSummary) => void) | undefined
  worktreeDelivery?: WorktreeDeliveryController | undefined
  onArchiveAndCleanWorktree: () => void
}): ReactNode {
  if (props.settingsPage && props.settingsView && (!selectedSession || creatingProject)) {
    return (
      <ScrollArea inset="sheet" className="h-full" viewportClassName="h-full">
        {props.settingsView}
      </ScrollArea>
    )
  }
  if (props.projectDefaultsView && (!selectedSession || creatingProject)) {
    return (
      <ScrollArea inset="sheet" className="h-full" viewportClassName="h-full">
        {props.projectDefaultsView}
      </ScrollArea>
    )
  }
  if (creatingProject) {
    const activeCreationHostKey = props.remoteControl?.isRemoteActive
      ? props.remoteControl.activeHostKey
      : 'local'
    const creatingGroup = props.creatingGroupId
      ? activeCreationHostKey.startsWith('remote:')
        ? props.remoteControl?.remoteCatalog?.groups?.find(
            (group) => group.projectId === creatingProject.id && group.id === props.creatingGroupId,
          )
        : props.sessionWorkspace.catalog?.navigation?.projects[
            creatingProject.id
          ]?.groups?.groups.find((group) => group.id === props.creatingGroupId)
      : undefined
    return (
      <ScrollArea inset="sheet" className="h-full" viewportClassName="h-full">
        <SessionCreationView
          key={`${activeCreationHostKey}:${creatingProject.id}`}
          project={creatingProject}
          targetGroup={
            creatingGroup ? { name: creatingGroup.name, color: creatingGroup.color } : undefined
          }
          targetHostKey={activeCreationHostKey}
          editorState={props.creationEditorState}
          runtimePreparation={props.runtimePreparation}
          loading={props.creationLoading}
          creating={props.creatingSession}
          error={props.sessionError}
          onCancel={props.onCancelSessionCreation}
          onRetry={() => {
            if (props.sessionWorkspace.checkingWrite) {
              props.onRetrySessions()
            } else {
              props.onStartSession(creatingProject.id, props.creatingGroupId, { forceForm: true })
            }
          }}
          onCreate={(settings, worktree, options) =>
            props.onCreateSession(creatingProject.id, settings, worktree, options)
          }
          onJumpToSession={(sessionId) => {
            props.onCancelSessionCreation()
            props.onSelectSession(sessionId)
          }}
          onOpenAppDefaults={() => props.onOpenSettings('session-defaults')}
          onOpenProjectDefaults={
            props.onOpenProjectDefaults
              ? () =>
                  props.onOpenProjectDefaults!(creatingProject.id, {
                    returnToCreate: true,
                    targetHostKey: props.remoteControl?.isRemoteActive
                      ? props.remoteControl.activeHostKey
                      : 'local',
                  })
              : undefined
          }
        />
      </ScrollArea>
    )
  }
  if (selectedSession) {
    const resolvedActiveWorkspaceDiff = isChangesActive
      ? (props.activeWorkspaceDiff ??
        (props.workspaceChangesPanel
          ? {
              sessionId: props.workspaceChangesPanel.sessionId,
              changeSetId: props.workspaceChangesPanel.changeSetId,
              path: props.workspaceChangesPanel.path,
            }
          : undefined))
      : undefined
    const overlayView = props.settingsPage ? props.settingsView : props.projectDefaultsView
    return (
      <div className="relative h-full min-h-0 overflow-hidden">
        {overlayView ? (
          <ScrollArea inset="sheet" className="absolute inset-0">
            {overlayView}
          </ScrollArea>
        ) : null}
        <div
          className="h-full"
          style={{ opacity: overlayView ? 0 : 1 }}
          inert={Boolean(overlayView)}
        >
          <WorkspaceHostScope hostKey={props.remoteControl?.activeHostKey ?? 'local'}>
            <ConversationErrorBoundary
              key={`${props.remoteControl?.activeHostKey ?? 'local'}:${selectedSession.id}`}
            >
              <ConversationViewWithDiff
                archiveRestore={props.archiveRestore}
                planPanelHost={planPane.host}
                planPanelOpen={planPane.open}
                planPanelExpanded={planPane.expanded}
                onPlanPanelExpandedChange={planPane.onExpandedChange}
                planAvailable={planPane.available}
                planRestoreFocusRef={planPane.restoreFocusRef}
                showPlanHeaderButton={false}
                onRegisterShowCurrentPlan={onRegisterShowCurrentPlan}
                onRegisterCanAttachTerminal={onRegisterCanAttachTerminal}
                onRegisterSpecialistInteractions={onRegisterSpecialistInteractions}
                sharedRenderWorkspaceChanges={sharedRenderWorkspaceChanges}
                onPlanAvailable={planPane.onAvailable}
                onOpenPlan={planPane.onOpen}
                onClosePlan={planPane.onClose}
                onForkSessionCreated={props.onForkSessionCreated}
                onForkSessionStarted={props.onForkSessionStarted}
                nativePresentationSuspended={props.nativePresentationSuspended}
                platform={props.platform}
                onSaveSessionPermission={props.onSaveSessionPermission}
                onSaveSessionSpeed={props.onSaveSessionSpeed}
                onSaveSessionLeadModel={props.onSaveSessionLeadModel}
                sessionSettingsSaving={props.savingSessionSettings}
                session={selectedSession}
                onOpenSessionSettings={() => props.onOpenSessionSettings(selectedSession.id)}
                visible={props.conversationVisible && !terminalMaximized}
                snapshot={props.conversation}
                history={props.conversationHistory}
                composer={props.conversationComposer}
                composerImages={props.conversationComposerImages}
                choosingImages={props.choosingConversationImages}
                onAddComposerImages={props.onAddConversationImages}
                onChooseComposerImages={props.onChooseConversationImages}
                onRemoveComposerImage={props.onRemoveConversationImage}
                composerTerminals={props.conversationComposerTerminals}
                onAddComposerTerminalAttachment={props.onAddConversationTerminalAttachment}
                onUpdateComposerTerminalAttachment={props.onUpdateConversationTerminalAttachment}
                onRemoveComposerTerminalAttachment={props.onRemoveConversationTerminalAttachment}
                projectTerminals={projectTerminals}
                onFocusTerminal={onFocusTerminal}
                onComposerChange={props.onConversationComposerChange}
                onComposerDocumentChange={props.onConversationComposerDocumentChange}
                onOpenSkillDocument={props.onOpenSkillDocument}
                composerSkills={props.conversationComposerSkills}
                onComposerSkillsChange={props.onConversationComposerSkillsChange}
                composerMention={props.conversationComposerMention}
                composerRoute={props.conversationComposerRoute}
                composerReturnedInputOperationId={
                  props.conversationComposerReturnedInputOperationId
                }
                composerUserInformation={props.conversationComposerUserInformation}
                composerRevision={props.conversationComposerRevision}
                onClearSubmittedDraft={props.onClearSubmittedConversationDraft}
                onOpenBtwSideChat={props.onOpenBtwSideChat}
                onAskInSideChat={props.onAskInSideChat}
                onOpenSideChat={props.onOpenSideChat}
                onOpenSession={props.onOpenSession}
                resolveSideChatTitle={props.resolveSideChatTitle}
                onComposerMentionChange={props.onConversationComposerMentionChange}
                loading={props.conversationLoading}
                sending={props.sendingMessage}
                stopping={props.stoppingMessage}
                agentActionsEnabled={props.agentActionsEnabled}
                error={props.conversationError}
                onSend={props.onSendMessage}
                onSaveCommentDraft={props.onSaveCommentDraft}
                onRemoveCommentDraft={props.onRemoveCommentDraft}
                onStop={props.onStopRun}
                onStopSpecialistRun={props.onStopSpecialistRun}
                selectedSpecialistRunId={selectedSpecialistRunId}
                onSelectSpecialistRun={onSelectSpecialistRun}
                selectedLinkedActionId={selectedLinkedActionId}
                onInspectLinkedWorktree={onInspectLinkedWorktree}
                onOpenSetup={props.onOpenSetup}
                onUndoWorkspaceChanges={onUndoWorkspaceChanges}
                onUndoWorkspaceFile={onUndoWorkspaceFile}
                onRequestRestoreCheckpoint={onRequestRestoreCheckpoint}
                activeWorkspaceDiff={resolvedActiveWorkspaceDiff}
                activeWorkspaceFilePath={
                  isChangesActive
                    ? (props.activeWorkspaceFilePath ??
                      (props.workspaceChangesPanel?.sessionId === selectedSession.id
                        ? props.workspaceChangesPanel.path
                        : undefined))
                    : undefined
                }
                onRespondNativePermission={props.onRespondNativePermission}
                onRespondNativeInput={props.onRespondNativeInput}
                onRespondRoleDelegation={props.onRespondRoleDelegation}
                nativeInputDrafts={props.nativeInputDrafts}
                onNativeInputDraftChange={props.onNativeInputDraftChange}
                onOpenWorkspaceChanges={props.onOpenWorkspaceChanges}
                onPrepareWorkspaceChanges={props.onPrepareWorkspaceChanges}
                onOpenProjectFile={props.onOpenProjectFile}
                onExpandPreview={props.onOpenRichPreview}
                onOpenComment={props.onOpenComment}
                onNotice={props.onNotice}
                projectName={
                  activeProject?.name ??
                  props.projects.find((item) => item.id === selectedSession.projectId)?.name
                }
                onBindWorktree={props.onBindSessionWorktree}
                onRecreateWorktree={props.onRecreateSessionWorktree}
                onArchiveSession={props.onArchiveSession}
                onJumpToSession={props.onSelectSession}
                remoteHostName={
                  props.remoteControl?.isRemoteActive
                    ? props.remoteControl.activeHost?.hostName
                    : undefined
                }
                remoteConnectionNotice={
                  props.remoteControl?.isRemoteActive ? (
                    <RemoteComposerConnectionNotice
                      activeHost={props.remoteControl.activeHost}
                      onReconnect={(hostId) => void props.remoteControl?.reconnectHost(hostId)}
                    />
                  ) : undefined
                }
                runtimePreparation={props.runtimePreparation}
                runtimeRecoveryBar={props.runtimeRecoveryBar}
                worktreeDelivery={
                  worktreeDelivery
                    ? {
                        status: worktreeDelivery.status,
                        loading: worktreeDelivery.loading,
                        error: worktreeDelivery.error,
                        onRefresh: () => worktreeDelivery.refresh({ force: true }),
                        onOpenModal: worktreeDelivery.openModal,
                        onArchiveAndClean: onArchiveAndCleanWorktree,
                      }
                    : undefined
                }
                messageNavigation={props.messageNavigation}
              />
            </ConversationErrorBoundary>
          </WorkspaceHostScope>
        </div>
      </div>
    )
  }
  const remoteActive = Boolean(props.remoteControl?.isRemoteActive)
  const activeRemoteHostId = remoteActive ? props.remoteControl?.activeHost?.hostId : undefined
  const matchingRemoteCatalog =
    remoteActive &&
    activeRemoteHostId &&
    props.remoteControl?.remoteCatalog?.hostId === activeRemoteHostId
      ? props.remoteControl.remoteCatalog
      : undefined
  const catalogLoading = remoteActive
    ? Boolean(props.remoteControl?.remoteCatalogLoading) ||
      !matchingRemoteCatalog ||
      props.remoteControl?.activeHost?.connectionState === 'connecting' ||
      props.remoteControl?.activeHost?.connectionState === 'reconnecting'
    : props.loading
  const hasVisibleProjects = remoteActive
    ? Boolean(matchingRemoteCatalog?.projects.some((project) => !project.archivedAt))
    : props.projects.length > 0
  if (catalogLoading && !hasVisibleProjects) {
    return (
      <ScrollArea inset="sheet" className="h-full" viewportClassName="h-full">
        <main
          className="flex min-h-full items-center justify-center gap-group text-body text-secondary"
          aria-busy="true"
        >
          <span className="primary-action-spinner" aria-hidden="true" /> <LoadingProjectsLabel />
        </main>
      </ScrollArea>
    )
  }
  if (activeProject) {
    const activeHostKey = props.remoteControl?.isRemoteActive
      ? props.remoteControl.activeHostKey
      : 'local'
    const creatingReadySession = Boolean(
      props.quickCreating &&
      props.quickCreating.hostKey === activeHostKey &&
      props.quickCreating.projectId === activeProject.id &&
      !props.quickCreating.groupId,
    )
    return (
      <ScrollArea inset="sheet" className="h-full" viewportClassName="h-full">
        <ProjectReadyState
          project={activeProject}
          creating={creatingReadySession}
          error={props.sessionError}
          onCreate={() => props.onStartSession(activeProject.id)}
          onRetry={props.onRetrySessions}
        />
      </ScrollArea>
    )
  }
  if (remoteActive) {
    return (
      <ScrollArea inset="sheet" className="h-full" viewportClassName="h-full">
        <main className="flex min-h-full items-center justify-center px-section">
          <div className="w-full max-w-[46rem]">
            <RemoteComposerConnectionNotice
              activeHost={props.remoteControl?.activeHost}
              onReconnect={(hostId) => void props.remoteControl?.reconnectHost(hostId)}
            />
          </div>
        </main>
      </ScrollArea>
    )
  }
  return (
    <ScrollArea inset="sheet" className="h-full" viewportClassName="h-full">
      <ProjectEmptyState
        updateAvailable={props.updateAvailable ?? false}
        adding={props.adding}
        error={props.error}
        onAddProject={props.onAddProject}
        onOpenSettings={props.onOpenSettings}
        onRetry={props.onRetry}
        settingsButtonRef={props.settingsButtonRef}
      />
    </ScrollArea>
  )
}

function LoadingProjectsLabel(): React.JSX.Element {
  const { t } = useI18n()
  return <>{t('workspace.loading_projects')}</>
}

export const MemoizedWorkspaceContent = memo(WorkspaceContent)
