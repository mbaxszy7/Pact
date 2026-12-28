import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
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

import { createI18n, type I18nRuntime } from '@pact/i18n'

export interface LocaleContextValue extends I18nRuntime {
  readonly preference: LocalePreference
  readonly systemLocale: SupportedUiLocale
  readonly saving: boolean
  readonly saveError: string | undefined
  readonly setPreference: (preference: SupportedLocalePreference) => Promise<void>
}

const DEFAULT_SNAPSHOT: LocaleSnapshot = {
  requested: { preference: 'system', revision: 0 },
  effective: { locale: 'en', systemLocale: 'en', direction: 'ltr', revision: 0 },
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
  const [snapshot, setSnapshot] = useState<LocaleSnapshot>(DEFAULT_SNAPSHOT)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | undefined>()

  useEffect(() => {
    if (!hasLocaleBridge()) return undefined
    let active = true
    const apply = (next: LocaleSnapshot): void => {
      if (!active) return
      setSnapshot((current) =>
        next.requested.revision < current.requested.revision ? current : next,
      )
    }
    const unsubscribe = window.pact.onLocaleChanged(apply)
    void window.pact
      .getLocaleSettings()
      .then((result) => {
        if (result.ok) apply(result.value)
        return undefined
      })
      .catch(() => undefined)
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

  const runtime = useMemo(() => createI18n(snapshot.effective.locale), [snapshot.effective.locale])

  const setPreference = useCallback(
    async (preference: SupportedLocalePreference): Promise<void> => {
      if (!hasLocaleBridge()) {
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
      setSaving(true)
      setSaveError(undefined)
      try {
        const result = await window.pact.updateLocaleSettings({ preference })
        if (result.ok) {
          setSnapshot(result.value)
        } else {
          setSaveError(result.error.message)
        }
      } catch {
        setSaveError(runtime.t('appearance.language.save_failed'))
      } finally {
        setSaving(false)
      }
    },
    [runtime],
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
