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
  messageKey: 'locale.error.unavailable',
}

/**
 * Bridges Utility locale RPC requests to SQLite.
 * Strictly zero-translation: returns only authoritative persisted settings and structured keys.
 */
export function handleLocaleRequest(
  repository: LocaleRepository,
  request: LocaleRequest,
): RpcResult<LocaleSettings> {
  try {
    if (request.type === 'locale.get.request') {
      return { ok: true, value: repository.get() }
    }

    const outcome = repository.update(request.input)
    if (outcome.status === 'conflict') {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: `Language settings changed elsewhere (revision ${outcome.currentRevision}). Try again.`,
          messageKey: 'locale.error.conflict',
          messageParams: { revision: String(outcome.currentRevision) },
        },
      }
    }

    return { ok: true, value: outcome.settings }
  } catch {
    return { ok: false, error: unavailable }
  }
}
