import type {
  AgentRun,
  NativeAgentContext,
  NativeRebuildOperation,
  RuntimeAgentId,
  SessionIssues,
} from '@pact/contracts'

import { projectSessionIssues } from '@pact/persistence'

import { isCodexArchivedSessionRejection } from './agent-execution-error'
import { safeNativePermissionText } from './native-permission-wait'

export function presentSessionIssues(
  sessionId: string,
  contexts: NativeAgentContext[],
  runs: Array<AgentRun | undefined>,
  cursors: Array<AgentRun | undefined> = [],
  incompleteResults: string[] = [],
  operations: Array<{ agentId: RuntimeAgentId; operation: NativeRebuildOperation }> = [],
  stoppingRunId?: string,
  extra?: {
    readonly drainingStopRunIds?: ReadonlySet<string> | undefined
    readonly liveBackgroundRunIds?: ReadonlySet<string> | undefined
    readonly priorityRunIds?: ReadonlySet<string> | undefined
  },
): SessionIssues {
  return projectSessionIssues(sessionId, contexts, runs, cursors, incompleteResults, operations, {
    isArchivedRejection: isCodexArchivedSessionRejection,
    sanitize: safeNativePermissionText,
    ...(stoppingRunId ? { stoppingRunId } : {}),
    drainingStopRunIds: extra?.drainingStopRunIds,
    ...(extra?.liveBackgroundRunIds ? { liveBackgroundRunIds: extra.liveBackgroundRunIds } : {}),
    ...(extra?.priorityRunIds ? { priorityRunIds: extra.priorityRunIds } : {}),
  })
}
