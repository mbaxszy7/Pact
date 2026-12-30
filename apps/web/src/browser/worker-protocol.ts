import type {
  ConversationPatch,
  ProjectImageMimeType,
  RemoteControlStatus,
  RemoteHostCatalogEvent,
  RpcResult,
  CodeIntelligenceChanged,
  RuntimePreparationInvalidatedEvent,
  SessionCatalogPushEvent,
} from '@pact/contracts'

/**
 * State-mutating DesktopBridge / Worker RPC methods whose mid-flight failure on Worker
 * crash or termination MUST settle deterministically as `UNCERTAIN` (matching `@pact/contracts`
 * `REMOTE_MUTATION_METHODS`) so the UI never silently retries or treats them as clean no-ops.
 */
export const REMOTE_MUTATION_BRIDGE_METHODS = new Set<string>([
  'saveProjectSessionDefaults',
  'resetProjectSessionDefaults',
  'renameProject',
  'archiveProject',
  'restoreProject',
  'prepareWorkspaceArchive',
  'cancelWorkspaceArchive',
  'createSessionGroup',
  'updateSessionGroup',
  'moveSessionGroup',
  'dissolveSessionGroup',
  'setSessionGroup',
  'createSession',
  'renameSession',
  'markSessionRead',
  'archiveSession',
  'restoreSession',
  'prepareDeleteSession',
  'confirmDeleteSession',
  'setSessionSidebarHidden',
  'setSessionPinned',
  'saveSessionSettings',
  'resolveSkillChangeProposal',
  'saveSessionPermission',
  'saveSessionSpeed',
  'saveSessionLeadModel',
  'forkSession',
  'sendConversationMessage',
  'writeConversationInput',
  'stopConversation',
  'recoverOccupiedNativeContext',
  'resolveReturnedInput',
  'respondLoopBreaker',
  'steerQueuedConversationMessage',
  'returnQueuedConversationMessage',
  'removeQueuedConversationMessage',
  'resumeConversationQueue',
  'setConversationQueueEnabled',
  'actOnCollaboration',
  'respondRoleDelegation',
  'revokeDelegationPolicy',
  'resolveLeadHandoffProposal',
  'respondNativeInput',
  'confirmNativeInputURL',
  'respondNativePermission',
  'saveCommentDraft',
  'removeCommentDraft',
  'createSideChat',
  'discardEmptySideChat',
  'syncSideChatToMain',
  'undoWorkspaceChanges',
  'setCodeReviewDecision',
  'clearCodeReviewDecisions',
  'rejectWorkspaceHunk',
  'restoreSessionCheckpoint',
  'restoreAndForkSessionCheckpoint',
  'bindSessionWorktree',
  'recreateSessionWorktree',
  'commitWorktree',
  'squashMergeWorktree',
  'undoWorktreeMerge',
  'runProjectScript',
  'claimTerminalControl',
  'createTerminal',
  'writeTerminal',
  'resizeTerminal',
  'closeTerminal',
  'writeConversationImage',
  'uploadBrowserImages',
])

export interface BrowserImageUploadItem {
  readonly name: string
  readonly mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
  readonly bytes: ArrayBuffer
}

export type WorkerInboundMessage =
  | {
      readonly type: 'init'
      readonly id: number
      readonly temporaryDevice: boolean
      readonly deviceName?: string | undefined
      readonly preferredActiveHostId?: string | null | undefined
    }
  | {
      readonly type: 'rpc'
      readonly id: number
      readonly method: string
      readonly args: readonly unknown[]
    }
  | {
      readonly type: 'upload-images'
      readonly id: number
      readonly sessionId: string
      readonly expectedHostId: string
      readonly expectedConfigRevision: number
      readonly expectedConnectionEpoch: string
      readonly files: readonly BrowserImageUploadItem[]
    }
  | { readonly type: 'poke-reconnect' }
  | { readonly type: 'dispose' }

export type WorkerOutboundMessage =
  | {
      readonly type: 'reply'
      readonly id: number
      readonly result: RpcResult<unknown>
      readonly imageBytes?: ArrayBuffer | undefined
      readonly imageMimeType?: ProjectImageMimeType | undefined
    }
  | { readonly type: 'remote-control-changed'; readonly status: RemoteControlStatus }
  | { readonly type: 'remote-host-catalog-changed'; readonly event: RemoteHostCatalogEvent }
  | {
      readonly type: 'conversation-changed'
      readonly patch: ConversationPatch
      readonly progress: boolean
    }
  | { readonly type: 'session-catalog-changed'; readonly event: SessionCatalogPushEvent }
  | {
      readonly type: 'runtime-preparation-invalidated'
      readonly event: RuntimePreparationInvalidatedEvent
    }
  | { readonly type: 'code-intelligence.changed'; readonly event: CodeIntelligenceChanged }
  | { readonly type: 'remote-media-invalidated' }
  | { readonly type: 'disposed' }
