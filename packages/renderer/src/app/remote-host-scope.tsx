import type { QueryClient } from '@tanstack/react-query'

import { createContext, useContext, type ReactNode } from 'react'

import { clearConversationImageCaches } from '../components/conversation/image-client'
import { clearWorkspaceImageCache } from '../components/conversation/rich-media/WorkspaceImageEmbed'
import { clearConversationMentionSearchCache } from '../components/conversation/useConversationMentionSearch'
import { clearWorkspaceFileMentionCache } from '../components/conversation/useWorkspaceFileMentionSearch'
import { disposeAllTerminalViews } from '../components/terminal/terminal-view-cache'
import {
  appearanceQueryKeys,
  conversationQueryKeys,
  defaultSessionSettingsQueryKeys,
  foundationQueryKeys,
  projectCatalogQueryKeys,
  sessionWorkspaceQueryKeys,
} from '../query-client'

const WorkspaceHostKeyContext = createContext<string>('local')

export function useWorkspaceHostKey(): string {
  return useContext(WorkspaceHostKeyContext)
}

export function useIsRemoteHost(): boolean {
  return useContext(WorkspaceHostKeyContext).startsWith('remote:')
}

/**
 * Purges host-bound Renderer caches whenever switching between local and remote hosts
 * (or between two remote hosts) so zero stale cross-host messages, files, images, or
 * terminal surfaces can leak across host boundaries.
 *
 * Local project & session catalog sidebar queries (`projectCatalogQueryKeys`,
 * `sessionWorkspaceQueryKeys`), local window appearance (`appearanceQueryKeys`),
 * local default session settings (`defaultSessionSettingsQueryKeys`), `appInfo`,
 * and the local `runtimePreparation` snapshot (2-element key) are intentionally
 * preserved so local projects remain navigable and switching hosts never flashes
 * window material/theme or the first-use CLI preparation gate.
 */
function clearRendererHostCachesInternal(
  queryClient: QueryClient,
  preserveConversations: boolean,
): void {
  void queryClient.cancelQueries({ queryKey: foundationQueryKeys.runtimePreparation })
  const preserveLocalRoots = new Set<string>([
    projectCatalogQueryKeys.catalog[0],
    appearanceQueryKeys.settings[0],
    defaultSessionSettingsQueryKeys.editor[0],
    ...(preserveConversations ? [conversationQueryKeys.root[0]] : []),
  ])
  queryClient.removeQueries({
    predicate: (query) => {
      const [root, scope] = query.queryKey
      if (typeof root === 'string' && preserveLocalRoots.has(root)) {
        return false
      }
      if (
        root === sessionWorkspaceQueryKeys.catalog[0] &&
        scope === sessionWorkspaceQueryKeys.catalog[1]
      ) {
        return false
      }
      if (
        root === foundationQueryKeys.appInfo[0] &&
        (scope === foundationQueryKeys.appInfo[1] ||
          (scope === foundationQueryKeys.runtimePreparation[1] && query.queryKey.length === 2))
      ) {
        return false
      }
      return true
    },
  })
  clearConversationImageCaches()
  clearWorkspaceImageCache()
  clearConversationMentionSearchCache()
  clearWorkspaceFileMentionCache()
  disposeAllTerminalViews()
}

export function clearRendererHostCaches(queryClient: QueryClient): void {
  clearRendererHostCachesInternal(queryClient, false)
}

/**
 * Clears non-host-keyed transient caches on warm workspace switches while preserving
 * host-keyed conversation queries so warm window switches stay 0ms instant.
 */
export function clearTransientHostSwitchCaches(queryClient: QueryClient): void {
  clearRendererHostCachesInternal(queryClient, true)
}

/**
 * Evicts host-scoped conversation queries on hard host invalidation (disconnect, remove, relay clear).
 */
export function evictHostConversationQueries(queryClient: QueryClient, hostKey: string): void {
  const childPrefix = `${hostKey}:`
  queryClient.removeQueries({
    predicate: (query) =>
      query.queryKey[0] === 'conversation' &&
      typeof query.queryKey[1] === 'string' &&
      (query.queryKey[1] === hostKey || query.queryKey[1].startsWith(childPrefix)),
  })
}

interface WorkspaceHostScopeProps {
  readonly hostKey: string
  readonly children: ReactNode
}

/**
 * Provides the active workspace host key (`'local'` or `'remote:<hostId>'`) without remounting
 * surrounding layout chrome such as navigation sidebars.
 */
export function WorkspaceHostKeyProvider({
  hostKey,
  children,
}: WorkspaceHostScopeProps): React.JSX.Element {
  return (
    <WorkspaceHostKeyContext.Provider value={hostKey}>{children}</WorkspaceHostKeyContext.Provider>
  )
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
