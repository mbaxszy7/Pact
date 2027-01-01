import { useEffect, type RefObject } from 'react'

import { isDiffPanelShortcutBlocked } from '../../components/project-file/WholeSessionDiffView'
import { useKeybinding } from './KeybindingsProvider'

export interface UseCodeReviewKeybindingsInput {
  readonly platform?: string | undefined
  readonly rootRef: RefObject<HTMLElement | null>
  readonly explorerOpen: boolean
  readonly canCloseActiveTab: boolean
  readonly canStepHunk: boolean
  readonly hasActiveTrail: boolean
  readonly onOpenQuickOpen: (prefix: '' | '@' | '#' | ':') => void
  readonly onFocusProjectSearch: () => void
  readonly onToggleExplorer: () => void
  readonly onCloseActiveTab: () => void
  readonly onCloseWorkbench: () => void
  readonly onStepChangedFile: (delta: -1 | 1) => void
  readonly onStepHunk: (delta: -1 | 1) => void
  readonly onPrevTrailStep?: (() => void) | undefined
  readonly onNextTrailStep?: (() => void) | undefined
}

export function useCodeReviewKeybindings(input: UseCodeReviewKeybindingsInput): void {
  const {
    platform,
    rootRef,
    explorerOpen,
    canCloseActiveTab,
    canStepHunk,
    hasActiveTrail,
    onOpenQuickOpen,
    onFocusProjectSearch,
    onToggleExplorer,
    onCloseActiveTab,
    onCloseWorkbench,
    onStepChangedFile,
    onStepHunk,
    onPrevTrailStep,
    onNextTrailStep,
  } = input
  const priority = 30

  useKeybinding('codeLens.toggle', () => onCloseWorkbench(), {
    priority,
    scopeRef: rootRef,
    platformHint: platform,
  })

  useKeybinding('navigation.toggleSidebar', () => onToggleExplorer(), {
    priority,
    scopeRef: rootRef,
    platformHint: platform,
  })

  useKeybinding(
    'preview.closeTab',
    () => {
      if (!canCloseActiveTab) return false
      onCloseActiveTab()
      return true
    },
    {
      enabled: canCloseActiveTab,
      priority,
      scopeRef: rootRef,
      platformHint: platform,
    },
  )

  useKeybinding('codeLens.quickOpen', () => onOpenQuickOpen(''), {
    priority,
    scopeRef: rootRef,
    platformHint: platform,
  })

  useKeybinding('codeLens.goToSymbol', () => onOpenQuickOpen('@'), {
    priority,
    scopeRef: rootRef,
    platformHint: platform,
  })

  useKeybinding('codeLens.goToWorkspaceSymbol', () => onOpenQuickOpen('#'), {
    priority,
    scopeRef: rootRef,
    platformHint: platform,
  })

  useKeybinding('codeLens.goToLine', () => onOpenQuickOpen(':'), {
    priority,
    scopeRef: rootRef,
    platformHint: platform,
  })

  useKeybinding(
    'codeLens.searchInProject',
    () => {
      if (!explorerOpen) onToggleExplorer()
      onFocusProjectSearch()
    },
    {
      priority,
      scopeRef: rootRef,
      platformHint: platform,
    },
  )

  useKeybinding('diff.previousFile', () => onStepChangedFile(-1), {
    priority,
    scopeRef: rootRef,
    platformHint: platform,
  })

  useKeybinding('diff.nextFile', () => onStepChangedFile(1), {
    priority,
    scopeRef: rootRef,
    platformHint: platform,
  })

  useKeybinding('diff.previousHunk', () => onStepHunk(-1), {
    enabled: canStepHunk,
    priority,
    scopeRef: rootRef,
    platformHint: platform,
  })

  useKeybinding('diff.nextHunk', () => onStepHunk(1), {
    enabled: canStepHunk,
    priority,
    scopeRef: rootRef,
    platformHint: platform,
  })

  useEffect(() => {
    if (!hasActiveTrail) return undefined
    const onKeyDown = (event: KeyboardEvent): void => {
      if (
        event.isComposing ||
        event.keyCode === 229 ||
        event.key === 'Dead' ||
        event.key === 'Process' ||
        (typeof event.getModifierState === 'function' && event.getModifierState('AltGraph'))
      ) {
        return
      }
      if (isDiffPanelShortcutBlocked(rootRef.current, event)) return
      if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return
      if (event.key === '[' && onPrevTrailStep) {
        event.preventDefault()
        onPrevTrailStep()
      } else if (event.key === ']' && onNextTrailStep) {
        event.preventDefault()
        onNextTrailStep()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [hasActiveTrail, onNextTrailStep, onPrevTrailStep, rootRef])
}
