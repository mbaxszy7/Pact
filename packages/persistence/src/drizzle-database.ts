import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'

import type { schema } from './schema/index.js'

export type PactDrizzleDatabase = BetterSQLite3Database<typeof schema>
export type PactDrizzleTransaction = Parameters<
  Parameters<PactDrizzleDatabase['transaction']>[0]
>[0]

/** A fixed template belongs to one connection; rows and parameters are never cached. */
export function lazyStatement<T>(build: () => { toSQL(): { sql: string }; prepare(): T }): () => T {
  let statement: T | undefined
  return () => {
    if (statement === undefined) {
      const query = build()
      if (Buffer.byteLength(query.toSQL().sql) > 8192)
        throw new Error('A fixed source query exceeds its SQL byte bound.')
      statement = query.prepare()
    }
    return statement
  }
}
