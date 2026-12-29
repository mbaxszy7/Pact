import './styles/main.css'
import { QueryClientProvider } from '@tanstack/react-query'
import { StrictMode, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import { preloadLocaleCatalog } from '@pact/i18n/renderer'

import App from './App'
import {
  AppRootErrorBoundary,
  createSanitizedRootErrorOptions,
} from './components/workspace/ConversationErrorBoundary'
import { LocaleProvider } from './i18n/LocaleProvider'
import { createRendererQueryClient } from './query-client'

export function PactAppRoot(): React.JSX.Element {
  const [queryClient] = useState(() => createRendererQueryClient())
  return (
    <LocaleProvider>
      <AppRootErrorBoundary>
        <QueryClientProvider client={queryClient}>
          <App />
        </QueryClientProvider>
      </AppRootErrorBoundary>
    </LocaleProvider>
  )
}

export function mountPactRenderer(
  container: HTMLElement | null = document.getElementById('root'),
): Root {
  if (!container) {
    throw new Error('Pact renderer root element "#root" was not found.')
  }
  const root = createRoot(container, createSanitizedRootErrorOptions())
  const renderApp = (): void => {
    root.render(
      <StrictMode>
        <PactAppRoot />
      </StrictMode>,
    )
  }
  const initialLocale = typeof window !== 'undefined' ? window.pact?.initialLocale : undefined
  if (initialLocale === 'zh-Hans') {
    void preloadLocaleCatalog('zh-Hans').then(renderApp, renderApp)
  } else {
    renderApp()
  }
  return root
}

export {
  App,
  AppRootErrorBoundary,
  createRendererQueryClient,
  createSanitizedRootErrorOptions,
  LocaleProvider,
}
