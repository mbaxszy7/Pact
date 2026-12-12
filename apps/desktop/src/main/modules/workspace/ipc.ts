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
  projectSessionDefaultsGetInputSchema,
  projectSessionDefaultsResetInputSchema,
  projectSessionDefaultsSaveInputSchema,
  projectWorktreeListInputSchema,
  sessionWorktreeBindInputSchema,
  sessionWorktreeRecreateInputSchema,
  worktreeCommitInputSchema,
  worktreeDeliveryInspectInputSchema,
  worktreeSquashMergeInputSchema,
  worktreeUndoMergeInputSchema,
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
  sessionCheckpointRestoreAndForkInputSchema,
  sessionCheckpointRestoreInputSchema,
  sessionCheckpointRestorePreviewInputSchema,
  sessionCheckpointsListInputSchema,
  sessionDiffFileReadInputSchema,
  sessionDiffReadInputSchema,
  workingTreeDiffFileReadInputSchema,
  workingTreeDiffReadInputSchema,
  workspaceChangeFileReadInputSchema,
  workspaceChangesReadInputSchema,
  workspaceChangesUndoInputSchema,
} from '@pact/contracts'

import type { RendererTrust } from '../../renderer-trust'
import type { UtilityProcessClient } from '../../utility-process/client'
import type { ExternalEditorLauncher } from './external-editor-launcher'
import type { ProjectCatalogController } from './project-catalog-controller'

export function registerWorkspaceIpcHandlers(
  trust: RendererTrust,
  utilityClient: UtilityProcessClient,
  projectCatalog: ProjectCatalogController,
  externalEditors?: ExternalEditorLauncher,
): () => void {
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
    const details = await utilityClient.readNativeInput(parsed.data)
    if (!details.ok) return details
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
    return input.success
      ? projectCatalog.rename(input.data)
      : Promise.resolve({
          ok: false as const,
          error: {
            code: 'VALIDATION' as const,
            message: 'Use a single-line Project name of 1–120 characters.',
          },
        })
  })

  ipcMain.handle(
    IPC_CHANNELS.projectCatalogArchive,
    (event, projectIdInput: unknown, operationId: unknown) => {
      trust.assertTrustedMainFrame(event)
      const input = projectArchiveInputSchema.safeParse({ projectId: projectIdInput, operationId })
      return input.success
        ? projectCatalog.archive(input.data.projectId, input.data.operationId)
        : Promise.resolve({
            ok: false as const,
            error: { code: 'VALIDATION' as const, message: 'Choose a valid Project to archive.' },
          })
    },
  )

  ipcMain.handle(IPC_CHANNELS.projectCatalogRestore, (event, projectIdInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = projectArchiveInputSchema.safeParse({ projectId: projectIdInput })
    return input.success
      ? projectCatalog.restore(input.data.projectId)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid Project to restore.' },
        })
  })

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
    (event, projectIdInput: unknown, requestedAgentsInput?: unknown) => {
      trust.assertTrustedMainFrame(event)
      const input = sessionCreationPrepareInputSchema.safeParse({
        projectId: projectIdInput,
        ...(requestedAgentsInput !== undefined ? { requestedAgents: requestedAgentsInput } : {}),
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
    (event, sessionIdInput: unknown, operationId: unknown, worktreeDisposition: unknown) => {
      trust.assertTrustedMainFrame(event)
      const input = sessionArchiveInputSchema.safeParse({
        sessionId: sessionIdInput,
        operationId,
        ...(worktreeDisposition !== undefined ? { worktreeDisposition } : {}),
      })
      return input.success
        ? utilityClient.archiveSession(input.data)
        : Promise.resolve({
            ok: false as const,
            error: { code: 'VALIDATION' as const, message: 'Choose a valid Session.' },
          })
    },
  )

  ipcMain.handle(IPC_CHANNELS.sessionRestore, (event, sessionIdInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = sessionArchiveInputSchema.safeParse({ sessionId: sessionIdInput })
    return input.success
      ? utilityClient.restoreSession(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Choose a valid Session.' },
        })
  })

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

  ipcMain.handle(IPC_CHANNELS.projectImageRead, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const input = projectImageReadInputSchema.safeParse(rawInput)
    return input.success
      ? utilityClient.readProjectImage(input.data)
      : Promise.resolve({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'This image link is invalid.' },
        })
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
    ipcMain.removeHandler(IPC_CHANNELS.projectFileRead)
    ipcMain.removeHandler(IPC_CHANNELS.projectImageRead)
    ipcMain.removeHandler(IPC_CHANNELS.workspaceChangesRead)
    ipcMain.removeHandler(IPC_CHANNELS.workspaceChangeFileRead)
    ipcMain.removeHandler(IPC_CHANNELS.workspaceChangesUndo)
    ipcMain.removeHandler(IPC_CHANNELS.sessionCheckpointsList)
    ipcMain.removeHandler(IPC_CHANNELS.sessionCheckpointRestorePreview)
    ipcMain.removeHandler(IPC_CHANNELS.sessionCheckpointRestore)
    ipcMain.removeHandler(IPC_CHANNELS.sessionCheckpointRestoreAndFork)
    ipcMain.removeHandler(IPC_CHANNELS.sessionDiffRead)
    ipcMain.removeHandler(IPC_CHANNELS.sessionDiffFileRead)
    ipcMain.removeHandler(IPC_CHANNELS.workingTreeDiffRead)
    ipcMain.removeHandler(IPC_CHANNELS.workingTreeDiffFileRead)
    ipcMain.removeHandler(IPC_CHANNELS.externalEditorsList)
    ipcMain.removeHandler(IPC_CHANNELS.externalEditorOpen)
    externalEditors?.dispose()
  }
}
