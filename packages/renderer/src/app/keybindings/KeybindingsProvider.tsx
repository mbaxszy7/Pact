import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'

import {
  DEFAULT_KEYBINDINGS_SETTINGS,
  type KeybindingActionId,
  type KeybindingsOverrides,
  type KeybindingsSettings,
  type TerminalShortcutPolicy,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { isWebClientEnvironment } from '../client-environment'
import { resolveKeybindingPlatform, type KeybindingPlatform } from './catalog'
import {
  formatKeybindingForAria,
  formatKeybindingForDisplay,
  KeybindingsEngine,
  normalizeElectronAcceleratorToChord,
  resolvePrimaryBindingChord,
  setActiveTerminalKeybindingsEngine,
  type KeybindingHandler,
  type KeybindingRegistrationOptions,
} from './engine'

export interface KeybindingsContextValue {
  readonly engine: KeybindingsEngine
  readonly settings: KeybindingsSettings
  readonly platform: KeybindingPlatform
  readonly isWeb: boolean
  readonly loading: boolean
  readonly saving: boolean
  readonly loadError: string | undefined
  readonly saveError: string | undefined
  readonly localTelemetryChord: string | null
  readonly clearSaveError: () => void
  readonly retryLoad: () => void
  readonly updateTerminalPolicy: (policy: TerminalShortcutPolicy) => Promise<boolean>
  readonly updateOverrides: (
    nextOverrides: KeybindingsOverrides,
    baseRevision?: number,
  ) => Promise<boolean>
  readonly restoreDefaults: () => Promise<boolean>
}

const KeybindingsContext = createContext<KeybindingsContextValue | null>(null)

const fallbackEngines = new WeakMap<Window, KeybindingsEngine>()

function getFallbackEngine(platformHint?: string): KeybindingsEngine {
  const resolvedPlatform = resolveKeybindingPlatform(platformHint)
  if (typeof window === 'undefined') return new KeybindingsEngine(resolvedPlatform)
  let engine = fallbackEngines.get(window)
  if (!engine) {
    engine = new KeybindingsEngine(resolvedPlatform)
    fallbackEngines.set(window, engine)
  } else if (platformHint) {
    engine.setPlatform(resolvedPlatform)
  }
  return engine
}

export interface KeybindingsProviderProps {
  readonly platform?: string | undefined
  readonly localTelemetryShortcut?: string | null | undefined
  readonly children: ReactNode
}

export function KeybindingsProvider({
  platform: rawPlatform,
  localTelemetryShortcut,
  children,
}: KeybindingsProviderProps): React.JSX.Element {
  const { t } = useI18n()
  const platform = resolveKeybindingPlatform(rawPlatform)
  const isWeb = isWebClientEnvironment()
  const [settings, setSettings] = useState<KeybindingsSettings>(DEFAULT_KEYBINDINGS_SETTINGS)
  const [loading, setLoading] = useState<boolean>(
    () =>
      typeof window !== 'undefined' && typeof window.pact?.getKeybindingsSettings === 'function',
  )
  const [saving, setSaving] = useState(false)
  const [loadError, setLoadError] = useState<string | undefined>()
  const [saveError, setSaveError] = useState<string | undefined>()
  const settingsRef = useRef<KeybindingsSettings>(DEFAULT_KEYBINDINGS_SETTINGS)
  const savingCountRef = useRef(0)
  const saveChainRef = useRef<Promise<unknown>>(Promise.resolve())
  const tRef = useRef(t)
  useLayoutEffect(() => {
    tRef.current = t
  }, [t])

  const [engine] = useState(() => new KeybindingsEngine(platform, DEFAULT_KEYBINDINGS_SETTINGS))
  engine.configure(settings, platform)

  const applySettings = useCallback((incoming: KeybindingsSettings): void => {
    if (incoming.revision >= settingsRef.current.revision) {
      settingsRef.current = incoming
      setSettings(incoming)
      setLoadError(undefined)
    }
  }, [])

  useLayoutEffect(() => {
    if (typeof window === 'undefined') return undefined
    const detach = engine.attach(window)
    setActiveTerminalKeybindingsEngine(engine)
    return () => {
      detach()
      setActiveTerminalKeybindingsEngine(null)
    }
  }, [engine])

  const loadSettings = useCallback(async (): Promise<void> => {
    if (
      typeof window === 'undefined' ||
      typeof window.pact?.getKeybindingsSettings !== 'function'
    ) {
      setLoading(false)
      setLoadError(undefined)
      return
    }
    setLoading(true)
    try {
      const result = await window.pact.getKeybindingsSettings()
      if (result.ok) {
        applySettings(result.value)
      } else {
        setLoadError(tRef.current('shortcuts.load_error'))
      }
    } catch {
      setLoadError(tRef.current('shortcuts.load_error'))
    } finally {
      setLoading(false)
    }
  }, [applySettings])

  useEffect(() => {
    let cancelled = false
    if (
      typeof window !== 'undefined' &&
      typeof window.pact?.getKeybindingsSettings === 'function'
    ) {
      void window.pact
        .getKeybindingsSettings()
        .then((result) => {
          if (cancelled) return undefined
          if (result.ok) {
            applySettings(result.value)
          } else {
            setLoadError(tRef.current('shortcuts.load_error'))
          }
          setLoading(false)
          return undefined
        })
        .catch(() => {
          if (!cancelled) {
            setLoadError(tRef.current('shortcuts.load_error'))
            setLoading(false)
          }
        })
    }
    if (
      typeof window === 'undefined' ||
      typeof window.pact?.onKeybindingsSettingsChanged !== 'function'
    ) {
      return () => {
        cancelled = true
      }
    }
    const unsubscribe = window.pact.onKeybindingsSettingsChanged((incoming) => {
      applySettings(incoming)
    })
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [applySettings])

  const commitUpdate = useCallback(
    (next: {
      terminalShortcutPolicy?: TerminalShortcutPolicy | undefined
      overrides?: KeybindingsOverrides | undefined
      baseRevision?: number | undefined
    }): Promise<boolean> => {
      savingCountRef.current += 1
      setSaving(true)
      setSaveError(undefined)

      const run = saveChainRef.current.then(async (): Promise<boolean> => {
        const current = settingsRef.current
        if (next.baseRevision !== undefined && current.revision !== next.baseRevision) {
          await loadSettings()
          setSaveError(tRef.current('shortcuts.save_conflict_reloaded'))
          return false
        }
        if (
          typeof window === 'undefined' ||
          typeof window.pact?.updateKeybindingsSettings !== 'function'
        ) {
          const localNext: KeybindingsSettings = {
            revision: current.revision + 1,
            terminalShortcutPolicy: next.terminalShortcutPolicy ?? current.terminalShortcutPolicy,
            overrides: next.overrides ?? current.overrides,
          }
          applySettings(localNext)
          return true
        }

        try {
          const result = await window.pact.updateKeybindingsSettings({
            expectedRevision: current.revision,
            ...(next.terminalShortcutPolicy !== undefined
              ? { terminalShortcutPolicy: next.terminalShortcutPolicy }
              : {}),
            ...(next.overrides !== undefined ? { overrides: next.overrides } : {}),
          })
          if (result.ok) {
            applySettings(result.value)
            return true
          }
          if (result.error.code === 'CONFLICT' || result.error.code === 'UNCERTAIN') {
            await loadSettings()
            setSaveError(
              result.error.code === 'CONFLICT'
                ? tRef.current('shortcuts.save_conflict_reloaded')
                : tRef.current('shortcuts.save_error'),
            )
            return false
          }
          if (result.error.code === 'PERMISSION_DENIED') {
            setSaveError(tRef.current('shortcuts.save_newer_version'))
            return false
          }
          setSaveError(tRef.current('shortcuts.save_error'))
          return false
        } catch {
          setSaveError(tRef.current('shortcuts.save_error'))
          return false
        }
      })

      saveChainRef.current = run.catch(() => false)
      return run.finally(() => {
        savingCountRef.current = Math.max(0, savingCountRef.current - 1)
        if (savingCountRef.current === 0) {
          setSaving(false)
        }
      })
    },
    [applySettings, loadSettings],
  )

  const updateTerminalPolicy = useCallback(
    (policy: TerminalShortcutPolicy) => commitUpdate({ terminalShortcutPolicy: policy }),
    [commitUpdate],
  )

  const updateOverrides = useCallback(
    (nextOverrides: KeybindingsOverrides, baseRevision?: number) =>
      commitUpdate({ overrides: nextOverrides, baseRevision }),
    [commitUpdate],
  )

  const restoreDefaults = useCallback(
    () =>
      commitUpdate({
        terminalShortcutPolicy: DEFAULT_KEYBINDINGS_SETTINGS.terminalShortcutPolicy,
        overrides: {},
      }),
    [commitUpdate],
  )

  const clearSaveError = useCallback(() => setSaveError(undefined), [])
  const retryLoad = useCallback(() => {
    void loadSettings()
  }, [loadSettings])

  const localTelemetryChord = useMemo(
    () => normalizeElectronAcceleratorToChord(localTelemetryShortcut),
    [localTelemetryShortcut],
  )

  const value = useMemo<KeybindingsContextValue>(
    () => ({
      engine,
      settings,
      platform,
      isWeb,
      loading,
      saving,
      loadError,
      saveError,
      localTelemetryChord,
      clearSaveError,
      retryLoad,
      updateTerminalPolicy,
      updateOverrides,
      restoreDefaults,
    }),
    [
      clearSaveError,
      engine,
      isWeb,
      loadError,
      loading,
      localTelemetryChord,
      platform,
      restoreDefaults,
      retryLoad,
      saveError,
      saving,
      settings,
      updateOverrides,
      updateTerminalPolicy,
    ],
  )

  return <KeybindingsContext.Provider value={value}>{children}</KeybindingsContext.Provider>
}

export function useKeybindingsSettings(): KeybindingsContextValue {
  const ctx = useContext(KeybindingsContext)
  if (ctx) return ctx
  const platform = resolveKeybindingPlatform()
  const engine = getFallbackEngine()
  return {
    engine,
    settings: DEFAULT_KEYBINDINGS_SETTINGS,
    platform,
    isWeb: isWebClientEnvironment(),
    loading: false,
    saving: false,
    loadError: undefined,
    saveError: undefined,
    localTelemetryChord: null,
    clearSaveError: () => undefined,
    retryLoad: () => undefined,
    updateTerminalPolicy: async () => true,
    updateOverrides: async () => true,
    restoreDefaults: async () => true,
  }
}

export function useKeybinding(
  actionId: KeybindingActionId,
  handler: KeybindingHandler,
  options?: KeybindingRegistrationOptions & { readonly platformHint?: string | undefined },
): void {
  const ctx = useContext(KeybindingsContext)
  const onInvoke = useEffectEvent(handler)
  const hasWhen = Boolean(options?.when)
  const onWhen = useEffectEvent((event: KeyboardEvent) =>
    options?.when ? options.when(event) : true,
  )
  const enabled = options?.enabled ?? true
  const priority = options?.priority ?? 0
  const scopeRef = options?.scopeRef
  const modalPolicy = options?.modalPolicy ?? 'none'
  const platformHint = options?.platformHint

  useEffect(() => {
    if (!enabled) return undefined
    const engine = ctx?.engine ?? getFallbackEngine(platformHint)
    if (!ctx && typeof window !== 'undefined' && engine.totalRegisteredHandlers() === 0) {
      engine.attach(window)
    }
    const unregister = engine.register(actionId, (eventCtx) => onInvoke(eventCtx), {
      enabled,
      priority,
      scopeRef,
      when: hasWhen ? (event) => onWhen(event) : undefined,
      modalPolicy,
    })
    return () => {
      unregister()
      if (!ctx && engine.totalRegisteredHandlers() === 0) {
        engine.detach()
      }
    }
  }, [actionId, ctx, enabled, hasWhen, modalPolicy, platformHint, priority, scopeRef])
}

export function useShortcutLabel(
  actionId: KeybindingActionId,
  platformHint?: string,
): string | null {
  const ctx = useContext(KeybindingsContext)
  const settings = ctx?.settings ?? DEFAULT_KEYBINDINGS_SETTINGS
  const platform = platformHint
    ? resolveKeybindingPlatform(platformHint)
    : (ctx?.platform ?? resolveKeybindingPlatform())
  const chord = resolvePrimaryBindingChord(actionId, settings, platform)
  return formatKeybindingForDisplay(chord, platform)
}

export function useShortcutAria(
  actionId: KeybindingActionId,
  platformHint?: string,
): string | undefined {
  const ctx = useContext(KeybindingsContext)
  const settings = ctx?.settings ?? DEFAULT_KEYBINDINGS_SETTINGS
  const platform = platformHint
    ? resolveKeybindingPlatform(platformHint)
    : (ctx?.platform ?? resolveKeybindingPlatform())
  const chord = resolvePrimaryBindingChord(actionId, settings, platform)
  return formatKeybindingForAria(chord, platform) ?? undefined
}

export function appendShortcutToTooltip(baseLabel: string, shortcut: string | null): string {
  return shortcut ? `${baseLabel} (${shortcut})` : baseLabel
}
