export {
  DatabaseMigrationError,
  DatabaseOpenError,
  PactDatabase,
  type PactDatabaseOpenOptions,
} from './pact-database.js'

export {
  DEFAULT_APPEARANCE_SETTINGS,
  type AppearanceSettingsMutation,
  type AppearanceSettingsRepository,
} from './appearance-settings-repository.js'

export { DefaultSessionSettingsRepository } from './default-session-settings-repository.js'
export {
  ConversationRepository,
  CommentLimitError,
  HandoffSourceUnavailableError,
  HandoffTooLargeError,
  HANDOFF_SAFETY_BYTES,
  HANDOFF_READ_DEADLINE_MS,
  RunOperationConflictError,
  PreparedInformationConflictError,
  OversizedConversationEntityError,
  StaleConversationCursorError,
  type ConversationInputWrite,
  type ConversationInputReceipt,
  type CompleteAnswerMetadata,
  type ImageAssetRecord,
  type BeginRunInput,
  type BeginRunResult,
  type PreparedInputDispatch,
  type HandoffBundle,
  type HandoffSourceRef,
  type RelayWorkflowSnapshot,
  type RelayWorkflowTurnSource,
} from './conversation-repository.js'
export { ProjectCatalogRepository } from './project-catalog-repository.js'
export { isRetiredAgentRecoverySettled, projectSessionIssues } from './session-issues.js'
export {
  SideChatPersistenceError,
  type CapturedCutoffRecord,
  type CutoffCatalogItem,
  type CutoffInlineTailResult,
  type CutoffSourcePage,
  type MessageOriginCutoffInfo,
  type PrepareMainSyncBackResult,
  type SideChatAnchorCutoffInfo,
} from './side-chat-persistence.js'
export {
  WorkspaceArchiveRepository,
  WorkspaceArchiveConflictError,
  workspaceArchiveBlocked,
  archiveScopeHasNativeWork,
} from './workspace-archive-repository.js'
export { NON_GIT_RECORDING_UNAVAILABLE_REASON } from './conversation-repository/collaboration-stage-queries.js'
export {
  WorkspaceChangesRepository,
  compareUtf8Path,
  matchesPhysicalRoot,
  paginateWorkspaceFileList,
  toPublicSessionCheckpoint,
  type PersistedWorkspaceFileChange,
  type SessionCheckpointRecord,
  type WorkspaceChangeSetRecord,
  type WorkspaceRestoreOpRecord,
} from './workspace-changes-repository.js'
export {
  OversizedCatalogSessionError,
  SessionRepository,
  SessionSettingsConflictError,
  StaleCatalogCursorError,
  StaleSessionGroupError,
  type NewSessionRecord,
} from './session-repository.js'
export {
  SessionWorktreeConflictError,
  SessionWorktreeRepository,
  toSessionWorktreeSummary,
  type CreateSessionWorktreeRecordInput,
  type ProjectWorktreeOwnershipRecord,
  type SessionWorktreeMergeReceipt,
  type SessionWorktreePendingDelivery,
  type SessionWorktreeRecord,
} from './session-worktree-repository.js'

export {
  type RuntimeAgentId,
  type RuntimePreparationRepository,
} from './runtime-preparation-repository.js'
export {
  buildFts5MatchExpression,
  buildSearchSnippet,
  isShortTrigramQuery,
  SEARCH_BACKFILL_DEFAULT_MAX_BYTES,
  SEARCH_BACKFILL_DEFAULT_MAX_ROWS,
  SEARCH_BACKFILL_SOURCES,
  SearchRepository,
  tokenizeSearchQuery,
  trimHitsToWireBudget,
  type SearchBackfillBatchResult,
  type SearchBackfillSourceKind,
  type SearchDbQueryInput,
  type SearchDbQueryResult,
} from './search-repository.js'
export {
  extractCommentSearchFields,
  extractPlanTitle,
  extractReviewFindingsSearchFields,
  truncateUtf8Bytes,
} from './search-index-mutations.js'
