import { dialog, shell, type BrowserWindow, type Dialog, type OpenDialogOptions } from 'electron'
import { sep } from 'node:path'

import type {
  ProjectCatalogState,
  ProjectNameChange,
  ProjectContextInput,
  RpcResult,
  SupportedUiLocale,
} from '@pact/contracts'

import { createNativeTranslator } from '@pact/i18n/native'

import type { UtilityProcessClient } from '../../utility-process/client'

import { NATIVE_DIRECTORY_LAUNCH_TIMEOUT_MS, NativeLaunchSlot } from './external-editor-launcher'

export interface ProjectCatalogController {
  load(): Promise<RpcResult<ProjectCatalogState>>
  chooseAndAdd(owner?: BrowserWindow): Promise<RpcResult<ProjectCatalogState>>
  archive(projectId: string, operationId?: string): Promise<RpcResult<ProjectCatalogState>>
  restore(projectId: string): Promise<RpcResult<ProjectCatalogState>>
  rename(input: ProjectNameChange): Promise<RpcResult<ProjectNameChange>>
  openDirectory(
    input: ProjectContextInput,
    confirmTrust: () => void,
  ): Promise<RpcResult<{ opened: true }>>
  dispose(): void
}

const OPEN_DIRECTORY_FAIL_RESULT: RpcResult<{ opened: true }> = {
  ok: false,
  error: {
    code: 'INTERNAL',
    message: 'Couldn’t open the project folder. Try copying its path instead.',
  },
}

function failOpenDirectoryResult(): RpcResult<{ opened: true }> {
  return OPEN_DIRECTORY_FAIL_RESULT
}

class ElectronProjectCatalogController implements ProjectCatalogController {
  private disposed = false
  constructor(
    private readonly utilityClient: Pick<
      UtilityProcessClient,
      | 'getProjectCatalog'
      | 'addProjectDirectory'
      | 'archiveProject'
      | 'restoreProject'
      | 'renameProject'
      | 'readProjectContext'
    >,
    private readonly nativeDialog: Dialog,
    private readonly getLocale: () => SupportedUiLocale = () => 'en',
    private readonly launchSlot: NativeLaunchSlot = new NativeLaunchSlot(),
  ) {}

  load(): Promise<RpcResult<ProjectCatalogState>> {
    return this.utilityClient.getProjectCatalog()
  }

  async chooseAndAdd(owner?: BrowserWindow): Promise<RpcResult<ProjectCatalogState>> {
    const { t } = createNativeTranslator(this.getLocale())
    const options: OpenDialogOptions = {
      title: t('native.dialog.add_project.title'),
      buttonLabel: t('native.dialog.add_project.button'),
      properties: ['openDirectory'],
    }
    const selection = owner
      ? await this.nativeDialog.showOpenDialog(owner, options)
      : await this.nativeDialog.showOpenDialog(options)
    const directoryPath = selection.filePaths.at(0)
    return directoryPath && !selection.canceled
      ? this.utilityClient.addProjectDirectory({ directoryPath })
      : this.load()
  }

  archive(projectId: string, operationId?: string): Promise<RpcResult<ProjectCatalogState>> {
    return this.utilityClient.archiveProject({ projectId, ...(operationId ? { operationId } : {}) })
  }

  restore(projectId: string): Promise<RpcResult<ProjectCatalogState>> {
    return this.utilityClient.restoreProject({ projectId })
  }

  rename(input: ProjectNameChange): Promise<RpcResult<ProjectNameChange>> {
    return this.utilityClient.renameProject(input)
  }

  async openDirectory(
    input: ProjectContextInput,
    confirmTrust: () => void,
  ): Promise<RpcResult<{ opened: true }>> {
    if (this.disposed || !this.launchSlot.tryAcquire())
      return {
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'A folder is already opening. Try again shortly.',
        },
      }
    let handedOffToNative = false
    try {
      const context = await this.utilityClient.readProjectContext(input)
      if (!context.ok) return context
      if (this.disposed || this.launchSlot.isDisposed) throw new Error('Project catalog closed.')
      confirmTrust()
      handedOffToNative = true
      return await this.launchSlot.runBounded(
        NATIVE_DIRECTORY_LAUNCH_TIMEOUT_MS,
        () =>
          shell
            .openPath(`${context.value.directoryPath}${sep}`)
            .then(
              (error): RpcResult<{ opened: true }> =>
                error ? failOpenDirectoryResult() : { ok: true, value: { opened: true } },
              failOpenDirectoryResult,
            ),
        failOpenDirectoryResult,
      )
    } catch {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Couldn’t open the project folder.' },
      }
    } finally {
      if (!handedOffToNative) this.launchSlot.releaseBeforeLaunch()
    }
  }

  dispose(): void {
    this.disposed = true
    this.launchSlot.dispose()
  }
}

export function createProjectCatalogController(
  utilityClient: Pick<
    UtilityProcessClient,
    | 'getProjectCatalog'
    | 'addProjectDirectory'
    | 'archiveProject'
    | 'restoreProject'
    | 'renameProject'
    | 'readProjectContext'
  >,
  nativeDialog: Dialog = dialog,
  getLocale: () => SupportedUiLocale = () => 'en',
  launchSlot: NativeLaunchSlot = new NativeLaunchSlot(),
): ProjectCatalogController {
  return new ElectronProjectCatalogController(utilityClient, nativeDialog, getLocale, launchSlot)
}
