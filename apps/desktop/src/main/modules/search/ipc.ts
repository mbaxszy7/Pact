import { ipcMain } from 'electron'

import {
  conversationMentionPreviewInputSchema,
  conversationMentionSearchInputSchema,
  IPC_CHANNELS,
  workspaceFileSearchInputSchema,
  workspaceSearchResolveInputSchema,
  workspaceSearchInputSchema,
} from '@pact/contracts'

import type { RendererTrust } from '../../renderer-trust'
import type { UtilityProcessClient } from '../../utility-process/client'

export function registerSearchIpcHandlers(
  trust: RendererTrust,
  utilityClient: Pick<
    UtilityProcessClient,
    | 'searchWorkspace'
    | 'searchWorkspaceFiles'
    | 'searchConversationMentions'
    | 'readConversationMentionPreview'
  >,
  localClient?: Pick<UtilityProcessClient, 'resolveWorkspaceSearchHit'>,
  isRemoteActive?: () => boolean,
): () => void {
  ipcMain.handle(IPC_CHANNELS.workspaceSearch, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = workspaceSearchInputSchema.safeParse(raw)
    if (!parsed.success) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Invalid workspace search request.' },
      }
    }
    return utilityClient.searchWorkspace(parsed.data)
  })

  if (localClient) {
    ipcMain.handle(IPC_CHANNELS.workspaceSearchResolve, (event, raw: unknown) => {
      trust.assertTrustedMainFrame(event)
      const parsed = workspaceSearchResolveInputSchema.safeParse(raw)
      if (!parsed.success || !localClient.resolveWorkspaceSearchHit || isRemoteActive?.()) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'Search target is unavailable.' },
        }
      }
      return localClient.resolveWorkspaceSearchHit(parsed.data)
    })
  }

  ipcMain.handle(IPC_CHANNELS.workspaceSearchFiles, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = workspaceFileSearchInputSchema.safeParse(raw)
    if (!parsed.success || !utilityClient.searchWorkspaceFiles) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Invalid workspace file search request.' },
      }
    }
    return utilityClient.searchWorkspaceFiles(parsed.data)
  })

  ipcMain.handle(IPC_CHANNELS.workspaceSearchConversations, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = conversationMentionSearchInputSchema.safeParse(raw)
    if (!parsed.success || !utilityClient.searchConversationMentions) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Invalid conversation mention search request.' },
      }
    }
    return utilityClient.searchConversationMentions(parsed.data)
  })

  ipcMain.handle(IPC_CHANNELS.workspacePreviewConversationMention, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = conversationMentionPreviewInputSchema.safeParse(raw)
    if (!parsed.success || !utilityClient.readConversationMentionPreview) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Invalid conversation preview request.' },
      }
    }
    return utilityClient.readConversationMentionPreview(parsed.data)
  })

  return () => {
    ipcMain.removeHandler(IPC_CHANNELS.workspaceSearch)
    if (localClient) ipcMain.removeHandler(IPC_CHANNELS.workspaceSearchResolve)
    ipcMain.removeHandler(IPC_CHANNELS.workspaceSearchFiles)
    ipcMain.removeHandler(IPC_CHANNELS.workspaceSearchConversations)
    ipcMain.removeHandler(IPC_CHANNELS.workspacePreviewConversationMention)
  }
}
