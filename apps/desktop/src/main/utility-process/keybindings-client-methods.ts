import type { KeybindingsSettings, KeybindingsSettingsUpdate, RpcResult } from '@pact/contracts'

import { CodeIntelligenceClientMethods } from './code-intelligence-client-methods'

export abstract class KeybindingsClientMethods extends CodeIntelligenceClientMethods {
  getKeybindingsSettings(): Promise<RpcResult<KeybindingsSettings>> {
    return this.transport.callResult(
      { type: 'keybindings.get.request' },
      'keybindings.get.response',
      5_000,
      'Unexpected keybindings settings response.',
    )
  }

  updateKeybindingsSettings(
    input: KeybindingsSettingsUpdate,
  ): Promise<RpcResult<KeybindingsSettings>> {
    return this.transport.callUncertain(
      { type: 'keybindings.update.request', input },
      'keybindings.update.response',
      5_000,
      'Unexpected keybindings settings update response.',
    )
  }
}
