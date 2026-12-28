import type { ConversationPatch } from '@pact/contracts'

import type { PactDrizzleTransaction } from '../drizzle-database.js'

import {
  clearWorkspaceReviewDecisions,
  listWorkspaceReviewDecisions,
  setWorkspaceReviewDecisions,
} from '../workspace-review-decisions-queries.js'
import * as trails from './code-trail-queries.js'
import { ConversationContextReader } from './conversation-context-reader.js'
import * as hunkRejectSyncQueries from './hunk-reject-sync-queries.js'

export abstract class ConversationReviewQueries extends ConversationContextReader {
  recordRunCodeTrail(input: Parameters<typeof trails.recordRunCodeTrail>[1]) {
    return trails.recordRunCodeTrail(this.host, input)
  }
  hasSessionCodeTrail(sessionId: string, trailId: string, stepId?: string) {
    return trails.hasSessionCodeTrail(this.host, sessionId, trailId, stepId)
  }
  resolveSessionCodeTrailAnchor(input: Parameters<typeof trails.resolveSessionCodeTrailAnchor>[1]) {
    return trails.resolveSessionCodeTrailAnchor(this.host, input)
  }
  readCodeTrail(input: Parameters<typeof trails.readCodeTrail>[1]) {
    return trails.readCodeTrail(this.host, input)
  }

  listCodeReviewDecisions(
    input: Parameters<typeof listWorkspaceReviewDecisions>[1],
    options?: Parameters<typeof listWorkspaceReviewDecisions>[2],
  ) {
    return listWorkspaceReviewDecisions(this.host.database, input, options)
  }
  setCodeReviewDecision(input: Parameters<typeof setWorkspaceReviewDecisions>[1]) {
    return setWorkspaceReviewDecisions(this.host.database, input)
  }
  clearCodeReviewDecisions(
    input: Parameters<typeof clearWorkspaceReviewDecisions>[1],
    options?: Parameters<typeof clearWorkspaceReviewDecisions>[2],
  ) {
    return clearWorkspaceReviewDecisions(this.host.database, input, options)
  }
  findOverlappingUnqueuedFileDrafts(
    input: Parameters<typeof hunkRejectSyncQueries.findOverlappingUnqueuedFileDrafts>[1],
  ) {
    return this.host.database.transaction((tx) => ({
      commentsRevision: hunkRejectSyncQueries.readCommentsRevision(tx, input.sessionId),
      overlappingComments: hunkRejectSyncQueries.findOverlappingUnqueuedFileDrafts(tx, input),
    }))
  }
  applyHunkRejectPostCommitInTx(
    tx: PactDrizzleTransaction,
    input: Parameters<typeof hunkRejectSyncQueries.applyHunkRejectPostCommitInTx>[2],
  ) {
    return hunkRejectSyncQueries.applyHunkRejectPostCommitInTx(this.host, tx, input)
  }
  createHunkRejectSyncPatch(
    sessionId: string,
    sync: hunkRejectSyncQueries.HunkRejectTxSyncResult,
  ): ConversationPatch | undefined {
    return hunkRejectSyncQueries.createHunkRejectSyncPatch(this.host, sessionId, sync)
  }
}
