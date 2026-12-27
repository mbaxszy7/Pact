import type { RolePersistence, RuntimeAgentId } from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'
import type { HandoffBundle } from './types.js'

import * as contextEngineQueries from './context-engine-queries.js'
import * as handoffSourceQueries from './handoff-source-queries.js'
import { readSessionHistory, type SessionHistoryScope } from './session-history-queries.js'

/** Context and history reads share the repository host and its source grants. */
export abstract class ConversationContextReader {
  protected constructor(protected readonly host: ConversationRepositoryHost) {}

  inputBatchForMessage(sessionId: string, messageId: string) {
    return handoffSourceQueries.inputBatchForMessage(this.host, sessionId, messageId)
  }

  inputBatchForRun(runId: string) {
    return handoffSourceQueries.inputBatchForRun(this.host, runId)
  }

  handoffRange(
    sessionId: string,
    targetAgentId: RuntimeAgentId,
    targetRoleId?: string,
    targetRolePersistence: RolePersistence = 'persistent',
  ): { afterSequence: number; throughSequence: number } {
    return handoffSourceQueries.handoffRange(
      this.host,
      sessionId,
      targetAgentId,
      targetRoleId,
      targetRolePersistence,
    )
  }

  readHandoffPage(
    sessionId: string,
    targetAgentId: RuntimeAgentId,
    afterSequence: number,
    throughSequence: number,
    targetRoleId?: string,
    targetRolePersistence: RolePersistence = 'persistent',
  ): { messages: HandoffBundle[]; nextSequence?: number } {
    return handoffSourceQueries.readHandoffPage(
      this.host,
      sessionId,
      targetAgentId,
      afterSequence,
      throughSequence,
      targetRoleId,
      targetRolePersistence,
    )
  }

  readHandoffSources(
    sessionId: string,
    targetAgentId: RuntimeAgentId,
    afterSequence: number,
    throughSequence: number,
    signal: AbortSignal,
    excludeMessageId?: string,
    workflow = false,
    targetRoleId?: string,
    targetRolePersistence: RolePersistence = 'persistent',
    resumeParentRunId?: string,
    onTailSelected?: (omittedEarlierCount: number) => void,
  ): AsyncIterable<HandoffBundle> {
    signal.throwIfAborted()
    const tail = workflow
      ? undefined
      : targetRolePersistence === 'ephemeral_cold'
        ? this.selectBoundedEphemeralColdHandoffRows(
            sessionId,
            afterSequence,
            throughSequence,
            excludeMessageId,
          )
        : contextEngineQueries.selectBoundedHandoffRows(
            this.host,
            sessionId,
            afterSequence,
            throughSequence,
            excludeMessageId,
            { agentId: targetAgentId, roleId: targetRoleId, resumeParentRunId },
          )
    return handoffSourceQueries.readHandoffSources(
      this.host,
      sessionId,
      targetAgentId,
      afterSequence,
      throughSequence,
      signal,
      excludeMessageId,
      tail,
      targetRoleId,
      targetRolePersistence,
      resumeParentRunId,
      onTailSelected,
    )
  }

  readInitialUserRequestAnchor(
    sessionId: string,
    options?: {
      readonly excludeMessageId?: string | undefined
      readonly maxSequence?: number | undefined
      readonly maxBytes?: number | undefined
    },
  ): contextEngineQueries.InitialUserRequestAnchor | undefined {
    return contextEngineQueries.readInitialUserRequestAnchor(this.host, sessionId, options)
  }

  latestActivitySequence(sessionId: string): number {
    return contextEngineQueries.latestActivitySequence(this.host, sessionId)
  }

  readRecentActivityErrorSummary(
    sessionId: string,
    options?: {
      readonly maxBytes?: number | undefined
      readonly throughSequence?: number | undefined
    },
  ): contextEngineQueries.RecentActivitySummaryItem[] {
    return contextEngineQueries.readRecentActivityErrorSummary(this.host, sessionId, options)
  }

  readLatestRoleContextUsage(
    sessionId: string,
    roleId?: string,
  ): contextEngineQueries.RoleContextUsageMetrics | undefined {
    return contextEngineQueries.readLatestRoleContextUsage(this.host, sessionId, roleId)
  }

  readSessionHistory(
    scope: SessionHistoryScope,
    request: import('@pact/contracts').CollaborationSourceAnyRead,
    ids?: string[],
  ) {
    return readSessionHistory(this.host, scope, request, ids)
  }

  searchSessionMessages(
    sessionId: string,
    query: string,
    options?: {
      readonly maxSequence?: number | undefined
      readonly afterSequence?: number | undefined
      readonly limit?: number | undefined
      readonly maxBytes?: number | undefined
    },
  ): contextEngineQueries.SessionSearchMessagesResult {
    return contextEngineQueries.searchSessionMessages(this.host, sessionId, query, options)
  }

  selectBoundedEphemeralColdHandoffRows(
    sessionId: string,
    afterSequence: number,
    throughSequence: number,
    excludeMessageId?: string,
  ): contextEngineQueries.EphemeralColdHandoffSelection {
    return contextEngineQueries.selectBoundedHandoffRows(
      this.host,
      sessionId,
      afterSequence,
      throughSequence,
      excludeMessageId,
    )
  }

  async readCollaborationSource(
    sessionId: string,
    messageId: string,
    signal: AbortSignal,
  ): Promise<HandoffBundle> {
    return handoffSourceQueries.readCollaborationSource(this.host, sessionId, messageId, signal)
  }
}
