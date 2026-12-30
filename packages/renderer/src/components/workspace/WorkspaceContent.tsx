import { Globe } from 'lucide-react'
import { memo, useCallback, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react'

import type {
  CollaborationSession,
  Project,
  ProjectScript,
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
import type { ProjectScriptsController } from '../terminal/ProjectScriptsControl'
import type {
  TerminalScriptRunInfo,
  WorkspaceTerminalsState,
} from '../terminal/useWorkspaceTerminals'
import type { ActiveWorkspaceDiffTarget, WorkspaceViewProps } from './WorkspaceView'

import { isWebClientEnvironment } from '../../app/client-environment'
import { WorkspaceHostScope } from '../../app/remote-host-scope'
import { useI18n } from '../../i18n/LocaleProvider'
import { ConversationView } from '../conversation/ConversationView'
import { focusTerminalView } from '../terminal/terminal-view-cache'
import { TerminalPanel } from '../terminal/TerminalPanel'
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
          onOpenAppDefaults={
            isWebClientEnvironment() || props.remoteControl?.isRemoteActive
              ? undefined
              : () => props.onOpenSettings('session-defaults')
          }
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
                composerQueueReturnOperationId={props.conversationComposerQueueReturnOperationId}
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
                sendTargetBlocked={props.sendTargetBlocked}
                error={props.conversationError}
                onClearError={props.onClearConversationError}
                recoveryGeneration={props.recoveryGeneration}
                onRemoteConnectionBlocked={props.onRemoteConnectionBlocked}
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
                      immediateRevealToken={props.remoteImmediateRevealToken}
                    />
                  ) : undefined
                }
                runtimePreparation={props.runtimePreparation}
                runtimeRecoveryBar={props.runtimeRecoveryBar}
                runtimeRecoveryAuthAgentIds={props.runtimeRecoveryAuthAgentIds}
                worktreeDelivery={
                  worktreeDelivery
                    ? {
                        status: worktreeDelivery.status,
                        loading: worktreeDelivery.loading,
                        error: worktreeDelivery.error,
                        actionsVerified: worktreeDelivery.actionsVerified,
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
  const activeHostCatalogState = activeRemoteHostId
    ? props.remoteControl?.catalogStateByHostId[activeRemoteHostId]
    : undefined
  const matchingRemoteCatalog =
    activeHostCatalogState?.snapshot ??
    (remoteActive &&
    activeRemoteHostId &&
    props.remoteControl?.remoteCatalog?.hostId === activeRemoteHostId
      ? props.remoteControl.remoteCatalog
      : undefined)
  const remoteConnState = props.remoteControl?.activeHost?.connectionState
  const remoteCatalogError = activeHostCatalogState?.error
  const catalogLoading = remoteActive
    ? Boolean(activeHostCatalogState?.loading) ||
      (!matchingRemoteCatalog &&
        !remoteCatalogError &&
        (remoteConnState === 'connecting' ||
          remoteConnState === 'reconnecting' ||
          remoteConnState === 'connected'))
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
        {props.runtimeRecoveryBar ? (
          <div className="mx-auto w-full max-w-[46rem] px-section pt-4">
            {props.runtimeRecoveryBar}
          </div>
        ) : null}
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
          <div className="flex w-full max-w-[46rem] flex-col gap-3">
            {remoteConnState !== 'connected' ? (
              <RemoteComposerConnectionNotice
                activeHost={props.remoteControl?.activeHost}
                onReconnect={(hostId) => void props.remoteControl?.reconnectHost(hostId)}
                immediateRevealToken={props.remoteImmediateRevealToken}
              />
            ) : (
              <RemoteCatalogStatusNotice
                hostName={props.remoteControl?.activeHost?.hostName ?? ''}
                hasError={Boolean(remoteCatalogError && !matchingRemoteCatalog)}
                onRetry={
                  activeRemoteHostId
                    ? () => void props.remoteControl?.refreshRemoteHostCatalog(activeRemoteHostId)
                    : undefined
                }
              />
            )}
            {props.runtimeRecoveryBar}
          </div>
        </main>
      </ScrollArea>
    )
  }
  return (
    <ScrollArea inset="sheet" className="h-full" viewportClassName="h-full">
      {props.runtimeRecoveryBar ? (
        <div className="mx-auto w-full max-w-[46rem] px-section pt-4">
          {props.runtimeRecoveryBar}
        </div>
      ) : null}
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

function RemoteCatalogStatusNotice({
  hostName,
  hasError,
  onRetry,
}: {
  readonly hostName: string
  readonly hasError: boolean
  readonly onRetry?: (() => void) | undefined
}): React.JSX.Element {
  const { t } = useI18n()
  if (hasError) {
    return (
      <output
        data-testid="remote-catalog-error-notice"
        className="flex items-center justify-between gap-3 rounded-xl border border-status-warning/30 bg-status-warning-muted px-3 py-2 text-caption font-medium text-status-warning-foreground"
      >
        <span className="flex min-w-0 items-center gap-2">
          <Globe aria-hidden="true" className="size-3.5 shrink-0 text-current" strokeWidth={1.9} />
          <span className="truncate">
            {t('remote_control.sidebar.offline', { name: hostName })}
          </span>
        </span>
        {onRetry ? (
          <button
            type="button"
            onClick={onRetry}
            data-testid="remote-catalog-retry-button"
            className="shrink-0 cursor-pointer rounded-control border border-status-warning/40 px-2.5 py-0.5 text-[11.5px] font-medium text-status-warning-foreground transition-colors hover:bg-status-warning/15"
          >
            {t('remote_control.sidebar.retry')}
          </button>
        ) : null}
      </output>
    )
  }
  return (
    <output
      data-testid="remote-catalog-empty-notice"
      className="flex items-center justify-center gap-2 rounded-xl border border-border-strong bg-surface-muted px-4 py-3 text-body text-secondary"
    >
      <Globe aria-hidden="true" className="size-4 shrink-0 text-tertiary" strokeWidth={1.9} />
      <span>{t('remote_control.sidebar.empty')}</span>
    </output>
  )
}

export const MemoizedWorkspaceContent = memo(WorkspaceContent)

export function WorkspaceContentWithTerminals({
  props,
  selectedSession,
  creatingProject,
  activeProject,
  isChangesActive,
  onRegisterShowCurrentPlan,
  onRegisterCanAttachTerminal,
  onRegisterSpecialistInteractions,
  sharedRenderWorkspaceChanges,
  onRequestRestoreCheckpoint,
  onUndoWorkspaceChanges,
  onUndoWorkspaceFile,
  terminalProjects,
  activeTerminalProjectId,
  terminalReadOnly,
  remoteTerminalScopeKey,
  onRemoteTerminalPermissionDenied,
  workspaceTerminals,
  projectScripts,
  onRunProjectScript,
  onOpenManageScripts,
  onFixTerminalError,
  fixingErrorTerminalId,
  terminalHostContainerRef,
  restoreFocusAfterTerminalCollapse,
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
  onRegisterShowCurrentPlan: (fn: (() => void) | undefined) => void
  onRegisterCanAttachTerminal: (fn: (() => boolean) | undefined) => void
  onRegisterSpecialistInteractions: (handlers: SpecialistInteractionHandlers | undefined) => void
  sharedRenderWorkspaceChanges: RenderWorkspaceChangesFn
  onRequestRestoreCheckpoint: (
    checkpointId: string,
    options?: { fromForkedDivider?: boolean },
  ) => void
  onUndoWorkspaceChanges: (changeSetId: string) => Promise<boolean>
  onUndoWorkspaceFile?: ((changeSetId: string, path: string) => Promise<boolean>) | undefined
  terminalProjects: Project[]
  activeTerminalProjectId?: string | undefined
  terminalReadOnly: boolean
  remoteTerminalScopeKey?: string | undefined
  onRemoteTerminalPermissionDenied?: ((source?: 'view' | 'control') => void) | undefined
  workspaceTerminals: WorkspaceTerminalsState
  projectScripts: ProjectScriptsController
  onRunProjectScript?: ((script: ProjectScript) => void) | undefined
  onOpenManageScripts?: ((projectId: string) => void) | undefined
  onFixTerminalError?:
    | ((terminal: TerminalSummary, scriptRun?: TerminalScriptRunInfo) => void)
    | undefined
  fixingErrorTerminalId?: string | undefined
  terminalHostContainerRef: React.RefObject<HTMLDivElement | null>
  restoreFocusAfterTerminalCollapse: () => void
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
  const activeProjectId = activeTerminalProjectId
  const activeUi = activeProjectId ? workspaceTerminals.uiByProject[activeProjectId] : undefined
  const activeTerminalVisible = Boolean(
    activeProjectId &&
    !props.settingsPage &&
    !creatingProject &&
    !props.projectDefaultsView &&
    !props.nativePresentationSuspended &&
    activeUi?.open,
  )
  const activeTerminalMaximized = Boolean(activeTerminalVisible && activeUi?.maximized)
  const mountedProjectIds = useMemo(() => {
    if (!activeProjectId) return []
    if (!terminalProjects.some((project) => project.id === activeProjectId)) return []
    const shouldMount =
      Boolean(workspaceTerminals.uiByProject[activeProjectId]?.open) ||
      (workspaceTerminals.terminalsByProject[activeProjectId]?.length ?? 0) > 0
    return shouldMount ? [activeProjectId] : []
  }, [
    activeProjectId,
    terminalProjects,
    workspaceTerminals.uiByProject,
    workspaceTerminals.terminalsByProject,
  ])

  const activeTerminalOpenRef = useRef(activeTerminalVisible)
  useLayoutEffect(() => {
    activeTerminalOpenRef.current = activeTerminalVisible
  }, [activeTerminalVisible])
  const handleFocusTerminal = useCallback(
    (terminalId: string) => {
      if (!activeProjectId) return
      workspaceTerminals.selectTerminalTab(activeProjectId, terminalId)
      if (!activeTerminalOpenRef.current) {
        void workspaceTerminals.openProjectTerminal(activeProjectId)
      } else {
        window.requestAnimationFrame(() => {
          focusTerminalView(terminalId)
        })
      }
    },
    [activeProjectId, workspaceTerminals],
  )
  const activeProjectTerminals =
    selectedSession && activeProjectId && selectedSession.projectId === activeProjectId
      ? workspaceTerminals.terminalsByProject[activeProjectId]
      : undefined

  return (
    <div ref={terminalHostContainerRef} className="flex h-full min-h-0 flex-col overflow-hidden">
      <div
        className="pact-center-sheet-frame flex-1 min-h-0"
        hidden={activeTerminalMaximized}
        inert={activeTerminalMaximized || undefined}
      >
        <div className="workspace-sheet pact-workspace-chat-sheet flex h-full min-h-0 flex-col overflow-hidden">
          <div className="min-h-0 flex-1 overflow-hidden">
            <MemoizedWorkspaceContent
              props={props}
              selectedSession={selectedSession}
              creatingProject={creatingProject}
              activeProject={activeProject}
              isChangesActive={isChangesActive}
              terminalMaximized={activeTerminalMaximized}
              onRegisterShowCurrentPlan={onRegisterShowCurrentPlan}
              onRegisterCanAttachTerminal={onRegisterCanAttachTerminal}
              onRegisterSpecialistInteractions={onRegisterSpecialistInteractions}
              sharedRenderWorkspaceChanges={sharedRenderWorkspaceChanges}
              projectTerminals={activeProjectTerminals}
              onFocusTerminal={activeProjectId ? handleFocusTerminal : undefined}
              onRequestRestoreCheckpoint={onRequestRestoreCheckpoint}
              onUndoWorkspaceChanges={onUndoWorkspaceChanges}
              onUndoWorkspaceFile={onUndoWorkspaceFile}
              planPane={planPane}
              selectedSpecialistRunId={selectedSpecialistRunId}
              onSelectSpecialistRun={onSelectSpecialistRun}
              selectedLinkedActionId={selectedLinkedActionId}
              onInspectLinkedWorktree={onInspectLinkedWorktree}
              worktreeDelivery={worktreeDelivery}
              onArchiveAndCleanWorktree={onArchiveAndCleanWorktree}
            />
          </div>
        </div>
      </div>
      {mountedProjectIds.map((projectId) => {
        const list = workspaceTerminals.terminalsByProject[projectId] ?? []
        const ui = workspaceTerminals.uiByProject[projectId] ?? {
          open: false,
          maximized: false,
          height: 248,
        }
        const isCurrentProject =
          activeProjectId === projectId &&
          !props.settingsPage &&
          !creatingProject &&
          !props.projectDefaultsView &&
          !props.nativePresentationSuspended
        const activeTerminalForProject =
          list.find((item) => item.id === ui.activeTerminalId) ?? list[0]
        const pendingForProject =
          workspaceTerminals.pendingClose &&
          list.some((item) => item.id === workspaceTerminals.pendingClose?.terminalId)
            ? workspaceTerminals.pendingClose
            : undefined
        const canRunScripts = isCurrentProject && !terminalReadOnly && Boolean(onRunProjectScript)
        const currentSession =
          selectedSession?.projectId === projectId ? selectedSession : undefined
        const canFixTerminal = Boolean(isCurrentProject && onFixTerminalError && currentSession)
        return (
          <TerminalPanel
            key={projectId}
            projectId={projectId}
            active={isCurrentProject}
            platform={props.platform}
            workspaceContainerRef={terminalHostContainerRef}
            terminals={list}
            uiState={ui}
            busy={Boolean(workspaceTerminals.busyByProject[projectId])}
            error={workspaceTerminals.errorByProject[projectId]}
            inputError={
              activeTerminalForProject
                ? workspaceTerminals.inputErrorByTerminal[activeTerminalForProject.id]
                : undefined
            }
            pendingClose={pendingForProject}
            onSelectTab={(terminalId) =>
              workspaceTerminals.selectTerminalTab(projectId, terminalId)
            }
            activeWorktreeBranch={
              isCurrentProject ? currentSession?.worktree?.branchName : undefined
            }
            onCreateTab={() =>
              void workspaceTerminals.createTab(projectId, {
                sessionId: currentSession?.id,
                target: 'session_workspace',
              })
            }
            onCreateMainTab={() =>
              void workspaceTerminals.createTab(projectId, { target: 'main_directory' })
            }
            onRequestCloseTab={(terminalId) =>
              void workspaceTerminals.requestCloseTab(projectId, terminalId)
            }
            onConfirmCloseTab={() => void workspaceTerminals.confirmPendingClose()}
            onCancelCloseTab={() => workspaceTerminals.cancelPendingClose()}
            onToggleMaximize={() =>
              workspaceTerminals.setProjectMaximized(projectId, !ui.maximized)
            }
            onCollapse={() => {
              workspaceTerminals.collapseProjectTerminal(projectId)
              restoreFocusAfterTerminalCollapse()
            }}
            onHeightChange={(height) => workspaceTerminals.setProjectHeight(projectId, height)}
            onInputError={(terminalId, message) =>
              workspaceTerminals.setTerminalInputError(terminalId, message)
            }
            onManualInput={(terminalId) => workspaceTerminals.clearTerminalScriptRun(terminalId)}
            nativePresentationSuspended={props.nativePresentationSuspended}
            scripts={canRunScripts ? projectScripts.scripts : undefined}
            primaryScript={canRunScripts ? projectScripts.primaryScript : undefined}
            runningScriptId={canRunScripts ? projectScripts.runningScriptId : undefined}
            onRunScript={isCurrentProject && !terminalReadOnly ? onRunProjectScript : undefined}
            onOpenManageScripts={
              isCurrentProject && !terminalReadOnly && onOpenManageScripts
                ? () => onOpenManageScripts(projectId)
                : undefined
            }
            activeScriptRun={
              activeTerminalForProject
                ? workspaceTerminals.scriptRunsByTerminal[activeTerminalForProject.id]
                : undefined
            }
            onFixError={canFixTerminal ? onFixTerminalError : undefined}
            onAttachContext={
              canFixTerminal && onFixTerminalError
                ? (terminal) => onFixTerminalError(terminal)
                : undefined
            }
            fixingError={Boolean(fixingErrorTerminalId)}
            readOnly={terminalReadOnly}
            remoteScopeKey={remoteTerminalScopeKey}
            onRemoteSummaryUpdated={
              remoteTerminalScopeKey
                ? (summary) => workspaceTerminals.updateRemoteTerminalSummary(summary)
                : undefined
            }
            onRemotePermissionDenied={onRemoteTerminalPermissionDenied}
            onTakeOverControl={(terminalId) =>
              void workspaceTerminals.claimControl(projectId, terminalId)
            }
            takingOverControl={Boolean(
              activeTerminalForProject &&
              workspaceTerminals.claimingTerminalId === activeTerminalForProject.id,
            )}
          />
        )
      })}
    </div>
  )
}
