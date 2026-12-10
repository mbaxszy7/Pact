import type { QueryClient } from '@tanstack/react-query'

import { createContext, useContext, type ReactNode } from 'react'

import { clearConversationImageCaches } from '../components/conversation/image-client'
import { clearWorkspaceImageCache } from '../components/conversation/rich-media/WorkspaceImageEmbed'
import { disposeAllTerminalViews } from '../components/terminal/terminal-view-cache'
import { projectCatalogQueryKeys, sessionWorkspaceQueryKeys } from '../query-client'

const WorkspaceHostKeyContext = createContext<string>('local')

export function useIsRemoteHost(): boolean {
  return useContext(WorkspaceHostKeyContext).startsWith('remote:')
}

/**
 * Purges host-bound Renderer caches whenever switching between local and remote hosts
 * (or between two remote hosts) so zero stale cross-host messages, files, images, or
 * terminal surfaces can leak across host boundaries.
 *
 * Local project & session catalog sidebar queries (`projectCatalogQueryKeys`,
 * `sessionWorkspaceQueryKeys`) are intentionally preserved so local projects remain
 * immediately navigable in the unified sidebar.
 */
export function clearRendererHostCaches(queryClient: QueryClient): void {
  const preserveLocalSidebar = new Set<string>([
    projectCatalogQueryKeys.catalog[0],
    sessionWorkspaceQueryKeys.catalog[0],
  ])
  queryClient.removeQueries({
    predicate: (query) => {
      const root = query.queryKey[0]
      return typeof root !== 'string' || !preserveLocalSidebar.has(root)
    },
  })
  clearConversationImageCaches()
  clearWorkspaceImageCache()
  disposeAllTerminalViews()
}

interface WorkspaceHostScopeProps {
  readonly hostKey: string
  readonly children: ReactNode
}

/**
 * Keyed React boundary resetting host-scoped workspace component trees when switching
 * between `'local'` and `'remote:<hostId>'`.
 */
export function WorkspaceHostScope({
  hostKey,
  children,
}: WorkspaceHostScopeProps): React.JSX.Element {
  return (
    <WorkspaceHostKeyContext.Provider value={hostKey}>
      <div
        key={hostKey}
        data-active-host-key={hostKey}
        className="flex h-full min-h-0 flex-1 flex-col"
      >
        {children}
      </div>
    </WorkspaceHostKeyContext.Provider>
  )
}
