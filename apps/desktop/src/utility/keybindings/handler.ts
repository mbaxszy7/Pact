import type { KeybindingsSettings, RpcResult, UtilityRequest } from '@pact/contracts'
import type { KeybindingsSettingsRepository } from '@pact/persistence'

type KeybindingsRequest = Extract<
  UtilityRequest,
  { type: 'keybindings.get.request' | 'keybindings.update.request' }
>

export function handleKeybindingsRequest(
  repository: KeybindingsSettingsRepository,
  request: KeybindingsRequest,
): RpcResult<KeybindingsSettings> {
  try {
    if (request.type === 'keybindings.get.request') return { ok: true, value: repository.get() }

    const mutation = repository.update(request.input)
    if (mutation.status === 'updated') return { ok: true, value: mutation.settings }
    if (mutation.status === 'conflict') {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message:
            'Keyboard shortcut settings changed in another window. Reloaded latest settings.',
        },
      }
    }
    return {
      ok: false,
      error: {
        code: 'PERMISSION_DENIED',
        message:
          mutation.formatVersion === 0
            ? 'Stored keyboard shortcut settings exceed the size limit for this version of Pact.'
            : 'Keyboard shortcut settings were saved by a newer version of Pact.',
      },
    }
  } catch {
    return {
      ok: false,
      error: {
        code: 'INTERNAL',
        message: 'Keyboard shortcut settings are temporarily unavailable.',
      },
    }
  }
}
