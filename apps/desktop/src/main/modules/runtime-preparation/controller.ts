import { dialog, type BrowserWindow, type Dialog, type OpenDialogOptions } from 'electron'

import {
  agentDisplayName,
  type RpcResult,
  type RuntimeAgentId,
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
}

class ElectronRuntimePreparationController implements RuntimePreparationController {
  constructor(
    private readonly utilityClient: UtilityProcessClient,
    private readonly nativeDialog: Dialog,
    private readonly platform: NodeJS.Platform,
    private readonly getLocale: () => SupportedUiLocale = () => 'en',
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
    return executablePath && !selection.canceled
      ? this.utilityClient.updateRuntimeExecutablePath({ agentId, executablePath })
      : this.load()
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
): RuntimePreparationController {
  return new ElectronRuntimePreparationController(utilityClient, nativeDialog, platform, getLocale)
}
