// oxlint-disable-next-line import/no-unassigned-import -- Global CSS stylesheet entrypoint.
import './web.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

import { capturePendingShareFromUrl } from './pwa-controller.js'
import { WebRootShell } from './WebRootShell.js'

capturePendingShareFromUrl()

const container = document.getElementById('root')
if (!container) {
  throw new Error('Pact Web root element #root was not found.')
}

createRoot(container).render(
  <StrictMode>
    <WebRootShell />
  </StrictMode>,
)
