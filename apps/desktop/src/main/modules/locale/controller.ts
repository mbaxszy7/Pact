import type {
  LocaleSettings,
  LocaleSnapshot,
  LocaleUpdateInput,
  RpcResult,
  SupportedUiLocale,
  UtilityResponse,
} from '@pact/contracts'

import { resolveLocale } from '@pact/i18n/native'

import type { UtilityProcessClient, UtilityRequestPayload } from '../../utility-process/client'

type LocaleRequestPayload = Extract<
  UtilityRequestPayload,
  { type: 'locale.get.request' | 'locale.update.request' }
>

export const MAX_LOCALE_LISTENERS = 16

export interface LocaleControllerEnvironment {
  readonly isPackaged: boolean
  readonly getPreferredSystemLanguages: () => readonly string[]
  readonly env?: Readonly<Record<string, string | undefined>>
}

export interface LocaleController {
  getSnapshot(): LocaleSnapshot
  getEffectiveLocale(): SupportedUiLocale
  refresh(): Promise<RpcResult<LocaleSnapshot>>
  update(input: LocaleUpdateInput): Promise<RpcResult<LocaleSnapshot>>
  subscribe(listener: (snapshot: LocaleSnapshot) => void): () => void
  dispose(): void
}

function snapshotsEqual(left: LocaleSnapshot, right: LocaleSnapshot): boolean {
  return (
    left.requested.preference === right.requested.preference &&
    left.requested.revision === right.requested.revision &&
    left.effective.locale === right.effective.locale &&
    left.effective.systemLocale === right.effective.systemLocale &&
    left.effective.direction === right.effective.direction
  )
}

function unavailableSnapshot(): RpcResult<LocaleSnapshot> {
  return {
    ok: false,
    error: {
      code: 'RUNTIME_UNAVAILABLE',
      message: 'Language settings are temporarily unavailable.',
    },
  }
}

export function createLocaleController(
  utilityClient: Pick<UtilityProcessClient, 'request'>,
  environment: LocaleControllerEnvironment,
): LocaleController {
  const listeners = new Set<(snapshot: LocaleSnapshot) => void>()

  const readPreferredSystemLanguages = (): readonly string[] => {
    if (!environment.isPackaged) {
      const testLocale = environment.env?.['PACT_TEST_SYSTEM_LOCALE']?.trim()
      if (testLocale) return [testLocale]
    }
    try {
      return environment.getPreferredSystemLanguages() ?? []
    } catch {
      return []
    }
  }

  const buildSnapshot = (requested: LocaleSettings): LocaleSnapshot => {
    const resolved = resolveLocale(requested.preference, readPreferredSystemLanguages())
    return {
      requested,
      effective: {
        locale: resolved.locale,
        systemLocale: resolved.systemLocale,
        direction: resolved.direction,
        revision: requested.revision,
      },
    }
  }

  let disposed = false
  let latestSnapshot: LocaleSnapshot = buildSnapshot({ preference: 'system', revision: 0 })

  const applySettings = (settings: LocaleSettings): LocaleSnapshot => {
    const next = buildSnapshot(settings)
    if (snapshotsEqual(latestSnapshot, next)) return latestSnapshot
    latestSnapshot = next
    for (const listener of Array.from(listeners)) {
      try {
        listener(next)
      } catch {
        // Listener failure must not block fan-out to other Main modules or Renderers.
      }
    }
    return next
  }

  const request = async (payload: LocaleRequestPayload): Promise<RpcResult<LocaleSettings>> => {
    const outcome = await utilityClient.request(payload, 'locale.response')
    if (outcome.kind !== 'response') return { ok: false, error: outcome.error }
    const response: UtilityResponse = outcome.response
    if (response.type !== 'locale.response') {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Language settings are temporarily unavailable.' },
      }
    }
    return response.result
  }

  return {
    getSnapshot: () => latestSnapshot,
    getEffectiveLocale: () => latestSnapshot.effective.locale,

    async refresh(): Promise<RpcResult<LocaleSnapshot>> {
      if (disposed) return unavailableSnapshot()
      const result = await request({ type: 'locale.get.request' })
      if (disposed) return unavailableSnapshot()
      if (!result.ok) return result
      return { ok: true, value: applySettings(result.value) }
    },

    async update(input): Promise<RpcResult<LocaleSnapshot>> {
      if (disposed) return unavailableSnapshot()
      const result = await request({ type: 'locale.update.request', input })
      if (disposed) return unavailableSnapshot()
      if (!result.ok) return result
      return { ok: true, value: applySettings(result.value) }
    },

    subscribe(listener): () => void {
      if (disposed) return () => undefined
      if (!listeners.has(listener) && listeners.size >= MAX_LOCALE_LISTENERS) {
        throw new Error(`LocaleController listener limit (${MAX_LOCALE_LISTENERS}) exceeded.`)
      }
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    dispose(): void {
      disposed = true
      listeners.clear()
    },
  }
}
