import type { AppError, LocaleSettings, RpcResult, UtilityRequest } from '@pact/contracts'
import type { PactDatabase } from '@pact/persistence'

type LocaleRequest = Extract<
  UtilityRequest,
  {
    type: 'locale.get.request' | 'locale.update.request'
  }
>
type LocaleRepository = PactDatabase['localeSettingsRepository']

const unavailable: AppError = {
  code: 'INTERNAL',
  message: 'Language settings are temporarily unavailable.',
}

/**
 * Bridges Utility locale RPC requests to SQLite.
 * Strictly zero-translation: returns only authoritative persisted settings.
 */
export function handleLocaleRequest(
  repository: LocaleRepository,
  request: LocaleRequest,
): RpcResult<LocaleSettings> {
  try {
    if (request.type === 'locale.get.request') {
      return { ok: true, value: repository.get() }
    }
    return { ok: true, value: repository.update(request.input) }
  } catch {
    return { ok: false, error: unavailable }
  }
}
