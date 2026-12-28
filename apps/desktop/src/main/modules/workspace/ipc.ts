import { BrowserWindow, ipcMain, shell } from 'electron'

import {
  IPC_CHANNELS,
  externalEditorListInputSchema,
  externalEditorOpenInputSchema,
  workspaceArchivePrepareInputSchema,
  workspaceArchiveOperationInputSchema,
  nativePermissionRespondInputSchema,
  nativeInputReadSchema,
  nativeInputRespondSchema,
  projectArchiveInputSchema,
  projectContextInputSchema,
  projectNameChangeSchema,
  projectFileReadInputSchema,
  projectImageReadInputSchema,
  localFileRevealInputSchema,
  localHtmlBrowserOpenInputSchema,
  type ProjectImage,
  type RemoteProjectImageChunkInput,
  type RemoteProjectImageChunkResult,
  type RpcResult,
  projectSessionDefaultsGetInputSchema,
  projectSessionDefaultsResetInputSchema,
  projectSessionDefaultsSaveInputSchema,
  projectWorktreeListInputSchema,
  sessionWorktreeInspectMainInputSchema,
  sessionWorktreeInspectExitInputSchema,
  sessionWorktreeBindInputSchema,
  sessionWorktreeRecreateInputSchema,
  worktreeCommitInputSchema,
  worktreeDeliveryInspectInputSchema,
  worktreeSquashMergeInputSchema,
  worktreeUndoMergeInputSchema,
  sessionRestoreInputSchema,
  sessionArchiveInputSchema,
  sessionDeleteConfirmInputSchema,
  sessionDeletePrepareInputSchema,
  sessionPinInputSchema,
  sessionSidebarHiddenInputSchema,
  sessionCatalogPageInputSchema,
  sessionPageInputSchema,
  sessionGroupPageInputSchema,
  sessionGroupDetailInputSchema,
  sessionMembershipInputSchema,
  locateSessionNavigationInputSchema,
  sessionCreationStateInputSchema,
  createSessionGroupInputSchema,
  updateSessionGroupInputSchema,
  moveSessionGroupInputSchema,
  dissolveSessionGroupInputSchema,
  setSessionGroupInputSchema,
  sessionCreateInputSchema,
  sessionCreationPrepareInputSchema,
  sessionMarkReadInputSchema,
  sessionRenameInputSchema,
  sessionSettingsInputSchema,
  sessionSettingsSaveInputSchema,
  sessionPermissionSaveInputSchema,
  sessionSpeedSaveInputSchema,
  sessionLeadModelSaveInputSchema,
  sessionCheckpointRestoreAndForkInputSchema,
  sessionCheckpointRestoreInputSchema,
  sessionCheckpointRestorePreviewInputSchema,
  sessionCheckpointsListInputSchema,
  sessionChangeStepsListInputSchema,
  sessionLineOriginsReadInputSchema,
  sessionDiffFileReadInputSchema,
  sessionDiffReadInputSchema,
  workingTreeDiffFileReadInputSchema,
  workingTreeDiffReadInputSchema,
  projectDirectoryListInputSchema,
  readCodeTrailInputSchema,
  codeReviewDecisionsListInputSchema,
  codeReviewDecisionSetInputSchema,
  codeReviewDecisionsClearInputSchema,
  workspaceHunkRejectInputSchema,
  workspaceSymbolDefinitionsInputSchema,
  workspaceChangeFileReadInputSchema,
  workspaceChangesReadInputSchema,
  workspaceChangesUndoInputSchema,
} from '@pact/contracts'

import type { MediaPreviewGrantRegistry } from '../../media-preview-grant-registry'
import type { RendererTrust } from '../../renderer-trust'
import type { UtilityProcessClient } from '../../utility-process/client'
import type { ExternalEditorLauncher } from './external-editor-launcher'
import type { LocalFileRevealer } from './local-file-reveal'
import type { LocalHtmlBrowserOpener } from './local-html-browser'
import type { ProjectCatalogController } from './project-catalog-controller'

const REMOTE_TARGET_HOST_KEY_RE = /^remote:[a-f0-9]{32}$/u

function remoteRoutingUnavailable() {
  return Promise.resolve({
    ok: false as const,
    error: {
      code: 'RUNTIME_UNAVAILABLE' as const,
      message: 'Remote host routing is unavailable.',
    },
  })
}

export function createLocalOnlyWorkspaceClient(
  rawUtilityClient: UtilityProcessClient,
): UtilityProcessClient {
  return new Proxy(rawUtilityClient, {
    get(target, prop, receiver) {
      const fn: unknown = Reflect.get(target, prop, receiver)
      if (typeof fn !== 'function') return fn
      return (...args: unknown[]) => {
        const [firstArg, ...restArgs] = args
        if (
          firstArg &&
          typeof firstArg === 'object' &&
          !Array.isArray(firstArg) &&
          ('targetHostKey' in firstArg || 'expectedHostKey' in firstArg)
        ) {
          const record: Record<string, unknown> = { ...firstArg }
          if (record.targetHostKey !== undefined) {
            if (record.targetHostKey === 'local') {
              delete record.targetHostKey
              delete record.expectedHostKey
              const nextArg =
                prop === 'getRuntimePreparation' && Object.keys(record).length === 0
                  ? undefined
                  : record
              return nextArg === undefined && restArgs.length === 0
                ? Reflect.apply(fn, target, [])
                : Reflect.apply(fn, target, [nextArg, ...restArgs])
            }
            if (
              typeof record.targetHostKey === 'string' &&
              REMOTE_TARGET_HOST_KEY_RE.test(record.targetHostKey)
            ) {
              return remoteRoutingUnavailable()
            }
            return Promise.resolve({
              ok: false as const,
              error: { code: 'VALIDATION' as const, message: 'Invalid target host.' },
            })
          }
          if (record.expectedHostKey !== undefined) {
            if (record.expectedHostKey === 'local') {
              delete record.expectedHostKey
              const nextArg =
                prop === 'getRuntimePreparation' && Object.keys(record).length === 0
                  ? undefined
                  : record
              return nextArg === undefined && restArgs.length === 0
                ? Reflect.apply(fn, target, [])
                : Reflect.apply(fn, target, [nextArg, ...restArgs])
            }
            if (
              typeof record.expectedHostKey === 'string' &&
              REMOTE_TARGET_HOST_KEY_RE.test(record.expectedHostKey)
            ) {
              return Promise.resolve({
                ok: false as const,
                error: {
                  code: 'CONFLICT' as const,
                  message: 'Active host changed before readiness read started.',
                },
              })
            }
            return Promise.resolve({
              ok: false as const,
              error: { code: 'VALIDATION' as const, message: 'Invalid target host.' },
            })
          }
        }
        return Reflect.apply(fn, target, args)
      }
    },
  })
}

export function registerWorkspaceIpcHandlers(
  trust: RendererTrust,
  rawUtilityClient: UtilityProcessClient,
  projectCatalog: ProjectCatalogController,
  externalEditors?: ExternalEditorLauncher,
  options?: {
    readonly remoteRoutingEnabled?: boolean
    readonly isRemoteActive?: (() => boolean) | undefined
    readonly getWorkspaceActivationEpoch?: (() => number | undefined) | undefined
    readonly getActiveRemoteHostId?: (() => string | null) | undefined
    readonly getRemoteSyncEpoch?: (() => string | undefined) | undefined
    readonly readRemoteProjectImageChunk?:
      | ((
          expectedHostId: string,
          expectedSyncEpoch: string,
          input: RemoteProjectImageChunkInput,
          signal?: AbortSignal,
        ) => Promise<RpcResult<RemoteProjectImageChunkResult>>)
      | undefined
    readonly mediaPreviewGrants?: MediaPreviewGrantRegistry | undefined
    readonly localFileRevealer?: LocalFileRevealer | undefined
    readonly localHtmlBrowserOpener?: LocalHtmlBrowserOpener | undefined
  },
): () => void {
  const remoteRoutingEnabled = Boolean(options?.remoteRoutingEnabled)
  const utilityClient: UtilityProcessClient = remoteRoutingEnabled
    ? rawUtilityClient
    : createLocalOnlyWorkspaceClient(rawUtilityClient)
  ipcMain.handle(IPC_CHANNELS.workspaceArchivePrepare, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = workspaceArchivePrepareInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.prepareWorkspaceArchive(input.data)
      : { ok: false, error: { code: 'VALIDATION', message: 'Choose a valid item to archive.' } }
  })
  for (const channel of [IPC_CHANNELS.workspaceArchiveRead, IPC_CHANNELS.workspaceArchiveCancel]) {
    ipcMain.handle(channel, (event, rawInput: unknown) => {
      trust.assertTrustedMainFrame(event)
      const input = workspaceArchiveOperationInputSchema.safeParse(rawInput)
      return input.success
        ? channel === IPC_CHANNELS.workspaceArchiveRead
          ? utilityClient.readWorkspaceArchive(input.data)
          : utilityClient.cancelWorkspaceArchive(input.data)
        : { ok: false, error: { code: 'VALIDATION', message: 'Choose a valid archive operation.' } }
    })
  }
  ipcMain.handle(IPC_CHANNELS.nativeInputRead, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = nativeInputReadSchema.safeParse(rawInput)
    return parsed.success
      ? utilityClient.readNativeInput(parsed.data)
      : { ok: false, error: { code: 'VALIDATION', message: 'Invalid native input identity.' } }
  })
  ipcMain.handle(IPC_CHANNELS.nativeInputRespond, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = nativeInputRespondSchema.safeParse(rawInput)
    return parsed.success
      ? utilityClient.respondNativeInput(parsed.data)
      : { ok: false, error: { code: 'VALIDATION', message: 'Invalid native input response.' } }
  })
  ipcMain.handle(IPC_CHANNELS.nativeInputOpen, async (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = nativeInputReadSchema.safeParse(rawInput)
    if (!parsed.success)
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Invalid native authorization identity.' },
      }
    const workspaceEpoch = options?.getWorkspaceActivationEpoch?.()
    const syncEpoch = options?.getRemoteSyncEpoch?.()
    const changed = () =>
      workspaceEpoch !== options?.getWorkspaceActivationEpoch?.() ||
      syncEpoch !== options?.getRemoteSyncEpoch?.()
    const conflict = {
      ok: false,
      error: { code: 'CONFLICT', message: 'Active workspace changed during authorization.' },
    } as const
    const details = await utilityClient.readNativeInput(parsed.data)
    if (!details.ok) return details
    if (changed()) return conflict
    if (details.value.kind !== 'url' || !details.value.url)
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'This native request has no authorization page.' },
      }
    try {
      const url = new URL(details.value.url)
      if (
        (url.protocol !== 'https:' &&
          !(
            url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
          )) ||
        url.username ||
        url.password
      )
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'This native authorization URL is not supported.' },
        }
      await shell.openExternal(url.href)
      if (changed()) return conflict
      const confirmed = await utilityClient.confirmNativeInputURL(parsed.data)
      return confirmed.ok ? { ok: true, value: { opened: true } } : confirmed
    } catch {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'The native authorization page could not be opened.' },
      }
    }
  })
  ipcMain.handle(IPC_CHANNELS.nativePermissionRespond, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = nativePermissionRespondInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.respondNativePermission(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'This permission response is invalid.' },
        })
  })
  ipcMain.handle(IPC_CHANNELS.projectCatalogGet, (event) => {
    trust.assertTrustedMainFrame(event)
    return projectCatalog.load()
  })

  ipcMain.handle(IPC_CHANNELS.projectContextRead, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = projectContextInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.readProjectContext(input.data)
      : { ok: false, error: { code: 'VALIDATION', message: 'Choose a valid project.' } }
  })
  ipcMain.handle(IPC_CHANNELS.projectDirectoryOpen, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = projectContextInputSchema.safeParse(rawInput)
    return input.success
      ? projectCatalog.openDirectory(input.data, () => trust.assertTrustedMainFrame(event))
      : { ok: false, error: { code: 'VALIDATION', message: 'Choose a valid project.' } }
  })

  ipcMain.handle(IPC_CHANNELS.projectCatalogChooseAndAdd, (event) => {
    trust.assertTrustedMainFrame(event)
    const owner = BrowserWindow.fromWebContents(event.sender)
    return projectCatalog.chooseAndAdd(owner ?? undefined)
  })

  ipcMain.handle(IPC_CHANNELS.projectCatalogRename, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = projectNameChangeSchema.safeParse(rawInput)
    if (!input.success) {
      return Promise.resolve({
        ok: false as const,
        error: {
          code: 'VALIDATION' as const,
          message: 'Use a single-line Project name of 1–120 characters.',
        },
      })
    }
    if (input.data.targetHostKey?.startsWith('remote:')) {
      return remoteRoutingEnabled
        ? utilityClient.renameProject(input.data)
        : remoteRoutingUnavailable()
    }
    const { targetHostKey: _omittedTarget, ...localInput } = input.data
    return projectCatalog.rename(localInput)
  })

  ipcMain.handle(
    IPC_CHANNELS.projectCatalogArchive,
    (event, projectIdInput: unknown, operationId: unknown, targetHostKey: unknown) => {
      trust.assertTrustedMainFrame(event)
      const input = projectArchiveInputSchema.safeParse({
        projectId: projectIdInput,
        operationId,
        ...(targetHostKey !== undefined ? { targetHostKey } : {}),
      })
      if (!input.success) {
        return Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid Project to archive.' },
        })
      }
      if (input.data.targetHostKey?.startsWith('remote:')) {
        return remoteRoutingEnabled
          ? utilityClient.archiveProject(input.data)
          : remoteRoutingUnavailable()
      }
      return projectCatalog.archive(input.data.projectId, input.data.operationId)
    },
  )

  ipcMain.handle(
    IPC_CHANNELS.projectCatalogRestore,
    (event, projectIdInput: unknown, targetHostKey: unknown) => {
      trust.assertTrustedMainFrame(event)
      const input = projectArchiveInputSchema.safeParse({
        projectId: projectIdInput,
        ...(targetHostKey !== undefined ? { targetHostKey } : {}),
      })
      if (!input.success) {
        return Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid Project to restore.' },
        })
      }
      if (input.data.targetHostKey?.startsWith('remote:')) {
        return remoteRoutingEnabled
          ? utilityClient.restoreProject(input.data)
          : remoteRoutingUnavailable()
      }
      return projectCatalog.restore(input.data.projectId)
    },
  )

  ipcMain.handle(
    IPC_CHANNELS.sessionCatalogGet,
    (event, projectIdInput: unknown, cursorInput: unknown) => {
      trust.assertTrustedMainFrame(event)
      const input = sessionCatalogPageInputSchema.safeParse({
        projectId: projectIdInput,
        cursor: cursorInput,
      })
      return input.success
        ? utilityClient.getSessionCatalog(input.data)
        : Promise.resolve({
            ok: false as const,
            error: { code: 'VALIDATION' as const, message: 'Invalid Session Catalog cursor.' },
          })
    },
  )

  ipcMain.handle(IPC_CHANNELS.sessionPageGet, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = sessionPageInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.getSessionPage(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Invalid Session page request.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.sessionGroupsGet, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = sessionGroupPageInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.getSessionGroups(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Invalid Session group page request.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.sessionGroupGet, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = sessionGroupDetailInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.getSessionGroup(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Invalid Session group request.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.sessionMembershipGet, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = sessionMembershipInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.getSessionMembership(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Invalid Session membership request.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.sessionNavigationLocate, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = locateSessionNavigationInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.locateSessionNavigation(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Invalid Session location request.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.sessionOrganizationRecover, (event) => {
    trust.assertTrustedMainFrame(event)
    return utilityClient.recoverSessionOrganization()
  })

  ipcMain.handle(IPC_CHANNELS.sessionCreationState, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = sessionCreationStateInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.getSessionCreationState(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Invalid Session creation request.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.sessionGroupCreate, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = createSessionGroupInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.createSessionGroup(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid Session group.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.sessionGroupUpdate, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = updateSessionGroupInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.updateSessionGroup(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid Session group.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.sessionGroupMove, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = moveSessionGroupInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.moveSessionGroup(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid Session group move.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.sessionGroupDissolve, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = dissolveSessionGroupInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.dissolveSessionGroup(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid Session group.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.sessionGroupSet, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = setSessionGroupInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.setSessionGroup(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid Session group.' },
        })
  })

  ipcMain.handle(
    IPC_CHANNELS.sessionCreationPrepare,
    (
      event,
      projectIdInput: unknown,
      requestedAgentsInput?: unknown,
      targetHostKeyInput?: unknown,
    ) => {
      trust.assertTrustedMainFrame(event)
      const input = sessionCreationPrepareInputSchema.safeParse({
        projectId: projectIdInput,
        ...(requestedAgentsInput !== undefined ? { requestedAgents: requestedAgentsInput } : {}),
        ...(targetHostKeyInput !== undefined ? { targetHostKey: targetHostKeyInput } : {}),
      })
      return input.success
        ? utilityClient.prepareSessionCreation(input.data)
        : Promise.resolve({
            ok: false as const,
            error: { code: 'VALIDATION' as const, message: 'Choose a valid Project.' },
          })
    },
  )

  ipcMain.handle(IPC_CHANNELS.sessionCreate, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = sessionCreateInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.createSession(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Session settings are invalid.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.sessionRename, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = sessionRenameInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.renameSession(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Enter a valid Session title.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.sessionMarkRead, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = sessionMarkReadInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.markSessionRead(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid Session message.' },
        })
  })

  ipcMain.handle(
    IPC_CHANNELS.sessionArchive,
    (
      event,
      sessionIdInput: unknown,
      operationId: unknown,
      worktreeDisposition: unknown,
      targetHostKey: unknown,
    ) => {
      trust.assertTrustedMainFrame(event)
      const input = sessionArchiveInputSchema.safeParse({
        sessionId: sessionIdInput,
        operationId,
        ...(worktreeDisposition !== undefined ? { worktreeDisposition } : {}),
        ...(targetHostKey !== undefined ? { targetHostKey } : {}),
      })
      return input.success
        ? utilityClient.archiveSession(input.data)
        : Promise.resolve({
            ok: false as const,
            error: { code: 'VALIDATION' as const, message: 'Choose a valid Session.' },
          })
    },
  )

  ipcMain.handle(
    IPC_CHANNELS.sessionRestore,
    (event, sessionIdInput: unknown, targetHostKey: unknown, searchCheckout: unknown) => {
      trust.assertTrustedMainFrame(event)
      const input = sessionRestoreInputSchema.safeParse({
        ...(searchCheckout !== undefined ? { searchCheckout } : {}),
        sessionId: sessionIdInput,
        ...(targetHostKey !== undefined ? { targetHostKey } : {}),
      })
      return input.success && (!input.data.searchCheckout || targetHostKey === 'local')
        ? utilityClient.restoreSession(input.data)
        : Promise.resolve({
            ok: false as const,
            error: { code: 'VALIDATION' as const, message: 'Choose a valid Session.' },
          })
    },
  )

  ipcMain.handle(IPC_CHANNELS.sessionDeletePrepare, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = sessionDeletePrepareInputSchema.safeParse(rawInput)
    return input.success && utilityClient.prepareDeleteSession
      ? utilityClient.prepareDeleteSession(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid Session to delete.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.sessionDeleteConfirm, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = sessionDeleteConfirmInputSchema.safeParse(rawInput)
    return input.success && utilityClient.confirmDeleteSession
      ? utilityClient.confirmDeleteSession(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid Session to delete.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.sessionSidebarHiddenSet, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = sessionSidebarHiddenInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.setSessionSidebarHidden(input.data)
      : { ok: false, error: { code: 'VALIDATION', message: 'Choose a valid Session.' } }
  })

  ipcMain.handle(IPC_CHANNELS.sessionPinSet, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = sessionPinInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.setSessionPinned(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid Session.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.projectSessionDefaultsGet, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = projectSessionDefaultsGetInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.getProjectSessionDefaultsEditorState(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid Project.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.projectSessionDefaultsSave, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = projectSessionDefaultsSaveInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.saveProjectSessionDefaults(input.data)
      : Promise.resolve({
          ok: false as const,
          error: {
            code: 'VALIDATION' as const,
            message: 'Project default Session settings are invalid.',
          },
        })
  })

  ipcMain.handle(IPC_CHANNELS.projectSessionDefaultsReset, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = projectSessionDefaultsResetInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.resetProjectSessionDefaults(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid Project.' },
        })
  })

  ipcMain.handle(
    IPC_CHANNELS.sessionSettingsGet,
    (event, sessionIdInput: unknown, requestedAgentsInput?: unknown) => {
      trust.assertTrustedMainFrame(event)
      const input = sessionSettingsInputSchema.safeParse({
        sessionId: sessionIdInput,
        ...(requestedAgentsInput !== undefined ? { requestedAgents: requestedAgentsInput } : {}),
      })
      return input.success
        ? utilityClient.getSessionSettings(input.data)
        : Promise.resolve({
            ok: false as const,
            error: { code: 'VALIDATION' as const, message: 'Choose a valid Session.' },
          })
    },
  )

  ipcMain.handle(IPC_CHANNELS.sessionSettingsSave, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = sessionSettingsSaveInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.saveSessionSettings(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Session settings are invalid.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.sessionPermissionSave, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = sessionPermissionSaveInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.saveSessionPermission(input.data)
      : Promise.resolve({
          ok: false as const,
          error: {
            code: 'VALIDATION' as const,
            message: 'Choose a valid permission mode and confirm Full access.',
          },
        })
  })

  ipcMain.handle(IPC_CHANNELS.sessionSpeedSave, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = sessionSpeedSaveInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.saveSessionSpeed(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid Agent speed.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.sessionLeadModelSave, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = sessionLeadModelSaveInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.saveSessionLeadModel(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid Lead model and effort.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.projectPreviewCancel, (event, rawRequestId: unknown) => {
    trust.assertTrustedMainFrame(event)
    if (
      typeof rawRequestId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(rawRequestId)
    ) {
      return Promise.resolve({
        ok: false as const,
        error: { code: 'VALIDATION' as const, message: 'Invalid preview cancel request.' },
      })
    }
    return (
      utilityClient.cancelProjectPreviewRead?.(rawRequestId) ??
      Promise.resolve({ ok: true as const, value: { ready: true as const } })
    )
  })

  ipcMain.handle(IPC_CHANNELS.projectFileRead, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = projectFileReadInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.readProjectFile(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'This file link is invalid.' },
        })
  })

  ipcMain.handle(
    IPC_CHANNELS.projectImageRead,
    async (event, rawInput: unknown): Promise<RpcResult<ProjectImage>> => {
      trust.assertTrustedMainFrame(event)
      const input = projectImageReadInputSchema.safeParse(rawInput)
      if (!input.success) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'This image link is invalid.' },
        }
      }
      const hostIdBefore = options?.getActiveRemoteHostId?.() ?? null
      const syncEpochBefore = hostIdBefore ? options?.getRemoteSyncEpoch?.() : undefined
      const remoteActive = hostIdBefore !== null || (options?.isRemoteActive?.() ?? false)
      // Fail fast while the remote transport is reconnecting instead of waiting up to 8s and
      // minting a host stream grant that would be rejected on missing initial sync epoch.
      if (
        remoteActive &&
        hostIdBefore !== null &&
        options?.getRemoteSyncEpoch &&
        !syncEpochBefore
      ) {
        return {
          ok: false,
          error: {
            code: 'RUNTIME_UNAVAILABLE',
            message: 'Remote host is reconnecting. Try again shortly.',
          },
        }
      }
      const mediaGrants = options?.mediaPreviewGrants
      const mintGuard = mediaGrants?.beginSenderMint(event.sender)
      try {
        const result = await utilityClient.readProjectImage(
          input.data,
          false,
          !remoteActive && mediaGrants && !input.data.metadataOnly
            ? { streamGrant: true }
            : undefined,
        )
        if (!result.ok) return result
        const { streamGrantMeta, remoteStreamId, ...publicFields } = result.value

        if (publicFields.metadataOnly) {
          return { ok: true, value: publicFields }
        }

        const verifySenderStillTrusted = (): boolean => {
          if (event.sender.isDestroyed()) return false
          try {
            trust.assertTrustedMainFrame(event)
            return true
          } catch {
            return false
          }
        }

        // Strict trust boundary separation:
        // - Remote calls MUST NEVER accept local `streamGrantMeta` from a Remote Host.
        // - Local calls MUST NEVER accept `remoteStreamId`.
        if (remoteActive) {
          if (remoteStreamId) {
            if (
              !mediaGrants ||
              !mintGuard ||
              !mintGuard.isValid() ||
              !verifySenderStillTrusted() ||
              !hostIdBefore ||
              !syncEpochBefore ||
              !options?.readRemoteProjectImageChunk ||
              options.getActiveRemoteHostId?.() !== hostIdBefore ||
              options.getRemoteSyncEpoch?.() !== syncEpochBefore
            ) {
              return {
                ok: false,
                error: {
                  code: 'RUNTIME_UNAVAILABLE',
                  message: 'Remote image streaming is unavailable or host connection changed.',
                },
              }
            }
            const readChunk = options.readRemoteProjectImageChunk
            const mediaUrl = mediaGrants.mintRemoteStreamGrant(
              event.sender,
              {
                hostId: hostIdBefore,
                streamId: remoteStreamId,
                byteLength: publicFields.byteLength,
                mimeType: publicFields.mimeType,
                // ActiveHostRouter validates every chunk response once at the transport boundary.
                fetchChunk: async (offset, length, signal) => {
                  if (signal.aborted) {
                    return {
                      ok: false,
                      error: { code: 'TIMEOUT', message: 'Remote image stream cancelled.' },
                    }
                  }
                  return readChunk(
                    hostIdBefore,
                    syncEpochBefore,
                    {
                      streamId: remoteStreamId,
                      offset,
                      length,
                    },
                    signal,
                  )
                },
              },
              publicFields.revision,
              mintGuard,
            )
            if (!mediaUrl) {
              return {
                ok: false,
                error: {
                  code: 'RUNTIME_UNAVAILABLE',
                  message: 'Image preview window is closing.',
                },
              }
            }
            return {
              ok: true,
              value: {
                ...publicFields,
                mediaUrl,
              },
            }
          }
          if (!publicFields.dataUrl) {
            return {
              ok: false,
              error: { code: 'INTERNAL', message: 'Remote image preview payload was empty.' },
            }
          }
          return { ok: true, value: publicFields }
        }

        if (streamGrantMeta) {
          if (!mediaGrants) {
            return {
              ok: false,
              error: {
                code: 'RUNTIME_UNAVAILABLE',
                message: 'Local media streaming is unavailable.',
              },
            }
          }
          if (!mintGuard || !mintGuard.isValid() || !verifySenderStillTrusted()) {
            return {
              ok: false,
              error: {
                code: 'RUNTIME_UNAVAILABLE',
                message: 'Image preview window navigated or closed.',
              },
            }
          }
          const mediaUrl = mediaGrants.mintGrant(
            event.sender,
            streamGrantMeta,
            publicFields.revision,
            mintGuard,
          )
          if (!mediaUrl) {
            return {
              ok: false,
              error: {
                code: 'RUNTIME_UNAVAILABLE',
                message: 'Image preview window is closing.',
              },
            }
          }
          return {
            ok: true,
            value: {
              ...publicFields,
              mediaUrl,
            },
          }
        }
        if (!publicFields.mediaUrl && !publicFields.dataUrl) {
          return {
            ok: false,
            error: { code: 'INTERNAL', message: 'Image preview payload was empty.' },
          }
        }
        return { ok: true, value: publicFields }
      } finally {
        mintGuard?.release()
      }
    },
  )

  ipcMain.handle(IPC_CHANNELS.localFileReveal, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = localFileRevealInputSchema.safeParse(rawInput)
    if (!input.success) {
      return Promise.resolve({
        ok: false as const,
        error: { code: 'VALIDATION' as const, message: 'This file path is invalid.' },
      })
    }
    if (!options?.localFileRevealer) {
      return Promise.resolve({
        ok: false as const,
        error: {
          code: 'RUNTIME_UNAVAILABLE' as const,
          message: 'Local file manager integration is unavailable.',
        },
      })
    }
    return options.localFileRevealer.reveal(input.data, () => trust.assertTrustedMainFrame(event))
  })

  ipcMain.handle(IPC_CHANNELS.localHtmlBrowserOpen, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = localHtmlBrowserOpenInputSchema.safeParse(rawInput)
    if (!input.success) {
      return Promise.resolve({
        ok: false as const,
        error: { code: 'VALIDATION' as const, message: 'This HTML file path is invalid.' },
      })
    }
    if (!options?.localHtmlBrowserOpener) {
      return Promise.resolve({
        ok: false as const,
        error: {
          code: 'RUNTIME_UNAVAILABLE' as const,
          message: 'Local browser integration is unavailable.',
        },
      })
    }
    return options.localHtmlBrowserOpener.open(input.data, () =>
      trust.assertTrustedMainFrame(event),
    )
  })

  ipcMain.handle(IPC_CHANNELS.workspaceChangesRead, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = workspaceChangesReadInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.readWorkspaceChanges(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose valid workspace changes.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.workspaceChangeFileRead, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = workspaceChangeFileReadInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.readWorkspaceChangeFile(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid saved file version.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.workspaceChangesUndo, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = workspaceChangesUndoInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.undoWorkspaceChanges(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose valid changes to undo.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.sessionCheckpointsList, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = sessionCheckpointsListInputSchema.safeParse(rawInput)
    return input.success && utilityClient.listSessionCheckpoints
      ? utilityClient.listSessionCheckpoints(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid Session.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.sessionCheckpointRestorePreview, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = sessionCheckpointRestorePreviewInputSchema.safeParse(rawInput)
    return input.success && utilityClient.previewSessionCheckpointRestore
      ? utilityClient.previewSessionCheckpointRestore(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid Session Checkpoint.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.sessionCheckpointRestore, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = sessionCheckpointRestoreInputSchema.safeParse(rawInput)
    return input.success && utilityClient.restoreSessionCheckpoint
      ? utilityClient.restoreSessionCheckpoint(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid Session Checkpoint.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.sessionCheckpointRestoreAndFork, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = sessionCheckpointRestoreAndForkInputSchema.safeParse(rawInput)
    return input.success && utilityClient.restoreAndForkSessionCheckpoint
      ? utilityClient.restoreAndForkSessionCheckpoint(input.data)
      : Promise.resolve({
          ok: false as const,
          error: {
            code: 'VALIDATION' as const,
            message: 'Choose a valid Session Checkpoint and fork confirmation.',
          },
        })
  })

  ipcMain.handle(IPC_CHANNELS.sessionLineOriginsRead, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = sessionLineOriginsReadInputSchema.safeParse(rawInput)
    if (!input.success)
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Invalid session line origins request.' },
      }
    return utilityClient.readSessionLineOrigins(input.data)
  })

  ipcMain.handle(IPC_CHANNELS.sessionChangeStepsList, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = sessionChangeStepsListInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.listSessionChangeSteps(input.data)
      : Promise.resolve({
          ok: false as const,
          error: {
            code: 'VALIDATION' as const,
            message: 'Choose a valid Session change steps request.',
          },
        })
  })

  ipcMain.handle(IPC_CHANNELS.sessionDiffRead, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = sessionDiffReadInputSchema.safeParse(rawInput)
    return input.success && utilityClient.readSessionDiff
      ? utilityClient.readSessionDiff(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid Session diff request.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.sessionDiffFileRead, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = sessionDiffFileReadInputSchema.safeParse(rawInput)
    return input.success && utilityClient.readSessionDiffFile
      ? utilityClient.readSessionDiffFile(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid Session diff file.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.workingTreeDiffRead, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = workingTreeDiffReadInputSchema.safeParse(rawInput)
    if (!input.success) {
      return Promise.resolve({
        ok: false as const,
        error: {
          code: 'VALIDATION' as const,
          message: 'Choose a valid working tree diff request.',
        },
      })
    }
    if (!utilityClient.readWorkingTreeDiff) {
      return Promise.resolve({
        ok: false as const,
        error: {
          code: 'RUNTIME_UNAVAILABLE' as const,
          message: 'Working tree diff is unavailable.',
        },
      })
    }
    return utilityClient.readWorkingTreeDiff(input.data)
  })

  ipcMain.handle(IPC_CHANNELS.workingTreeDiffFileRead, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = workingTreeDiffFileReadInputSchema.safeParse(rawInput)
    if (!input.success) {
      return Promise.resolve({
        ok: false as const,
        error: { code: 'VALIDATION' as const, message: 'Choose a valid working tree diff file.' },
      })
    }
    if (!utilityClient.readWorkingTreeDiffFile) {
      return Promise.resolve({
        ok: false as const,
        error: {
          code: 'RUNTIME_UNAVAILABLE' as const,
          message: 'Working tree diff file preview is unavailable.',
        },
      })
    }
    return utilityClient.readWorkingTreeDiffFile(input.data)
  })

  ipcMain.handle(IPC_CHANNELS.projectDirectoryList, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = projectDirectoryListInputSchema.safeParse(rawInput)
    if (!input.success) {
      return Promise.resolve({
        ok: false as const,
        error: {
          code: 'VALIDATION' as const,
          message: 'Invalid project directory listing request.',
        },
      })
    }
    if (!utilityClient.listProjectDirectory) {
      return Promise.resolve({
        ok: false as const,
        error: {
          code: 'RUNTIME_UNAVAILABLE' as const,
          message: 'Project directory listing is unavailable.',
        },
      })
    }
    return utilityClient.listProjectDirectory(input.data)
  })

  ipcMain.handle(IPC_CHANNELS.readCodeTrail, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = readCodeTrailInputSchema.safeParse(rawInput)
    if (!input.success) {
      return Promise.resolve({
        ok: false as const,
        error: { code: 'VALIDATION' as const, message: 'Invalid Code Trail request.' },
      })
    }
    if (!utilityClient.readCodeTrail) {
      return Promise.resolve({
        ok: false as const,
        error: {
          code: 'RUNTIME_UNAVAILABLE' as const,
          message: 'Code Trail is unavailable.',
        },
      })
    }
    return utilityClient.readCodeTrail(input.data)
  })

  ipcMain.handle(IPC_CHANNELS.codeReviewDecisionsList, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = codeReviewDecisionsListInputSchema.safeParse(rawInput)
    if (!input.success) {
      return Promise.resolve({
        ok: false as const,
        error: { code: 'VALIDATION' as const, message: 'Invalid code review decisions request.' },
      })
    }
    if (!utilityClient.listCodeReviewDecisions) {
      return Promise.resolve({
        ok: false as const,
        error: {
          code: 'RUNTIME_UNAVAILABLE' as const,
          message: 'Code review decisions are unavailable.',
        },
      })
    }
    return utilityClient.listCodeReviewDecisions(input.data)
  })

  ipcMain.handle(IPC_CHANNELS.codeReviewDecisionSet, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = codeReviewDecisionSetInputSchema.safeParse(rawInput)
    if (!input.success) {
      return Promise.resolve({
        ok: false as const,
        error: { code: 'VALIDATION' as const, message: 'Invalid code review decision update.' },
      })
    }
    if (!utilityClient.setCodeReviewDecision) {
      return Promise.resolve({
        ok: false as const,
        error: {
          code: 'RUNTIME_UNAVAILABLE' as const,
          message: 'Code review decisions are unavailable.',
        },
      })
    }
    return utilityClient.setCodeReviewDecision(input.data)
  })

  ipcMain.handle(IPC_CHANNELS.codeReviewDecisionsClear, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = codeReviewDecisionsClearInputSchema.safeParse(rawInput)
    if (!input.success) {
      return Promise.resolve({
        ok: false as const,
        error: { code: 'VALIDATION' as const, message: 'Invalid code review clear request.' },
      })
    }
    if (!utilityClient.clearCodeReviewDecisions) {
      return Promise.resolve({
        ok: false as const,
        error: {
          code: 'RUNTIME_UNAVAILABLE' as const,
          message: 'Code review decisions are unavailable.',
        },
      })
    }
    return utilityClient.clearCodeReviewDecisions(input.data)
  })

  ipcMain.handle(IPC_CHANNELS.workspaceHunkReject, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = workspaceHunkRejectInputSchema.safeParse(rawInput)
    if (!input.success) {
      return Promise.resolve({
        ok: false as const,
        error: { code: 'VALIDATION' as const, message: 'Invalid hunk reject request.' },
      })
    }
    if (!utilityClient.rejectWorkspaceHunk) {
      return Promise.resolve({
        ok: false as const,
        error: {
          code: 'RUNTIME_UNAVAILABLE' as const,
          message: 'Workspace hunk rejection is unavailable.',
        },
      })
    }
    return utilityClient.rejectWorkspaceHunk(input.data)
  })

  ipcMain.handle(IPC_CHANNELS.workspaceSymbolDefinitions, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = workspaceSymbolDefinitionsInputSchema.safeParse(rawInput)
    if (!input.success) {
      return Promise.resolve({
        ok: false as const,
        error: { code: 'VALIDATION' as const, message: 'Invalid symbol definition query.' },
      })
    }
    if (!utilityClient.findWorkspaceSymbolDefinitions) {
      return Promise.resolve({
        ok: false as const,
        error: {
          code: 'RUNTIME_UNAVAILABLE' as const,
          message: 'Workspace symbol lookup is unavailable.',
        },
      })
    }
    return utilityClient.findWorkspaceSymbolDefinitions(input.data)
  })

  ipcMain.handle(IPC_CHANNELS.externalEditorsList, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = externalEditorListInputSchema.safeParse(rawInput === undefined ? {} : rawInput)
    if (!input.success) {
      return Promise.resolve({
        ok: false as const,
        error: { code: 'VALIDATION' as const, message: 'Invalid external editor list request.' },
      })
    }
    if (!externalEditors) {
      return Promise.resolve({
        ok: false as const,
        error: {
          code: 'RUNTIME_UNAVAILABLE' as const,
          message: 'External editor inspection is unavailable.',
        },
      })
    }
    return externalEditors.list(input.data)
  })

  ipcMain.handle(IPC_CHANNELS.externalEditorOpen, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = externalEditorOpenInputSchema.safeParse(rawInput)
    if (!input.success) {
      return Promise.resolve({
        ok: false as const,
        error: {
          code: 'VALIDATION' as const,
          message: 'Choose a valid external editor target.',
        },
      })
    }
    if (!externalEditors) {
      return Promise.resolve({
        ok: false as const,
        error: {
          code: 'RUNTIME_UNAVAILABLE' as const,
          message: 'External editor launch is unavailable.',
        },
      })
    }
    return externalEditors.open(input.data, () => trust.assertTrustedMainFrame(event))
  })

  ipcMain.handle(IPC_CHANNELS.projectWorktreesList, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = projectWorktreeListInputSchema.safeParse(rawInput)
    return input.success && utilityClient.listProjectWorktrees
      ? utilityClient.listProjectWorktrees(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid Project.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.sessionWorktreeInspectMain, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = sessionWorktreeInspectMainInputSchema.safeParse(rawInput)
    return input.success && utilityClient.inspectMainForWorktreePromotion
      ? utilityClient.inspectMainForWorktreePromotion(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid worktree target.' },
        })
  })
  ipcMain.handle(IPC_CHANNELS.sessionWorktreeInspectExit, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = sessionWorktreeInspectExitInputSchema.safeParse(rawInput)
    return input.success && utilityClient.inspectWorktreeForExit
      ? utilityClient.inspectWorktreeForExit(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid worktree target.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.sessionWorktreeBind, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = sessionWorktreeBindInputSchema.safeParse(rawInput)
    return input.success && utilityClient.bindSessionWorktree
      ? utilityClient.bindSessionWorktree(input.data)
      : Promise.resolve({
          ok: false as const,
          error: {
            code: 'VALIDATION' as const,
            message: 'Choose a valid Session workspace option.',
          },
        })
  })

  ipcMain.handle(IPC_CHANNELS.sessionWorktreeRecreate, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = sessionWorktreeRecreateInputSchema.safeParse(rawInput)
    return input.success && utilityClient.recreateSessionWorktree
      ? utilityClient.recreateSessionWorktree(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid Session.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.worktreeDeliveryInspect, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = worktreeDeliveryInspectInputSchema.safeParse(rawInput)
    return input.success && utilityClient.inspectWorktreeDelivery
      ? utilityClient.inspectWorktreeDelivery(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid Session.' },
        })
  })

  ipcMain.handle(IPC_CHANNELS.worktreeDeliveryCommit, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = worktreeCommitInputSchema.safeParse(rawInput)
    return input.success && utilityClient.commitWorktree
      ? utilityClient.commitWorktree(input.data)
      : Promise.resolve({
          ok: false as const,
          error: {
            code: 'VALIDATION' as const,
            message: input.success
              ? 'Worktree commit is unavailable.'
              : 'Enter a valid commit message.',
          },
        })
  })

  ipcMain.handle(IPC_CHANNELS.worktreeDeliverySquashMerge, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = worktreeSquashMergeInputSchema.safeParse(rawInput)
    return input.success && utilityClient.squashMergeWorktree
      ? utilityClient.squashMergeWorktree(input.data)
      : Promise.resolve({
          ok: false as const,
          error: {
            code: 'VALIDATION' as const,
            message: input.success
              ? 'Worktree squash merge is unavailable.'
              : 'Enter a valid squash commit message.',
          },
        })
  })

  ipcMain.handle(IPC_CHANNELS.worktreeDeliveryUndoMerge, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = worktreeUndoMergeInputSchema.safeParse(rawInput)
    return input.success && utilityClient.undoWorktreeMerge
      ? utilityClient.undoWorktreeMerge(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid Session.' },
        })
  })

  return () => {
    ipcMain.removeHandler(IPC_CHANNELS.workspaceArchivePrepare)
    ipcMain.removeHandler(IPC_CHANNELS.workspaceArchiveRead)
    ipcMain.removeHandler(IPC_CHANNELS.workspaceArchiveCancel)
    projectCatalog.dispose()
    ipcMain.removeHandler(IPC_CHANNELS.projectContextRead)
    ipcMain.removeHandler(IPC_CHANNELS.projectDirectoryOpen)
    ipcMain.removeHandler(IPC_CHANNELS.projectWorktreesList)
    ipcMain.removeHandler(IPC_CHANNELS.sessionWorktreeInspectMain)
    ipcMain.removeHandler(IPC_CHANNELS.sessionWorktreeInspectExit)
    ipcMain.removeHandler(IPC_CHANNELS.sessionWorktreeBind)
    ipcMain.removeHandler(IPC_CHANNELS.sessionWorktreeRecreate)
    ipcMain.removeHandler(IPC_CHANNELS.worktreeDeliveryInspect)
    ipcMain.removeHandler(IPC_CHANNELS.worktreeDeliveryCommit)
    ipcMain.removeHandler(IPC_CHANNELS.worktreeDeliverySquashMerge)
    ipcMain.removeHandler(IPC_CHANNELS.worktreeDeliveryUndoMerge)
    ipcMain.removeHandler(IPC_CHANNELS.nativeInputRead)
    ipcMain.removeHandler(IPC_CHANNELS.nativeInputRespond)
    ipcMain.removeHandler(IPC_CHANNELS.nativeInputOpen)
    ipcMain.removeHandler(IPC_CHANNELS.nativePermissionRespond)
    ipcMain.removeHandler(IPC_CHANNELS.projectCatalogGet)
    ipcMain.removeHandler(IPC_CHANNELS.projectCatalogChooseAndAdd)
    ipcMain.removeHandler(IPC_CHANNELS.projectCatalogArchive)
    ipcMain.removeHandler(IPC_CHANNELS.projectCatalogRestore)
    ipcMain.removeHandler(IPC_CHANNELS.projectCatalogRename)
    ipcMain.removeHandler(IPC_CHANNELS.sessionCatalogGet)
    ipcMain.removeHandler(IPC_CHANNELS.sessionCreationPrepare)
    ipcMain.removeHandler(IPC_CHANNELS.sessionCreate)
    ipcMain.removeHandler(IPC_CHANNELS.sessionRename)
    ipcMain.removeHandler(IPC_CHANNELS.sessionMarkRead)
    ipcMain.removeHandler(IPC_CHANNELS.sessionArchive)
    ipcMain.removeHandler(IPC_CHANNELS.sessionRestore)
    ipcMain.removeHandler(IPC_CHANNELS.sessionDeletePrepare)
    ipcMain.removeHandler(IPC_CHANNELS.sessionDeleteConfirm)
    ipcMain.removeHandler(IPC_CHANNELS.sessionSidebarHiddenSet)
    ipcMain.removeHandler(IPC_CHANNELS.sessionPinSet)
    ipcMain.removeHandler(IPC_CHANNELS.projectSessionDefaultsGet)
    ipcMain.removeHandler(IPC_CHANNELS.projectSessionDefaultsSave)
    ipcMain.removeHandler(IPC_CHANNELS.projectSessionDefaultsReset)
    ipcMain.removeHandler(IPC_CHANNELS.sessionSettingsGet)
    ipcMain.removeHandler(IPC_CHANNELS.sessionSettingsSave)
    ipcMain.removeHandler(IPC_CHANNELS.sessionPermissionSave)
    ipcMain.removeHandler(IPC_CHANNELS.sessionSpeedSave)
    ipcMain.removeHandler(IPC_CHANNELS.sessionLeadModelSave)
    ipcMain.removeHandler(IPC_CHANNELS.projectFileRead)
    ipcMain.removeHandler(IPC_CHANNELS.projectImageRead)
    ipcMain.removeHandler(IPC_CHANNELS.projectPreviewCancel)
    ipcMain.removeHandler(IPC_CHANNELS.localFileReveal)
    options?.localFileRevealer?.dispose()
    ipcMain.removeHandler(IPC_CHANNELS.localHtmlBrowserOpen)
    options?.localHtmlBrowserOpener?.dispose()
    ipcMain.removeHandler(IPC_CHANNELS.workspaceChangesRead)
    ipcMain.removeHandler(IPC_CHANNELS.workspaceChangeFileRead)
    ipcMain.removeHandler(IPC_CHANNELS.workspaceChangesUndo)
    ipcMain.removeHandler(IPC_CHANNELS.sessionCheckpointsList)
    ipcMain.removeHandler(IPC_CHANNELS.sessionCheckpointRestorePreview)
    ipcMain.removeHandler(IPC_CHANNELS.sessionCheckpointRestore)
    ipcMain.removeHandler(IPC_CHANNELS.sessionCheckpointRestoreAndFork)
    ipcMain.removeHandler(IPC_CHANNELS.sessionLineOriginsRead)
    ipcMain.removeHandler(IPC_CHANNELS.sessionChangeStepsList)
    ipcMain.removeHandler(IPC_CHANNELS.sessionDiffRead)
    ipcMain.removeHandler(IPC_CHANNELS.sessionDiffFileRead)
    ipcMain.removeHandler(IPC_CHANNELS.workingTreeDiffRead)
    ipcMain.removeHandler(IPC_CHANNELS.workingTreeDiffFileRead)
    ipcMain.removeHandler(IPC_CHANNELS.projectDirectoryList)
    ipcMain.removeHandler(IPC_CHANNELS.readCodeTrail)
    ipcMain.removeHandler(IPC_CHANNELS.codeReviewDecisionsList)
    ipcMain.removeHandler(IPC_CHANNELS.codeReviewDecisionSet)
    ipcMain.removeHandler(IPC_CHANNELS.codeReviewDecisionsClear)
    ipcMain.removeHandler(IPC_CHANNELS.workspaceHunkReject)
    ipcMain.removeHandler(IPC_CHANNELS.workspaceSymbolDefinitions)
    ipcMain.removeHandler(IPC_CHANNELS.externalEditorsList)
    ipcMain.removeHandler(IPC_CHANNELS.externalEditorOpen)
    externalEditors?.dispose()
  }
}
