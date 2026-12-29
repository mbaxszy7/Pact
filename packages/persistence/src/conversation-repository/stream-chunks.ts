import { sql } from 'drizzle-orm'

import type { PactDrizzleDatabase } from '../drizzle-database.js'

import {
  conversationMessages as messages,
  agentRunActivities as activities,
} from '../schema/index.js'

const capacity = 8192
type Kind = 'message' | 'activity'
type Db = Pick<PactDrizzleDatabase, 'get' | 'run' | 'all'>

// The prefix always covers the 2048-codepoint preview. Full reads are used
// only behind a logical byte limit or at a terminal transition.
export const messageBytes = sql<number>`coalesce(nullif(${messages.contentBytes},0),octet_length(${messages.content}))`
export const activityBytes = sql<number>`coalesce(nullif(${activities.detailBytes},0),octet_length(${activities.detail}),0)`
export const messageText = sql<string>`CASE WHEN ${messages.contentBytes}>octet_length(${messages.content})
 THEN ${messages.content} || (SELECT group_concat(text,'') FROM (SELECT text FROM conversation_message_chunks WHERE message_id="conversation_messages"."id" ORDER BY offset))
 ELSE ${messages.content} END`
export const activityText = sql<
  string | null
>`CASE WHEN ${activities.detailBytes}>octet_length(${activities.detail})
 THEN ${activities.detail} || (SELECT group_concat(text,'') FROM (SELECT text FROM agent_run_activity_chunks WHERE activity_id="agent_run_activities"."id" ORDER BY offset))
 ELSE ${activities.detail} END`

export function inlineMessage(content: string) {
  return { content, contentBytes: Buffer.byteLength(content), contentChars: content.length }
}
const storage = {
  message: {
    parent: sql.raw('conversation_messages'),
    table: sql.raw('conversation_message_chunks'),
    key: sql.raw('message_id'),
    column: sql.raw('content'),
  },
  activity: {
    parent: sql.raw('agent_run_activities'),
    table: sql.raw('agent_run_activity_chunks'),
    key: sql.raw('activity_id'),
    column: sql.raw('detail'),
  },
}

// Caller writes the parent first (including on first delta), in the same transaction.
export function planAppend(
  prefix: string | undefined,
  bytes: number,
  chars: number,
  delta: string,
) {
  const nextBytes =
    (prefix === undefined ? bytes : Buffer.byteLength(prefix)) + Buffer.byteLength(delta)
  let inline = prefix
  let tail = delta
  if (prefix !== undefined) {
    const combined = prefix + delta
    if (nextBytes <= capacity) {
      inline = combined
      tail = ''
    } else {
      let end = 0,
        used = 0
      for (const point of combined) {
        used += Buffer.byteLength(point)
        if (used > capacity) break
        end += point.length
      }
      inline = combined.slice(0, end)
      tail = combined.slice(end)
    }
  }
  return { inline, bytes: nextBytes, chars: (prefix?.length ?? chars) + delta.length, tail }
}

export function writeTail(db: Db, kind: Kind, id: string, plan: ReturnType<typeof planAppend>) {
  if (!plan.tail) return
  const { table, key, column, parent } = storage[kind]
  const last = db.get<{
    offset: number
    text: string
    endBytes: number
  }>(sql`SELECT offset,text,end_bytes endBytes FROM ${table}
 WHERE ${key}=${id} ORDER BY offset DESC LIMIT 1`)
  let text = plan.tail
  let offset = plan.chars - text.length
  let bytes = plan.bytes - Buffer.byteLength(text)
  // Activity cursors count code points, message offsets count UTF-16 units.
  if (kind === 'activity' && (!last || last.text.length === capacity)) {
    offset = last
      ? last.offset + Array.from(last.text).length
      : Array.from(
          plan.inline ??
            db.get<{ prefix: string }>(sql`SELECT ${column} prefix FROM ${parent} WHERE id=${id}`)
              .prefix,
        ).length
  }
  if (last) {
    if (last.endBytes !== bytes) throw new Error('Non-contiguous stream tail.')
    if (last.text.length < capacity) {
      text = last.text + text
      offset = last.offset
      bytes -= Buffer.byteLength(last.text)
    }
  }
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + capacity, text.length)
    if (end < text.length && /[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end--
    const part = text.slice(start, end)
    bytes += Buffer.byteLength(part)
    db.run(sql`INSERT INTO ${table}(${key},offset,end_bytes,text) VALUES (${id},${offset},${bytes},${part})
     ON CONFLICT(${key},offset) DO UPDATE SET text=excluded.text,end_bytes=excluded.end_bytes`)
    offset += kind === 'activity' ? Array.from(part).length : part.length
    start = end
  }
}

export function materializeStream(
  db: Pick<PactDrizzleDatabase, 'run' | 'select'>,
  kind: Kind,
  id: string,
  scope: 'run' | 'item' = 'run',
) {
  const { table, key, parent, column } = storage[kind]
  const where = scope === 'run' ? sql`run_id=${id}` : sql`id=${id}`
  const updated =
    db.run(sql`UPDATE ${parent} SET ${column}=${column} || (SELECT group_concat(text,'') FROM
 (SELECT text FROM ${table} WHERE ${key}=${parent}.id ORDER BY offset))
 WHERE ${where} AND EXISTS (SELECT 1 FROM ${table} WHERE ${key}=${parent}.id)`)
  if (updated.changes) {
    const bytes = kind === 'message' ? sql.raw('content_bytes') : sql.raw('detail_bytes')
    if (
      db
        .select({ id: sql`id` })
        .from(parent)
        .where(sql`${where} AND EXISTS (SELECT 1 FROM ${table} WHERE ${key}=${parent}.id)
 AND ${bytes} IS NOT octet_length(CAST(${column} AS BLOB))`)
        .limit(1)
        .get()
    )
      throw new Error('Materialized stream byte count mismatch.')
    db.run(sql`DELETE FROM ${table} WHERE ${key} IN (SELECT id FROM ${parent} WHERE ${where})`)
  }
}

export function materializeRun(db: Pick<PactDrizzleDatabase, 'run' | 'select'>, runId: string) {
  materializeStream(db, 'message', runId)
  materializeStream(db, 'activity', runId)
}

// Seek to the chunk containing the requested offset and read at most one
// page plus a lookahead. No scan from the beginning on subsequent pages.
export function streamRange(
  db: Db,
  kind: Kind,
  id: string,
  prefix: string,
  start: number,
  count: number,
) {
  const { table, key } = storage[kind]
  const rows = db.all<{
    offset: number
    text: string
  }>(sql`SELECT offset,text FROM ${table} WHERE ${key}=${id}
 AND offset>=coalesce((SELECT max(offset) FROM ${table} WHERE ${key}=${id} AND offset<=${start}),0)
 AND offset<=${start + count} ORDER BY offset`)
  const first = rows[0]?.offset ?? 0
  const skip = first <= start ? first : 0
  const raw = (skip ? '' : prefix) + rows.map((r) => r.text).join('')
  const units = kind === 'activity' ? Array.from(raw) : raw
  const pos = start - skip
  if (pos > units.length) throw new Error('Body offset is invalid.')
  let end = pos + count
  if (
    typeof units === 'string' &&
    end < units.length &&
    /[\uD800-\uDBFF]/u.test(units.charAt(end - 1))
  )
    end--
  return {
    text: typeof units === 'string' ? units.slice(pos, end) : units.slice(pos, end).join(''),
    more: end < units.length,
  }
}

export const hasMessageChunks = sql<number>`(${messages.contentBytes} > octet_length(${messages.content}))`

/** Complete a zero-based byte window after the parent's SQL substr. Decode only after joining. */
export function readMessageByteWindow(
  db: Pick<Db, 'all'>,
  id: string,
  offset: number,
  count: number,
  inline: Buffer,
): Buffer {
  if (inline.length >= count) return inline
  const result = Buffer.allocUnsafe(count)
  let written = inline.copy(result)
  while (written < count) {
    const parts = db.all<{ endBytes: number; part: Buffer }>(sql`
      SELECT end_bytes endBytes, CAST(text AS BLOB) part FROM conversation_message_chunks
      WHERE message_id=${id} AND end_bytes>${offset + written}
      ORDER BY end_bytes LIMIT 16`)
    if (!parts.length) break
    for (const { endBytes, part } of parts) {
      const start = offset + written - (endBytes - part.length)
      if (start < 0 || start >= part.length) throw new Error('Non-contiguous message window.')
      written += part.copy(result, written, start)
      if (written === count) break
    }
  }
  return result.subarray(0, written)
}
