import {
  resolveConfiguredAgents,
  nativeContextBusyMessageKey,
  resolveActiveRoles,
  type SessionSettings,
  type DefaultSessionSettingsEditorState,
  type ProjectSessionDefaultsEditorState,
  type ProjectSessionDefaultsGetInput,
  type ProjectSessionDefaultsResetInput,
  type ProjectSessionDefaultsSaveInput,
  type ProjectSessionDefaultsState,
  type RequestedAgentsInput,
  type RpcResult,
  type RuntimeAgentId,
  SESSION_CATALOG_PAGE_BYTES,
  SessionRestoreInput,
  WorkspaceSearchResolveInput,
  WorkspaceSearchResolution,
  SessionArchiveInput,
  SessionPinInput,
  SessionSidebarHiddenInput,
  SessionCatalogChange,
  SessionCatalogPage,
  SessionCatalogPageInput,
  SessionCatalogPushEvent,
  SessionCreateInput,
  SessionMarkReadInput,
  SessionRenameInput,
  ResolvedSessionSettingsEditorState,
  SessionSettingsSaveResult,
  SessionSettingsInput,
  SessionSettingsSaveInput,
  SessionPermissionSaveInput,
  SessionSpeedSaveInput,
  SessionLeadModelSaveInput,
  NativeSessionOpenInput,
  NativeJumpListSuppressionInput,
  NativeSessionRow,
  SessionPage,
  SessionPageInput,
  SessionGroupPage,
  SessionGroupPageInput,
  SessionGroupDetail,
  SessionGroupDetailInput,
  SessionMembership,
  SessionMembershipInput,
  LocateSessionNavigationInput,
  LocatedSessionNavigation,
  SessionCreationState,
  SessionCreationStateInput,
  CreateSessionGroupInput,
  UpdateSessionGroupInput,
  MoveSessionGroupInput,
  DissolveSessionGroupInput,
  SetSessionGroupInput,
  SessionGroupMutation,
} from '@pact/contracts'
import {
  OversizedCatalogSessionError,
  ProjectCatalogRepository,
  SessionPermissionConfirmationError,
  SessionPinLimitError,
  SessionRepository,
  SessionSettingsConflictError,
  SessionWorktreeConflictError,
  StaleCatalogCursorError,
  StaleSessionGroupError,
  WorkspaceArchiveConflictError,
} from '@pact/persistence'

import type { Conversation } from '../conversation/conversation'

import { recordDiagnostic } from '../../diagnostics/utility-log'
import { applyLiveBackgroundSessionActivity } from '../conversation/conversation-admission-gate'
import { DefaultSessionSettings } from '../default-session-settings/default-session-settings'
import { buildAgentDisabledError } from '../runtime-preparation/readiness-cache-store'
import {
  SessionWorktreeError,
  type PreparedNewWorktree,
  type SessionWorktreeManager,
} from '../session-worktree/session-worktree-manager'
import {
  defaultResolveSessionWorkspaceRoot,
  type SessionWorkspaceRootResolver,
} from './session-workspace-root'

type SettingsRuntime = Pick<
  Conversation,
  'roleReplacementBlock' | 'preemptChecksForRoleReplacement'
> &
  Partial<Pick<Conversation, 'leadCapabilityDowngradeBlocked'>>

function replacesRole(current: SessionSettings, next: SessionSettingsSaveInput['settings']) {
  return (
    current.lead.agentId !== next.lead.agentId ||
    resolveActiveRoles(current.roles).some((role) => {
      const replacement = next.roles.find((candidate) => candidate.id === role.id)
      return (
        !replacement ||
        replacement.agentId !== role.agentId ||
        (role.capability === 'write' && replacement.capability === 'read_only')
      )
    })
  )
}

export class SessionWorkspace {
  private pendingCreation: SessionCreationStateInput | undefined

  constructor(
    private readonly projects: ProjectCatalogRepository,
    private readonly sessions: SessionRepository,
    private readonly defaultSettings: DefaultSessionSettings,
    private readonly onTitleChanged?: (sessionId: string) => void,
    private readonly onNativeMetadataChanged?: () => void,
    private readonly resolveSessionWorkspaceRoot: SessionWorkspaceRootResolver = defaultResolveSessionWorkspaceRoot,
    private readonly sessionWorktrees?: SessionWorktreeManager,
    private readonly liveBackgroundAgentForSession?: (
      sessionId: string,
    ) => RuntimeAgentId | undefined,
    private readonly onCatalogPush?: (event: SessionCatalogPushEvent) => void,
  ) {}

  private publishCatalogPush(event: SessionCatalogPushEvent): void {
    try {
      this.onCatalogPush?.(event)
    } catch {
      /* Cosmetic catalog push cannot fail a committed durable mutation. */
    }
  }

  private decorateSession<T extends SessionCatalogPage['sessions'][number]>(session: T): T {
    return applyLiveBackgroundSessionActivity(
      session,
      this.liveBackgroundAgentForSession?.(session.id),
    )
  }

  private decorateSessions<T extends SessionCatalogPage['sessions'][number]>(sessions: T[]): T[] {
    if (!this.liveBackgroundAgentForSession) return sessions
    return sessions.map((session) => this.decorateSession(session))
  }

  private decorateChange(change: SessionCatalogChange): SessionCatalogChange {
    const session = this.decorateSession(change.session)
    const resolvedSideChat = change.resolvedSideChat
      ? this.decorateSession(change.resolvedSideChat)
      : undefined
    return session === change.session && resolvedSideChat === change.resolvedSideChat
      ? change
      : {
          ...change,
          session,
          ...(resolvedSideChat ? { resolvedSideChat } : {}),
        }
  }

  private decorateGroupMutation(mutation: SessionGroupMutation): SessionGroupMutation {
    if (!mutation.session) return mutation
    const session = this.decorateSession(mutation.session)
    return session === mutation.session ? mutation : { ...mutation, session }
  }

  readQuitRecent(): NativeSessionRow[] {
    return this.sessions.nativeQuitRecent()
  }

  resolveNativeSession(sessionId: string): RpcResult<SessionCatalogChange> {
    try {
      return {
        ok: true,
        value: this.decorateChange(this.sessions.resolveNativeSession(sessionId)),
      }
    } catch {
      return {
        ok: false,
        error: {
          code: 'VALIDATION',
          message: 'This Session or its Project is archived or no longer available.',
        },
      }
    }
  }

  async resolveSearchHit(
    input: WorkspaceSearchResolveInput,
  ): Promise<RpcResult<WorkspaceSearchResolution>> {
    const unavailable: RpcResult<never> = {
      ok: false,
      error: { code: 'VALIDATION', message: 'This Session or its Project is unavailable.' },
    }
    try {
      const read = () => {
        const target = this.sessions.find(input.sessionId)
        const parent = target?.parentSessionId ? this.sessions.find(target.parentSessionId) : target
        const project = this.projects.find(input.projectId)
        return target &&
          parent &&
          target.projectId === input.projectId &&
          parent.projectId === input.projectId &&
          project &&
          !project.archivedAt
          ? { target, parent }
          : undefined
      }
      const initial = read()
      if (!initial) return unavailable
      const recreateWorktree =
        initial.parent.status === 'archived'
          ? ((await this.sessionWorktrees
              ?.archiveRestoreNeedsRebuild(initial.parent.id)
              .catch(() => false)) ?? false)
          : false
      const live = read()
      if (!live) return unavailable
      const { target, parent } = live
      if (target.status !== 'archived' && parent.status !== 'archived') {
        const active = this.resolveNativeSession(target.id)
        return active.ok
          ? { ok: true, value: { change: active.value, recreateWorktree: false } }
          : active
      }
      const change = this.sessions.change(parent.id)
      if (target.parentSessionId) change.resolvedSideChat = target
      if (Buffer.byteLength(JSON.stringify(change)) > SESSION_CATALOG_PAGE_BYTES) return unavailable
      return {
        ok: true,
        value: { change, recreateWorktree: parent.status === 'archived' && recreateWorktree },
      }
    } catch {
      return unavailable
    }
  }

  recordNativeSessionOpened(input: NativeSessionOpenInput): RpcResult<{ recorded: true }> {
    try {
      if (this.sessions.recordNativeOpened(input)) this.nativeMetadataChanged()
      return { ok: true, value: { recorded: true } }
    } catch {
      return {
        ok: false,
        error: { code: 'CONFLICT', message: 'This Session opening could not be recorded.' },
      }
    }
  }

  updateNativeJumpListSuppression(
    input: NativeJumpListSuppressionInput,
  ): RpcResult<{ updated: true }> {
    try {
      if (this.sessions.updateNativeJumpListSuppression(input)) this.nativeMetadataChanged()
      return { ok: true, value: { updated: true } }
    } catch {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Taskbar preferences could not be saved.' },
      }
    }
  }

  load(input: SessionCatalogPageInput): RpcResult<SessionCatalogPage> {
    try {
      const page = this.sessions.readPage(input.projectId, input.cursor)
      return { ok: true, value: { ...page, sessions: this.decorateSessions(page.sessions) } }
    } catch (error) {
      if (error instanceof StaleCatalogCursorError) {
        return { ok: false, error: { code: 'CONFLICT', message: error.message } }
      }
      if (error instanceof OversizedCatalogSessionError) {
        return { ok: false, error: { code: 'VALIDATION', message: error.message } }
      }
      return { ok: false, error: { code: 'INTERNAL', message: 'Sessions could not be loaded.' } }
    }
  }

  loadPage(input: SessionPageInput): RpcResult<SessionPage> {
    try {
      const page = this.sessions.readSessionPage(input)
      return { ok: true, value: { ...page, sessions: this.decorateSessions(page.sessions) } }
    } catch (error) {
      if (error instanceof StaleCatalogCursorError) {
        return { ok: false, error: { code: 'CONFLICT', message: error.message } }
      }
      if (error instanceof OversizedCatalogSessionError) {
        return { ok: false, error: { code: 'VALIDATION', message: error.message } }
      }
      return { ok: false, error: { code: 'INTERNAL', message: 'Sessions could not be loaded.' } }
    }
  }

  loadGroups(input: SessionGroupPageInput): RpcResult<SessionGroupPage> {
    try {
      return { ok: true, value: this.sessions.readSessionGroups(input) }
    } catch (error) {
      if (error instanceof StaleSessionGroupError) {
        return { ok: false, error: { code: 'CONFLICT', message: error.message } }
      }
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Session groups could not be loaded.' },
      }
    }
  }

  loadGroup(input: SessionGroupDetailInput): RpcResult<SessionGroupDetail> {
    try {
      return { ok: true, value: this.sessions.readSessionGroup(input) }
    } catch {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'The Session group could not be loaded.' },
      }
    }
  }

  loadMembership(input: SessionMembershipInput): RpcResult<SessionMembership> {
    try {
      return { ok: true, value: this.sessions.readSessionMembership(input) }
    } catch {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Session membership could not be loaded.' },
      }
    }
  }

  locate(input: LocateSessionNavigationInput): RpcResult<LocatedSessionNavigation> {
    try {
      const located = this.sessions.locateSessionNavigation(input)
      return {
        ok: true,
        value: { ...located, sessions: this.decorateSessions(located.sessions) },
      }
    } catch {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'The Session could not be located.' },
      }
    }
  }

  loadCreationState(input: SessionCreationStateInput): RpcResult<SessionCreationState> {
    try {
      const current = this.sessions.readSessionCreationState(input)
      const decorated =
        current.state === 'present'
          ? { ...current, session: this.decorateSession(current.session) }
          : current
      return {
        ok: true,
        value:
          this.pendingCreation?.sessionId === input.sessionId &&
          this.pendingCreation.projectId === input.projectId
            ? {
                state: 'pending',
                revision: current.revision,
                catalogRevision: current.catalogRevision,
              }
            : decorated,
      }
    } catch {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'The Session creation state could not be loaded.' },
      }
    }
  }

  createGroup(input: CreateSessionGroupInput): RpcResult<SessionGroupMutation> {
    try {
      const mutation = this.decorateGroupMutation(this.sessions.createSessionGroup(input))
      this.publishCatalogPush({ kind: 'group-mutation', projectId: input.projectId, mutation })
      return { ok: true, value: mutation }
    } catch (error) {
      return SessionWorkspace.groupMutationFailure(error, 'The Session group could not be created.')
    } finally {
      this.nativeMetadataChanged()
    }
  }

  updateGroup(input: UpdateSessionGroupInput): RpcResult<SessionGroupMutation> {
    try {
      const mutation = this.decorateGroupMutation(this.sessions.updateSessionGroup(input))
      this.publishCatalogPush({ kind: 'group-mutation', projectId: input.projectId, mutation })
      return { ok: true, value: mutation }
    } catch (error) {
      return SessionWorkspace.groupMutationFailure(error, 'The Session group could not be updated.')
    }
  }

  moveGroup(input: MoveSessionGroupInput): RpcResult<SessionGroupMutation> {
    try {
      const mutation = this.decorateGroupMutation(this.sessions.moveSessionGroup(input))
      this.publishCatalogPush({ kind: 'group-mutation', projectId: input.projectId, mutation })
      return { ok: true, value: mutation }
    } catch (error) {
      return SessionWorkspace.groupMutationFailure(error, 'The Session group could not be moved.')
    }
  }

  dissolveGroup(input: DissolveSessionGroupInput): RpcResult<SessionGroupMutation> {
    try {
      const mutation = this.decorateGroupMutation(this.sessions.dissolveSessionGroup(input))
      this.publishCatalogPush({ kind: 'group-mutation', projectId: input.projectId, mutation })
      return { ok: true, value: mutation }
    } catch (error) {
      return SessionWorkspace.groupMutationFailure(
        error,
        'The Session group could not be dissolved.',
      )
    } finally {
      this.nativeMetadataChanged()
    }
  }

  setGroup(input: SetSessionGroupInput): RpcResult<SessionGroupMutation> {
    try {
      const mutation = this.decorateGroupMutation(this.sessions.setSessionGroup(input))
      this.publishCatalogPush({ kind: 'group-mutation', projectId: input.projectId, mutation })
      return { ok: true, value: mutation }
    } catch (error) {
      return SessionWorkspace.groupMutationFailure(
        error,
        'The Session could not be moved to that group.',
      )
    } finally {
      this.nativeMetadataChanged()
    }
  }

  async prepareCreation(
    projectId: string,
    requestedAgents?: RequestedAgentsInput,
  ): Promise<RpcResult<DefaultSessionSettingsEditorState>> {
    const project = this.projects.find(projectId)
    if (!project || project.archivedAt) {
      return { ok: false, error: { code: 'VALIDATION', message: 'Project no longer exists.' } }
    }

    const prepared =
      typeof this.defaultSettings.loadProjectCreationEditorState === 'function'
        ? await this.defaultSettings.loadProjectCreationEditorState(
            projectId,
            project.directoryPath,
            requestedAgents,
          )
        : await this.defaultSettings.loadEditorState(project.directoryPath, requestedAgents)
    if (!prepared.ok) return prepared
    return prepared.value.current
      ? prepared
      : {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'Save App default settings before creating a Session.',
          },
        }
  }

  async loadProjectDefaults(
    input: ProjectSessionDefaultsGetInput,
  ): Promise<RpcResult<ProjectSessionDefaultsEditorState>> {
    const project = this.projects.find(input.projectId)
    if (!project || project.archivedAt) {
      return { ok: false, error: { code: 'VALIDATION', message: 'Project no longer exists.' } }
    }
    return this.defaultSettings.loadProjectDefaultsEditorState(
      input.projectId,
      project.directoryPath,
      input.requestedAgents,
    )
  }

  async saveProjectDefaults(
    input: ProjectSessionDefaultsSaveInput,
  ): Promise<RpcResult<ProjectSessionDefaultsState>> {
    const project = this.projects.find(input.projectId)
    if (!project || project.archivedAt) {
      return { ok: false, error: { code: 'VALIDATION', message: 'Project no longer exists.' } }
    }
    return this.defaultSettings.saveProjectDefaults(input, project.directoryPath)
  }

  resetProjectDefaults(
    input: ProjectSessionDefaultsResetInput,
  ): RpcResult<ProjectSessionDefaultsState> {
    const project = this.projects.find(input.projectId)
    if (!project || project.archivedAt) {
      return { ok: false, error: { code: 'VALIDATION', message: 'Project no longer exists.' } }
    }
    return this.defaultSettings.resetProjectDefaults(input.projectId)
  }

  async create(input: SessionCreateInput): Promise<RpcResult<SessionCatalogChange>> {
    const project = this.projects.find(input.projectId)
    if (!project || project.archivedAt) {
      return { ok: false, error: { code: 'VALIDATION', message: 'Project no longer exists.' } }
    }
    if (this.pendingCreation !== undefined) {
      return {
        ok: false,
        error: { code: 'CONFLICT', message: 'Another Session is still being created.' },
      }
    }
    let releaseReuse: (() => void) | undefined
    this.pendingCreation = { sessionId: input.sessionId, projectId: input.projectId }
    try {
      if (this.sessions.find(input.sessionId)) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'This Session already exists. Read its current state before retrying.',
          },
        }
      }
      if ('useProjectDefaults' in input) {
        const snapshot = await this.defaultSettings.validateProjectDefaultsForQuickCreate(
          input.projectId,
        )
        if (!snapshot.ok) return snapshot
        const { settings } = snapshot.value

        // Keep the final checks and the repository transaction in one synchronous turn.
        const currentProject = this.projects.find(input.projectId)
        if (!currentProject || currentProject.archivedAt) {
          return { ok: false, error: { code: 'VALIDATION', message: 'Project no longer exists.' } }
        }
        const current = this.defaultSettings.readCustomProjectDefaultsSnapshot(
          input.projectId,
          snapshot.value,
        )
        if (!current.ok) return current
        if (
          settings.permissionMode === 'full' &&
          this.defaultSettings.effectiveDefaultPermissionMode(input.projectId) !== 'full'
        ) {
          return {
            ok: false,
            error: { code: 'VALIDATION', message: 'Full access requires explicit confirmation.' },
          }
        }
        const disabled = this.defaultSettings.findDisabledAgentForSettings(settings)
        if (disabled) {
          return { ok: false, error: buildAgentDisabledError(disabled, 'VALIDATION') }
        }
        const created = this.decorateChange(
          this.sessions.create(
            {
              id: input.sessionId,
              projectId: input.projectId,
              title: 'New session',
              createdAt: new Date().toISOString(),
            },
            settings,
            input.groupId ?? null,
            input.expectedGroupRevision,
            undefined,
            { confirmedFullAccess: false },
          ),
        )
        this.publishCatalogPush({ kind: 'session-change', change: created, created: true })
        return { ok: true, value: created }
      }

      const effectiveDefaultPermission =
        typeof this.defaultSettings.effectiveDefaultPermissionMode === 'function'
          ? this.defaultSettings.effectiveDefaultPermissionMode(input.projectId)
          : this.defaultSettings.currentDefaultPermissionMode?.()
      if (
        input.settings.permissionMode === 'full' &&
        input.confirmedFullAccess !== true &&
        (effectiveDefaultPermission !== 'full' || input.saveAsProjectDefaults === true)
      ) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'Full access requires explicit confirmation.' },
        }
      }
      const validation = await this.defaultSettings.validateSettings(
        input.settings,
        project.directoryPath,
        { allowCache: !input.saveAsProjectDefaults },
      )
      if (!validation.ok) return validation
      const createdAt = new Date().toISOString()
      const createOptions = {
        confirmedFullAccess: input.confirmedFullAccess,
        ...(input.saveAsProjectDefaults ? { saveAsProjectDefaults: true } : {}),
      }

      const worktreeRequest = input.worktree
      if (worktreeRequest && worktreeRequest.mode !== 'main') {
        if (!this.sessionWorktrees) {
          return {
            ok: false,
            error: {
              code: 'RUNTIME_UNAVAILABLE',
              message: 'Isolated worktrees are unavailable in this runtime.',
            },
          }
        }
        if (worktreeRequest.mode === 'reuse') {
          releaseReuse = this.sessionWorktrees.reservePreservedWorktree(worktreeRequest.worktreeId)
          await this.sessionWorktrees.assertPreservedWorktreeReady(
            input.projectId,
            worktreeRequest.worktreeId,
          )
          const disabledBeforeCreate = this.defaultSettings.findDisabledAgentForSettings?.(
            input.settings,
          )
          if (disabledBeforeCreate) {
            return { ok: false, error: buildAgentDisabledError(disabledBeforeCreate, 'VALIDATION') }
          }
          const created = this.decorateChange(
            this.sessions.create(
              {
                id: input.sessionId,
                projectId: input.projectId,
                title: 'New session',
                createdAt,
              },
              input.settings,
              input.groupId ?? null,
              input.expectedGroupRevision,
              { mode: 'reuse', worktreeId: worktreeRequest.worktreeId },
              createOptions,
            ),
          )
          if (input.saveAsProjectDefaults) this.defaultSettings.invalidateAutoCatalogCache?.()
          this.publishCatalogPush({ kind: 'session-change', change: created, created: true })
          return { ok: true, value: created }
        }
        let prepared: PreparedNewWorktree | undefined
        try {
          prepared = await this.sessionWorktrees.prepareNewWorktree(input.projectId, {
            baseRef: worktreeRequest.baseRef,
            branchName: worktreeRequest.branchName,
          })
          const disabledBeforeCreate = this.defaultSettings.findDisabledAgentForSettings?.(
            input.settings,
          )
          if (disabledBeforeCreate) {
            await prepared.rollback()
            prepared = undefined
            return { ok: false, error: buildAgentDisabledError(disabledBeforeCreate, 'VALIDATION') }
          }
          const change = this.sessions.create(
            {
              id: input.sessionId,
              projectId: input.projectId,
              title: 'New session',
              createdAt,
            },
            input.settings,
            input.groupId ?? null,
            input.expectedGroupRevision,
            {
              mode: 'new',
              worktreeId: prepared.worktreeId,
              canonicalPath: prepared.canonicalPath,
              branchName: prepared.branchName,
              baseCommitOid: prepared.baseCommitOid,
            },
            createOptions,
          )
          const { copiedEnvFiles, skippedEnvSymlinks } = prepared
          prepared = undefined
          const created = this.decorateChange(change)
          if (input.saveAsProjectDefaults) this.defaultSettings.invalidateAutoCatalogCache?.()
          this.publishCatalogPush({ kind: 'session-change', change: created, created: true })
          return {
            ok: true,
            value: {
              ...created,
              ...(copiedEnvFiles.length ? { copiedEnvFiles } : {}),
              ...(skippedEnvSymlinks.length ? { skippedEnvSymlinks } : {}),
            },
          }
        } catch (error) {
          if (prepared) await prepared.rollback()
          throw error
        }
      }

      const created = this.decorateChange(
        this.sessions.create(
          {
            id: input.sessionId,
            projectId: input.projectId,
            title: 'New session',
            createdAt,
          },
          input.settings,
          input.groupId ?? null,
          input.expectedGroupRevision,
          undefined,
          createOptions,
        ),
      )
      if (input.saveAsProjectDefaults) this.defaultSettings.invalidateAutoCatalogCache?.()
      this.publishCatalogPush({ kind: 'session-change', change: created, created: true })
      return { ok: true, value: created }
    } catch (error) {
      return SessionWorkspace.catalogMutationFailure(error, 'Session could not be created.')
    } finally {
      releaseReuse?.()
      this.pendingCreation = undefined
      this.nativeMetadataChanged()
    }
  }

  archive(input: SessionArchiveInput): RpcResult<SessionCatalogChange> {
    try {
      const change = this.decorateChange(
        this.sessions.archive(input.sessionId, input.operationId, {
          removeWorktree: input.worktreeDisposition === 'remove',
        }),
      )
      this.publishCatalogPush({ kind: 'session-change', change })
      return { ok: true, value: change }
    } catch (error) {
      return SessionWorkspace.catalogMutationFailure(error, 'Session could not be deleted.')
    } finally {
      this.nativeMetadataChanged()
    }
  }

  archiveReceipt(sessionId: string): RpcResult<SessionCatalogChange> {
    try {
      return { ok: true, value: this.decorateChange(this.sessions.change(sessionId)) }
    } catch (error) {
      return SessionWorkspace.catalogMutationFailure(error, 'The archive result could not be read.')
    }
  }

  rename(input: SessionRenameInput): RpcResult<SessionCatalogChange> {
    try {
      const change = this.decorateChange(this.sessions.rename(input.sessionId, input.title))
      this.publishCatalogPush({ kind: 'session-change', change })
      return { ok: true, value: change }
    } catch (error) {
      return SessionWorkspace.catalogMutationFailure(error, 'Session could not be renamed.')
    } finally {
      // Catalog projection can be uncertain after the title committed. The
      // Native owner re-reads durable metadata; its I/O never gates this ACK.
      try {
        this.onTitleChanged?.(input.sessionId)
      } catch {
        /* Cosmetic sync cannot fail a saved rename. */
      }
      this.nativeMetadataChanged()
    }
  }

  markRead(input: SessionMarkReadInput): RpcResult<SessionCatalogChange> {
    try {
      return {
        ok: true,
        value: this.decorateChange(this.sessions.markRead(input.sessionId, input.throughSequence)),
      }
    } catch (error) {
      return SessionWorkspace.catalogMutationFailure(error, 'Session could not be marked read.')
    } finally {
      this.nativeMetadataChanged()
    }
  }

  async restoreRequestedSession(
    input: SessionRestoreInput,
  ): Promise<RpcResult<SessionCatalogChange>> {
    if (!input.searchCheckout) {
      if (this.sessionWorktrees?.isSessionWorkspaceBusy(input.sessionId)) {
        return {
          ok: false,
          error: {
            code: 'WORKSPACE_BUSY',
            message: 'The Session workspace is busy.',
            messageKey: 'conversation.archive.busy',
          },
        }
      }
      return this.restore(input)
    }
    try {
      this.sessions.assertRestoreAvailable(input.sessionId)
      const session = this.sessions.find(input.sessionId)
      if (session?.status === 'archived' && !session.parentSessionId && this.sessionWorktrees) {
        return await this.sessionWorktrees.withArchiveRestoreCheckout(
          session.id,
          input.searchCheckout === 'rebuild',
          (worktreeId) => this.restore(input, worktreeId),
        )
      }
      return this.restore(input)
    } catch (error) {
      return SessionWorkspace.catalogMutationFailure(error, 'Session could not be restored.')
    }
  }

  restore(
    input: SessionRestoreInput,
    verifiedWorktreeId?: string,
  ): RpcResult<SessionCatalogChange> {
    try {
      const change = this.decorateChange(this.sessions.restore(input.sessionId, verifiedWorktreeId))
      this.publishCatalogPush({ kind: 'session-change', change, created: true })
      return { ok: true, value: change }
    } catch (error) {
      return SessionWorkspace.catalogMutationFailure(error, 'Session could not be restored.')
    } finally {
      this.nativeMetadataChanged()
    }
  }

  setSidebarHidden(input: SessionSidebarHiddenInput): RpcResult<SessionCatalogChange> {
    try {
      const change = this.decorateChange(this.sessions.setSidebarHidden(input))
      this.publishCatalogPush({ kind: 'session-change', change })
      return { ok: true, value: change }
    } catch (error) {
      return SessionWorkspace.catalogMutationFailure(
        error,
        'Sidebar visibility could not be saved.',
      )
    }
  }

  setPinned(input: SessionPinInput): RpcResult<SessionCatalogChange> {
    try {
      const change = this.decorateChange(this.sessions.setPinned(input))
      this.publishCatalogPush({ kind: 'session-change', change })
      return { ok: true, value: change }
    } catch (error) {
      if (error instanceof SessionPinLimitError) {
        return {
          ok: false,
          error: {
            code: 'VALIDATION',
            message: error.message,
            messageKey: 'nav.pin_limit_reached',
            messageParams: { max: error.max },
          },
        }
      }
      return SessionWorkspace.catalogMutationFailure(error, 'Session pin state could not be saved.')
    }
  }

  async loadSettings(
    input: SessionSettingsInput,
    runtime?: SettingsRuntime,
  ): Promise<RpcResult<ResolvedSessionSettingsEditorState>> {
    const context = this.findContext(input.sessionId)
    if (!context.ok) return context

    const leadSwitchBlockReason = () =>
      this.sessions.getLeadSwitchBlockReason(input.sessionId) ??
      runtime?.roleReplacementBlock(input.sessionId) ??
      null

    // Side Chat settings are frozen/immutable: return the persisted session snapshot directly
    // without running CLI readiness probes or model-catalog discovery (zero-lag first open and
    // zero consumption of the 4-scope settings editor cache).
    if (context.value.session.parentSessionId && !input.requestedAgents) {
      const checkedAt = new Date().toISOString()
      return {
        ok: true,
        value: {
          session: this.decorateSession(context.value.session),
          leadSwitchBlockReason: leadSwitchBlockReason(),
          modelCatalogs: {
            claude: { agentId: 'claude', status: 'unavailable', models: [], checkedAt },
            codex: { agentId: 'codex', status: 'unavailable', models: [], checkedAt },
          },
        },
      }
    }

    const requestedAgents =
      input.requestedAgents ?? resolveConfiguredAgents(context.value.session.settings)
    const prepared =
      typeof this.defaultSettings.loadSessionEditorState === 'function'
        ? await this.defaultSettings.loadSessionEditorState(
            input.sessionId,
            context.value.projectDirectory,
            requestedAgents,
          )
        : await this.defaultSettings.loadEditorState(
            context.value.projectDirectory,
            requestedAgents,
          )
    if (!prepared.ok) return prepared
    const latest = this.findContext(input.sessionId)
    if (!latest.ok) return latest
    const { session, projectDirectory } = latest.value
    if (
      session.status === 'archived' ||
      session.archivedAt ||
      session.projectId !== context.value.session.projectId ||
      projectDirectory !== context.value.projectDirectory
    ) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'The Session workspace changed. Reload settings and try again.',
        },
      }
    }
    const effectiveDefaultPermissionMode =
      typeof this.defaultSettings.effectiveDefaultPermissionMode === 'function'
        ? this.defaultSettings.effectiveDefaultPermissionMode(session.projectId)
        : undefined
    return {
      ok: true,
      value: {
        session: this.decorateSession(session),
        leadSwitchBlockReason: leadSwitchBlockReason(),
        modelCatalogs: prepared.value.modelCatalogs,
        ...(effectiveDefaultPermissionMode ? { effectiveDefaultPermissionMode } : {}),
      },
    }
  }

  async saveSettings(
    input: SessionSettingsSaveInput,
    onBatches?: (ids: readonly string[]) => void,
    runtime?: SettingsRuntime,
  ): Promise<RpcResult<SessionSettingsSaveResult>> {
    const context = this.findContext(input.sessionId)
    if (!context.ok) return context
    if (context.value.session.parentSessionId) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'Side chat settings are read-only and inherit from the main chat.',
        },
      }
    }

    const validation = await this.defaultSettings.validateSettings(
      input.settings,
      context.value.projectDirectory,
      { allowCache: false, existingRoles: context.value.session.settings.roles },
    )
    if (!validation.ok) return validation
    const resolvedCatalogs = validation.value.modelCatalogs

    try {
      const current = this.sessions.find(input.sessionId)
      if (!current || current.status === 'archived')
        throw new Error('This Session is no longer available.')
      let expectedRevision = input.expectedRevision
      if (runtime && replacesRole(current.settings, input.settings)) {
        if (input.stopReadOnlyRoleIds?.length && expectedRevision === undefined)
          throw new SessionSettingsConflictError(
            'Refresh the current Session settings before stopping delegated work.',
          )
        expectedRevision ??= current.settingsRevision
        if (expectedRevision !== current.settingsRevision)
          throw new SessionSettingsConflictError(
            'Session settings changed while editing. Reload settings and try again.',
          )
        // No await between the final owner check and the revision-fenced transaction.
        if (
          runtime.roleReplacementBlock(input.sessionId, false) ||
          !(await runtime.preemptChecksForRoleReplacement(input.sessionId)) ||
          runtime.roleReplacementBlock(input.sessionId, true)
        ) {
          throw new SessionSettingsConflictError(
            'Wait for active work and native checks to finish before replacing an Agent.',
            nativeContextBusyMessageKey,
          )
        }
      } else if (
        (current.settings.lead.capability ?? 'write') === 'write' &&
        input.settings.lead.capability === 'read_only' &&
        runtime?.leadCapabilityDowngradeBlocked?.(input.sessionId)
      ) {
        throw new SessionSettingsConflictError(
          'Wait for the current Lead Agent operation to finish before changing Lead access level.',
          nativeContextBusyMessageKey,
        )
      }
      const disabledBeforeSave = this.defaultSettings.findDisabledAgentForSettings?.(
        input.settings,
        { existingRoles: current.settings.roles },
      )
      if (disabledBeforeSave) {
        return { ok: false, error: buildAgentDisabledError(disabledBeforeSave, 'VALIDATION') }
      }
      return {
        ok: true,
        value: {
          catalogChange: this.decorateChange(
            this.sessions.saveSettings(
              input.sessionId,
              {
                lead: {
                  ...input.settings.lead,
                  permissionMode:
                    input.settings.lead.permissionMode ?? current.settings.lead.permissionMode,
                  speed:
                    input.settings.lead.agentId !== current.settings.lead.agentId
                      ? 'native'
                      : (input.settings.lead.speed ?? current.settings.lead.speed ?? 'native'),
                },
                roles: input.settings.roles,
              },
              expectedRevision,
              input.stopReadOnlyRoleIds,
              onBatches,
            ),
          ),
          modelCatalogs: resolvedCatalogs,
        },
      }
    } catch (error) {
      return SessionWorkspace.catalogMutationFailure(error, 'Session settings could not be saved.')
    } finally {
      this.nativeMetadataChanged()
    }
  }

  async saveSettingsAndReconcile(
    input: SessionSettingsSaveInput,
    reconcile: (sessionId: string, batchIds?: readonly string[]) => Promise<void>,
    onResult: (result: RpcResult<SessionSettingsSaveResult>) => void,
    runtime: SettingsRuntime,
  ): Promise<void> {
    let affected: readonly string[] = []
    let result = await this.saveSettings(
      input,
      (ids) => {
        affected = ids
      },
      runtime,
    )
    if (result.ok || result.error.code === 'UNCERTAIN') {
      try {
        await reconcile(input.sessionId, affected)
      } catch {
        recordDiagnostic({ operation: 'utility', phase: 'failed', level: 'warn' })
        if (result.ok) {
          result = {
            ok: false,
            error: {
              code: 'UNCERTAIN',
              message:
                'Session settings were saved, but retiring the previous Full access agent process could not be confirmed.',
            },
          }
        }
      }
    }
    onResult(result)
  }

  async savePermissionAndReconcile(
    input: SessionPermissionSaveInput,
    reconcile: (sessionId: string) => Promise<void>,
    onResult: (result: RpcResult<SessionCatalogChange>) => void,
  ): Promise<void> {
    let result = this.savePermission(input)
    if (result.ok || result.error.code === 'UNCERTAIN') {
      try {
        await reconcile(input.sessionId)
      } catch {
        recordDiagnostic({ operation: 'utility', phase: 'failed', level: 'warn' })
        if (result.ok) {
          result = {
            ok: false,
            error: {
              code: 'UNCERTAIN',
              message:
                'Session permission was saved, but retiring the previous Full access agent process could not be confirmed.',
            },
          }
        }
      }
    }
    onResult(result)
  }

  savePermission(input: SessionPermissionSaveInput): RpcResult<SessionCatalogChange> {
    try {
      if (this.sessions.find(input.sessionId)?.parentSessionId) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'Side chat permissions are read-only and inherit from the main chat.',
          },
        }
      }
      return { ok: true, value: this.decorateChange(this.sessions.savePermission(input)) }
    } catch (error) {
      if (error instanceof OversizedCatalogSessionError) {
        return SessionWorkspace.catalogMutationFailure(error, 'Permissions could not be saved.')
      }
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: error instanceof Error ? error.message : 'Permissions could not be saved.',
        },
      }
    }
  }

  async saveLeadModel(
    input: SessionLeadModelSaveInput,
    reconcile?: (sessionId: string) => Promise<void>,
  ): Promise<RpcResult<SessionCatalogChange>> {
    const context = this.findContext(input.sessionId)
    if (!context.ok) return context
    const { session, projectDirectory } = context.value
    if (session.parentSessionId || session.status === 'archived')
      return { ok: false, error: { code: 'CONFLICT', message: 'Session settings are read-only.' } }
    if (input.expectedRevision !== undefined && input.expectedRevision !== session.settingsRevision)
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'Session settings changed. Reload settings and try again.',
        },
      }
    const { lead } = session.settings
    let change: SessionCatalogChange
    try {
      if (lead.model === input.model && lead.effort === input.effort)
        return { ok: true, value: this.decorateChange(this.sessions.change(session.id)) }
      // Validate just the Lead in this workspace, independently of specialist readiness.
      const selection = { lead: { ...lead, model: input.model, effort: input.effort }, roles: [] }
      const validation = await this.defaultSettings.validateSettings(selection, projectDirectory)
      if (!validation.ok) return validation
      const disabled = this.defaultSettings.findDisabledAgentForSettings?.(selection)
      if (disabled) return { ok: false, error: buildAgentDisabledError(disabled, 'VALIDATION') }
      // The Lead CLI may have changed during catalog discovery, even for an unconditional save.
      change = this.decorateChange(
        this.sessions.saveLeadModel({ ...input, expectedRevision: session.settingsRevision }),
      )
    } catch (error) {
      return SessionWorkspace.catalogMutationFailure(
        error,
        'Lead model settings could not be saved.',
      )
    }
    if (change.session.settingsRevision !== session.settingsRevision) {
      this.publishCatalogPush({ kind: 'session-change', change })
      this.nativeMetadataChanged()
      try {
        await reconcile?.(session.id)
      } catch {
        return {
          ok: false,
          error: {
            code: 'UNCERTAIN',
            message: 'The Lead model was saved, but the Session could not be refreshed.',
          },
        }
      }
    }
    return { ok: true, value: change }
  }

  saveSpeed(input: SessionSpeedSaveInput): RpcResult<SessionCatalogChange> {
    try {
      if (this.sessions.find(input.sessionId)?.parentSessionId) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'Side chat speed is read-only and inherit from the main chat.',
          },
        }
      }
      return { ok: true, value: this.decorateChange(this.sessions.saveSpeed(input)) }
    } catch (error) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: error instanceof Error ? error.message : 'Speed could not be saved.',
        },
      }
    }
  }

  private findContext(sessionId: string):
    | {
        ok: true
        value: {
          session: NonNullable<ReturnType<SessionRepository['find']>>
          projectDirectory: string
        }
      }
    | { ok: false; error: { code: 'VALIDATION'; message: string } } {
    const session = this.sessions.find(sessionId)
    if (!session) {
      return { ok: false, error: { code: 'VALIDATION', message: 'Session no longer exists.' } }
    }
    const project = this.projects.find(session.projectId)
    if (!project) {
      return { ok: false, error: { code: 'VALIDATION', message: 'Project no longer exists.' } }
    }
    const effectiveCwd = this.resolveSessionWorkspaceRoot(session, project).effectiveCwd
    return { ok: true, value: { session, projectDirectory: effectiveCwd } }
  }

  private static catalogMutationFailure(error: unknown, fallback: string): RpcResult<never> {
    if (error instanceof SessionWorktreeError) {
      return {
        ok: false,
        error: { code: error.code, message: error.message, ...error.presentation },
      }
    }
    if (error instanceof SessionWorktreeConflictError && error.presentation) {
      return {
        ok: false,
        error: { code: 'CONFLICT', message: error.message, ...error.presentation },
      }
    }
    if (
      error instanceof WorkspaceArchiveConflictError ||
      (error instanceof SessionSettingsConflictError && error.messageKey)
    ) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: error.message,
          messageKey: error.messageKey ?? 'conversation.archive.busy',
        },
      }
    }
    if (error instanceof SessionPermissionConfirmationError) {
      return { ok: false, error: { code: 'VALIDATION', message: error.message } }
    }
    if (
      error instanceof SessionSettingsConflictError ||
      error instanceof StaleSessionGroupError ||
      error instanceof SessionWorktreeConflictError
    ) {
      return { ok: false, error: { code: 'CONFLICT', message: error.message } }
    }
    return error instanceof OversizedCatalogSessionError
      ? {
          ok: false,
          error: {
            code: 'UNCERTAIN',
            message: `${error.message} The change may have been saved; refresh the Catalog before retrying.`,
          },
        }
      : { ok: false, error: { code: 'INTERNAL', message: fallback } }
  }

  private static groupMutationFailure(
    error: unknown,
    fallback: string,
  ): {
    ok: false
    error: { code: 'CONFLICT' | 'INTERNAL' | 'UNCERTAIN'; message: string }
  } {
    if (error instanceof SessionSettingsConflictError || error instanceof StaleSessionGroupError) {
      return { ok: false, error: { code: 'CONFLICT', message: error.message } }
    }
    return error instanceof OversizedCatalogSessionError
      ? {
          ok: false,
          error: {
            code: 'UNCERTAIN',
            message: `${error.message} The change may have been saved; reload before retrying.`,
          },
        }
      : { ok: false, error: { code: 'INTERNAL', message: fallback } }
  }

  private nativeMetadataChanged(): void {
    try {
      this.onNativeMetadataChanged?.()
    } catch {
      /* Metadata invalidation cannot invalidate a durable mutation receipt. */
    }
  }
}
