import { desc, eq, sql, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'

import { CONVERSATION_PAGE_ITEMS, type ConversationPage } from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import { agentRuns, roleDelegations } from '../schema/index.js'
import { publicRunColumns } from './types.js'

type Messages = Extract<ConversationPage, { scope: 'messages' }>
type Repo = ConversationRepositoryHost

const noParentAnswer = sql`NOT EXISTS(SELECT 1 FROM conversation_messages pm INDEXED BY conversation_messages_run_role_idx
  WHERE pm.run_id=d.parent_run_id AND pm.session_id=d.session_id AND pm.role='assistant' AND pm.is_visible=1)`
const terminalSpecialist = sql`r.id=d.specialist_run_id AND r.session_id=d.session_id AND r.delegation_id=d.id
  AND r.run_purpose='delegated_specialist' AND r.control_disposition<>'abandoned' AND r.fork_source_run_id IS NULL
  AND r.status IN ('failed','interrupted','completed')
  AND NOT EXISTS(SELECT 1 FROM conversation_messages m INDEXED BY conversation_messages_run_role_idx WHERE m.run_id=r.id AND m.role='assistant' AND m.is_visible=1)`

// Restrict the expensive Run projection to the exact specialist IDs chosen by the indexed queries.
function loadRuns(repo: Repo, ids: SQL) {
  const d = alias(roleDelegations, 'd')
  return repo.database
    .select({
      ...publicRunColumns,
      failureMessage: sql<null>`NULL`,
      parentRunId: d.parentRunId,
      rootId: d.rootUserMessageId,
      batchId: d.fanoutBatchId,
      fallback: sql<number>`${noParentAnswer}`,
    })
    .from(agentRuns)
    .innerJoin(d, eq(d.id, agentRuns.delegationId))
    .where(sql`agent_runs.id IN (${ids})`)
    .orderBy(desc(agentRuns.createdAt), desc(agentRuns.id))
    .all()
}

export function zeroOutputSpecialists(
  repo: Repo,
  sessionId: string,
  parentIds: ReadonlySet<string>,
  rootIds: string[],
  batchIds: string[],
) {
  // A parent has at most one turn's worth of delegations. Only parents without
  // a visible answer compete for the bounded root fallback.
  const runs = loadRuns(
    repo,
    sql`
    SELECT r.id FROM role_delegations d INDEXED BY role_delegations_session_parent_ordinal_idx
    CROSS JOIN agent_runs r ON ${terminalSpecialist}
    WHERE d.session_id=${sessionId} AND d.parent_run_id IN (SELECT value FROM json_each(${JSON.stringify([...parentIds])}))
    UNION ALL
    SELECT id FROM (
      SELECT r.id,row_number() OVER (PARTITION BY d.root_user_message_id
        ORDER BY CASE WHEN d.fanout_batch_id IS NULL THEN 0 ELSE 1 END,r.created_at DESC,r.id DESC) AS position
      FROM role_delegations d INDEXED BY role_delegations_session_root_ordinal_idx
      CROSS JOIN agent_runs r ON ${terminalSpecialist}
      WHERE d.session_id=${sessionId} AND d.root_user_message_id IN (SELECT value FROM json_each(${JSON.stringify(rootIds)}))
        AND ${noParentAnswer}
    ) WHERE position<=${CONVERSATION_PAGE_ITEMS + 1}
    UNION ALL
    SELECT r.id FROM role_delegations d INDEXED BY role_delegations_fanout_batch_idx
    CROSS JOIN agent_runs r ON ${terminalSpecialist}
    WHERE d.session_id=${sessionId} AND d.fanout_batch_id IS NOT NULL
      AND d.fanout_batch_id IN (SELECT value FROM json_each(${JSON.stringify(batchIds)}))
  `,
  )
  const byId = new Map(runs.map((r) => [r.id, r]))
  const byParent = Map.groupBy(runs, (r) => r.parentRunId)
  const byRoot = Map.groupBy(
    runs.filter((r) => r.fallback),
    (r) => r.rootId,
  )
  // A batch supplement can also match a fallback root. Keep that root's
  // candidate window independent of which other messages share this page.
  for (const [root, group] of byRoot) {
    if (group.length <= CONVERSATION_PAGE_ITEMS + 1) continue
    const window = new Set(
      group
        .toSorted((a, b) => Number(!!a.batchId) - Number(!!b.batchId))
        .slice(0, CONVERSATION_PAGE_ITEMS + 1),
    )
    byRoot.set(
      root,
      group.filter((r) => window.has(r)),
    )
  }
  return { runs, byId, byParent, byRoot }
}

export function representedSpecialists(page: Messages) {
  return new Set(
    (page.fanoutBatches ?? []).flatMap((b) =>
      b.members.flatMap((m) => (m.specialistRunId ? [m.specialistRunId] : [])),
    ),
  )
}
