import '@fontsource-variable/inter'
import '@fontsource-variable/jetbrains-mono'
import './styles/main.css'
import { QueryClientProvider } from '@tanstack/react-query'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

import App from './App'
import {
  AppRootErrorBoundary,
  createSanitizedRootErrorOptions,
} from './components/workspace/ConversationErrorBoundary'
import { LocaleProvider } from './i18n/LocaleProvider'
import { createRendererQueryClient } from './query-client'

const queryClient = createRendererQueryClient()

createRoot(document.getElementById('root')!, createSanitizedRootErrorOptions()).render(
  <StrictMode>
    <LocaleProvider>
      <AppRootErrorBoundary>
        <QueryClientProvider client={queryClient}>
          <App />
        </QueryClientProvider>
      </AppRootErrorBoundary>
    </LocaleProvider>
  </StrictMode>,
)
