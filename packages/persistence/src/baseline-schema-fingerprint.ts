import type Database from 'better-sqlite3'

import { createHash } from 'node:crypto'

export const EXPECTED_BASELINE_MIGRATION_HASH =
  'f33f74e9fb2238f9d6d25474b7ddca3f885e8f47333339caf9b2edccb11272d6'
export const EXPECTED_BASELINE_MIGRATION_WHEN = 1798492723428

export const EXPECTED_BASELINE_SCHEMA_FINGERPRINT =
  '91322a26cec8989acc4befe1bd232a0f7e25dfd92707354ab8c838187cffd401'

// Keep quoted literals, predicates and trigger bodies intact. Only SQLite-owned
// objects and the separately verified baseline receipt are outside this digest.
export function computeSchemaFingerprint(sqlite: Database.Database): string {
  const shadows = {
    search_fts_config: 'k,v',
    search_fts_data: 'id,block',
    search_fts_docsize: 'id,sz',
    search_fts_idx: 'segid,term,pgno',
  }
  const exists = sqlite.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
  for (const [name, columns] of Object.entries(shadows)) {
    if (
      !exists.get(name) ||
      sqlite
        .prepare('SELECT name FROM pragma_table_info(?) ORDER BY cid')
        .pluck()
        .all(name)
        .join(',') !== columns
    )
      throw new Error('Invalid FTS shadow table: ' + name)
    sqlite.prepare(`SELECT 1 FROM ${name} LIMIT 1`).get()
  }
  const wr = sqlite
    .prepare(
      "SELECT wr FROM pragma_table_list WHERE schema='main' AND name='search_fts_data' LIMIT 1",
    )
    .pluck()
    .get()
  if (wr !== 0) throw new Error('Expected search_fts_data to be a rowid table.')
  sqlite.prepare('SELECT 1 FROM search_fts LIMIT 1').get()
  const hash = createHash('sha256')
  const rows = sqlite
    .prepare<[], { type: string; name: string; tbl_name: string; sql: string | null }>(`
    SELECT type,name,tbl_name,CASE WHEN octet_length(sql)<=1048576 THEN sql END AS sql
    FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'
      AND NOT (type = 'table' AND name IN ('__drizzle_migrations','search_fts_config','search_fts_data','search_fts_docsize','search_fts_idx'))
    ORDER BY type,name LIMIT 4097`)
    .iterate()
  let count = 0
  for (const row of rows) {
    if (++count > 4096 || !row.sql) throw new Error('Invalid baseline schema object.')
    hash.update(
      JSON.stringify([row.type, row.name, row.tbl_name, row.sql.trim().replaceAll('\r\n', '\n')]),
    )
  }
  return hash.digest('hex')
}
