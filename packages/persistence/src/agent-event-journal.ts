import { sql } from 'drizzle-orm'

import { lazyStatement, type PactDrizzleDatabase } from './drizzle-database.js'
import { agentEventJournal } from './schema/index.js'

type EventFact = Omit<typeof agentEventJournal.$inferInsert, 'sequence'>

function insertEvent(
  database: Pick<PactDrizzleDatabase, 'insert'>,
  event: { [K in keyof EventFact]: string | ReturnType<typeof sql.placeholder> },
) {
  return database
    .insert(agentEventJournal)
    .values({
      ...event,
      sequence: sql<number>`(SELECT coalesce(max(${agentEventJournal.sequence}), -1) + 1
        FROM ${agentEventJournal} WHERE ${agentEventJournal.sessionId} = ${event.sessionId})`,
    })
    .returning({ sequence: agentEventJournal.sequence })
}

export function prepareAgentEvent(database: PactDrizzleDatabase) {
  const statement = lazyStatement(() =>
    insertEvent(database, {
      sessionId: sql.placeholder('sessionId'),
      runId: sql.placeholder('runId'),
      eventType: sql.placeholder('eventType'),
      payload: sql.placeholder('payload'),
      createdAt: sql.placeholder('createdAt'),
    }),
  )
  return (event: EventFact) => {
    const row = statement().get(event)
    if (!row) throw new Error('The Event Journal fact was not appended.')
    return row.sequence
  }
}

/** Allocate at insertion, so a nested fact cannot consume a caller's reserved sequence. */
export function appendAgentEvent(
  database: Pick<PactDrizzleDatabase, 'insert'>,
  event: EventFact,
): number {
  const row = insertEvent(database, event).get()
  if (!row) throw new Error('The Event Journal fact was not appended.')
  return row.sequence
}
