// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'

import {
  readComputedXtermMinimumContrastRatio,
  readComputedXtermTheme,
  XTERM_DARK_MIN_CONTRAST,
  XTERM_LIGHT_MIN_CONTRAST,
} from './terminal-view-cache'

describe('terminal-view-cache light/dark contrast theme', () => {
  afterEach(() => {
    document.documentElement.removeAttribute('data-theme')
    document.documentElement.style.removeProperty('--pact-code-foreground')
  })

  it('uses dark legible ANSI white/brightWhite, explicit selectionForeground, and 4.5 min contrast in light mode', () => {
    document.documentElement.setAttribute('data-theme', 'light')
    document.documentElement.style.setProperty('--pact-code-foreground', '#101b29')

    const theme = readComputedXtermTheme()
    expect(readComputedXtermMinimumContrastRatio()).toBe(XTERM_LIGHT_MIN_CONTRAST)
    expect(XTERM_LIGHT_MIN_CONTRAST).toBe(4.5)
    expect(theme.white).toBe('#475569')
    expect(theme.brightWhite).toBe('#1e293b')
    expect(theme.selectionForeground).toBe('#101b29')
  })

  it('preserves dark terminal palette and 3.0 min contrast in dark mode', () => {
    document.documentElement.setAttribute('data-theme', 'dark')
    document.documentElement.style.setProperty('--pact-code-foreground', '#edf5fc')

    const theme = readComputedXtermTheme()
    expect(readComputedXtermMinimumContrastRatio()).toBe(XTERM_DARK_MIN_CONTRAST)
    expect(XTERM_DARK_MIN_CONTRAST).toBe(3)
    expect(theme.white).toBe('#e2e8f0')
    expect(theme.brightWhite).toBe('#ffffff')
    expect(theme.selectionForeground).toBeUndefined()
  })
})
