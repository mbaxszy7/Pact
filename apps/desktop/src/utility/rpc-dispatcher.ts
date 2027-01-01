import {
  utilityResponseSchema,
  type UtilityRequest,
  type RpcResult,
  type UtilityResponse,
} from '@pact/contracts'
import { readLocalTelemetrySessionState, type PactDatabase } from '@pact/persistence'

import type { AppUpdates } from './app-updates/app-updates'
import type { CodeIntelligenceService } from './code-intelligence/code-intelligence-service'
import type { Conversation } from './conversation/conversation'
import type { DefaultSessionSettings } from './default-session-settings/default-session-settings'
import type { ProjectCatalog } from './project-catalog/project-catalog'
import type { ProjectFileReader } from './project-file/project-file-reader'
import type { ProviderUsage } from './provider-usage/provider-usage'
import type { RuntimePreparation } from './runtime-preparation/runtime-preparation'
import type { SearchBackfillCoordinator } from './search/search-backfill-coordinator'
import type { WorkspaceFileSearch } from './search/workspace-file-search'
import type { WorkspaceSearchService } from './search/workspace-search-service'
import type { SessionWorkspace } from './session-workspace/session-workspace'
import type { SessionWorktreeManager } from './session-worktree/session-worktree-manager'
import type { WorktreeDeliveryService } from './session-worktree/worktree-delivery-service'
import type { ProjectScriptsService } from './terminal/project-scripts-service'
import type { TerminalManager } from './terminal/terminal-manager'

import { handleAppearanceRequest } from './appearance/handler'
import { handleKeybindingsRequest } from './keybindings/handler'
import { handleLocaleRequest } from './locale/handler'
import { handleWorktreeRpcRequest } from './session-worktree/worktree-rpc-router'

export type DispatchedUtilityRequest = Exclude<
  UtilityRequest,
  { type: 'runtime.shutdown.request' | 'runtime.health.request' }
>

export interface UtilityRpcDispatcherContext {
  readonly codeIntelligence?: CodeIntelligenceService
  readonly openedDatabase: PactDatabase
  readonly conversation: Conversation
  readonly appUpdates: AppUpdates
  readonly runtimePreparation: RuntimePreparation
  readonly defaultSessionSettings: DefaultSessionSettings
  readonly providerUsage: ProviderUsage
  readonly projectCatalog: ProjectCatalog
  readonly projectFileReader: ProjectFileReader
  readonly sessionWorkspace: SessionWorkspace
  readonly sessionWorktrees: SessionWorktreeManager
  readonly worktreeDelivery: WorktreeDeliveryService
  readonly terminalManager: TerminalManager
  readonly projectScripts?: ProjectScriptsService | undefined
  readonly workspaceSearch: WorkspaceSearchService
  readonly workspaceFileSearch?: WorkspaceFileSearch | undefined
  readonly searchBackfill?: SearchBackfillCoordinator | undefined
  readonly shouldFailAppearanceWrites: boolean
  readonly localTelemetryEnabled?: boolean | undefined
  readonly isClosing: () => boolean
  readonly hasActiveRequests: () => boolean
  readonly postResponse: (response: UtilityResponse) => void
  readonly runRequest: (work: () => Promise<void>) => void
  readonly onResponseError?: (responseType: string) => void
}

type ResultUtilityResponse = Extract<UtilityResponse, { result: unknown }>
type ResultPayloadOf<TType extends ResultUtilityResponse['type']> = Extract<
  ResultUtilityResponse,
  { type: TType }
>['result']

const DEFAULT_INTERNAL_RESPONSE_ERROR = 'The local runtime could not complete this request.'

/**
 * Dispatches validated Utility RPC requests across domain owners.
 * Preserves synchronous vs async `runRequest` execution semantics and safe Zod response validation
 * so malformed responses fail fast with `INTERNAL` instead of timing out as `UNCERTAIN`.
 */
export function dispatchUtilityRpcRequest(
  request: DispatchedUtilityRequest,
  ctx: UtilityRpcDispatcherContext,
): void {
  const replyInternalError = (
    type: ResultUtilityResponse['type'],
    requestId: string,
    message = DEFAULT_INTERNAL_RESPONSE_ERROR,
  ): void => {
    const fallback = utilityResponseSchema.safeParse({
      type,
      requestId,
      result: {
        ok: false,
        error: {
          code: 'INTERNAL',
          message,
        },
      },
    })
    if (fallback.success) {
      ctx.postResponse(fallback.data)
    }
  }

  const sendValidatedResponse = (
    type: ResultUtilityResponse['type'],
    requestId: string,
    result: unknown,
    fallbackMessage = DEFAULT_INTERNAL_RESPONSE_ERROR,
  ): void => {
    const parsed = utilityResponseSchema.safeParse({ type, requestId, result })
    if (parsed.success) {
      ctx.postResponse(parsed.data)
      return
    }
    ctx.onResponseError?.(type)
    replyInternalError(type, requestId, fallbackMessage)
  }

  const replySync = <TType extends ResultUtilityResponse['type']>(
    type: TType,
    requestId: string,
    work: () => ResultPayloadOf<TType>,
    fallbackMessage = DEFAULT_INTERNAL_RESPONSE_ERROR,
  ): boolean => {
    try {
      sendValidatedResponse(type, requestId, work(), fallbackMessage)
      return true
    } catch {
      ctx.onResponseError?.(type)
      replyInternalError(type, requestId, fallbackMessage)
      return false
    }
  }

  const replyAsync = <TType extends ResultUtilityResponse['type']>(
    type: TType,
    requestId: string,
    work: () => Promise<ResultPayloadOf<TType>>,
    fallbackMessage = DEFAULT_INTERNAL_RESPONSE_ERROR,
  ): void => {
    ctx.runRequest(async () => {
      try {
        sendValidatedResponse(type, requestId, await work(), fallbackMessage)
      } catch {
        ctx.onResponseError?.(type)
        replyInternalError(type, requestId, fallbackMessage)
      }
    })
  }

  const codeResult = async <T>(
    work: (service: CodeIntelligenceService) => Promise<T | null>,
    localOnly = false,
  ): Promise<RpcResult<T>> => {
    if (localOnly && 'remoteRestricted' in request && request.remoteRestricted)
      return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'Local operation only.' } }
    if (!ctx.codeIntelligence) throw new Error('Code intelligence unavailable')
    try {
      const value = await work(ctx.codeIntelligence)
      if (value === null)
        return { ok: false, error: { code: 'CONFLICT', message: 'Settings changed.' } }
      return { ok: true, value }
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message === 'Invalid lease' || error.message === 'Workspace changed')
      )
        return { ok: false, error: { code: 'CONFLICT', message: error.message } }
      throw error
    }
  }

  const replyWithCallback = <TType extends ResultUtilityResponse['type']>(
    type: TType,
    requestId: string,
    work: (send: (result: ResultPayloadOf<TType>) => void) => Promise<void>,
    fallbackMessage = DEFAULT_INTERNAL_RESPONSE_ERROR,
  ): void => {
    ctx.runRequest(async () => {
      let replied = false
      try {
        await work((result) => {
          replied = true
          sendValidatedResponse(type, requestId, result, fallbackMessage)
        })
        if (!replied) {
          ctx.onResponseError?.(type)
          replyInternalError(type, requestId, fallbackMessage)
        }
      } catch {
        ctx.onResponseError?.(type)
        if (!replied) {
          replyInternalError(type, requestId, fallbackMessage)
        }
      }
    })
  }

  const replyTrackedSync = <TType extends ResultUtilityResponse['type']>(
    type: TType,
    requestId: string,
    work: () => ResultPayloadOf<TType>,
    fallbackMessage = DEFAULT_INTERNAL_RESPONSE_ERROR,
  ): void => {
    ctx.runRequest(async () => {
      try {
        sendValidatedResponse(type, requestId, work(), fallbackMessage)
      } catch {
        ctx.onResponseError?.(type)
        replyInternalError(type, requestId, fallbackMessage)
      }
    })
  }

  if (
    handleWorktreeRpcRequest(request, {
      sessionWorktrees: ctx.sessionWorktrees,
      worktreeDelivery: ctx.worktreeDelivery,
      onNativeMetadataChanged: () => ctx.conversation.nativeMetadataChanged(),
      replyAsync: (type, requestId, work) => {
        ctx.runRequest(async () => {
          try {
            sendValidatedResponse(type, requestId, await work())
          } catch {
            ctx.onResponseError?.(type)
            replyInternalError(type, requestId)
          }
        })
      },
    })
  ) {
    return
  }

  const {
    openedDatabase,
    conversation,
    appUpdates,
    runtimePreparation,
    defaultSessionSettings,
    providerUsage,
    projectCatalog,
    projectFileReader,
    sessionWorkspace,
    terminalManager,
    projectScripts,
    workspaceSearch,
    workspaceFileSearch,
    searchBackfill,
  } = ctx

  switch (request.type) {
    // ── Updates & Appearance ──────────────────────────────────────────────
    case 'updates.check.request':
      replyAsync('updates.state.response', request.requestId, () => appUpdates.check())
      return
    case 'updates.get.request':
      replySync('updates.state.response', request.requestId, () => appUpdates.readState())
      return
    case 'updates.preferences.request':
      replySync('updates.state.response', request.requestId, () =>
        appUpdates.updatePreferences(request.input),
      )
      return
    case 'updates.notice.request':
      replySync('updates.notice.response', request.requestId, () =>
        appUpdates.claimNotice(request.input.version, () => conversation.canPresentUpdateNotice()),
      )
      return
    case 'appearance.get.request':
    case 'appearance.update.request':
    case 'appearance.reset.request':
      replySync('appearance.response', request.requestId, () =>
        handleAppearanceRequest(
          openedDatabase.appearanceSettingsRepository,
          request,
          ctx.shouldFailAppearanceWrites,
        ),
      )
      return
    case 'keybindings.get.request':
      replySync('keybindings.get.response', request.requestId, () =>
        handleKeybindingsRequest(openedDatabase.keybindingsSettingsRepository, request),
      )
      return
    case 'keybindings.update.request':
      replySync('keybindings.update.response', request.requestId, () =>
        handleKeybindingsRequest(openedDatabase.keybindingsSettingsRepository, request),
      )
      return
    case 'locale.get.request':
    case 'locale.update.request':
      replySync('locale.response', request.requestId, () =>
        handleLocaleRequest(openedDatabase.localeSettingsRepository, request),
      )
      return

    // ── Native Presence, Quit & Workspace Archive ─────────────────────────
    case 'native-presence.read.request':
      replySync('native-presence.read.response', request.requestId, () =>
        conversation.getNativePresence(),
      )
      return
    case 'native-attention.read.request':
      replySync('native-attention.read.response', request.requestId, () =>
        conversation.readNativeAttention(request.input),
      )
      return
    case 'native-session.resolve.request':
      replySync('native-session.resolve.response', request.requestId, () =>
        sessionWorkspace.resolveNativeSession(request.input.sessionId),
      )
      return
    case 'native-session.opened.request':
      replySync('native-session.opened.response', request.requestId, () =>
        sessionWorkspace.recordNativeSessionOpened(request.input),
      )
      return
    case 'native-jump-list.suppression.request':
      replySync('native-jump-list.suppression.response', request.requestId, () =>
        sessionWorkspace.updateNativeJumpListSuppression(request.input),
      )
      return
    case 'native-quit.prepare.request':
      replySync('native-quit.prepare.response', request.requestId, () =>
        conversation.prepareNativeQuit(request.input, ctx.hasActiveRequests()),
      )
      return
    case 'native-quit.cancel.request':
      replySync('native-quit.cancel.response', request.requestId, () =>
        conversation.cancelNativeQuit(request.input),
      )
      return
    case 'workspace-archive.prepare.request':
      replyAsync('workspace-archive.prepare.response', request.requestId, () =>
        conversation.prepareWorkspaceArchiveWithWorktreeStatus(request.input),
      )
      return
    case 'workspace-archive.read.request':
      replyAsync('workspace-archive.receipt.response', request.requestId, async () =>
        conversation.readWorkspaceArchive(request.input.operationId, {
          reconcile: request.input.reconcile === true,
        }),
      )
      return
    case 'workspace-archive.cancel.request':
      replySync('workspace-archive.receipt.response', request.requestId, () =>
        conversation.cancelWorkspaceArchive(request.input.operationId),
      )
      return

    // ── Runtime Preparation, Default Settings & Provider Usage ────────────
    case 'runtime-preparation.get.request': {
      const input = request.input
      const hasAgentSubset = Boolean(input?.agentIds && input.agentIds.length > 0)
      const options =
        input?.forceRefresh === true ||
        input?.cachedOnly === true ||
        input?.refreshShellPath === true ||
        hasAgentSubset ||
        input?.scopeAgents?.length
          ? {
              ...(input?.forceRefresh === true ? { forceRefresh: true } : {}),
              ...(input?.cachedOnly === true ? { cachedOnly: true } : {}),
              ...(input?.refreshShellPath === true ? { refreshShellPath: true } : {}),
              ...(input?.scopeAgents?.length ? { scopeAgents: input.scopeAgents } : {}),
              ...(hasAgentSubset ? { returnAllAgents: true } : {}),
            }
          : undefined
      replyAsync('runtime-preparation.response', request.requestId, () =>
        runtimePreparation.inspectReadiness(
          undefined,
          hasAgentSubset ? input?.agentIds : undefined,
          undefined,
          options,
        ),
      )
      return
    }
    case 'runtime-preparation.path.update.request':
      replyAsync('runtime-preparation.response', request.requestId, () =>
        runtimePreparation.selectExecutable(request.input),
      )
      return
    case 'runtime-preparation.enabled.set.request':
      replyAsync('runtime-preparation.response', request.requestId, () =>
        runtimePreparation.setAgentEnabled(request.input),
      )
      return
    case 'runtime-preparation.path.reset.request':
      replyAsync('runtime-preparation.response', request.requestId, () =>
        runtimePreparation.resetExecutablePath(request.input),
      )
      return
    case 'default-session-settings.get.request':
      replyAsync('default-session-settings.get.response', request.requestId, () =>
        defaultSessionSettings.loadEditorState(undefined, request.input?.requestedAgents),
      )
      return
    case 'default-session-settings.save.request':
      replyAsync('default-session-settings.save.response', request.requestId, () =>
        defaultSessionSettings.saveDefaults(request.input),
      )
      return
    case 'provider-usage.get.request':
      replySync('provider-usage.snapshot.response', request.requestId, () =>
        providerUsage.read(request.input.provider),
      )
      return
    case 'provider-usage.refresh.request':
      replyAsync('provider-usage.snapshot.response', request.requestId, () =>
        providerUsage.refresh(request.input),
      )
      return
    case 'provider-usage.cancel.request':
      replyAsync('provider-usage.cancel.response', request.requestId, () =>
        providerUsage.cancel(request.input),
      )
      return
    case 'provider-usage.release-owner.request':
      replyAsync('provider-usage.release-owner.response', request.requestId, () =>
        providerUsage.releaseOwner(request.input.ownerId),
      )
      return

    // ── Project Catalog & Project Files ───────────────────────────────────
    case 'project-catalog.get.request':
      replySync('project-catalog.response', request.requestId, () => projectCatalog.load())
      return
    case 'project-context.read.request':
      replyAsync('project-context.read.response', request.requestId, () =>
        projectCatalog.readContext(request.input),
      )
      return
    case 'project-catalog.add.request':
      replyAsync('project-catalog.response', request.requestId, async () => {
        const result = await projectCatalog.add(request.input)
        conversation.nativeMetadataChanged()
        return result
      })
      return
    case 'project-catalog.archive.request':
      replyWithCallback('project-catalog.response', request.requestId, async (send) => {
        send(
          await conversation.archiveWorkspace(
            { kind: 'project', projectId: request.input.projectId },
            request.input.operationId,
            (operationId) => projectCatalog.archive({ ...request.input, operationId }),
            () => projectCatalog.load(),
          ),
        )
        conversation.nativeMetadataChanged()
      })
      return
    case 'project-catalog.rename.request':
      if (
        replySync('project-catalog.rename.response', request.requestId, () =>
          projectCatalog.rename(request.input),
        )
      ) {
        conversation.nativeMetadataChanged()
      }
      return
    case 'project-catalog.restore.request':
      if (
        replySync('project-catalog.response', request.requestId, () =>
          projectCatalog.restore(request.input),
        )
      ) {
        conversation.nativeMetadataChanged()
      }
      return
    case 'project-file.read.request':
      replyAsync('project-file.response', request.requestId, () =>
        projectFileReader.read(request.input),
      )
      return
    case 'project-image.read.request':
      replyAsync('project-image.response', request.requestId, () =>
        projectFileReader.readImage(request.input, {
          ...(request.remoteRestricted ? { remoteRestricted: true } : {}),
          ...(request.streamGrant ? { streamGrant: true } : {}),
        }),
      )
      return
    case 'project-preview.cancel.request':
      replySync('project-preview.cancel.response', request.requestId, () => {
        projectFileReader.cancel(request.input.requestId)
        return { ok: true, value: { ready: true as const } }
      })
      return

    // ── Session Catalog, Groups & Settings ────────────────────────────────
    case 'session-catalog.get.request':
      replySync('session-catalog.response', request.requestId, () =>
        sessionWorkspace.load(request.input),
      )
      return
    case 'session-page.get.request':
      replySync('session-page.response', request.requestId, () =>
        sessionWorkspace.loadPage(request.input),
      )
      return
    case 'session-groups.get.request':
      replySync('session-groups.response', request.requestId, () =>
        sessionWorkspace.loadGroups(request.input),
      )
      return
    case 'session-group.get.request':
      replySync('session-group.response', request.requestId, () =>
        sessionWorkspace.loadGroup(request.input),
      )
      return
    case 'session-membership.get.request':
      replySync('session-membership.response', request.requestId, () =>
        sessionWorkspace.loadMembership(request.input),
      )
      return
    case 'session-navigation.locate.request':
      replySync('session-navigation.response', request.requestId, () =>
        sessionWorkspace.locate(request.input),
      )
      return
    case 'session-creation.state.request':
      replySync('session-creation-state.response', request.requestId, () =>
        sessionWorkspace.loadCreationState(request.input),
      )
      return
    case 'session-group.create.request':
      replySync('session-group-change.response', request.requestId, () =>
        sessionWorkspace.createGroup(request.input),
      )
      return
    case 'session-group.update.request':
      replySync('session-group-change.response', request.requestId, () =>
        sessionWorkspace.updateGroup(request.input),
      )
      return
    case 'session-group.move.request':
      replySync('session-group-change.response', request.requestId, () =>
        sessionWorkspace.moveGroup(request.input),
      )
      return
    case 'session-group.dissolve.request':
      replySync('session-group-change.response', request.requestId, () =>
        sessionWorkspace.dissolveGroup(request.input),
      )
      return
    case 'session-group.set.request':
      replySync('session-group-change.response', request.requestId, () =>
        sessionWorkspace.setGroup(request.input),
      )
      return
    case 'session-creation.prepare.request':
      replyAsync('session-creation.prepare.response', request.requestId, () =>
        sessionWorkspace.prepareCreation(request.input.projectId, request.input.requestedAgents),
      )
      return
    case 'session.create.request':
      replyAsync('session-catalog.response', request.requestId, () =>
        sessionWorkspace.create(request.input),
      )
      return
    case 'session.rename.request':
      replySync('session-catalog.response', request.requestId, () =>
        sessionWorkspace.rename(request.input),
      )
      return
    case 'session.mark-read.request':
      replySync('session-catalog.response', request.requestId, () =>
        sessionWorkspace.markRead(request.input),
      )
      return
    case 'session.archive.request':
      replyAsync('session-catalog.response', request.requestId, () =>
        conversation.archiveWorkspace(
          { kind: 'session', sessionId: request.input.sessionId },
          request.input.operationId,
          (operationId) => sessionWorkspace.archive({ ...request.input, operationId }),
          () => sessionWorkspace.archiveReceipt(request.input.sessionId),
          { worktreeDisposition: request.input.worktreeDisposition },
        ),
      )
      return
    case 'session.restore.request':
      replyAsync('session-catalog.response', request.requestId, () =>
        sessionWorkspace.restoreRequestedSession(request.input),
      )
      return
    case 'session.delete.prepare.request':
      replyAsync('session.delete.prepare.response', request.requestId, () =>
        conversation.prepareDeleteSession(request.input),
      )
      return
    case 'session.delete.confirm.request':
      replyAsync('session.delete.confirm.response', request.requestId, () =>
        conversation.confirmDeleteSession(request.input),
      )
      return
    case 'session-sidebar-hidden.set.request':
      replySync('session-catalog.response', request.requestId, () =>
        sessionWorkspace.setSidebarHidden(request.input),
      )
      return
    case 'session-pin.set.request':
      replySync('session-catalog.response', request.requestId, () =>
        sessionWorkspace.setPinned(request.input),
      )
      return
    case 'project-session-defaults.get.request':
      replyAsync('project-session-defaults.get.response', request.requestId, () =>
        sessionWorkspace.loadProjectDefaults(request.input),
      )
      return
    case 'project-session-defaults.save.request':
      replyAsync('project-session-defaults.state.response', request.requestId, () =>
        sessionWorkspace.saveProjectDefaults(request.input),
      )
      return
    case 'project-session-defaults.reset.request':
      replySync('project-session-defaults.state.response', request.requestId, () =>
        sessionWorkspace.resetProjectDefaults(request.input),
      )
      return
    case 'session-settings.get.request':
      replyAsync('session-settings.response', request.requestId, () =>
        sessionWorkspace.loadSettings(request.input, conversation),
      )
      return
    case 'session-settings.save.request':
      replyWithCallback('session-settings.save.response', request.requestId, (send) =>
        sessionWorkspace.saveSettingsAndReconcile(
          request.input,
          (sessionId, batches) => conversation.reconcileSessionSettingsChanged(sessionId, batches),
          send,
          conversation,
        ),
      )
      return
    case 'session-permission.save.request':
      replyWithCallback('session-catalog.response', request.requestId, (send) =>
        sessionWorkspace.savePermissionAndReconcile(
          request.input,
          (sessionId) => conversation.reconcileSessionSettingsChanged(sessionId),
          send,
        ),
      )
      return
    case 'session-lead-model.save.request':
      replyAsync('session-catalog.response', request.requestId, () =>
        sessionWorkspace.saveLeadModel(request.input, (sessionId) =>
          conversation.reconcileSessionSettingsChanged(sessionId),
        ),
      )
      return
    case 'session-speed.save.request':
      replySync('session-catalog.response', request.requestId, () =>
        sessionWorkspace.saveSpeed(request.input),
      )
      return
    case 'session.fork.request':
      replyAsync('session.fork.response', request.requestId, async () => {
        if (ctx.isClosing()) {
          return {
            ok: false as const,
            error: { code: 'RUNTIME_UNAVAILABLE' as const, message: 'Pact is shutting down.' },
          }
        }
        const result = await conversation.forkSession(request.input)
        if (result.ok) searchBackfill?.trigger()
        return result
      })
      return

    // ── Conversation, Skills, Images, Inputs, Queue & Collaboration ───────
    case 'conversation.interests.request':
      replySync('conversation.interests.response', request.requestId, () =>
        conversation.setInterests(request.input.sessionIds),
      )
      return
    case 'skills.cancel.request':
      replySync('conversation.interests.response', request.requestId, () => {
        conversation.cancelSkillCatalog(request.input.sessionId)
        return { ok: true, value: { ready: true } }
      })
      return
    case 'universal-skills.list.request':
      replyAsync('universal-skills.list.response', request.requestId, () =>
        conversation.listUniversalSkills(request.input, {
          remoteRestricted: request.remoteRestricted,
        }),
      )
      return
    case 'universal-skill-preview.read.request':
      replyAsync('universal-skill-preview.read.response', request.requestId, () =>
        conversation.readUniversalSkillPreview(request.input, {
          callerKey: request.callerKey,
          remoteRestricted: request.remoteRestricted,
        }),
      )
      return
    case 'universal-skill.set-enabled.request':
      replyAsync('universal-skill.set-enabled.response', request.requestId, () =>
        conversation.setUniversalSkillEnabled(request.input, {
          remoteRestricted: request.remoteRestricted,
        }),
      )
      return
    case 'universal-skill.approve.request':
      replyAsync('universal-skill.approve.response', request.requestId, () =>
        conversation.approveUniversalSkill(request.input, {
          remoteRestricted: request.remoteRestricted,
        }),
      )
      return
    case 'universal-skill-proposal.read.request':
      replyAsync('universal-skill-proposal.read.response', request.requestId, () =>
        conversation.readSkillChangeProposal(request.input, {
          remoteRestricted: request.remoteRestricted,
        }),
      )
      return
    case 'universal-skill-proposal.resolve.request':
      replyAsync('universal-skill-proposal.resolve.response', request.requestId, () =>
        conversation.resolveSkillChangeProposal(request.input, {
          remoteRestricted: request.remoteRestricted,
        }),
      )
      return
    case 'universal-skill.delete.request':
      replyAsync('universal-skill.delete.response', request.requestId, () =>
        conversation.deleteUniversalSkill(request.input, {
          remoteRestricted: request.remoteRestricted,
        }),
      )
      return
    case 'universal-skill.create-blank.request':
      replyAsync('universal-skill.create-blank.response', request.requestId, () =>
        conversation.createBlankUniversalSkill(request.input, {
          remoteRestricted: request.remoteRestricted,
        }),
      )
      return
    case 'universal-skill-import.inspect-remote.request':
      replyAsync('universal-skill-import.inspect-remote.response', request.requestId, () =>
        conversation.inspectRemoteSkillUrl(request.input, {
          remoteRestricted: request.remoteRestricted,
        }),
      )
      return
    case 'universal-skill-import.inspect-local.request':
      replyAsync('universal-skill-import.inspect-local.response', request.requestId, () =>
        conversation.inspectLocalSkillDirectory(request.input, {
          remoteRestricted: request.remoteRestricted,
        }),
      )
      return
    case 'universal-skill-import.read-file.request':
      replyAsync('universal-skill-import.read-file.response', request.requestId, () =>
        conversation.readSkillImportReviewFile(request.input, {
          remoteRestricted: request.remoteRestricted,
        }),
      )
      return
    case 'universal-skill-import.install.request':
      replyAsync('universal-skill-import.install.response', request.requestId, () =>
        conversation.installReviewedSkill(request.input, {
          remoteRestricted: request.remoteRestricted,
        }),
      )
      return
    case 'universal-skill-import.discard.request':
      replyAsync('universal-skill-import.discard.response', request.requestId, () =>
        conversation.discardSkillImportReview(request.input, {
          remoteRestricted: request.remoteRestricted,
        }),
      )
      return
    case 'skills.read.request':
      replyAsync('skills.page.response', request.requestId, () =>
        conversation.readSkillCatalog(request.input, {
          remoteRestricted: request.remoteRestricted,
        }),
      )
      return
    case 'skill-document.cancel.request':
      replySync('skill-document.cancel.response', request.requestId, () => {
        conversation.cancelSkillDocument(request.input.requestId, request.callerKey)
        return { ok: true, value: { ready: true } }
      })
      return
    case 'skill-document.read.request':
      replyAsync('skill-document.read.response', request.requestId, () =>
        conversation.readSkillDocument(request.input, {
          remoteRestricted: request.remoteRestricted,
          callerKey: request.callerKey,
        }),
      )
      return
    case 'conversation.get.request': {
      const { input, requestId } = request
      // A malformed saved page fails this read without terminating other owned work.
      replyAsync(
        'conversation.page.response',
        requestId,
        () => conversation.load(input, !request.remoteRestricted),
        'Saved conversation history could not be read.',
      )
      return
    }
    case 'conversation.image.write.request':
      replyAsync('conversation.image.write.response', request.requestId, () =>
        conversation.writeImage(request.input, request.ownerKey),
      )
      return
    case 'conversation.image.choose.request':
      replyAsync('conversation.image.choose.response', request.requestId, () =>
        conversation.chooseImages(request.sessionId, request.paths, request.ownerKey),
      )
      return
    case 'conversation.image.read.request':
      replyAsync('conversation.image.read.response', request.requestId, () =>
        conversation.readImage(request.input, request.ownerKey),
      )
      return
    case 'conversation.input.request':
      replySync('conversation.input.response', request.requestId, () =>
        conversation.writeInput(request.input, request.ownerKey),
      )
      return
    case 'conversation.input.release-owner.request':
      replySync('conversation.input.release-owner.response', request.requestId, () => {
        conversation.releaseInputOwner(request.ownerKey)
        return { ok: true, value: { ready: true } }
      })
      return
    case 'conversation.send.request':
      replyAsync('conversation.patch.response', request.requestId, () =>
        conversation.send(request.input, request.ownerKey),
      )
      return
    case 'conversation.queue.steer.request':
      replyAsync('conversation.patch.response', request.requestId, () =>
        conversation.steerQueuedConversationMessage(request.input),
      )
      return
    case 'conversation.queue.return.request':
      replyTrackedSync('conversation.patch.response', request.requestId, () =>
        conversation.returnQueuedConversationMessage(request.input),
      )
      return
    case 'conversation.queue.remove.request':
      replyTrackedSync('conversation.patch.response', request.requestId, () =>
        conversation.removeQueuedConversationMessage(request.input),
      )
      return
    case 'conversation.queue.resume.request':
      replyTrackedSync('conversation.patch.response', request.requestId, () =>
        conversation.resumeConversationQueue(request.input),
      )
      return
    case 'conversation.queue.enabled.request':
      replyTrackedSync('conversation.patch.response', request.requestId, () =>
        conversation.setConversationQueueEnabled(request.input),
      )
      return
    case 'conversation.stop.request':
      replyTrackedSync('conversation.patch.response', request.requestId, () =>
        conversation.stop(request.input),
      )
      return
    case 'conversation.recover-occupied-context.request':
      replyAsync('conversation.patch.response', request.requestId, () =>
        conversation.recoverOccupiedNativeContext(request.input),
      )
      return
    case 'collaboration.action.request':
      replyAsync('conversation.patch.response', request.requestId, () =>
        conversation.actOnCollaboration(request.input),
      )
      return
    case 'delegation.respond.request':
      replyAsync('conversation.patch.response', request.requestId, () =>
        conversation.respondRoleDelegation(request.input),
      )
      return
    case 'delegation.policy.revoke.request':
      replySync('conversation.patch.response', request.requestId, () =>
        conversation.revokeDelegationPolicy(request.input),
      )
      return
    case 'conversation.resolve-lead-handoff.request':
      replySync('conversation.patch.response', request.requestId, () =>
        conversation.resolveLeadHandoffProposal(request.input),
      )
      return
    case 'native-input.read.request':
      replySync('native-input.read.response', request.requestId, () =>
        conversation.readNativeInput(request.input),
      )
      return
    case 'native-input.respond.request':
      replySync('conversation.patch.response', request.requestId, () =>
        conversation.respondNativeInput(request.input),
      )
      return
    case 'native-input.opened.request':
      replySync('conversation.patch.response', request.requestId, () =>
        conversation.confirmNativeInputURL(request.input),
      )
      return
    case 'native-permission.respond.request':
      replySync('conversation.patch.response', request.requestId, () =>
        conversation.respondNativePermission(request.input),
      )
      return
    case 'conversation.returned-input.request':
      replySync('conversation.patch.response', request.requestId, () =>
        conversation.resolveReturnedInput(request.input),
      )
      return
    case 'comment-draft.save.request':
      replyAsync('conversation.patch.response', request.requestId, () =>
        conversation.saveCommentDraft(
          request.input,
          request.remoteRestricted ? { remoteRestricted: true } : undefined,
        ),
      )
      return
    case 'comment-draft.remove.request':
      replySync('conversation.patch.response', request.requestId, () =>
        conversation.removeCommentDraft(request.input),
      )
      return
    case 'comment-source.resolve.request':
      replyAsync('comment-source.response', request.requestId, () =>
        conversation.resolveCommentSource(
          request.sessionId,
          request.commentId,
          request.remoteRestricted ? { remoteRestricted: true } : undefined,
        ),
      )
      return

    // ── Workspace Changes, Checkpoints, Diffs & Side Chats ────────────────
    case 'workspace-changes.read.request':
      replyAsync('workspace-changes.response', request.requestId, () =>
        conversation.readWorkspaceChanges(request.input),
      )
      return
    case 'workspace-changes.file-read.request':
      replyAsync('workspace-changes.file-response', request.requestId, () =>
        conversation.readWorkspaceChangeFile(
          request.input,
          request.remoteRestricted ? { remoteRestricted: true } : undefined,
        ),
      )
      return
    case 'workspace-changes.undo.request':
      replyAsync('conversation.patch.response', request.requestId, async () => {
        const result = await conversation.undoWorkspaceChanges(
          request.input,
          request.remoteRestricted ? { remoteRestricted: true } : undefined,
        )
        workspaceFileSearch?.invalidateAll()
        return result
      })
      return
    case 'session-checkpoints.list.request':
      replySync('session-checkpoints.list.response', request.requestId, () =>
        conversation.listSessionCheckpoints(request.input),
      )
      return
    case 'session-checkpoints.preview-restore.request':
      replyAsync('session-checkpoints.preview-restore.response', request.requestId, () =>
        conversation.previewSessionCheckpointRestore(request.input),
      )
      return
    case 'session-checkpoints.restore.request':
      replyAsync('session-checkpoints.restore.response', request.requestId, async () => {
        const result = await conversation.restoreSessionCheckpoint(
          request.input,
          request.remoteRestricted ? { remoteRestricted: true } : undefined,
        )
        workspaceFileSearch?.invalidateAll()
        return result
      })
      return
    case 'session-checkpoints.restore-and-fork.request':
      replyAsync('session-checkpoints.restore-and-fork.response', request.requestId, async () => {
        const result = await conversation.restoreAndForkSessionCheckpoint(
          request.input,
          request.remoteRestricted ? { remoteRestricted: true } : undefined,
        )
        workspaceFileSearch?.invalidateAll()
        if (result.ok) searchBackfill?.trigger()
        return result
      })
      return
    case 'workspace-changes.read-line-origins.request':
      replyAsync('workspace-changes.read-line-origins.response', request.requestId, () =>
        conversation.readSessionLineOrigins(request.input, {
          remoteRestricted: request.remoteRestricted,
        }),
      )
      return
    case 'session-change-steps.list.request':
      replySync('session-change-steps.list.response', request.requestId, () =>
        conversation.listSessionChangeSteps(request.input),
      )
      return
    case 'session-diff.read.request':
      replyAsync('session-diff.response', request.requestId, () =>
        conversation.readSessionDiff(request.input),
      )
      return
    case 'session-diff.file-read.request':
      replyAsync('workspace-changes.file-response', request.requestId, () =>
        conversation.readSessionDiffFile(
          request.input,
          request.remoteRestricted ? { remoteRestricted: true } : undefined,
        ),
      )
      return
    case 'working-tree-diff.read.request':
      replyAsync('working-tree-diff.response', request.requestId, () =>
        conversation.readWorkingTreeDiff(request.input),
      )
      return
    case 'working-tree-diff.file-read.request':
      replyAsync('workspace-changes.file-response', request.requestId, () =>
        conversation.readWorkingTreeDiffFile(
          request.input,
          request.remoteRestricted ? { remoteRestricted: true } : undefined,
        ),
      )
      return
    case 'project-directory.list.request':
      replyAsync('project-directory.list.response', request.requestId, () =>
        projectFileReader.listDirectory(request.input, request.remoteRestricted),
      )
      return
    case 'code-trail.read.request':
      replyAsync('code-trail.read.response', request.requestId, () =>
        conversation.readCodeTrail(request.input, request.remoteRestricted),
      )
      return
    case 'code-review-decisions.list.request':
      replyAsync('code-review-decisions.list.response', request.requestId, () =>
        conversation.listCodeReviewDecisions(request.input, request.remoteRestricted),
      )
      return
    case 'code-review-decisions.set.request':
      replyAsync('code-review-decisions.set.response', request.requestId, () =>
        conversation.setCodeReviewDecision(request.input, request.remoteRestricted),
      )
      return
    case 'code-review-decisions.clear.request':
      replyAsync('code-review-decisions.clear.response', request.requestId, () =>
        conversation.clearCodeReviewDecisions(request.input, request.remoteRestricted),
      )
      return
    case 'workspace-hunk.reject.request':
      replyAsync('workspace-hunk.reject.response', request.requestId, async () => {
        const result = await conversation.rejectWorkspaceHunk(
          request.input,
          request.remoteRestricted,
        )
        if (result.ok && result.value.status === 'applied') {
          workspaceFileSearch?.invalidateAll()
        }
        return result
      })
      return
    case 'code-intelligence.attach.request':
      replyAsync('code-intelligence.attach.response', request.requestId, () =>
        codeResult((service) => service.attachCodeIntelligence(request.input, request)),
      )
      return
    case 'code-intelligence.release.request':
      replyAsync('code-intelligence.release.response', request.requestId, () =>
        codeResult((service) => service.releaseCodeIntelligence(request.input, request)),
      )
      return
    case 'code-intelligence.status.request':
      replyAsync('code-intelligence.status.response', request.requestId, () =>
        codeResult((service) => service.getCodeIntelligenceStatus(request.input, request)),
      )
      return
    case 'code-intelligence.reprobe.request':
      replyAsync('code-intelligence.reprobe.response', request.requestId, () =>
        codeResult(
          (service) => service.reprobeCodeIntelligenceServer(request.input, request),
          !!(request.input.testHandshake || request.input.restart || request.input.refreshPath),
        ),
      )
      return
    case 'code-intelligence.configure.request':
      replyAsync('code-intelligence.configure.response', request.requestId, () =>
        codeResult(
          (service) => service.configureCodeIntelligenceServer(request.input, request),
          true,
        ),
      )
      return
    case 'code-intelligence.sync.request':
      replyAsync('code-intelligence.sync.response', request.requestId, () =>
        codeResult((service) => service.syncCodeIntelligenceDocuments(request.input, request)),
      )
      return
    case 'code-intelligence.locations.request':
      replyAsync('code-intelligence.locations.response', request.requestId, () =>
        codeResult((service) => service.queryCodeLocations(request.input, request)),
      )
      return
    case 'code-intelligence.hover.request':
      replyAsync('code-intelligence.hover.response', request.requestId, () =>
        codeResult((service) => service.readCodeHover(request.input, request)),
      )
      return
    case 'code-intelligence.symbols.request':
      replyAsync('code-intelligence.symbols.response', request.requestId, () =>
        codeResult((service) => service.readCodeSymbols(request.input, request)),
      )
      return
    case 'code-intelligence.search.request':
      replyAsync('code-intelligence.search.response', request.requestId, () =>
        codeResult((service) => service.searchWorkspaceText(request.input, request)),
      )
      return
    case 'code-intelligence.target.request':
      replyAsync('code-intelligence.target.response', request.requestId, () =>
        codeResult((service) => service.readCodeTarget(request.input, request)),
      )
      return
    case 'code-intelligence.cancel.request':
      replyAsync('code-intelligence.cancel.response', request.requestId, () =>
        codeResult((service) => service.cancelCodeIntelligenceRequest(request.input, request)),
      )
      return
    case 'code-intelligence.release-owner.request':
      replyAsync('code-intelligence.release-owner.response', request.requestId, () =>
        codeResult((service) => service.releaseOwnerLeases(request)),
      )
      return
    case 'preferred-editor.get.request':
      replySync('preferred-editor.response', request.requestId, () => ({
        ok: true,
        value: openedDatabase.preferredEditorRepository.get(),
      }))
      return
    case 'preferred-editor.set.request':
      replySync('preferred-editor.response', request.requestId, () => ({
        ok: true,
        value: openedDatabase.preferredEditorRepository.set(request.input),
      }))
      return
    case 'external-editor.resolve-root.request':
      replyAsync('external-editor.resolve-root.response', request.requestId, () =>
        projectCatalog.resolveExternalEditorRoot(request.input),
      )
      return
    case 'side-chat.create.request':
      replyAsync('side-chat.create.response', request.requestId, () =>
        conversation.createSideChat(request.input),
      )
      return
    case 'side-chat.create-receipt.request':
      replyAsync('side-chat.create-receipt.response', request.requestId, () =>
        conversation.readCreateSideChatReceipt(request.input),
      )
      return
    case 'side-chat.list.request':
      replyAsync('side-chat.list.response', request.requestId, () =>
        conversation.listSideChats(request.input),
      )
      return
    case 'side-chat.discard-empty.request':
      replyAsync('side-chat.discard-empty.response', request.requestId, () =>
        conversation.discardEmptySideChat(request.input),
      )
      return

    // ── Terminals ─────────────────────────────────────────────────────────
    case 'terminal.list.request':
      replySync('terminal.list.response', request.requestId, () =>
        terminalManager.list(request.input, request.ownerKey),
      )
      return
    case 'terminal.create.request':
      replyAsync('terminal.create.response', request.requestId, () =>
        ctx.isClosing()
          ? Promise.resolve({
              ok: false as const,
              error: { code: 'RUNTIME_UNAVAILABLE' as const, message: 'Pact is shutting down.' },
            })
          : terminalManager.create(request.input, request.ownerKey),
      )
      return
    case 'terminal.write.request':
      replySync('terminal.write.response', request.requestId, () =>
        terminalManager.write(request.input, request.ownerKey),
      )
      return
    case 'terminal.resize.request':
      replyAsync('terminal.resize.response', request.requestId, () =>
        terminalManager.resize(request.input, request.ownerKey),
      )
      return
    case 'terminal.visibility.request':
      replyAsync('terminal.visibility.response', request.requestId, () =>
        terminalManager.setVisibility(request.input),
      )
      return
    case 'terminal.close.request':
      replyAsync('terminal.close.response', request.requestId, () =>
        terminalManager.close(request.input),
      )
      return
    case 'terminal.snapshot.request':
      replyAsync('terminal.snapshot.response', request.requestId, () =>
        terminalManager.readSnapshot(request.input),
      )
      return
    case 'terminal.remote-view.request':
      replyAsync('terminal.remote-view.response', request.requestId, () =>
        terminalManager.readRemoteView(request.input, request.ownerKey),
      )
      return
    case 'terminal.claim-control.request':
      replySync('terminal.claim-control.response', request.requestId, () =>
        terminalManager.claimControl(request.input, request.ownerKey),
      )
      return
    case 'terminal.release-remote-control.request':
      replySync('terminal.release-remote-control.response', request.requestId, () =>
        terminalManager.releaseRemoteControl(request.input),
      )
      return
    case 'terminal.tail.request':
      replyAsync('terminal.tail.response', request.requestId, () =>
        terminalManager.readPlainTail(request.input),
      )
      return

    // ── Observability & Loop Circuit Breaker ──────────────────────────────
    case 'conversation.usage.get.request':
      replySync('conversation.usage.get.response', request.requestId, () =>
        conversation.getSessionUsage(request.input),
      )
      return
    case 'conversation.breaker.respond.request':
      replySync('conversation.breaker.respond.response', request.requestId, () =>
        conversation.respondLoopBreaker(request.input),
      )
      return

    // ── Project Quick Scripts ─────────────────────────────────────────────
    case 'project-scripts.list.request':
      replySync('project-scripts.list.response', request.requestId, () =>
        projectScripts
          ? projectScripts.list(request.input)
          : {
              ok: false as const,
              error: {
                code: 'RUNTIME_UNAVAILABLE' as const,
                message: 'Project scripts service unavailable.',
              },
            },
      )
      return
    case 'project-scripts.save.request':
      replySync('project-scripts.save.response', request.requestId, () =>
        projectScripts
          ? projectScripts.save(request.input)
          : {
              ok: false as const,
              error: {
                code: 'RUNTIME_UNAVAILABLE' as const,
                message: 'Project scripts service unavailable.',
              },
            },
      )
      return
    case 'project-scripts.delete.request':
      replySync('project-scripts.delete.response', request.requestId, () =>
        projectScripts
          ? projectScripts.delete(request.input)
          : {
              ok: false as const,
              error: {
                code: 'RUNTIME_UNAVAILABLE' as const,
                message: 'Project scripts service unavailable.',
              },
            },
      )
      return
    case 'project-scripts.reorder.request':
      replySync('project-scripts.reorder.response', request.requestId, () =>
        projectScripts
          ? projectScripts.reorder(request.input)
          : {
              ok: false as const,
              error: {
                code: 'RUNTIME_UNAVAILABLE' as const,
                message: 'Project scripts service unavailable.',
              },
            },
      )
      return
    case 'project-scripts.preview-package-json.request':
      replyAsync('project-scripts.preview-package-json.response', request.requestId, () =>
        projectScripts
          ? projectScripts.previewPackageJson(request.input)
          : Promise.resolve({
              ok: false as const,
              error: {
                code: 'RUNTIME_UNAVAILABLE' as const,
                message: 'Project scripts service unavailable.',
              },
            }),
      )
      return
    case 'project-scripts.run.request':
      replyAsync('project-scripts.run.response', request.requestId, () =>
        projectScripts
          ? projectScripts.runScript(request.input, request.ownerKey)
          : Promise.resolve({
              ok: false as const,
              error: {
                code: 'RUNTIME_UNAVAILABLE' as const,
                message: 'Project scripts service unavailable.',
              },
            }),
      )
      return

    // ── Workspace Search ──────────────────────────────────────────────────
    case 'workspace-search.query.request':
      replyAsync('workspace-search.query.response', request.requestId, () =>
        workspaceSearch.search(request.input, request.remoteRestricted),
      )
      return
    case 'workspace-search.resolve.request':
      replyAsync('workspace-search.resolve.response', request.requestId, () =>
        sessionWorkspace.resolveSearchHit(request.input),
      )
      return
    case 'workspace-search.files.request':
      replyAsync('workspace-search.files.response', request.requestId, () =>
        workspaceSearch.searchFiles(request.input, request.remoteRestricted),
      )
      return
    case 'workspace-search.conversations.request':
      replySync('workspace-search.conversations.response', request.requestId, () =>
        workspaceSearch.searchConversationMentions(request.input),
      )
      return
    case 'workspace-search.conversation-preview.request':
      replySync('workspace-search.conversation-preview.response', request.requestId, () =>
        workspaceSearch.readConversationMentionPreview(request.input),
      )
      return

    // ── Local Telemetry Snapshot (strictly config-gated) ──────────────────
    case 'local-telemetry.session-state.request':
      replySync('local-telemetry.session-state.response', request.requestId, () => {
        if (!ctx.localTelemetryEnabled) {
          return {
            ok: false as const,
            error: {
              code: 'PERMISSION_DENIED' as const,
              message: 'Local telemetry is not enabled.',
            },
          }
        }
        return {
          ok: true as const,
          value: readLocalTelemetrySessionState(openedDatabase.drizzle, request.input.sessionId, {
            loopBreaker: conversation.getLoopBreakerTelemetrySnapshot(request.input.sessionId),
          }),
        }
      })
      return
    default: {
      const exhaustive: never = request
      void exhaustive
      return
    }
  }
}
