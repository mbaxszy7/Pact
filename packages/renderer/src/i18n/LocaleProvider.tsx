import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'

import type {
  LocalePreference,
  LocaleSnapshot,
  SupportedLocalePreference,
  SupportedUiLocale,
  TitlePlaceholderKind,
} from '@pact/contracts'

import {
  createI18n,
  isLocaleCatalogLoaded,
  preloadLocaleCatalog,
  type RendererI18nRuntime as I18nRuntime,
} from '@pact/i18n/renderer'

export interface LocaleContextValue extends I18nRuntime {
  readonly preference: LocalePreference
  readonly systemLocale: SupportedUiLocale
  readonly saving: boolean
  readonly saveError: string | undefined
  readonly setPreference: (preference: SupportedLocalePreference) => Promise<void>
}

function createInitialSnapshot(): LocaleSnapshot {
  const injected = typeof window !== 'undefined' ? window.pact?.initialLocale : undefined
  const locale: SupportedUiLocale = injected === 'zh-Hans' ? 'zh-Hans' : 'en'
  return {
    requested: { preference: 'system', revision: 0 },
    effective: { locale, systemLocale: locale, direction: 'ltr', revision: 0 },
  }
}

const DEFAULT_I18N = createI18n('en')

const LocaleContext = createContext<LocaleContextValue>({
  ...DEFAULT_I18N,
  preference: 'system',
  systemLocale: 'en',
  saving: false,
  saveError: undefined,
  setPreference: async () => undefined,
})

function hasLocaleBridge(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.pact?.getLocaleSettings === 'function' &&
    typeof window.pact?.updateLocaleSettings === 'function' &&
    typeof window.pact?.onLocaleChanged === 'function'
  )
}

export function LocaleProvider({ children }: { children: ReactNode }): React.JSX.Element {
  const [snapshot, setSnapshot] = useState<LocaleSnapshot>(createInitialSnapshot)
  const [catalogRevision, setCatalogRevision] = useState(0)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | undefined>()
  const preferenceSeqRef = useRef(0)
  const activeSavesRef = useRef(0)

  useEffect(() => {
    if (isLocaleCatalogLoaded(snapshot.effective.locale)) return undefined
    let active = true
    void preloadLocaleCatalog(snapshot.effective.locale)
      .then(() => {
        if (active) setCatalogRevision((rev) => rev + 1)
        return undefined
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [snapshot.effective.locale])

  useEffect(() => {
    if (!hasLocaleBridge()) return undefined
    let active = true
    const commitSnapshot = (next: LocaleSnapshot): void => {
      if (!active) return
      setSnapshot((current) =>
        next.requested.revision < current.requested.revision ? current : next,
      )
    }
    const apply = async (next: LocaleSnapshot): Promise<void> => {
      if (!active) return
      if (!isLocaleCatalogLoaded(next.effective.locale)) {
        try {
          await preloadLocaleCatalog(next.effective.locale)
          if (active) setCatalogRevision((rev) => rev + 1)
        } catch {
          // Fall back to default catalog on load failure.
        }
      }
      commitSnapshot(next)
    }
    const handleEvent = (next: LocaleSnapshot): void => {
      void apply(next)
    }
    const unsubscribe = window.pact.onLocaleChanged(handleEvent)
    void (async () => {
      try {
        const result = await window.pact.getLocaleSettings()
        if (result.ok) await apply(result.value)
      } catch {
        // Keep initial snapshot if bridge read fails.
      }
    })()
    return () => {
      active = false
      unsubscribe()
    }
  }, [])

  useLayoutEffect(() => {
    if (typeof document === 'undefined') return
    document.documentElement.lang = snapshot.effective.locale
    document.documentElement.dir = snapshot.effective.direction
  }, [snapshot.effective.locale, snapshot.effective.direction])

  const runtime = useMemo(
    () => (catalogRevision >= 0 ? createI18n(snapshot.effective.locale) : createI18n('en')),
    [snapshot.effective.locale, catalogRevision],
  )

  const setPreference = useCallback(
    async (preference: SupportedLocalePreference): Promise<void> => {
      const seq = ++preferenceSeqRef.current
      if (!hasLocaleBridge()) {
        const nextLocale: SupportedUiLocale =
          preference === 'system' ? snapshot.effective.systemLocale : preference
        if (!isLocaleCatalogLoaded(nextLocale)) {
          await preloadLocaleCatalog(nextLocale).catch(() => undefined)
          setCatalogRevision((rev) => rev + 1)
        }
        if (seq !== preferenceSeqRef.current) return
        setSnapshot((current) => ({
          requested: { preference, revision: current.requested.revision + 1 },
          effective: {
            ...current.effective,
            locale: preference === 'system' ? current.effective.systemLocale : preference,
            revision: current.requested.revision + 1,
          },
        }))
        return
      }
      activeSavesRef.current += 1
      setSaving(true)
      setSaveError(undefined)
      try {
        const result = await window.pact.updateLocaleSettings({ preference })
        if (result.ok) {
          if (!isLocaleCatalogLoaded(result.value.effective.locale)) {
            await preloadLocaleCatalog(result.value.effective.locale).catch(() => undefined)
            setCatalogRevision((rev) => rev + 1)
          }
          setSnapshot((current) =>
            result.value.requested.revision < current.requested.revision ? current : result.value,
          )
        } else if (seq === preferenceSeqRef.current) {
          setSaveError(result.error.message)
        }
      } catch {
        if (seq === preferenceSeqRef.current) {
          setSaveError(runtime.t('appearance.language.save_failed'))
        }
      } finally {
        activeSavesRef.current = Math.max(0, activeSavesRef.current - 1)
        if (activeSavesRef.current === 0) setSaving(false)
      }
    },
    [runtime, snapshot.effective.systemLocale],
  )

  const value = useMemo<LocaleContextValue>(
    () => ({
      ...runtime,
      preference: snapshot.requested.preference,
      systemLocale: snapshot.effective.systemLocale,
      saving,
      saveError,
      setPreference,
    }),
    [
      runtime,
      snapshot.requested.preference,
      snapshot.effective.systemLocale,
      saving,
      saveError,
      setPreference,
    ],
  )

  return <LocaleContext.Provider value={value}>{children}</LocaleContext.Provider>
}

export function useI18n(): LocaleContextValue {
  return useContext(LocaleContext)
}

export function resolveDisplayTitle(
  title: string,
  placeholderKind: TitlePlaceholderKind | undefined,
  t: I18nRuntime['t'],
): string {
  if (placeholderKind === 'session') return t('placeholder.session')
  if (placeholderKind === 'side_chat') return t('placeholder.side_chat')
  return title
}
