import { useEffect } from 'react'

import type { AppearanceTextSize } from '@pact/contracts'

import type { SettingsPage } from '../../components/workspace/SettingsNavigation'
import type { AppearanceSettingsFlow } from '../useAppearanceSettings'

import { useKeybinding } from './KeybindingsProvider'

const TEXT_SIZE_STEPS: readonly AppearanceTextSize[] = ['small', 'default', 'large', 'xl']

export interface UseAppGlobalKeybindingsInput {
  readonly settingsPage: SettingsPage
  readonly onboardingLocked: boolean
  readonly nativePresentationSuspended: boolean
  readonly appearance: AppearanceSettingsFlow
  readonly openSettingsPage: (page: Exclude<SettingsPage, null>) => void
  readonly backToWorkspace: () => void
}

export function useAppGlobalKeybindings({
  settingsPage,
  onboardingLocked,
  nativePresentationSuspended,
  appearance,
  openSettingsPage,
  backToWorkspace,
}: UseAppGlobalKeybindingsInput): void {
  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      typeof window.pact?.onOpenSettingsRequested !== 'function'
    ) {
      return undefined
    }
    return window.pact.onOpenSettingsRequested((request) => {
      if (onboardingLocked || nativePresentationSuspended) return
      openSettingsPage(request.page ?? 'appearance')
    })
  }, [nativePresentationSuspended, onboardingLocked, openSettingsPage])

  const canNavigateSettings = !onboardingLocked && !nativePresentationSuspended

  useKeybinding(
    'app.openSettings',
    () => {
      if (settingsPage !== null) {
        backToWorkspace()
      } else {
        openSettingsPage('appearance')
      }
    },
    { enabled: canNavigateSettings },
  )

  useKeybinding(
    'app.openShortcuts',
    () => {
      if (settingsPage === 'shortcuts') {
        backToWorkspace()
      } else {
        openSettingsPage('shortcuts')
      }
    },
    { enabled: canNavigateSettings },
  )

  const currentTextSize: AppearanceTextSize = appearance.settings?.textSize ?? 'default'
  const canAdjustAppearance = Boolean(appearance.settings) && !nativePresentationSuspended

  useKeybinding(
    'appearance.increaseTextSize',
    () => {
      const idx = TEXT_SIZE_STEPS.indexOf(currentTextSize)
      const next = TEXT_SIZE_STEPS[Math.min(TEXT_SIZE_STEPS.length - 1, Math.max(0, idx) + 1)]
      if (next && next !== currentTextSize) {
        void appearance.save('update', { textSize: next })
      }
    },
    { enabled: canAdjustAppearance, modalPolicy: 'always' },
  )

  useKeybinding(
    'appearance.decreaseTextSize',
    () => {
      const idx = TEXT_SIZE_STEPS.indexOf(currentTextSize)
      const next = TEXT_SIZE_STEPS[Math.max(0, (idx === -1 ? 1 : idx) - 1)]
      if (next && next !== currentTextSize) {
        void appearance.save('update', { textSize: next })
      }
    },
    { enabled: canAdjustAppearance, modalPolicy: 'always' },
  )

  useKeybinding(
    'appearance.resetTextSize',
    () => {
      if (currentTextSize !== 'default') {
        void appearance.save('update', { textSize: 'default' })
      }
    },
    { enabled: canAdjustAppearance, modalPolicy: 'always' },
  )
}
