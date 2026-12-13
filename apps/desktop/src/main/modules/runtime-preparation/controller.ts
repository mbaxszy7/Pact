import { dialog, type BrowserWindow, type Dialog, type OpenDialogOptions } from 'electron'

import {
  agentDisplayName,
  type RpcResult,
  type RuntimeAgentEnabledUpdate,
  type RuntimeAgentId,
  type RuntimeExecutablePathReset,
  type RuntimePreparation,
  type RuntimePreparationGetInput,
  type SupportedUiLocale,
} from '@pact/contracts'
import { createNativeTranslator } from '@pact/i18n/native'

import type { UtilityProcessClient } from '../../utility-process/client'

export interface RuntimePreparationController {
  load(input?: RuntimePreparationGetInput): Promise<RpcResult<RuntimePreparation>>
  chooseExecutable(
    agentId: RuntimeAgentId,
    owner?: BrowserWindow,
  ): Promise<RpcResult<RuntimePreparation>>
  setAgentEnabled(input: RuntimeAgentEnabledUpdate): Promise<RpcResult<RuntimePreparation>>
  resetExecutablePath(input: RuntimeExecutablePathReset): Promise<RpcResult<RuntimePreparation>>
}

class ElectronRuntimePreparationController implements RuntimePreparationController {
  constructor(
    private readonly utilityClient: UtilityProcessClient,
    private readonly nativeDialog: Dialog,
    private readonly platform: NodeJS.Platform,
    private readonly getLocale: () => SupportedUiLocale = () => 'en',
    private readonly localUtilityClient: UtilityProcessClient = utilityClient,
  ) {}

  load(input?: RuntimePreparationGetInput): Promise<RpcResult<RuntimePreparation>> {
    return this.utilityClient.getRuntimePreparation(input)
  }

  async chooseExecutable(
    agentId: RuntimeAgentId,
    owner?: BrowserWindow,
  ): Promise<RpcResult<RuntimePreparation>> {
    const options = this.executableDialogOptions(agentId)
    const selection = owner
      ? await this.nativeDialog.showOpenDialog(owner, options)
      : await this.nativeDialog.showOpenDialog(options)
    const executablePath = selection.filePaths.at(0)
    // Native executable selection and its cancel reload ALWAYS target the local Utility client
    // so switching another window to a remote host while the dialog is open can never write a
    // remote readiness snapshot into Renderer's local query cache.
    return executablePath && !selection.canceled
      ? this.localUtilityClient.updateRuntimeExecutablePath({ agentId, executablePath })
      : this.localUtilityClient.getRuntimePreparation({ cachedOnly: true })
  }

  setAgentEnabled(input: RuntimeAgentEnabledUpdate): Promise<RpcResult<RuntimePreparation>> {
    if (!this.localUtilityClient.setRuntimeAgentEnabled) {
      return Promise.resolve({
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Runtime CLI toggles are unavailable.' },
      })
    }
    return this.localUtilityClient.setRuntimeAgentEnabled(input)
  }

  resetExecutablePath(input: RuntimeExecutablePathReset): Promise<RpcResult<RuntimePreparation>> {
    if (!this.localUtilityClient.resetRuntimeExecutablePath) {
      return Promise.resolve({
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Runtime path reset is unavailable.' },
      })
    }
    return this.localUtilityClient.resetRuntimeExecutablePath(input)
  }

  private executableDialogOptions(agentId: RuntimeAgentId): OpenDialogOptions {
    const { t } = createNativeTranslator(this.getLocale())
    return {
      title: t('native.dialog.choose_cli_executable', { agent: agentDisplayName(agentId) }),
      properties: ['openFile'],
      ...(this.platform === 'win32'
        ? { filters: [{ name: t('native.dialog.choose_cli.filter'), extensions: ['exe', 'cmd'] }] }
        : {}),
    }
  }
}

export function createRuntimePreparationController(
  utilityClient: UtilityProcessClient,
  nativeDialog: Dialog = dialog,
  platform: NodeJS.Platform = process.platform,
  getLocale: () => SupportedUiLocale = () => 'en',
  localUtilityClient: UtilityProcessClient = utilityClient,
): RuntimePreparationController {
  return new ElectronRuntimePreparationController(
    utilityClient,
    nativeDialog,
    platform,
    getLocale,
    localUtilityClient,
  )
}
