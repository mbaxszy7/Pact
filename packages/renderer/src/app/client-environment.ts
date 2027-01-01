import type { ClientEnvironment, RemoteActiveHostContext, WorkspaceTarget } from '@pact/contracts'

import type { SettingsPage } from '../components/workspace/SettingsNavigation'

const DEFAULT_DESKTOP_ENV: ClientEnvironment = { kind: 'desktop', hasLocalWorkspace: true }

export function getClientEnvironment(): ClientEnvironment {
  if (typeof window !== 'undefined' && typeof window.pact?.getClientEnvironment === 'function') {
    return window.pact.getClientEnvironment()
  }
  return DEFAULT_DESKTOP_ENV
}

export function isWebClientEnvironment(): boolean {
  return getClientEnvironment().kind === 'web'
}

export function normalizeActiveHostKey(
  activeHost: RemoteActiveHostContext | undefined,
  isWeb = isWebClientEnvironment(),
): string {
  if (activeHost?.kind === 'remote') {
    return activeHost.hostKey
  }
  return isWeb ? 'none' : (activeHost?.hostKey ?? 'local')
}

export function clampSettingsPageForClient(page: SettingsPage, isWeb: boolean): SettingsPage {
  if (!isWeb || page === null) return page
  return page === 'appearance' || page === 'shortcuts' || page === 'remote-control'
    ? page
    : 'remote-control'
}

export function deriveWorkspaceTarget(
  isWeb: boolean,
  activeHost: RemoteActiveHostContext | undefined,
): WorkspaceTarget {
  if (activeHost?.kind === 'remote' && activeHost.hostId) {
    return {
      kind: 'remote',
      hostId: activeHost.hostId,
      hostKey: activeHost.hostKey,
    }
  }
  return isWeb ? { kind: 'none' } : { kind: 'local', hostKey: 'local' }
}
