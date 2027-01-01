import type { RefObject } from 'react'

import { useKeybinding } from './KeybindingsProvider'

export interface UseComposerKeybindingsInput {
  readonly platform?: string | undefined
  readonly visible: boolean
  readonly isSideChat: boolean
  readonly composerDisabled: boolean
  readonly inputTakeover: boolean
  readonly nativePresentationSuspended: boolean
  readonly isDraftEmpty: boolean
  readonly showStop: boolean
  readonly stopping: boolean
  readonly agentActionsEnabled: boolean
  readonly canSteerQueued: boolean
  readonly canRecallQueued: boolean
  readonly rootRef: RefObject<HTMLElement | null>
  readonly onFocusComposer: () => void
  readonly onRequestStop: () => void
  readonly onSteerQueued?: (() => void) | undefined
  readonly onRecallQueued?: (() => void) | undefined
}

function clickComposerControl(root: HTMLElement | null, selector: string): boolean {
  if (!root) return false
  const button = root.querySelector<HTMLButtonElement>(selector)
  if (!button || button.disabled) return false
  button.click()
  return true
}

export function useComposerKeybindings(input: UseComposerKeybindingsInput): void {
  const activeSurface = input.visible && !input.nativePresentationSuspended
  const priority = input.isSideChat ? 10 : 5

  useKeybinding(
    'composer.focus',
    () => {
      if (input.composerDisabled || input.inputTakeover) return false
      input.onFocusComposer()
      return true
    },
    {
      enabled: activeSurface && !input.isSideChat && !input.composerDisabled,
      priority,
      scopeRef: input.rootRef,
      platformHint: input.platform,
    },
  )

  useKeybinding(
    'composer.stopRun',
    () => {
      if (!input.showStop || input.stopping || !input.agentActionsEnabled) return false
      input.onRequestStop()
      return true
    },
    {
      enabled: activeSurface && input.showStop && !input.stopping && input.agentActionsEnabled,
      priority,
      scopeRef: input.rootRef,
      platformHint: input.platform,
    },
  )

  useKeybinding(
    'composer.steerQueued',
    () => {
      if (input.canSteerQueued && input.onSteerQueued) {
        input.onSteerQueued()
      }
      return true
    },
    {
      enabled: activeSurface,
      priority,
      scopeRef: input.rootRef,
      platformHint: input.platform,
    },
  )

  useKeybinding(
    'composer.editQueued',
    () => {
      if (!input.isDraftEmpty || !input.canRecallQueued || !input.onRecallQueued) {
        return false
      }
      input.onRecallQueued()
      return true
    },
    {
      enabled: activeSurface && input.isDraftEmpty && input.canRecallQueued,
      priority,
      scopeRef: input.rootRef,
      platformHint: input.platform,
    },
  )

  useKeybinding(
    'composer.openModelRoster',
    () => clickComposerControl(input.rootRef.current, '[data-pact-role-strip-trigger]'),
    {
      enabled: activeSurface && !input.isSideChat && !input.inputTakeover,
      priority,
      scopeRef: input.rootRef,
      platformHint: input.platform,
    },
  )

  useKeybinding(
    'composer.openPermissions',
    () => clickComposerControl(input.rootRef.current, '[data-pact-composer-permission-trigger]'),
    {
      enabled: activeSurface && !input.isSideChat && !input.inputTakeover,
      priority,
      scopeRef: input.rootRef,
      platformHint: input.platform,
    },
  )

  useKeybinding(
    'composer.openWorkspaceMenu',
    () => clickComposerControl(input.rootRef.current, '.pact-project-branch, .pact-project-folder'),
    {
      enabled: activeSurface && !input.isSideChat && !input.inputTakeover,
      priority,
      scopeRef: input.rootRef,
      platformHint: input.platform,
    },
  )
}
