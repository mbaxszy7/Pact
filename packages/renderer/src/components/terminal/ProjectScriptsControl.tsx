import {
  ArrowDown,
  ArrowUp,
  Bug,
  Check,
  ChevronDown,
  FileJson2,
  FlaskConical,
  Hammer,
  ListChecks,
  LoaderCircle,
  Pencil,
  Play,
  Plus,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'

import type {
  PackageJsonScriptPreview,
  ProjectScript,
  ProjectScriptIcon,
  ProjectScriptSaveInput,
} from '@pact/contracts'
import type { I18nRuntime } from '@pact/i18n'

import {
  MAX_PROJECT_SCRIPTS,
  MAX_PROJECT_SCRIPT_COMMAND_CHARS,
  MAX_PROJECT_SCRIPT_NAME_CHARS,
  PROJECT_SCRIPT_ICONS,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { hidePopoverSafely } from '../conversation/conversation-view-helpers'
import { ScrollArea } from '../ui/ScrollArea'

const ICON_LABEL_KEYS: Record<ProjectScriptIcon, Parameters<I18nRuntime['t']>[0]> = {
  play: 'scripts.icon.play',
  test: 'scripts.icon.test',
  lint: 'scripts.icon.lint',
  build: 'scripts.icon.build',
  configure: 'scripts.icon.configure',
  debug: 'scripts.icon.debug',
}

function ScriptIconGlyph({
  icon,
  className = 'size-3.5 shrink-0',
}: {
  icon: ProjectScriptIcon
  className?: string
}): React.JSX.Element {
  switch (icon) {
    case 'test':
      return <FlaskConical aria-hidden="true" className={className} strokeWidth={1.85} />
    case 'lint':
      return <ListChecks aria-hidden="true" className={className} strokeWidth={1.85} />
    case 'build':
      return <Hammer aria-hidden="true" className={className} strokeWidth={1.85} />
    case 'configure':
      return <SlidersHorizontal aria-hidden="true" className={className} strokeWidth={1.85} />
    case 'debug':
      return <Bug aria-hidden="true" className={className} strokeWidth={1.85} />
    case 'play':
    default:
      return <Play aria-hidden="true" className={className} strokeWidth={1.9} />
  }
}

export function selectPrimaryProjectScript(
  scripts: readonly ProjectScript[],
): ProjectScript | undefined {
  let preferred = scripts[0]
  let preferredTime = preferred?.lastUsedAt
    ? Date.parse(preferred.lastUsedAt)
    : Number.NEGATIVE_INFINITY
  for (const script of scripts.slice(1)) {
    const usedTime = script.lastUsedAt ? Date.parse(script.lastUsedAt) : Number.NEGATIVE_INFINITY
    if (
      Number.isFinite(usedTime) &&
      (!Number.isFinite(preferredTime) || usedTime > preferredTime)
    ) {
      preferred = script
      preferredTime = usedTime
    }
  }
  return preferred
}

function safeBacktickFence(text: string): string {
  let longest = 2
  let run = 0
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 0x60) {
      run += 1
      if (run > longest) longest = run
    } else {
      run = 0
    }
  }
  return '`'.repeat(longest + 1)
}

export function formatTerminalFailureDraft(
  input: {
    command?: string | undefined
    terminalTitle: string
    exitCode: number | null
    text: string
    truncated: boolean
  },
  t: I18nRuntime['t'],
): string {
  const headerBase = input.command
    ? input.exitCode !== null
      ? t('scripts.draft.command_exit', { command: input.command, code: input.exitCode })
      : `\`$ ${input.command}\``
    : input.exitCode !== null
      ? t('scripts.draft.terminal_exit', { title: input.terminalTitle, code: input.exitCode })
      : t('scripts.draft.terminal_only', { title: input.terminalTitle })
  const header = input.truncated ? `${headerBase} ${t('scripts.draft.truncated_note')}` : headerBase
  const body = input.text.trimEnd() || t('scripts.draft.empty_output')
  const fence = safeBacktickFence(body)
  return `${header}\n${fence}text\n${body}\n${fence}`
}

export interface ProjectScriptsController {
  projectId: string | undefined
  scripts: ProjectScript[]
  primaryScript: ProjectScript | undefined
  loading: boolean
  saving: boolean
  runningScriptId: string | undefined
  error: string | undefined
  setRunningScriptId: (scriptId: string | undefined) => void
  applyRunSuccess: (script: ProjectScript) => void
  saveScript: (
    input: Omit<ProjectScriptSaveInput, 'projectId'>,
  ) => Promise<{ ok: true; script: ProjectScript } | { ok: false; message: string }>
  importScripts: (
    items: readonly Omit<ProjectScriptSaveInput, 'projectId' | 'id'>[],
  ) => Promise<
    | { ok: true; imported: ProjectScript[] }
    | { ok: false; message: string; imported: ProjectScript[] }
  >
  deleteScript: (scriptId: string) => Promise<{ ok: true } | { ok: false; message: string }>
  reorderScripts: (orderedIds: string[]) => Promise<{ ok: true } | { ok: false; message: string }>
  previewPackageJson: () => Promise<
    | { ok: true; found: boolean; scripts: PackageJsonScriptPreview[] }
    | { ok: false; message: string }
  >
}

export function useProjectScripts(
  projectId: string | undefined,
  scopeKey = 'local',
): ProjectScriptsController {
  const { t } = useI18n()
  const [state, setState] = useState<{
    projectId: string | undefined
    scopeKey: string
    scripts: ProjectScript[]
    loadStatus: 'idle' | 'loaded' | 'error'
    error: string | undefined
  }>({
    projectId: undefined,
    scopeKey,
    scripts: [],
    loadStatus: 'idle',
    error: undefined,
  })
  const [saving, setSaving] = useState(false)
  const [runningScriptId, setRunningScriptId] = useState<string | undefined>()
  const savingRef = useRef(false)
  const loadSeqRef = useRef(0)
  const mutationSeqRef = useRef(0)
  const loadStatusRef = useRef<{
    projectId: string | undefined
    scopeKey: string
    status: 'idle' | 'loaded' | 'error'
  }>({
    projectId: undefined,
    scopeKey,
    status: 'idle',
  })
  const activeProjectIdRef = useRef(projectId)
  const activeScopeKeyRef = useRef(scopeKey)
  useLayoutEffect(() => {
    activeProjectIdRef.current = projectId
    activeScopeKeyRef.current = scopeKey
    loadStatusRef.current = {
      projectId: state.projectId,
      scopeKey: state.scopeKey,
      status: state.loadStatus,
    }
  }, [projectId, scopeKey, state.projectId, state.scopeKey, state.loadStatus])

  const loadScripts = useCallback(
    async (targetProjectId: string, targetScopeKey: string): Promise<void> => {
      if (typeof window.pact?.listProjectScripts !== 'function') return
      const reqSeq = ++loadSeqRef.current
      const startMutationSeq = mutationSeqRef.current
      try {
        const result = await window.pact.listProjectScripts({ projectId: targetProjectId })
        if (
          reqSeq !== loadSeqRef.current ||
          activeProjectIdRef.current !== targetProjectId ||
          activeScopeKeyRef.current !== targetScopeKey ||
          mutationSeqRef.current !== startMutationSeq
        ) {
          return
        }
        setState(
          result.ok
            ? {
                projectId: targetProjectId,
                scopeKey: targetScopeKey,
                scripts: result.value.scripts,
                loadStatus: 'loaded',
                error: undefined,
              }
            : {
                projectId: targetProjectId,
                scopeKey: targetScopeKey,
                scripts: [],
                loadStatus: 'error',
                error: result.error.message,
              },
        )
      } catch {
        if (
          reqSeq !== loadSeqRef.current ||
          activeProjectIdRef.current !== targetProjectId ||
          activeScopeKeyRef.current !== targetScopeKey ||
          mutationSeqRef.current !== startMutationSeq
        ) {
          return
        }
        setState({
          projectId: targetProjectId,
          scopeKey: targetScopeKey,
          scripts: [],
          loadStatus: 'error',
          error: t('scripts.error.load_failed'),
        })
      }
    },
    [t],
  )

  useEffect(() => {
    if (!projectId) return undefined
    const targetProjectId = projectId
    const targetScopeKey = scopeKey
    void Promise.resolve().then(() => {
      if (
        activeProjectIdRef.current === targetProjectId &&
        activeScopeKeyRef.current === targetScopeKey
      ) {
        return loadScripts(targetProjectId, targetScopeKey)
      }
      return undefined
    })
    return () => {
      loadSeqRef.current += 1
    }
  }, [projectId, scopeKey, loadScripts])

  const stateMatchesCurrent = Boolean(
    projectId && state.projectId === projectId && state.scopeKey === scopeKey,
  )
  const scripts = useMemo(
    () => (stateMatchesCurrent ? state.scripts : []),
    [stateMatchesCurrent, state.scripts],
  )
  const loading = Boolean(
    projectId && typeof window.pact?.listProjectScripts === 'function' && !stateMatchesCurrent,
  )
  const error = stateMatchesCurrent ? state.error : undefined
  const primaryScript = useMemo(() => selectPrimaryProjectScript(scripts), [scripts])

  const applyRunSuccess = useCallback(
    (script: ProjectScript): void => {
      if (activeProjectIdRef.current !== script.projectId) return
      const currentScope = activeScopeKeyRef.current
      const hasCompleteBaseline =
        loadStatusRef.current.projectId === script.projectId &&
        loadStatusRef.current.scopeKey === currentScope &&
        loadStatusRef.current.status === 'loaded'
      mutationSeqRef.current += 1
      if (hasCompleteBaseline) {
        setState((prev) => {
          if (
            prev.projectId !== script.projectId ||
            prev.scopeKey !== currentScope ||
            prev.loadStatus !== 'loaded'
          ) {
            return prev
          }
          const exists = prev.scripts.some((item) => item.id === script.id)
          const next = exists
            ? prev.scripts.map((item) => (item.id === script.id ? script : item))
            : [...prev.scripts, script].toSorted((a, b) => a.sortOrder - b.sortOrder)
          return { ...prev, scripts: next }
        })
      } else {
        void loadScripts(script.projectId, currentScope)
      }
    },
    [loadScripts],
  )

  const runMutation = useCallback(
    async <T,>(
      fallbackMessage: string,
      execute: (activeProjectId: string) => Promise<T>,
    ): Promise<T | { ok: false; message: string }> => {
      if (!projectId || savingRef.current) return { ok: false, message: fallbackMessage }
      savingRef.current = true
      setSaving(true)
      try {
        return await execute(projectId)
      } catch {
        return { ok: false, message: fallbackMessage }
      } finally {
        savingRef.current = false
        setSaving(false)
      }
    },
    [projectId],
  )

  const saveScript = useCallback(
    (input: Omit<ProjectScriptSaveInput, 'projectId'>) =>
      runMutation(t('scripts.error.save_failed'), async (pid) => {
        if (typeof window.pact?.saveProjectScript !== 'function') {
          return { ok: false as const, message: t('scripts.error.save_failed') }
        }
        const result = await window.pact.saveProjectScript({ ...input, projectId: pid })
        if (!result.ok) return { ok: false as const, message: result.error.message }
        const saved = result.value
        if (activeProjectIdRef.current === pid) {
          const currentScope = activeScopeKeyRef.current
          mutationSeqRef.current += 1
          const hasCompleteBaseline =
            loadStatusRef.current.projectId === pid &&
            loadStatusRef.current.scopeKey === currentScope &&
            loadStatusRef.current.status === 'loaded'
          if (hasCompleteBaseline) {
            setState((prev) => {
              const base =
                prev.projectId === pid && prev.scopeKey === currentScope ? prev.scripts : []
              const next = base.some((item) => item.id === saved.id)
                ? base.map((item) => (item.id === saved.id ? saved : item))
                : [...base, saved].toSorted((a, b) => a.sortOrder - b.sortOrder)
              return {
                projectId: pid,
                scopeKey: currentScope,
                scripts: next,
                loadStatus: 'loaded',
                error: undefined,
              }
            })
          } else {
            await loadScripts(pid, currentScope)
          }
        }
        return { ok: true as const, script: saved }
      }),
    [loadScripts, runMutation, t],
  )

  const importScripts = useCallback(
    async (
      items: readonly Omit<ProjectScriptSaveInput, 'projectId' | 'id'>[],
    ): Promise<
      | { ok: true; imported: ProjectScript[] }
      | { ok: false; message: string; imported: ProjectScript[] }
    > => {
      if (items.length === 0) return { ok: true, imported: [] }
      const result = await runMutation(t('scripts.error.save_failed'), async (pid) => {
        if (typeof window.pact?.saveProjectScript !== 'function') {
          return { ok: false as const, message: t('scripts.error.save_failed'), imported: [] }
        }
        const imported: ProjectScript[] = []
        let failureMessage: string | undefined
        for (const item of items) {
          if (activeProjectIdRef.current !== pid) break
          // oxlint-disable-next-line eslint/no-await-in-loop -- Persist selected scripts sequentially to preserve deterministic sortOrder and stop cleanly on limit/error.
          const saved = await window.pact.saveProjectScript({ ...item, projectId: pid })
          if (!saved.ok) {
            failureMessage = saved.error.message
            break
          }
          imported.push(saved.value)
        }
        if (imported.length > 0 && activeProjectIdRef.current === pid) {
          const currentScope = activeScopeKeyRef.current
          mutationSeqRef.current += 1
          const hasCompleteBaseline =
            loadStatusRef.current.projectId === pid &&
            loadStatusRef.current.scopeKey === currentScope &&
            loadStatusRef.current.status === 'loaded'
          if (hasCompleteBaseline) {
            setState((prev) => {
              const byId = new Map<string, ProjectScript>(
                (prev.projectId === pid && prev.scopeKey === currentScope ? prev.scripts : []).map(
                  (s) => [s.id, s],
                ),
              )
              for (const s of imported) byId.set(s.id, s)
              const next = Array.from(byId.values()).toSorted((a, b) => a.sortOrder - b.sortOrder)
              return {
                projectId: pid,
                scopeKey: currentScope,
                scripts: next,
                loadStatus: 'loaded',
                error: undefined,
              }
            })
          } else {
            await loadScripts(pid, currentScope)
          }
        }
        if (failureMessage) {
          return { ok: false as const, message: failureMessage, imported }
        }
        return { ok: true as const, imported }
      })
      if (!result.ok) {
        return {
          ok: false,
          message: result.message,
          imported: 'imported' in result ? result.imported : [],
        }
      }
      return result
    },
    [loadScripts, runMutation, t],
  )

  const deleteScript = useCallback(
    (scriptId: string) =>
      runMutation(t('scripts.error.delete_failed'), async (pid) => {
        if (typeof window.pact?.deleteProjectScript !== 'function') {
          return { ok: false as const, message: t('scripts.error.delete_failed') }
        }
        const result = await window.pact.deleteProjectScript({ projectId: pid, scriptId })
        if (!result.ok) return { ok: false as const, message: result.error.message }
        if (activeProjectIdRef.current === pid) {
          mutationSeqRef.current += 1
          setState({
            projectId: pid,
            scopeKey: activeScopeKeyRef.current,
            scripts: result.value.scripts,
            loadStatus: 'loaded',
            error: undefined,
          })
        }
        return { ok: true as const }
      }),
    [runMutation, t],
  )

  const reorderScripts = useCallback(
    (orderedIds: string[]) =>
      runMutation(t('scripts.error.reorder_failed'), async (pid) => {
        if (typeof window.pact?.reorderProjectScripts !== 'function') {
          return { ok: false as const, message: t('scripts.error.reorder_failed') }
        }
        const result = await window.pact.reorderProjectScripts({ projectId: pid, orderedIds })
        if (!result.ok) return { ok: false as const, message: result.error.message }
        if (activeProjectIdRef.current === pid) {
          mutationSeqRef.current += 1
          setState({
            projectId: pid,
            scopeKey: activeScopeKeyRef.current,
            scripts: result.value.scripts,
            loadStatus: 'loaded',
            error: undefined,
          })
        }
        return { ok: true as const }
      }),
    [runMutation, t],
  )

  const previewPackageJson = useCallback(async (): Promise<
    | { ok: true; found: boolean; scripts: PackageJsonScriptPreview[] }
    | { ok: false; message: string }
  > => {
    if (!projectId || typeof window.pact?.previewPackageJsonScripts !== 'function') {
      return { ok: false, message: t('scripts.pkg.not_found') }
    }
    try {
      const result = await window.pact.previewPackageJsonScripts({ projectId })
      if (!result.ok) return { ok: false, message: result.error.message }
      return { ok: true, found: result.value.found, scripts: result.value.scripts }
    } catch {
      return { ok: false, message: t('scripts.pkg.not_found') }
    }
  }, [projectId, t])

  return {
    projectId,
    scripts,
    primaryScript,
    loading,
    saving,
    runningScriptId,
    error,
    setRunningScriptId,
    applyRunSuccess,
    saveScript,
    importScripts,
    deleteScript,
    reorderScripts,
    previewPackageJson,
  }
}

export function ProjectScriptsMenuPopover({
  menuId,
  menuRef,
  scripts,
  primaryScriptId,
  runningScriptId,
  suspended = false,
  placement = 'above',
  onRunScript,
  onOpenManage,
  onOpenChange,
  restoreFocusTarget,
}: {
  menuId: string
  menuRef: React.RefObject<HTMLDivElement | null>
  scripts: readonly ProjectScript[]
  primaryScriptId?: string | undefined
  runningScriptId?: string | undefined
  suspended?: boolean | undefined
  placement?: 'above' | 'below' | undefined
  onRunScript: (script: ProjectScript) => void
  onOpenManage?: (() => void) | undefined
  onOpenChange?: ((open: boolean) => void) | undefined
  restoreFocusTarget?: (() => HTMLElement | null) | undefined
}): React.JSX.Element {
  const { t } = useI18n()
  const onOpenChangeRef = useRef(onOpenChange)
  useLayoutEffect(() => {
    onOpenChangeRef.current = onOpenChange
  }, [onOpenChange])

  useEffect(() => {
    if (suspended) hidePopoverSafely(menuRef.current)
  }, [suspended, menuRef])

  useEffect(() => {
    const element = menuRef.current
    if (!element) return undefined
    const handleToggle = (event: Event): void => {
      if (!('newState' in event)) return
      const isOpen = event.newState === 'open'
      onOpenChangeRef.current?.(isOpen)
      if (isOpen) {
        window.requestAnimationFrame(() => {
          const firstItem = element.querySelector<HTMLButtonElement>(
            '[role="menuitem"]:not(:disabled)',
          )
          firstItem?.focus({ preventScroll: true })
        })
      }
    }
    element.addEventListener('toggle', handleToggle)
    return () => {
      element.removeEventListener('toggle', handleToggle)
      onOpenChangeRef.current?.(false)
    }
  }, [menuRef])

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    const element = menuRef.current
    if (!element) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      hidePopoverSafely(element)
      restoreFocusTarget?.()?.focus({ preventScroll: true })
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const items = Array.from(
      element.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'),
    )
    if (items.length === 0) return
    event.preventDefault()
    const currentIndex = items.findIndex((item) => item === document.activeElement)
    let nextIndex = 0
    if (event.key === 'ArrowDown') {
      nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % items.length
    } else if (event.key === 'ArrowUp') {
      nextIndex = currentIndex <= 0 ? items.length - 1 : currentIndex - 1
    } else if (event.key === 'End') {
      nextIndex = items.length - 1
    }
    items[nextIndex]?.focus({ preventScroll: true })
  }

  const anchorStyle: React.CSSProperties =
    placement === 'below'
      ? {
          position: 'fixed',
          inset: 'auto',
          top: 'anchor(bottom)',
          right: 'anchor(right)',
          margin: '6px 0 0',
          maxHeight: 'min(24rem, calc(100dvh - 6rem))',
          positionAnchor: `--${menuId}`,
          positionTryFallbacks: 'flip-block, flip-inline',
        }
      : {
          positionAnchor: `--${menuId}`,
          maxHeight: 'min(24rem, calc(100dvh - 6rem))',
        }

  return (
    <div
      id={menuId}
      ref={menuRef}
      popover="auto"
      data-pact-quick-scripts-popover
      role="menu"
      tabIndex={-1}
      aria-label={t('scripts.menu_aria')}
      onKeyDown={handleKeyDown}
      className={
        placement === 'below'
          ? 'pact-composer-popover !w-60 !overflow-hidden'
          : 'pact-project-popover pact-composer-popover !w-64 !overflow-hidden'
      }
      style={anchorStyle}
    >
      <div className="flex max-h-[min(22.5rem,calc(100dvh-7.5rem))] flex-col p-2">
        <ScrollArea
          axis="y"
          inset="compact"
          className="min-h-0 flex-1 pr-0.5"
          viewportClassName="flex flex-col gap-0.5"
        >
          {scripts.map((script) => {
            const isPrimary = script.id === primaryScriptId
            const isRunning = runningScriptId === script.id
            return (
              <button
                key={script.id}
                type="button"
                role="menuitem"
                disabled={Boolean(runningScriptId)}
                className="pact-composer-menu-item shrink-0"
                onClick={() => {
                  hidePopoverSafely(menuRef.current)
                  onRunScript(script)
                }}
              >
                {isRunning ? (
                  <LoaderCircle
                    aria-hidden="true"
                    className="size-3.5 shrink-0 animate-spin text-focus"
                    strokeWidth={2}
                  />
                ) : (
                  <ScriptIconGlyph
                    icon={script.icon}
                    className="size-3.5 shrink-0 text-secondary"
                  />
                )}
                <span className="min-w-0 flex-1 text-left">
                  <span className="block truncate font-medium text-primary">{script.name}</span>
                  <span className="block truncate font-mono text-[11px] text-tertiary">
                    {script.command}
                  </span>
                </span>
                {isPrimary ? (
                  <Check
                    aria-hidden="true"
                    className="size-3.5 shrink-0 text-focus"
                    strokeWidth={2}
                  />
                ) : null}
              </button>
            )
          })}
        </ScrollArea>
        {onOpenManage ? (
          <div className="shrink-0">
            <div className="my-1 h-px bg-border" />
            <button
              type="button"
              role="menuitem"
              data-project-scripts-manage-item
              className="pact-composer-menu-item"
              onClick={() => {
                hidePopoverSafely(menuRef.current)
                onOpenManage()
              }}
            >
              <Settings2
                aria-hidden="true"
                className="size-3.5 shrink-0 text-secondary"
                strokeWidth={1.8}
              />
              <span className="font-medium text-primary">{t('scripts.manage')}</span>
            </button>
          </div>
        ) : null}
      </div>
    </div>
  )
}

export function ProjectScriptsSplitButton({
  projectId,
  scripts,
  primaryScript,
  runningScriptId,
  disabled = false,
  suspended = false,
  onRunScript,
  onOpenManage,
}: {
  projectId: string
  scripts: readonly ProjectScript[]
  primaryScript: ProjectScript | undefined
  runningScriptId?: string | undefined
  disabled?: boolean | undefined
  suspended?: boolean | undefined
  onRunScript: (script: ProjectScript) => void
  onOpenManage?: (() => void) | undefined
}): React.JSX.Element | null {
  const { t } = useI18n()

  if (!primaryScript || scripts.length === 0) {
    if (!onOpenManage) return null
    return (
      <button
        type="button"
        data-project-scripts-empty
        disabled={disabled}
        onClick={onOpenManage}
        className="pact-pressable inline-flex h-[26px] shrink-0 cursor-pointer items-center gap-1 rounded-control border border-border bg-surface-raised px-2 text-caption font-medium text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-45"
      >
        <Plus aria-hidden="true" className="size-3 shrink-0" strokeWidth={2} />
        <span>{t('scripts.empty_action')}</span>
      </button>
    )
  }

  return (
    <PopulatedProjectScriptsSplitButton
      projectId={projectId}
      scripts={scripts}
      primaryScript={primaryScript}
      runningScriptId={runningScriptId}
      disabled={disabled}
      suspended={suspended}
      onRunScript={onRunScript}
      onOpenManage={onOpenManage}
    />
  )
}

function PopulatedProjectScriptsSplitButton({
  projectId,
  scripts,
  primaryScript,
  runningScriptId,
  disabled,
  suspended,
  onRunScript,
  onOpenManage,
}: {
  projectId: string
  scripts: readonly ProjectScript[]
  primaryScript: ProjectScript
  runningScriptId?: string | undefined
  disabled: boolean
  suspended: boolean
  onRunScript: (script: ProjectScript) => void
  onOpenManage?: (() => void) | undefined
}): React.JSX.Element {
  const { t } = useI18n()
  const menuRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const rawId = useId()
  const menuId = `terminal-scripts-menu-${projectId}-${rawId.replace(/[^a-zA-Z0-9_-]/gu, '')}`
  const isRunningPrimary = runningScriptId === primaryScript.id

  return (
    <div
      data-project-scripts-split
      className="inline-flex h-[26px] shrink-0 items-center overflow-hidden rounded-control border border-border-strong bg-surface-raised text-caption text-primary"
    >
      <button
        type="button"
        data-project-scripts-run-primary
        disabled={disabled || Boolean(runningScriptId)}
        title={primaryScript.command}
        onClick={() => onRunScript(primaryScript)}
        className="inline-flex h-full cursor-pointer items-center gap-1.5 px-2 font-medium transition-colors hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus disabled:cursor-wait disabled:opacity-60"
      >
        {isRunningPrimary ? (
          <LoaderCircle
            aria-hidden="true"
            className="size-3.5 shrink-0 animate-spin text-focus"
            strokeWidth={2}
          />
        ) : (
          <ScriptIconGlyph icon={primaryScript.icon} className="size-3 shrink-0 text-secondary" />
        )}
        <span className="max-w-28 truncate">{primaryScript.name}</span>
      </button>
      <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-border" />
      <button
        ref={triggerRef}
        type="button"
        data-project-scripts-menu-trigger
        popoverTarget={menuId}
        style={{ anchorName: `--${menuId}` }}
        aria-label={t('scripts.menu_aria')}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        disabled={disabled}
        className="inline-flex h-full cursor-pointer items-center justify-center px-1.5 text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-45"
      >
        <ChevronDown aria-hidden="true" className="size-3" strokeWidth={2} />
      </button>
      <ProjectScriptsMenuPopover
        menuId={menuId}
        menuRef={menuRef}
        scripts={scripts}
        primaryScriptId={primaryScript.id}
        runningScriptId={runningScriptId}
        suspended={suspended}
        placement="above"
        onRunScript={onRunScript}
        onOpenManage={onOpenManage}
        onOpenChange={setMenuOpen}
        restoreFocusTarget={() => triggerRef.current}
      />
    </div>
  )
}

export function ProjectScriptsModal({
  open,
  suspended = false,
  controller,
  onClose,
}: {
  open: boolean
  suspended?: boolean | undefined
  controller: ProjectScriptsController
  onClose: () => void
}): React.JSX.Element | null {
  if (!open) return null
  return (
    <ProjectScriptsModalBody
      key={controller.projectId ?? 'none'}
      suspended={suspended}
      controller={controller}
      onClose={onClose}
    />
  )
}

function ProjectScriptsModalBody({
  suspended,
  controller,
  onClose,
}: {
  suspended: boolean
  controller: ProjectScriptsController
  onClose: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const nameInputRef = useRef<HTMLInputElement>(null)
  const programmaticCloseRef = useRef(false)
  const nameId = useId()
  const commandId = useId()

  const [editingId, setEditingId] = useState<string | undefined>()
  const [name, setName] = useState('')
  const [command, setCommand] = useState('')
  const [icon, setIcon] = useState<ProjectScriptIcon>('play')
  const [formError, setFormError] = useState<string | undefined>()
  const [pkgOpen, setPkgOpen] = useState(false)
  const [pkgLoading, setPkgLoading] = useState(false)
  const [pkgError, setPkgError] = useState<string | undefined>()
  const [pkgScripts, setPkgScripts] = useState<PackageJsonScriptPreview[]>([])
  const [pkgLoaded, setPkgLoaded] = useState(false)
  const [selectedPkgNames, setSelectedPkgNames] = useState<ReadonlySet<string>>(() => new Set())
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  useEffect(() => {
    const element = dialogRef.current
    if (!element) return undefined
    const closeProgrammatically = (): void => {
      if (!element.open) return
      programmaticCloseRef.current = true
      element.close()
    }
    if (suspended) {
      closeProgrammatically()
      return undefined
    }
    if (!element.open && typeof element.showModal === 'function') {
      element.showModal()
    }
    return closeProgrammatically
  }, [suspended])

  const { scripts, saving, loading, error: loadError } = controller
  const atLimit = !editingId && scripts.length >= MAX_PROJECT_SCRIPTS
  const remainingSlots = Math.max(0, MAX_PROJECT_SCRIPTS - scripts.length)
  const existingNames = useMemo(
    () => new Set(scripts.map((item) => item.name.trim().toLowerCase())),
    [scripts],
  )
  const existingCommands = useMemo(
    () => new Set(scripts.map((item) => item.command.trim())),
    [scripts],
  )
  const isPkgScriptAdded = (candidate: PackageJsonScriptPreview): boolean =>
    existingNames.has(candidate.name.trim().toLowerCase()) ||
    existingCommands.has(candidate.command.trim())
  const importablePkgScripts = pkgScripts.filter((item) => !isPkgScriptAdded(item))
  const effectiveSelectedPkg = importablePkgScripts.filter((item) =>
    selectedPkgNames.has(item.name),
  )
  const maxSelectablePkg = Math.min(importablePkgScripts.length, remainingSlots)
  const allSelectablePicked =
    maxSelectablePkg > 0 && effectiveSelectedPkg.length >= maxSelectablePkg

  const resetForm = (): void => {
    setEditingId(undefined)
    setName('')
    setCommand('')
    setIcon('play')
    setFormError(undefined)
  }

  const startEdit = (script: ProjectScript): void => {
    setEditingId(script.id)
    setName(script.name)
    setCommand(script.command)
    setIcon(script.icon)
    setFormError(undefined)
    setPkgOpen(false)
    window.requestAnimationFrame(() => nameInputRef.current?.focus())
  }

  const handleTogglePkgPreview = async (): Promise<void> => {
    if (pkgOpen) {
      setPkgOpen(false)
      return
    }
    setPkgOpen(true)
    setPkgError(undefined)
    if (pkgLoaded || pkgLoading) return
    setPkgLoading(true)
    const result = await controller.previewPackageJson()
    if (!aliveRef.current) return
    setPkgLoading(false)
    if (!result.ok) {
      setPkgError(result.message)
      return
    }
    setPkgScripts(result.found ? result.scripts : [])
    setPkgLoaded(true)
  }

  const handleTogglePkgSelection = (scriptName: string): void => {
    setPkgError(undefined)
    setSelectedPkgNames((prev) => {
      const next = new Set(prev)
      if (next.has(scriptName)) {
        next.delete(scriptName)
        return next
      }
      const currentValidCount = importablePkgScripts.filter((item) => next.has(item.name)).length
      if (currentValidCount >= remainingSlots) return prev
      next.add(scriptName)
      return next
    })
  }

  const handleToggleSelectAllPkg = (): void => {
    setPkgError(undefined)
    if (allSelectablePicked) {
      setSelectedPkgNames(new Set())
      return
    }
    setSelectedPkgNames(
      new Set(importablePkgScripts.slice(0, maxSelectablePkg).map((item) => item.name)),
    )
  }

  const handleImportSelectedPkg = async (): Promise<void> => {
    if (saving || effectiveSelectedPkg.length === 0) return
    setPkgError(undefined)
    setFormError(undefined)
    const batch = effectiveSelectedPkg.slice(0, remainingSlots).map((candidate) => ({
      name: candidate.name.slice(0, MAX_PROJECT_SCRIPT_NAME_CHARS),
      command: candidate.command.slice(0, MAX_PROJECT_SCRIPT_COMMAND_CHARS),
      icon: candidate.suggestedIcon,
    }))
    const result = await controller.importScripts(batch)
    if (!aliveRef.current) return
    if (!result.ok) {
      const importedNames = new Set(result.imported.map((item) => item.name.trim().toLowerCase()))
      setSelectedPkgNames((prev) => {
        const next = new Set(prev)
        for (const candidate of effectiveSelectedPkg) {
          if (importedNames.has(candidate.name.trim().toLowerCase())) {
            next.delete(candidate.name)
          }
        }
        return next
      })
      setPkgError(result.message)
      return
    }
    setSelectedPkgNames(new Set())
    setPkgOpen(false)
  }

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (saving || atLimit) return
    const trimmedName = name.trim()
    const trimmedCommand = command.trim()
    if (!trimmedName || /\p{Cc}/u.test(trimmedName)) {
      setFormError(t('scripts.validation.name_required'))
      nameInputRef.current?.focus()
      return
    }
    if (!trimmedCommand || /[\0\r\n]/u.test(trimmedCommand)) {
      setFormError(t('scripts.validation.command_required'))
      return
    }
    setFormError(undefined)
    const result = await controller.saveScript({
      ...(editingId ? { id: editingId } : {}),
      name: trimmedName,
      command: trimmedCommand,
      icon,
    })
    if (!aliveRef.current) return
    if (!result.ok) {
      setFormError(result.message)
      return
    }
    resetForm()
  }

  const handleMove = async (index: number, delta: -1 | 1): Promise<void> => {
    if (saving) return
    const targetIndex = index + delta
    if (targetIndex < 0 || targetIndex >= scripts.length) return
    const nextOrder = scripts.map((item) => item.id)
    const [moved] = nextOrder.splice(index, 1)
    if (!moved) return
    nextOrder.splice(targetIndex, 0, moved)
    setFormError(undefined)
    const result = await controller.reorderScripts(nextOrder)
    if (!aliveRef.current) return
    if (!result.ok) setFormError(result.message)
  }

  const handleDelete = async (scriptId: string): Promise<void> => {
    if (saving) return
    setFormError(undefined)
    const result = await controller.deleteScript(scriptId)
    if (!aliveRef.current) return
    if (!result.ok) {
      setFormError(result.message)
      return
    }
    if (editingId === scriptId) resetForm()
  }

  return (
    <dialog
      ref={dialogRef}
      data-project-scripts-modal
      aria-labelledby="project-scripts-modal-title"
      closedby={saving ? 'none' : 'any'}
      className="m-auto w-[min(32rem,calc(100vw-2rem))] overflow-hidden rounded-panel border border-border-strong bg-surface-raised p-0 text-primary shadow-dialog backdrop:bg-scrim"
      onCancel={(event) => {
        event.preventDefault()
        if (!saving) onClose()
      }}
      onClose={() => {
        if (programmaticCloseRef.current) {
          programmaticCloseRef.current = false
          return
        }
        if (!saving && !suspended) onClose()
      }}
    >
      <div className="flex max-h-[min(85dvh,42rem)] flex-col">
        <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <h2 id="project-scripts-modal-title" className="text-body font-semibold text-primary">
              {t('scripts.modal.title')}
            </h2>
            <span className="font-mono text-caption text-tertiary tabular-nums">
              {scripts.length}/{MAX_PROJECT_SCRIPTS}
            </span>
          </div>
          <button
            type="button"
            disabled={saving}
            aria-label={t('scripts.modal.close_aria')}
            onClick={onClose}
            className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-control text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-40"
          >
            <X aria-hidden="true" className="size-4" strokeWidth={1.8} />
          </button>
        </div>

        <ScrollArea
          axis="y"
          inset="compact"
          className="min-h-0 flex-1 px-4 py-3.5"
          viewportClassName="flex flex-col gap-4"
        >
          {!loading && loadError ? (
            <p className="text-caption text-danger" role="alert">
              {loadError}
            </p>
          ) : scripts.length > 0 ? (
            <div className="flex flex-col gap-1" data-project-scripts-list>
              {scripts.map((script, index) => (
                <div
                  key={script.id}
                  className={`flex items-center gap-2 rounded-control border px-2.5 py-1.5 transition-colors ${
                    editingId === script.id
                      ? 'border-focus bg-surface-muted'
                      : 'border-border bg-surface hover:bg-row-hover/60'
                  }`}
                >
                  <ScriptIconGlyph
                    icon={script.icon}
                    className="size-3.5 shrink-0 text-secondary"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-caption font-medium text-primary">
                      {script.name}
                    </div>
                    <div className="truncate font-mono text-[11px] text-tertiary">
                      {script.command}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <button
                      type="button"
                      disabled={saving || index === 0}
                      aria-label={t('scripts.modal.move_up_aria', { name: script.name })}
                      onClick={() => void handleMove(index, -1)}
                      className="grid size-6 cursor-pointer place-items-center rounded-control text-secondary hover:bg-row-hover hover:text-primary disabled:cursor-default disabled:opacity-30"
                    >
                      <ArrowUp aria-hidden="true" className="size-3.5" strokeWidth={1.8} />
                    </button>
                    <button
                      type="button"
                      disabled={saving || index === scripts.length - 1}
                      aria-label={t('scripts.modal.move_down_aria', { name: script.name })}
                      onClick={() => void handleMove(index, 1)}
                      className="grid size-6 cursor-pointer place-items-center rounded-control text-secondary hover:bg-row-hover hover:text-primary disabled:cursor-default disabled:opacity-30"
                    >
                      <ArrowDown aria-hidden="true" className="size-3.5" strokeWidth={1.8} />
                    </button>
                    <button
                      type="button"
                      disabled={saving}
                      aria-label={t('scripts.modal.edit_aria', { name: script.name })}
                      onClick={() => startEdit(script)}
                      className="grid size-6 cursor-pointer place-items-center rounded-control text-secondary hover:bg-row-hover hover:text-primary disabled:opacity-30"
                    >
                      <Pencil aria-hidden="true" className="size-3.5" strokeWidth={1.8} />
                    </button>
                    <button
                      type="button"
                      disabled={saving}
                      aria-label={t('scripts.modal.delete_aria', { name: script.name })}
                      onClick={() => void handleDelete(script.id)}
                      className="grid size-6 cursor-pointer place-items-center rounded-control text-secondary hover:bg-status-danger-muted hover:text-status-danger-foreground disabled:opacity-30"
                    >
                      <Trash2 aria-hidden="true" className="size-3.5" strokeWidth={1.8} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-caption text-secondary">{t('scripts.modal.empty_list')}</p>
          )}

          <form
            onSubmit={(event) => void handleSubmit(event)}
            className="flex flex-col gap-3 border-t border-border pt-3.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-caption font-semibold text-primary">
                {editingId ? t('scripts.modal.edit_heading') : t('scripts.modal.add_heading')}
              </span>
              <div className="flex items-center gap-2">
                {editingId ? (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={resetForm}
                    className="cursor-pointer text-caption text-secondary hover:text-primary"
                  >
                    {t('scripts.modal.cancel_edit')}
                  </button>
                ) : null}
                {!editingId ? (
                  <button
                    type="button"
                    data-project-scripts-pkg-btn
                    disabled={saving || atLimit}
                    onClick={() => void handleTogglePkgPreview()}
                    className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-control border border-border bg-surface px-2 text-caption font-medium text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <FileJson2
                      aria-hidden="true"
                      className="size-3.5 shrink-0"
                      strokeWidth={1.75}
                    />
                    <span>{pkgOpen ? t('scripts.pkg.hide') : t('scripts.prefill_pkg')}</span>
                  </button>
                ) : null}
              </div>
            </div>

            {pkgOpen && !editingId ? (
              <div
                data-project-scripts-pkg-panel
                className="flex flex-col gap-2 rounded-control border border-border bg-surface-muted/70 p-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <p className="text-[11px] text-secondary">{t('scripts.pkg.hint')}</p>
                  {!pkgLoading && maxSelectablePkg > 0 ? (
                    <button
                      type="button"
                      data-project-scripts-pkg-select-all
                      disabled={saving}
                      onClick={handleToggleSelectAllPkg}
                      className="shrink-0 cursor-pointer text-[11px] font-medium text-focus hover:underline focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-45"
                    >
                      {allSelectablePicked
                        ? t('scripts.pkg.clear_all')
                        : t('scripts.pkg.select_all')}
                    </button>
                  ) : null}
                </div>
                {pkgLoading ? (
                  <div className="flex items-center gap-1.5 py-1 text-caption text-secondary">
                    <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
                    <span>{t('scripts.pkg.loading')}</span>
                  </div>
                ) : pkgError && pkgScripts.length === 0 ? (
                  <p className="text-caption text-danger">{pkgError}</p>
                ) : pkgScripts.length === 0 ? (
                  <p className="text-caption text-tertiary">{t('scripts.pkg.not_found')}</p>
                ) : (
                  <>
                    <ScrollArea
                      axis="y"
                      inset="compact"
                      className="max-h-40"
                      viewportClassName="flex flex-col gap-0.5"
                    >
                      {pkgScripts.map((item) => {
                        const added = isPkgScriptAdded(item)
                        const checked = !added && selectedPkgNames.has(item.name)
                        const cappedOut =
                          !checked && !added && effectiveSelectedPkg.length >= remainingSlots
                        const disabled = saving || added || cappedOut
                        return (
                          <label
                            key={item.name}
                            data-pkg-script-item={item.name}
                            className={`flex w-full items-center justify-between gap-2 rounded-control px-2 py-1.5 text-left transition-colors ${
                              disabled
                                ? 'cursor-default opacity-55'
                                : 'cursor-pointer hover:bg-row-hover'
                            }`}
                          >
                            <span className="inline-flex min-w-0 items-center gap-2 text-caption font-medium text-primary">
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={disabled}
                                onChange={() => handleTogglePkgSelection(item.name)}
                                className="size-3.5 shrink-0 accent-focus"
                              />
                              <ScriptIconGlyph
                                icon={item.suggestedIcon}
                                className="size-3.5 shrink-0 text-secondary"
                              />
                              <span className="truncate">{item.name}</span>
                            </span>
                            <span className="flex min-w-0 max-w-[58%] items-center gap-1.5">
                              <span className="truncate font-mono text-[11px] text-tertiary">
                                {item.command}
                              </span>
                              {added ? (
                                <span className="shrink-0 rounded-[4px] bg-surface-raised px-1.5 py-0.5 text-[10px] font-medium text-tertiary">
                                  {t('scripts.pkg.added')}
                                </span>
                              ) : null}
                            </span>
                          </label>
                        )
                      })}
                    </ScrollArea>
                    {pkgError ? (
                      <p className="text-caption text-danger" role="alert">
                        {pkgError}
                      </p>
                    ) : null}
                    <div className="flex items-center justify-between gap-2 border-t border-border/70 pt-2">
                      <span className="text-[11px] text-tertiary">
                        {importablePkgScripts.length === 0
                          ? t('scripts.pkg.all_added')
                          : effectiveSelectedPkg.length >= remainingSlots &&
                              remainingSlots < importablePkgScripts.length
                            ? t('scripts.pkg.limit_hint', { count: remainingSlots })
                            : t('scripts.pkg.selected_count', {
                                count: effectiveSelectedPkg.length,
                              })}
                      </span>
                      <button
                        type="button"
                        data-project-scripts-pkg-import-btn
                        disabled={saving || effectiveSelectedPkg.length === 0}
                        onClick={() => void handleImportSelectedPkg()}
                        className="pact-pressable inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-control bg-surface-inverse px-2.5 text-caption font-medium text-inverse transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-45"
                      >
                        {saving
                          ? t('scripts.pkg.importing')
                          : t('scripts.pkg.import_selected', {
                              count: effectiveSelectedPkg.length,
                            })}
                      </button>
                    </div>
                  </>
                )}
              </div>
            ) : null}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_auto]">
              <div className="flex flex-col gap-1">
                <label htmlFor={nameId} className="text-caption font-medium text-secondary">
                  {t('scripts.modal.name_label')}
                </label>
                <input
                  id={nameId}
                  ref={nameInputRef}
                  type="text"
                  maxLength={MAX_PROJECT_SCRIPT_NAME_CHARS}
                  value={name}
                  disabled={saving || atLimit}
                  placeholder={t('scripts.modal.name_placeholder')}
                  onChange={(event) => {
                    setName(event.target.value)
                    setFormError(undefined)
                  }}
                  className="h-8 rounded-control border border-border-strong bg-surface px-2.5 text-caption text-primary outline-none focus:border-focus focus:ring-2 focus:ring-focus/20 disabled:opacity-50"
                />
              </div>

              <div className="flex flex-col gap-1">
                <span className="text-caption font-medium text-secondary">
                  {t('scripts.modal.icon_label')}
                </span>
                <div className="inline-flex h-8 items-center gap-0.5 rounded-control border border-border-strong bg-surface p-0.5">
                  {PROJECT_SCRIPT_ICONS.map((choice) => {
                    const selected = icon === choice
                    const label = t(ICON_LABEL_KEYS[choice])
                    return (
                      <button
                        key={choice}
                        type="button"
                        disabled={saving || atLimit}
                        aria-label={label}
                        aria-pressed={selected}
                        title={label}
                        onClick={() => setIcon(choice)}
                        className={`grid size-7 cursor-pointer place-items-center rounded-[6px] transition-colors focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-45 ${
                          selected
                            ? 'bg-surface-raised text-primary shadow-sheet ring-1 ring-border-strong'
                            : 'text-secondary hover:bg-row-hover hover:text-primary'
                        }`}
                      >
                        <ScriptIconGlyph icon={choice} className="size-3.5" />
                      </button>
                    )
                  })}
                </div>
              </div>
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor={commandId} className="text-caption font-medium text-secondary">
                {t('scripts.modal.command_label')}
              </label>
              <input
                id={commandId}
                type="text"
                maxLength={MAX_PROJECT_SCRIPT_COMMAND_CHARS}
                value={command}
                disabled={saving || atLimit}
                placeholder={t('scripts.modal.command_placeholder')}
                onChange={(event) => {
                  setCommand(event.target.value)
                  setFormError(undefined)
                }}
                className="h-8 rounded-control border border-border-strong bg-surface px-2.5 font-mono text-caption text-primary outline-none focus:border-focus focus:ring-2 focus:ring-focus/20 disabled:opacity-50"
              />
            </div>

            {atLimit ? (
              <p className="text-caption text-secondary">
                {t('scripts.modal.limit_reached', { max: MAX_PROJECT_SCRIPTS })}
              </p>
            ) : null}

            {formError ? (
              <p className="text-caption text-danger" role="alert">
                {formError}
              </p>
            ) : null}

            <div className="flex items-center justify-between gap-3 border-t border-border pt-3">
              <span className="inline-flex min-w-0 items-center gap-1.5 text-caption text-tertiary">
                <ShieldCheck aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.8} />
                <span className="truncate">{t('scripts.click_only_note')}</span>
              </span>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  disabled={saving}
                  onClick={onClose}
                  className="pact-pressable inline-flex h-8 cursor-pointer items-center justify-center rounded-control px-3 text-caption font-medium text-secondary hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-40"
                >
                  {t('scripts.modal.close')}
                </button>
                <button
                  type="submit"
                  data-project-scripts-save-btn
                  disabled={saving || atLimit || !name.trim() || !command.trim()}
                  className="pact-pressable inline-flex h-8 cursor-pointer items-center justify-center rounded-control bg-surface-inverse px-3.5 text-caption font-medium text-inverse transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {saving
                    ? t('scripts.modal.saving')
                    : editingId
                      ? t('scripts.modal.save')
                      : t('scripts.modal.add')}
                </button>
              </div>
            </div>
          </form>
        </ScrollArea>
      </div>
    </dialog>
  )
}
