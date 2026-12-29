// oxlint-disable-next-line import/no-unassigned-import -- Global CSS stylesheet entrypoint.
import './web.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

import { preloadLocaleCatalog, resolveLocale } from '@pact/i18n/renderer'

import { capturePendingShareFromUrl } from './pwa-controller.js'
import { loadStoredLocalePreference } from './web-bridge.js'
import { WebRootShell } from './WebRootShell.js'

capturePendingShareFromUrl()

const container = document.getElementById('root')
if (!container) {
  throw new Error('Pact Web root element #root was not found.')
}

const root = createRoot(container)
const renderShell = (): void => {
  root.render(
    <StrictMode>
      <WebRootShell />
    </StrictMode>,
  )
}

const systemCandidates =
  typeof navigator === 'undefined'
    ? []
    : Array.isArray(navigator.languages) && navigator.languages.length > 0
      ? navigator.languages
      : navigator.language
        ? [navigator.language]
        : []
const initialLocale = resolveLocale(loadStoredLocalePreference(), systemCandidates).locale
if (initialLocale === 'zh-Hans') {
  void preloadLocaleCatalog('zh-Hans').then(renderShell, renderShell)
} else {
  renderShell()
}
