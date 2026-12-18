import * as collaborationAndScheduling from './collaboration-and-scheduling.js'
import * as conversationAndRuns from './conversation-and-runs.js'
import * as foundation from './foundation.js'
import * as projectsAndSessions from './projects-and-sessions.js'
import * as search from './search.js'
import * as workspaceAndCheckpoints from './workspace-and-checkpoints.js'

export * from './collaboration-and-scheduling.js'
export * from './conversation-and-runs.js'
export * from './foundation.js'
export * from './projects-and-sessions.js'
export * from './search.js'
export * from './workspace-and-checkpoints.js'

export const schema = {
  ...foundation,
  ...projectsAndSessions,
  ...conversationAndRuns,
  ...workspaceAndCheckpoints,
  ...collaborationAndScheduling,
  ...search,
}
