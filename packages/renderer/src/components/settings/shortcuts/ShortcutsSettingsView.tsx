import { Info, RotateCcw, Search, TriangleAlert, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'

import {
  DEFAULT_TERMINAL_SHORTCUT_POLICY,
  expandDigitRangeKeybindingChord,
  isDigitRangeKeybindingChord,
  type KeybindingActionId,
  type KeybindingsOverrides,
  type TerminalShortcutPolicy,
} from '@pact/contracts'

import {
  getKeybindingDefinition,
  KEYBINDING_CATEGORIES,
  KEYBINDING_DEFINITIONS,
  type KeybindingDefinition,
} from '../../../app/keybindings/catalog'
import {
  areKeybindingChordsEqual,
  findConflictingKeybindings,
  formatKeybindingForDisplay,
  isActionModified,
  keyboardEventToRecordedChord,
  resolvePrimaryBindingChord,
} from '../../../app/keybindings/engine'
import { useKeybindingsSettings } from '../../../app/keybindings/KeybindingsProvider'
import { useI18n } from '../../../i18n/LocaleProvider'
import { ScrollArea } from '../../ui/ScrollArea'

interface PendingConflictState {
  readonly actionId: KeybindingActionId
  readonly chord: string
  readonly conflictingActionIds: readonly KeybindingActionId[]
  readonly baseRevision: number
}

interface InlineRejectionState {
  readonly actionId: KeybindingActionId
  readonly message: string
}

function omitOverrideKey(
  overrides: KeybindingsOverrides,
  actionId: KeybindingActionId,
): KeybindingsOverrides {
  return Object.fromEntries(
    Object.entries(overrides).filter(([key, val]) => key !== actionId && val !== undefined),
  )
}

function buildUpdatedOverrides(
  overrides: KeybindingsOverrides,
  actionId: KeybindingActionId,
  nextChord: string | null,
  defaultChord: string | null,
  platform: 'mac' | 'windows' | 'linux',
): KeybindingsOverrides {
  const matchesDefault =
    nextChord === null
      ? defaultChord === null
      : defaultChord !== null && areKeybindingChordsEqual(nextChord, defaultChord, platform)

  if (matchesDefault) {
    return omitOverrideKey(overrides, actionId)
  }
  return {
    ...omitOverrideKey(overrides, actionId),
    [actionId]: nextChord,
  }
}

export function ShortcutsSettingsView(): React.JSX.Element {
  const { t } = useI18n()
  const {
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
  } = useKeybindingsSettings()

  const [query, setQuery] = useState('')
  const [modifiedOnly, setModifiedOnly] = useState(false)
  const [recordingActionId, setRecordingActionId] = useState<KeybindingActionId | null>(null)
  const [pendingConflict, setPendingConflict] = useState<PendingConflictState | null>(null)
  const [rejection, setRejection] = useState<InlineRejectionState | null>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)

  const visibleDefinitions = useMemo(
    () => KEYBINDING_DEFINITIONS.filter((def) => !(isWeb && def.desktopOnly)),
    [isWeb],
  )

  const modifiedCount = useMemo(
    () =>
      visibleDefinitions.reduce(
        (acc, def) => (isActionModified(def.id, settings, platform) ? acc + 1 : acc),
        0,
      ),
    [platform, settings, visibleDefinitions],
  )

  const hasAnyCustomization =
    modifiedCount > 0 || settings.terminalShortcutPolicy !== DEFAULT_TERMINAL_SHORTCUT_POLICY

  const activePendingConflict =
    pendingConflict && pendingConflict.baseRevision === settings.revision ? pendingConflict : null

  const normalizedQuery = query.trim().toLowerCase()

  const groupedSections = useMemo(() => {
    return KEYBINDING_CATEGORIES.map((category) => {
      const categoryLabel = t(category.labelKey)
      const items = visibleDefinitions.filter((def) => {
        if (def.category !== category.id) return false
        const modified = isActionModified(def.id, settings, platform)
        if (modifiedOnly && !modified) return false
        if (!normalizedQuery) return true
        const actionLabel = t(def.labelKey).toLowerCase()
        const effectiveChord = resolvePrimaryBindingChord(def.id, settings, platform)
        const formatted = (formatKeybindingForDisplay(effectiveChord, platform) ?? '').toLowerCase()
        const rawChord = (effectiveChord ?? '').toLowerCase()
        return (
          actionLabel.includes(normalizedQuery) ||
          categoryLabel.toLowerCase().includes(normalizedQuery) ||
          formatted.includes(normalizedQuery) ||
          rawChord.includes(normalizedQuery)
        )
      })
      return { category, categoryLabel, items }
    }).filter((section) => section.items.length > 0)
  }, [modifiedOnly, normalizedQuery, platform, settings, t, visibleDefinitions])

  const activeRecordingActionId =
    recordingActionId &&
    groupedSections.some((section) => section.items.some((item) => item.id === recordingActionId))
      ? recordingActionId
      : null

  // Hold engine recording lock and listen in capture phase while a visible row is recording.
  useEffect(() => {
    if (!activeRecordingActionId) return undefined
    const releaseEngine = engine.beginRecording()

    const isInsideRecordingRow = (target: EventTarget | null): boolean => {
      if (!(target instanceof Element)) return false
      const row = target.closest('[data-shortcut-row]')
      return row?.getAttribute('data-shortcut-row') === activeRecordingActionId
    }

    const handleOutsideInteraction = (event: Event): void => {
      if (!isInsideRecordingRow(event.target)) {
        setRecordingActionId(null)
        setRejection(null)
      }
    }

    const handleCaptureKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229) return
      if (
        document.activeElement &&
        document.activeElement !== document.body &&
        document.activeElement !== document.documentElement &&
        !isInsideRecordingRow(document.activeElement)
      ) {
        setRecordingActionId(null)
        setRejection(null)
        return
      }

      const unmodified = !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
      if (unmodified && event.key === 'Tab') {
        setRecordingActionId(null)
        setRejection(null)
        return
      }

      event.preventDefault()
      event.stopPropagation()
      if (event.repeat || saving) return

      if (unmodified && event.key === 'Escape') {
        setRecordingActionId(null)
        setRejection(null)
        return
      }

      if (unmodified && (event.key === 'Backspace' || event.key === 'Delete')) {
        const def = getKeybindingDefinition(activeRecordingActionId)
        const nextOverrides = buildUpdatedOverrides(
          settings.overrides,
          activeRecordingActionId,
          null,
          def.defaultBindings[platform],
          platform,
        )
        setRecordingActionId(null)
        setRejection(null)
        setPendingConflict(null)
        void updateOverrides(nextOverrides, settings.revision)
        return
      }

      const parsed = keyboardEventToRecordedChord(event, platform, activeRecordingActionId)
      if (!parsed.ok) {
        if (parsed.reason === 'modifier_only') return
        const attemptedDisplay =
          formatKeybindingForDisplay(parsed.attempted, platform) ?? parsed.attempted ?? ''
        const message =
          parsed.reason === 'reserved_system'
            ? t('shortcuts.reject.reserved_system', { shortcut: attemptedDisplay })
            : parsed.reason === 'range_requires_modifier'
              ? t('shortcuts.reject.range_requires_modifier')
              : t('shortcuts.reject.invalid')
        setRejection({ actionId: activeRecordingActionId, message })
        return
      }

      // Guard against active native Local Diagnostic Snapshot menu accelerator across all expanded digits.
      if (localTelemetryChord) {
        const candidateProbes = isDigitRangeKeybindingChord(parsed.chord)
          ? (expandDigitRangeKeybindingChord(parsed.chord) ?? [])
          : [parsed.chord]
        if (
          candidateProbes.some((probe) =>
            areKeybindingChordsEqual(probe, localTelemetryChord, platform),
          )
        ) {
          setRejection({
            actionId: activeRecordingActionId,
            message: t('shortcuts.reject.reserved_telemetry', {
              shortcut:
                formatKeybindingForDisplay(localTelemetryChord, platform) ?? localTelemetryChord,
            }),
          })
          return
        }
      }

      const conflicts = findConflictingKeybindings(
        activeRecordingActionId,
        parsed.chord,
        settings,
        platform,
        isWeb,
      )
      if (conflicts.length > 0) {
        setRecordingActionId(null)
        setRejection(null)
        setPendingConflict({
          actionId: activeRecordingActionId,
          chord: parsed.chord,
          conflictingActionIds: conflicts.map((item) => item.conflictingActionId),
          baseRevision: settings.revision,
        })
        return
      }

      const def = getKeybindingDefinition(activeRecordingActionId)
      const nextOverrides = buildUpdatedOverrides(
        settings.overrides,
        activeRecordingActionId,
        parsed.chord,
        def.defaultBindings[platform],
        platform,
      )
      setRecordingActionId(null)
      setRejection(null)
      setPendingConflict(null)
      void updateOverrides(nextOverrides, settings.revision)
    }

    const handleWindowBlur = (): void => {
      setRecordingActionId(null)
      setRejection(null)
    }

    window.addEventListener('keydown', handleCaptureKeyDown, true)
    window.addEventListener('pointerdown', handleOutsideInteraction, true)
    window.addEventListener('focusin', handleOutsideInteraction, true)
    window.addEventListener('blur', handleWindowBlur)
    return () => {
      releaseEngine()
      window.removeEventListener('keydown', handleCaptureKeyDown, true)
      window.removeEventListener('pointerdown', handleOutsideInteraction, true)
      window.removeEventListener('focusin', handleOutsideInteraction, true)
      window.removeEventListener('blur', handleWindowBlur)
    }
  }, [
    activeRecordingActionId,
    engine,
    isWeb,
    localTelemetryChord,
    platform,
    saving,
    settings,
    t,
    updateOverrides,
  ])

  const webExamples = useMemo(() => {
    const chords = ['Mod+W', 'Mod+N', 'Mod+T', 'Mod+L', 'Mod+1..9']
    return chords
      .map((chord) => formatKeybindingForDisplay(chord, platform))
      .filter(Boolean)
      .join(', ')
  }, [platform])

  const handlePolicyChange = (policy: TerminalShortcutPolicy): void => {
    if (policy === settings.terminalShortcutPolicy) return
    clearSaveError()
    void updateTerminalPolicy(policy)
  }

  const handleResetAction = (def: KeybindingDefinition): void => {
    clearSaveError()
    setRecordingActionId(null)
    setRejection(null)
    if (
      activePendingConflict?.actionId === def.id ||
      activePendingConflict?.conflictingActionIds.includes(def.id)
    ) {
      setPendingConflict(null)
    }
    const defaultChord = def.defaultBindings[platform]
    if (defaultChord !== null) {
      const conflicts = findConflictingKeybindings(def.id, defaultChord, settings, platform, isWeb)
      if (conflicts.length > 0) {
        setPendingConflict({
          actionId: def.id,
          chord: defaultChord,
          conflictingActionIds: conflicts.map((item) => item.conflictingActionId),
          baseRevision: settings.revision,
        })
        return
      }
    }
    const nextOverrides = omitOverrideKey(settings.overrides, def.id)
    void updateOverrides(nextOverrides, settings.revision)
  }

  const handleConfirmConflictReplace = (): void => {
    if (!activePendingConflict) return
    clearSaveError()
    const baseRevision = activePendingConflict.baseRevision
    const winnerDef = getKeybindingDefinition(activePendingConflict.actionId)
    let nextOverrides = buildUpdatedOverrides(
      settings.overrides,
      activePendingConflict.actionId,
      activePendingConflict.chord,
      winnerDef.defaultBindings[platform],
      platform,
    )
    for (const loserId of activePendingConflict.conflictingActionIds) {
      nextOverrides = {
        ...omitOverrideKey(nextOverrides, loserId),
        [loserId]: null,
      }
    }
    setPendingConflict(null)
    void updateOverrides(nextOverrides, baseRevision)
  }

  if (loading) {
    return (
      <ScrollArea inset="sheet" className="h-full" data-pact-surface>
        <div className="mx-auto flex max-w-[44rem] flex-col gap-6 px-6 py-8">
          <p className="text-body text-secondary">{t('shortcuts.loading')}</p>
        </div>
      </ScrollArea>
    )
  }

  if (loadError) {
    return (
      <ScrollArea inset="sheet" className="h-full" data-pact-surface>
        <div className="mx-auto flex max-w-[44rem] flex-col gap-4 px-6 py-8">
          <div
            role="alert"
            className="flex items-center justify-between gap-3 rounded-panel border border-border bg-surface-raised px-4 py-3 text-caption text-secondary"
          >
            <span className="flex items-center gap-2">
              <TriangleAlert
                aria-hidden="true"
                className="size-4 shrink-0 text-status-warning-foreground"
                strokeWidth={1.8}
              />
              <span>{loadError}</span>
            </span>
            <button
              type="button"
              onClick={retryLoad}
              className="cursor-pointer rounded-control border border-border bg-surface px-3 py-1.5 text-caption font-medium text-primary hover:bg-row-hover"
            >
              {t('common.retry')}
            </button>
          </div>
        </div>
      </ScrollArea>
    )
  }

  return (
    <ScrollArea inset="sheet" className="h-full" data-pact-surface>
      <div
        data-testid="shortcuts-settings-view"
        className="mx-auto flex max-w-[44rem] flex-col gap-5 px-6 py-8"
      >
        {/* Header */}
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h1 className="text-title font-semibold tracking-tight text-primary">
              {t('shortcuts.title')}
            </h1>
            <p className="mt-1 text-caption text-secondary">{t('shortcuts.subtitle')}</p>
          </div>
          {hasAnyCustomization ? (
            <button
              type="button"
              data-testid="shortcuts-restore-defaults"
              disabled={saving}
              onClick={() => {
                setRecordingActionId(null)
                setPendingConflict(null)
                setRejection(null)
                void restoreDefaults()
              }}
              className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-control border border-border bg-surface-raised px-3 text-caption font-medium text-secondary transition-colors hover:border-border-strong hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-50"
            >
              <RotateCcw aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
              <span>{t('shortcuts.restore_defaults')}</span>
            </button>
          ) : null}
        </header>

        {isWeb ? (
          <div
            data-testid="shortcuts-web-notice"
            className="flex items-start gap-2.5 rounded-panel border border-border bg-surface-muted/70 px-3.5 py-2.5 text-caption text-secondary"
          >
            <Info
              aria-hidden="true"
              className="mt-0.5 size-3.5 shrink-0 text-tertiary"
              strokeWidth={1.8}
            />
            <span>{t('shortcuts.web_notice', { examples: webExamples })}</span>
          </div>
        ) : null}

        {saveError ? (
          <div
            role="alert"
            className="flex items-center gap-2 rounded-panel border border-status-warning/35 bg-status-warning-muted px-3.5 py-2.5 text-caption text-status-warning-foreground"
          >
            <TriangleAlert aria-hidden="true" className="size-4 shrink-0" strokeWidth={1.8} />
            <span>{saveError}</span>
          </div>
        ) : null}

        {/* Terminal shortcut policy */}
        <section
          aria-label={t('shortcuts.terminal_policy.label')}
          className="flex flex-wrap items-center justify-between gap-3 rounded-panel border border-border bg-surface-raised px-4 py-3.5 shadow-sheet"
        >
          <div className="min-w-52 flex-1">
            <h2 className="text-[13px] font-medium text-primary">
              {t('shortcuts.terminal_policy.label')}
            </h2>
            <p className="mt-0.5 text-caption text-secondary">
              {t('shortcuts.terminal_policy.description')}
            </p>
          </div>
          <fieldset
            aria-label={t('shortcuts.terminal_policy.label')}
            className="m-0 inline-flex shrink-0 items-center rounded-control border border-border bg-surface-muted p-0.5"
          >
            {(
              [
                ['pact-first', t('shortcuts.terminal_policy.pact_first')],
                ['terminal-first', t('shortcuts.terminal_policy.terminal_first')],
              ] as const
            ).map(([policyValue, label]) => {
              const active = settings.terminalShortcutPolicy === policyValue
              return (
                <button
                  key={policyValue}
                  type="button"
                  aria-pressed={active}
                  data-testid={`terminal-policy-${policyValue}`}
                  disabled={saving}
                  onClick={() => handlePolicyChange(policyValue)}
                  className={`cursor-pointer rounded-[7px] px-3 py-1 text-caption font-medium transition-colors focus-visible:outline-2 focus-visible:outline-focus ${
                    active
                      ? 'bg-surface text-primary shadow-xs'
                      : 'text-secondary hover:text-primary'
                  }`}
                >
                  {label}
                </button>
              )
            })}
          </fieldset>
        </section>

        {/* Search & Modified filter bar */}
        <div className="flex items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-tertiary"
              strokeWidth={1.75}
            />
            <input
              ref={searchInputRef}
              type="text"
              value={query}
              onChange={(event) => {
                setRecordingActionId(null)
                setRejection(null)
                setQuery(event.target.value)
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && query) {
                  event.preventDefault()
                  event.stopPropagation()
                  setQuery('')
                }
              }}
              placeholder={t('shortcuts.search.placeholder')}
              aria-label={t('shortcuts.search.aria')}
              data-testid="shortcuts-search-input"
              className="h-8.5 w-full rounded-control border border-border bg-surface-raised pr-8 pl-8.5 text-[13px] text-primary placeholder:text-tertiary focus:border-focus focus:outline-none focus:ring-2 focus:ring-focus/15"
            />
            {query ? (
              <button
                type="button"
                aria-label={t('shortcuts.search.clear_aria')}
                onClick={() => {
                  setRecordingActionId(null)
                  setRejection(null)
                  setQuery('')
                  searchInputRef.current?.focus()
                }}
                className="absolute top-1/2 right-1.5 grid size-6 -translate-y-1/2 cursor-pointer place-items-center rounded-md text-tertiary hover:bg-row-hover hover:text-primary"
              >
                <X aria-hidden="true" className="size-3.5" strokeWidth={1.8} />
              </button>
            ) : null}
          </div>
          <button
            type="button"
            aria-pressed={modifiedOnly}
            data-testid="shortcuts-filter-modified"
            onClick={() => {
              setRecordingActionId(null)
              setRejection(null)
              setModifiedOnly((prev) => !prev)
            }}
            className={`inline-flex h-8.5 shrink-0 cursor-pointer items-center gap-1.5 rounded-control border px-3 text-caption font-medium transition-colors focus-visible:outline-2 focus-visible:outline-focus ${
              modifiedOnly
                ? 'border-focus/40 bg-accent-soft text-focus'
                : 'border-border bg-surface-raised text-secondary hover:border-border-strong hover:bg-row-hover hover:text-primary'
            }`}
          >
            <span
              aria-hidden="true"
              className={`size-1.5 rounded-full ${modifiedOnly || modifiedCount > 0 ? 'bg-focus' : 'bg-tertiary/50'}`}
            />
            <span>
              {modifiedCount > 0
                ? t('shortcuts.filter.modified_count', { count: modifiedCount })
                : t('shortcuts.filter.modified')}
            </span>
          </button>
        </div>

        {/* Grouped action list */}
        {groupedSections.length === 0 ? (
          <div className="rounded-panel border border-border bg-surface-raised px-4 py-8 text-center text-caption text-secondary">
            {normalizedQuery
              ? t('shortcuts.empty.no_matches', { query: query.trim() })
              : t('shortcuts.empty.no_modified')}
          </div>
        ) : (
          <div className="flex flex-col gap-5">
            {groupedSections.map(({ category, categoryLabel, items }) => (
              <section
                key={category.id}
                aria-label={categoryLabel}
                className="flex flex-col gap-1.5"
              >
                <h2 className="px-1 text-[11.5px] font-medium text-tertiary">{categoryLabel}</h2>
                <div className="divide-y divide-border overflow-hidden rounded-panel border border-border bg-surface-raised shadow-sheet">
                  {items.map((def) => {
                    const actionLabel = t(def.labelKey)
                    const effectiveChord = resolvePrimaryBindingChord(def.id, settings, platform)
                    const formattedChord = formatKeybindingForDisplay(effectiveChord, platform)
                    const defaultChord = def.defaultBindings[platform]
                    const formattedDefault = formatKeybindingForDisplay(defaultChord, platform)
                    const modified = isActionModified(def.id, settings, platform)
                    const isRecording = activeRecordingActionId === def.id
                    const rowConflict =
                      activePendingConflict?.actionId === def.id ? activePendingConflict : null
                    const rowRejection = rejection?.actionId === def.id ? rejection : null

                    return (
                      <div
                        key={def.id}
                        data-shortcut-row={def.id}
                        data-modified={modified ? 'true' : 'false'}
                        className="group flex flex-col"
                      >
                        <div className="flex min-h-10.5 items-center justify-between gap-3 px-3.5 py-1.5 transition-colors hover:bg-row-hover/45">
                          <div className="flex min-w-0 items-center gap-2">
                            <span
                              aria-label={modified ? t('shortcuts.row.modified_aria') : undefined}
                              aria-hidden={modified ? undefined : 'true'}
                              className={`size-1.5 shrink-0 rounded-full transition-opacity ${
                                modified ? 'bg-focus opacity-100' : 'opacity-0'
                              }`}
                            />
                            <span className="truncate text-[13px] text-primary">{actionLabel}</span>
                            {isWeb && def.webBrowserReserved && effectiveChord ? (
                              <span
                                title={t('shortcuts.row.web_reserved_hint')}
                                className="hidden shrink-0 rounded-pill border border-border bg-surface-muted px-1.5 py-0.5 text-[10.5px] text-tertiary sm:inline-flex"
                              >
                                Web
                              </span>
                            ) : null}
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            {modified ? (
                              <button
                                type="button"
                                data-testid={`shortcut-reset-${def.id}`}
                                disabled={saving}
                                title={t('shortcuts.row.reset_tooltip')}
                                aria-label={
                                  formattedDefault
                                    ? t('shortcuts.row.reset_aria', {
                                        action: actionLabel,
                                        shortcut: formattedDefault,
                                      })
                                    : t('shortcuts.row.reset_unassigned_aria', {
                                        action: actionLabel,
                                      })
                                }
                                onClick={() => handleResetAction(def)}
                                className="grid size-7 cursor-pointer place-items-center rounded-md text-tertiary opacity-80 transition-all hover:bg-surface-muted hover:text-primary focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-focus sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100"
                              >
                                <RotateCcw
                                  aria-hidden="true"
                                  className="size-3.5"
                                  strokeWidth={1.75}
                                />
                              </button>
                            ) : null}

                            <button
                              type="button"
                              data-testid={`shortcut-record-${def.id}`}
                              data-recording={isRecording ? 'true' : 'false'}
                              disabled={saving}
                              aria-label={
                                formattedChord
                                  ? t('shortcuts.row.record_aria', {
                                      action: actionLabel,
                                      shortcut: formattedChord,
                                    })
                                  : t('shortcuts.row.record_unassigned_aria', {
                                      action: actionLabel,
                                    })
                              }
                              onClick={() => {
                                clearSaveError()
                                setRejection(null)
                                setPendingConflict(null)
                                setRecordingActionId((prev) => (prev === def.id ? null : def.id))
                              }}
                              className={
                                isRecording
                                  ? 'inline-flex min-h-7 cursor-pointer items-center gap-2 rounded-lg border border-focus bg-accent-soft px-2.5 py-1 text-caption font-medium text-focus ring-2 ring-focus/20 focus:outline-none'
                                  : formattedChord
                                    ? 'inline-flex min-h-7 min-w-11 cursor-pointer items-center justify-center rounded-lg border border-border bg-surface-muted px-2.5 py-1 font-sans text-[12px] leading-none font-medium text-primary shadow-2xs transition-colors hover:border-border-strong hover:bg-surface focus-visible:outline-2 focus-visible:outline-focus'
                                    : 'inline-flex min-h-7 cursor-pointer items-center justify-center rounded-lg border border-dashed border-border px-2.5 py-1 text-caption text-tertiary transition-colors hover:border-border-strong hover:text-secondary focus-visible:outline-2 focus-visible:outline-focus'
                              }
                            >
                              {isRecording ? (
                                <>
                                  <span>
                                    {def.id === 'session.selectByIndex'
                                      ? t('shortcuts.row.recording_range_prompt')
                                      : t('shortcuts.row.recording_prompt')}
                                  </span>
                                  <span className="text-[11px] font-normal opacity-80">
                                    {t('shortcuts.row.recording_hint')}
                                  </span>
                                </>
                              ) : (
                                <span>{formattedChord ?? t('shortcuts.row.unassigned')}</span>
                              )}
                            </button>
                          </div>
                        </div>

                        {rowRejection ? (
                          <output
                            data-testid={`shortcut-rejection-${def.id}`}
                            className="block border-t border-border/70 bg-surface-muted/50 px-3.5 py-1.5 text-caption text-status-warning-foreground"
                          >
                            {rowRejection.message}
                          </output>
                        ) : null}

                        {rowConflict ? (
                          <div
                            role="alert"
                            data-testid={`shortcut-conflict-${def.id}`}
                            className="flex flex-wrap items-center justify-between gap-2 border-t border-status-warning/30 bg-status-warning-muted/65 px-3.5 py-2 text-caption text-primary"
                          >
                            <span className="min-w-0 flex-1">
                              {t('shortcuts.conflict.message', {
                                shortcut:
                                  formatKeybindingForDisplay(rowConflict.chord, platform) ??
                                  rowConflict.chord,
                                existing: rowConflict.conflictingActionIds
                                  .map((id) => t(getKeybindingDefinition(id).labelKey))
                                  .join(', '),
                              })}
                            </span>
                            <div className="flex shrink-0 items-center gap-1.5">
                              <button
                                type="button"
                                data-testid={`shortcut-conflict-cancel-${def.id}`}
                                onClick={() => setPendingConflict(null)}
                                className="cursor-pointer rounded-md border border-border bg-surface px-2.5 py-1 text-caption font-medium text-secondary hover:bg-row-hover hover:text-primary"
                              >
                                {t('shortcuts.conflict.cancel')}
                              </button>
                              <button
                                type="button"
                                data-testid={`shortcut-conflict-replace-${def.id}`}
                                disabled={saving}
                                onClick={handleConfirmConflictReplace}
                                className="cursor-pointer rounded-md bg-surface-inverse px-2.5 py-1 text-caption font-medium text-inverse hover:opacity-90 disabled:opacity-50"
                              >
                                {t('shortcuts.conflict.replace')}
                              </button>
                            </div>
                          </div>
                        ) : null}
                      </div>
                    )
                  })}
                </div>
              </section>
            ))}
          </div>
        )}
      </div>
    </ScrollArea>
  )
}
