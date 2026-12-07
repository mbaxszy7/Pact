import type {
  AppError,
  LocaleSettings,
  LocaleSnapshot,
  LocaleUpdateInput,
  RpcResult,
  SupportedUiLocale,
  UtilityResponse,
} from '@pact/contracts'

import { resolveLocale } from '@pact/i18n/native'

import type {
  UtilityProcessClient,
  UtilityRequestPayload,
  UtilityTransportResult,
} from '../../utility-process/client'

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
  /** Immediately returns Main's cached confirmed snapshot (safe before DB readiness). */
  getSnapshot(): LocaleSnapshot
  getEffectiveLocale(): SupportedUiLocale
  /** Single-flight, strictly read-only readback from Utility SQLite. */
  refresh(): Promise<RpcResult<LocaleSnapshot>>
  update(input: LocaleUpdateInput): Promise<RpcResult<LocaleSnapshot>>
  subscribe(listener: (snapshot: LocaleSnapshot) => void): () => void
  dispose(): void
}

function blockedMutation(): RpcResult<LocaleSnapshot> {
  return {
    ok: false,
    error: {
      code: 'UNCERTAIN',
      message: 'Couldn’t confirm the language change. Reading saved settings.',
      messageKey: 'locale.error.uncertain',
    },
  }
}

function transportFailure(
  result: Exclude<UtilityTransportResult, { kind: 'response' }>,
  isMutation: boolean,
): RpcResult<LocaleSettings> {
  if (result.kind === 'unknown-delivery' && isMutation) {
    return {
      ok: false,
      error: {
        code: 'UNCERTAIN',
        message: 'Couldn’t confirm the language change. Reading saved settings.',
        messageKey: 'locale.error.uncertain',
      },
    }
  }
  return { ok: false, error: result.error }
}

function snapshotsEqualContent(left: LocaleSnapshot, right: LocaleSnapshot): boolean {
  return (
    left.requested.preference === right.requested.preference &&
    left.requested.revision === right.requested.revision &&
    left.effective.locale === right.effective.locale &&
    left.effective.systemLocale === right.effective.systemLocale &&
    left.effective.direction === right.effective.direction &&
    left.effective.revision === right.effective.revision &&
    left.reconciliationRequired === right.reconciliationRequired
  )
}

export function createLocaleController(
  utilityClient: Pick<
    UtilityProcessClient,
    'request' | 'subscribeUtilityExit' | 'subscribeUtilityRecovered'
  >,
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

  const buildSnapshot = (
    requested: LocaleSettings,
    projectionVersion: number,
    reconciliationRequired: boolean,
  ): LocaleSnapshot => {
    const resolved = resolveLocale(requested.preference, readPreferredSystemLanguages())
    return {
      requested,
      effective: {
        locale: resolved.locale,
        systemLocale: resolved.systemLocale,
        direction: resolved.direction,
        revision: requested.revision,
      },
      projectionVersion,
      reconciliationRequired,
    }
  }

  let highestRevision = -1
  let projectionVersion = 0
  let reconciliationRequired = false
  let reconciliationGeneration = 0
  let inFlightRefresh: Promise<RpcResult<LocaleSnapshot>> | undefined
  let disposed = false

  let latestSnapshot: LocaleSnapshot = buildSnapshot(
    { preference: 'system', revision: 0 },
    projectionVersion,
    false,
  )

  const publish = (snapshot: LocaleSnapshot): void => {
    if (disposed) return
    const current = latestSnapshot
    if (
      snapshot.requested.revision < current.requested.revision ||
      (snapshot.requested.revision === current.requested.revision &&
        snapshot.projectionVersion <= current.projectionVersion)
    ) {
      return
    }
    latestSnapshot = snapshot
    for (const listener of Array.from(listeners)) {
      try {
        listener(snapshot)
      } catch {
        // Listener failure must not break fan-out to other Main modules or Renderers.
      }
    }
  }

  const markReconciliationRequired = (): void => {
    reconciliationGeneration += 1
    if (reconciliationRequired) return
    reconciliationRequired = true
    const next = buildSnapshot(latestSnapshot.requested, ++projectionVersion, true)
    publish(next)
  }

  const request = async (payload: LocaleRequestPayload): Promise<RpcResult<LocaleSettings>> => {
    const isMutation = payload.type !== 'locale.get.request'
    const outcome = await utilityClient.request(payload, 'locale.response')
    if (outcome.kind !== 'response') return transportFailure(outcome, isMutation)

    const response: UtilityResponse = outcome.response
    if (response.type !== 'locale.response') {
      const error: AppError = {
        code: 'INTERNAL',
        message: 'Language settings are temporarily unavailable.',
        messageKey: 'locale.error.unavailable',
      }
      return { ok: false, error }
    }
    return response.result
  }

  const projectAuthoritative = (
    settings: LocaleSettings,
    clearReconciliation: boolean,
  ): { snapshot: LocaleSnapshot; changed: boolean } => {
    if (settings.revision < highestRevision) {
      return { snapshot: latestSnapshot, changed: false }
    }
    highestRevision = settings.revision
    const nextReconciliation = clearReconciliation ? false : reconciliationRequired
    if (clearReconciliation) reconciliationRequired = false
    const candidate = buildSnapshot(settings, projectionVersion + 1, nextReconciliation)
    if (snapshotsEqualContent(latestSnapshot, candidate)) {
      return { snapshot: latestSnapshot, changed: false }
    }
    projectionVersion = candidate.projectionVersion
    return { snapshot: candidate, changed: true }
  }

  const refresh = (): Promise<RpcResult<LocaleSnapshot>> => {
    if (disposed) {
      return Promise.resolve({
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'Language settings are temporarily unavailable.',
          messageKey: 'locale.error.unavailable',
        },
      })
    }
    if (inFlightRefresh) return inFlightRefresh

    const reconciliationAttempt = reconciliationGeneration
    const task = (async (): Promise<RpcResult<LocaleSnapshot>> => {
      const result = await request({ type: 'locale.get.request' })
      if (disposed) {
        return {
          ok: false,
          error: {
            code: 'RUNTIME_UNAVAILABLE',
            message: 'Language settings are temporarily unavailable.',
            messageKey: 'locale.error.unavailable',
          },
        }
      }
      if (!result.ok) {
        markReconciliationRequired()
        return result
      }
      const canClear = reconciliationAttempt === reconciliationGeneration
      const projected = projectAuthoritative(result.value, canClear)
      if (projected.changed) {
        publish(projected.snapshot)
      }
      return { ok: true, value: projected.snapshot }
    })().finally(() => {
      if (inFlightRefresh === task) {
        inFlightRefresh = undefined
      }
    })

    inFlightRefresh = task
    return task
  }

  const unsubscribeExit = utilityClient.subscribeUtilityExit?.(() => {
    if (disposed) return
    markReconciliationRequired()
  })

  const unsubscribeRecovered = utilityClient.subscribeUtilityRecovered?.(() => {
    if (disposed) return
    void refresh()
  })

  return {
    getSnapshot(): LocaleSnapshot {
      return latestSnapshot
    },

    getEffectiveLocale(): SupportedUiLocale {
      return latestSnapshot.effective.locale
    },

    refresh,

    async update(input): Promise<RpcResult<LocaleSnapshot>> {
      if (disposed) {
        return {
          ok: false,
          error: {
            code: 'RUNTIME_UNAVAILABLE',
            message: 'Language settings are temporarily unavailable.',
            messageKey: 'locale.error.unavailable',
          },
        }
      }
      if (reconciliationRequired) return blockedMutation()

      const result = await request({ type: 'locale.update.request', input })
      if (disposed) {
        return {
          ok: false,
          error: {
            code: 'RUNTIME_UNAVAILABLE',
            message: 'Language settings are temporarily unavailable.',
            messageKey: 'locale.error.unavailable',
          },
        }
      }
      if (!result.ok) {
        if (result.error.code === 'UNCERTAIN') {
          markReconciliationRequired()
        }
        return result
      }
      const projected = projectAuthoritative(result.value, false)
      if (projected.changed) {
        publish(projected.snapshot)
      }
      return { ok: true, value: projected.snapshot }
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
      if (disposed) return
      disposed = true
      unsubscribeExit?.()
      unsubscribeRecovered?.()
      listeners.clear()
      inFlightRefresh = undefined
    },
  }
}
