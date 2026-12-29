// Temporary W2.4 test suite. Delete alongside scripts/one-time-baseline-cutover.mjs after both machines finish cutover.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { runBaselineCutover, sameFilesystemPath } from './one-time-baseline-cutover.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = dirname(here)
const persistenceRequire = createRequire(join(root, 'packages/persistence/package.json'))
const Database = persistenceRequire('better-sqlite3')
const migrationsFolder = join(root, 'packages/persistence/drizzle')
const cutoverScript = join(here, 'one-time-baseline-cutover.mjs')

const journalAt953e4cc0 = JSON.parse(
  execFileSync('git', ['show', '953e4cc0:packages/persistence/drizzle/meta/_journal.json'], {
    cwd: root,
    encoding: 'utf8',
  }),
)
const sqlCache = new Map()

function readLegacyMigration(entry) {
  let cached = sqlCache.get(entry.tag)
  if (!cached) {
    const source = execFileSync(
      'git',
      ['show', `953e4cc0:packages/persistence/drizzle/${entry.tag}.sql`],
      { cwd: root, encoding: 'utf8' },
    ).replaceAll('\r\n', '\n')
    cached = {
      hash: createHash('sha256').update(source).digest('hex'),
      statements: source
        .split('--> statement-breakpoint')
        .map((s) => s.trim())
        .filter(Boolean),
    }
    sqlCache.set(entry.tag, cached)
  }
  return cached
}

function createLegacyDb(dir, targetVersion = 156) {
  const filePath = join(dir, 'pact.sqlite')
  const db = new Database(filePath)
  db.pragma('foreign_keys = ON')
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = FULL')
  db.exec(
    'CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)',
  )
  const insert = db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)')
  for (let i = 0; i <= targetVersion; i += 1) {
    const entry = journalAt953e4cc0.entries[i]
    const { hash, statements } = readLegacyMigration(entry)
    db.transaction(() => {
      for (const stmt of statements) db.exec(stmt)
      insert.run(hash, entry.when)
    })()
  }
  return { filePath, db }
}

function seedBaselineEntities(db, { version = 156, windowsPaths = false } = {}) {
  const now = '2026-12-28T12:00:00.000Z'
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const userMsg1 = randomUUID()
  const assistantMsg1 = randomUUID()
  const userMsg2 = randomUUID()
  const assistantMsg2 = randomUUID()
  const run1 = randomUUID()
  const run2 = randomUUID()
  const docId = randomUUID()
  const worktreeId = randomUUID()
  const removedWtId = randomUUID()
  const dirPath = windowsPaths ? 'C:\\Users\\alice\\repos\\TargetApp' : '/tmp/pact-cutover-repo'
  const managedRoot = windowsPaths
    ? 'C:\\Users\\alice\\AppData\\Roaming\\Pact\\worktrees'
    : '/tmp/pact-cutover-wt'
  const activeWtPath = windowsPaths ? `${managedRoot}\\w1234abcd` : `${managedRoot}/w1234abcd`
  const removedWtPath = windowsPaths
    ? `${managedRoot}\\pact-12345678\\wt-old`
    : `${managedRoot}/pact-12345678/wt-old`

  db.prepare(
    "INSERT INTO projects(id,name,directory_path,kind,created_at) VALUES (?,?,?,'git',?)",
  ).run(projectId, 'Cutover Repo', dirPath, now)

  db.prepare(
    `INSERT INTO session_worktrees(id,project_id,canonical_path,branch_name,base_ref,base_commit_oid,status,created_at,updated_at,layout_version,managed_root,checkout_top_level)
     VALUES (?,?,?,?,?,?,'active',?,?,'flat-v2',?,?)`,
  ).run(
    worktreeId,
    projectId,
    activeWtPath,
    'feat/cutover',
    'main',
    'a'.repeat(40),
    now,
    now,
    managedRoot,
    activeWtPath,
  )
  db.prepare(
    `INSERT INTO session_worktrees(id,project_id,canonical_path,branch_name,base_ref,base_commit_oid,status,created_at,updated_at,removed_at,layout_version,managed_root,checkout_top_level)
     VALUES (?,?,?,?,?,?,'removed',?,?,?,'legacy',?,?)`,
  ).run(
    removedWtId,
    projectId,
    removedWtPath,
    'old-branch',
    'main',
    'b'.repeat(40),
    now,
    now,
    now,
    managedRoot,
    removedWtPath,
  )

  db.prepare(
    `INSERT INTO sessions(id,project_id,title,status,settings_revision,next_message_sequence,workspace_generation,worktree_id,created_at,updated_at)
     VALUES (?,?,'Cutover Session','idle',1,4,7,?,?,?)`,
  ).run(sessionId, projectId, worktreeId, now, now)

  if (version >= 152) {
    db.prepare(
      `INSERT INTO session_settings_revisions(session_id,revision,lead_agent_id,lead_speed,lead_permission_mode,lead_capability,lead_instructions,pinned_skills_json,created_at)
       VALUES (?,1,'claude','native','ask','write','','[]',?)`,
    ).run(sessionId, now)
    db.prepare(
      `INSERT INTO session_roles(id,session_id,slug,display_name,specialty,agent_id,speed,capability,instructions,pinned_skills_json,is_builtin,created_at,updated_at)
       VALUES ('builtin:advisor',?,'advisor','Chief Advisor','Architecture review','codex','native','read_only','','[]',1,?,?)`,
    ).run(sessionId, now, now)
  } else {
    db.prepare(
      `INSERT INTO session_settings_revisions(session_id,revision,lead_agent_id,lead_speed,lead_permission_mode,lead_capability,lead_instructions,created_at)
       VALUES (?,1,'claude','native','ask','write','',?)`,
    ).run(sessionId, now)
    db.prepare(
      `INSERT INTO session_roles(id,session_id,slug,display_name,specialty,agent_id,speed,capability,instructions,is_builtin,created_at,updated_at)
       VALUES ('builtin:advisor',?,'advisor','Chief Advisor','Architecture review','codex','native','read_only','',1,?,?)`,
    ).run(sessionId, now, now)
  }

  // Seed messages with multi-byte Unicode + astral emoji.
  const assistantText1 = 'First answer with 中文 & 🚀 emoji.'
  const assistantText2 = 'Second answer with overlapping workspace changes.'
  db.prepare(
    `INSERT INTO conversation_messages(id,session_id,role,content,state,sequence,created_at,updated_at)
     VALUES (?,?,'user','Hello Pact', 'complete',0,?,?)`,
  ).run(userMsg1, sessionId, now, now)
  db.prepare(
    `INSERT INTO conversation_messages(id,session_id,role,content,state,sequence,created_at,updated_at)
     VALUES (?,?,'user','Second prompt', 'complete',2,?,?)`,
  ).run(userMsg2, sessionId, now, now)

  // Explicit non-contiguous >32-bit rowid + tied created_at to verify rowid preservation (R42).
  const runRowId1 = 10n
  const runRowId2 = 5_000_000_012n
  const summary1 = JSON.stringify({
    id: run1,
    runId: run1,
    sessionId,
    projectId,
    agentId: 'claude',
    state: 'ready',
    revision: 2,
    preCheckpointId: null,
    postCheckpointId: null,
    fileCount: 2,
    undoableFileCount: 0,
    additions: 10,
    deletions: 3,
    countsAvailable: true,
    undoUnavailableReason:
      'Another Session or Run overlapped this workspace during this round. Inspect Git directly before reverting.',
    effectsUncertain: false,
    createdAt: now,
    finalizedAt: now,
  })
  const summary2 = JSON.stringify({
    id: run2,
    runId: run2,
    sessionId,
    projectId,
    agentId: 'claude',
    state: 'ready',
    revision: 2,
    preCheckpointId: null,
    postCheckpointId: null,
    fileCount: 1,
    undoableFileCount: 1,
    additions: 4,
    deletions: 1,
    countsAvailable: true,
    undoUnavailableReason: null,
    effectsUncertain: false,
    createdAt: now,
    finalizedAt: now,
  })
  db.prepare(
    `INSERT INTO agent_runs(rowid,id,session_id,user_message_id,agent_id,status,attempt_count,settings_revision,permission_mode,role_id,role_capability,role_persistence,turn_write_access,context_mode,native_effects_state,workspace_changes_json,created_at,updated_at)
     VALUES (?,?,?,?,?,'completed',1,1,'ask','lead','write','persistent','write','incremental_handoff','settled',?,?,?)`,
  ).run(runRowId1, run1, sessionId, userMsg1, 'claude', summary1, now, now)
  db.prepare(
    `INSERT INTO agent_runs(rowid,id,session_id,user_message_id,agent_id,status,attempt_count,settings_revision,permission_mode,role_id,role_capability,role_persistence,turn_write_access,context_mode,native_effects_state,workspace_changes_json,created_at,updated_at)
     VALUES (?,?,?,?,?,'completed',1,1,'ask','lead','write','persistent','write','incremental_handoff','settled',?,?,?)`,
  ).run(runRowId2, run2, sessionId, userMsg2, 'claude', summary2, now, now)

  db.prepare(
    `INSERT INTO conversation_messages(id,session_id,run_id,role,reply_to_message_id,agent_id,role_id,content,state,sequence,created_at,updated_at)
     VALUES (?,?,?,'assistant',?,'claude','lead',?,'complete',1,?,?)`,
  ).run(assistantMsg1, sessionId, run1, userMsg1, assistantText1, now, now)
  db.prepare(
    `INSERT INTO conversation_messages(id,session_id,run_id,role,reply_to_message_id,agent_id,role_id,content,state,sequence,created_at,updated_at)
     VALUES (?,?,?,'assistant',?,'claude','lead',?,'complete',3,?,?)`,
  ).run(assistantMsg2, sessionId, run2, userMsg2, assistantText2, now, now)

  // Activity with Unicode detail.
  db.prepare(
    `INSERT INTO agent_run_activities(id,session_id,run_id,agent_id,native_id,kind,title,status,detail,sequence,created_at,updated_at)
     VALUES (?,?,?,'claude','r1','reasoning','Reasoning','completed','Step 1 🚀 reasoning detail',0,?,?)`,
  ).run(randomUUID(), sessionId, run1, now, now)

  // Native contexts (bound to active thread).
  db.prepare(
    `INSERT INTO native_agent_contexts(session_id,agent_id,role_id,native_session_id,binding_generation,state,updated_at)
     VALUES (?,'claude','lead','claude-thread-live-1',1,'active',?)`,
  ).run(sessionId, now)

  // Workspace change sets covering historical reason->code mappings + NULL parity.
  db.prepare(
    `INSERT INTO workspace_change_sets(id,run_id,session_id,project_id,agent_id,root,state,file_count,additions,deletions,undo_unavailable_reason,effects_uncertain,created_at,finalized_at,revision,workspace_generation)
     VALUES (?,?,?,?,'claude',?,'ready',2,10,3,'Another Session or Run overlapped this workspace during this round.',0,?,?,2,7)`,
  ).run(run1, run1, sessionId, projectId, activeWtPath, now, now)
  db.prepare(
    `INSERT INTO workspace_change_sets(id,run_id,session_id,project_id,agent_id,root,state,file_count,additions,deletions,undo_unavailable_reason,effects_uncertain,created_at,finalized_at,revision,workspace_generation)
     VALUES (?,?,?,?,'claude',?,'ready',1,4,1,NULL,0,?,?,2,7)`,
  ).run(run2, run2, sessionId, projectId, activeWtPath, now, now)

  // Markdown projection pages (raw JSON -> zstd tree_blob).
  const mdHash = createHash('sha256').update(assistantText1).digest('hex')
  const mdTree = {
    type: 'root',
    children: [
      {
        type: 'element',
        tagName: 'p',
        children: [{ type: 'text', value: assistantText1 }],
      },
    ],
  }
  db.prepare(
    `INSERT INTO conversation_body_inputs(id,session_id,client_message_id,owner_key,purpose,source_run_id,committed_message_id,hash,bytes,chars,parts,sealed,projection_basis,projection_pages,created_at,updated_at)
     VALUES (?,?,?,'local','answer',?,?,?,?,?,1,1,'markdown-visible-v2',1,?,?)`,
  ).run(
    docId,
    sessionId,
    randomUUID(),
    run1,
    assistantMsg1,
    mdHash,
    Buffer.byteLength(assistantText1, 'utf8'),
    assistantText1.length,
    now,
    now,
  )
  db.prepare(
    `INSERT INTO conversation_body_parts(input_id,offset,end_bytes,text) VALUES (?,0,?,?)`,
  ).run(docId, Buffer.byteLength(assistantText1, 'utf8'), assistantText1)
  db.prepare(
    `INSERT INTO collaboration_markdown_pages(document_id,ordinal,visible_start,visible_end,tree_json,visible_text)
     VALUES (?,0,0,?,?,?)`,
  ).run(docId, assistantText1.length, JSON.stringify(mdTree), assistantText1)

  // Anchored comment (valid markdown-visible-v2).
  db.prepare(
    `INSERT INTO anchored_comments(id,session_id,position,anchor_json,body,created_at,updated_at)
     VALUES (?,?,0,?,'Check emoji offset',?,?)`,
  ).run(
    randomUUID(),
    sessionId,
    JSON.stringify({
      type: 'message',
      messageId: assistantMsg1,
      contentHash: mdHash,
      textBasis: 'markdown-visible-v2',
      startOffset: 0,
      endOffset: 12,
      quote: assistantText1.slice(0, 12),
    }),
    now,
    now,
  )

  // Search document (Unicode + Chinese text).
  db.prepare(
    `INSERT INTO search_documents(entity_kind,entity_id,project_id,session_id,message_id,message_sequence,run_id,title,subtitle,body_text,updated_at)
     VALUES ('message',?,?,?,?,1,?,'Cutover Session','assistant',?,?)`,
  ).run(assistantMsg1, projectId, sessionId, assistantMsg1, run1, assistantText1, now)

  return {
    now,
    projectId,
    sessionId,
    userMsg1,
    assistantMsg1,
    assistantText1,
    run1,
    run2,
    runRowId1,
    runRowId2,
    docId,
    mdTree,
    worktreeId,
    removedWtId,
    dirPath,
    activeWtPath,
    removedWtPath,
  }
}

void test('W2.4 cuts over a 0156 Windows-path WAL DB losslessly, preserves 64-bit rowids & zstd markdown, skips dead legacy lease, and rejects repeat --apply', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pact-w2-4-0156-'))
  try {
    const { filePath, db } = createLegacyDb(dir, 156)
    const ids = seedBaselineEntities(db, { version: 156, windowsPaths: true })

    // Add a proven-dead legacy lease (idle, settled run) and a valid settled lease.
    db.prepare(
      `INSERT INTO workspace_write_leases(token,session_id,checkout_id,canonical_root,git_common_dir,run_id,effect_run_id,prior_run_id,recording,created_at)
       VALUES ('legacy:old-token',?,'chk-1',?,?,?,NULL,NULL,0,?)`,
    ).run(ids.sessionId, ids.activeWtPath, `${ids.dirPath}\\.git`, ids.run1, ids.now)
    db.prepare(
      `INSERT INTO workspace_write_leases(token,session_id,checkout_id,canonical_root,git_common_dir,run_id,effect_run_id,prior_run_id,recording,created_at)
       VALUES ('active-settled-token',?,'chk-1',?,?,?,NULL,NULL,0,?)`,
    ).run(ids.sessionId, ids.activeWtPath, `${ids.dirPath}\\.git`, ids.run2, ids.now)

    // Add a terminal collaboration_tasks row with retired keys (rolePolicy/stageRoles) that must be canonicalized cleanly.
    const taskId = randomUUID()
    const taskState = {
      protocol: 'native-workflow-v1',
      id: taskId,
      sessionId: ids.sessionId,
      kind: 'plan',
      revision: 3,
      owner: 'claude',
      reviewer: 'codex',
      rolePolicy: 'split-stages-v1',
      stageRoles: {
        version: 'task-stage-roles-v1',
        revision: 0,
        planAuthor: 'claude',
        planReviewer: 'codex',
        codeAuthor: 'codex',
        codeReviewer: 'claude',
      },
      task: 'Migrate DB safely',
      taskDocument: {
        id: ids.docId,
        sha256: createHash('sha256').update(ids.assistantText1).digest('hex'),
        bytes: Buffer.byteLength(ids.assistantText1, 'utf8'),
        chars: ids.assistantText1.length,
      },
      taskMessageId: ids.userMsg1,
      latestUserMessageId: ids.userMsg1,
      stage: 'plan',
      actor: 'claude',
      status: 'complete',
      automation: 'paused',
      runId: ids.run1,
      inputSequence: 1,
      handledInputSequence: 1,
      planVersion: 0,
      discussionRounds: 1,
      reviewCycles: 0,
      repairAttempts: 0,
      openMode: false,
    }
    db.prepare(
      `INSERT INTO collaboration_tasks(id,session_id,state_json,input_sequence,active,updated_at)
       VALUES (?,?,?,1,0,?)`,
    ).run(taskId, ids.sessionId, JSON.stringify(taskState), ids.now)

    // Keep WAL file non-empty before closing so WAL cutover is genuinely exercised.
    db.close()

    const beforeEntries = readdirSync(dir).toSorted()
    const dry = await runBaselineCutover({ mode: 'dry-run', dbPath: filePath })
    assert.equal(dry.ok, true)
    assert.equal(dry.version, 156)
    assert.equal(dry.legacyLeases, 1)
    assert.equal(dry.canonicalized, 3) // 2 workspace_changes_json + 1 collaboration_tasks
    assert.deepEqual(dry.blockers, [])
    // Dry-run must not leave any files behind in source directory.
    assert.deepEqual(readdirSync(dir).toSorted(), beforeEntries)

    const applied = await runBaselineCutover({ mode: 'apply', dbPath: filePath })
    assert.equal(applied.ok, true)
    assert.equal(applied.committed, true)
    assert.deepEqual(applied.warnings, [])
    assert.match(applied.backupPath, /\.pre-cutover-\d{8}T\d{6}Z-[0-9a-f]{8}\.bak$/u)
    assert.equal(
      readdirSync(dir).some((name) => name.endsWith('-wal') || name.endsWith('-shm')),
      false,
    )

    // Verify backup is independently valid.
    const bak = new Database(applied.backupPath, { readonly: true, fileMustExist: true })
    assert.deepEqual(bak.pragma('integrity_check'), [{ integrity_check: 'ok' }])
    bak.close()

    // Verify converted DB details + exact 64-bit rowids + Windows paths + zstd markdown + production PactDatabase.open().
    const {
      PactDatabase,
      decodeMarkdownTree,
      computeSchemaFingerprint,
      EXPECTED_BASELINE_SCHEMA_FINGERPRINT,
    } = await import('../packages/persistence/src/index.ts')
    const raw = new Database(filePath, { readonly: true, fileMustExist: true })
    try {
      assert.equal(computeSchemaFingerprint(raw), EXPECTED_BASELINE_SCHEMA_FINGERPRINT)
      const runRowIds = raw
        .prepare('SELECT rowid, id FROM agent_runs ORDER BY rowid ASC')
        .safeIntegers()
        .all()
      assert.deepEqual(runRowIds, [
        { rowid: ids.runRowId1, id: ids.run1 },
        { rowid: ids.runRowId2, id: ids.run2 },
      ])
      const wcs1 = raw
        .prepare('SELECT undo_unavailable_code FROM workspace_change_sets WHERE id = ?')
        .get(ids.run1)
      const wcs2 = raw
        .prepare('SELECT undo_unavailable_code FROM workspace_change_sets WHERE id = ?')
        .get(ids.run2)
      assert.equal(wcs1.undo_unavailable_code, 'concurrent_write_overlap')
      assert.equal(wcs2.undo_unavailable_code, null)

      const leases = raw.prepare('SELECT token FROM workspace_write_leases').all()
      assert.deepEqual(leases, [{ token: 'active-settled-token' }])

      const mdRow = raw
        .prepare(
          'SELECT tree_blob, visible_text FROM collaboration_markdown_pages WHERE document_id = ?',
        )
        .get(ids.docId)
      assert.equal(Buffer.isBuffer(mdRow.tree_blob), true)
      assert.deepEqual(decodeMarkdownTree(mdRow.tree_blob), ids.mdTree)
      assert.equal(mdRow.visible_text, ids.assistantText1)

      const wt = raw
        .prepare('SELECT canonical_path, layout_version FROM session_worktrees WHERE id = ?')
        .get(ids.worktreeId)
      assert.deepEqual(wt, { canonical_path: ids.activeWtPath, layout_version: 'flat-v2' })
    } finally {
      raw.close()
    }

    const pact = await PactDatabase.open({ filePath, migrationsFolder })
    try {
      const session = pact.sessionRepository.find(ids.sessionId)
      assert.equal(session?.title, 'Cutover Session')
      const nativeCtx = pact.conversationRepository.nativeContext(ids.sessionId, 'claude', 'lead')
      assert.equal(nativeCtx?.nativeSessionId, 'claude-thread-live-1')
      const searchHits = pact.searchRepository.search({
        projectId: ids.projectId,
        query: '中文',
        includeArchived: true,
        limit: 5,
      })
      assert.ok(searchHits.hits.length >= 1)
    } finally {
      pact.close()
    }

    // Repeat --apply must fail closed with DATABASE_ALREADY_CUTOVER without mutating bytes.
    const beforeRepeatHash = createHash('sha256').update(readFileSync(filePath)).digest('hex')
    await assert.rejects(
      () => runBaselineCutover({ mode: 'apply', dbPath: filePath }),
      (err) => err?.code === 'DATABASE_ALREADY_CUTOVER',
    )
    const afterRepeatHash = createHash('sha256').update(readFileSync(filePath)).digest('hex')
    assert.equal(afterRepeatHash, beforeRepeatHash)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('W2.4 backfills 0150->baseline deltas including 0151 promotion defaults, 0152 pinned_skills_json, and 0155 fork workspace_generation from sessions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pact-w2-4-0150-'))
  try {
    const { filePath, db } = createLegacyDb(dir, 150)
    const ids = seedBaselineEntities(db, { version: 150 })
    const promoId = randomUUID()
    const forkId = randomUUID()
    db.prepare(
      `INSERT INTO worktree_promotion_operations(id,session_id,trigger_run_id,expected_workspace_generation,branch_slug,requested_dirty_mode,dirty_mode,native_call_id,status,created_at,updated_at)
       VALUES (?,?,?,7,'feat-cutover','auto','clean','call-1','continued',?,?)`,
    ).run(promoId, ids.sessionId, ids.run1, ids.now, ids.now)
    db.prepare(
      `INSERT INTO session_fork_operations(id,session_id,source_session_id,source_message_id,source_sequence,source_revision,settings_revision,full_consent_json,revision,ready,created_at)
       VALUES (?,?,?,?,1,'rev-1',1,'{}',1,1,?)`,
    ).run(forkId, ids.sessionId, ids.sessionId, ids.assistantMsg1, ids.now)
    db.prepare(
      `INSERT INTO native_fork_intents(operation_id,agent_id,source_json,state,native_session_id,native_work_state,updated_at)
       VALUES (?,'claude','{}','ready','claude-thread-live-1','settled',?)`,
    ).run(forkId, ids.now)
    db.close()

    const applied = await runBaselineCutover({ mode: 'apply', dbPath: filePath })
    assert.equal(applied.ok, true)
    assert.equal(applied.version, 150)

    const raw = new Database(filePath, { readonly: true, fileMustExist: true })
    try {
      const promo = raw
        .prepare(
          'SELECT operation_kind, source_worktree_id, exit_action, discard_changes FROM worktree_promotion_operations WHERE id = ?',
        )
        .get(promoId)
      assert.deepEqual(promo, {
        operation_kind: 'enter',
        source_worktree_id: null,
        exit_action: null,
        discard_changes: 0,
      })

      const fork = raw
        .prepare(
          'SELECT workspace_mode, workspace_generation FROM session_fork_operations WHERE id = ?',
        )
        .get(forkId)
      // Must be backfilled from sessions.workspace_generation (7), NOT hardcoded 0!
      assert.deepEqual(fork, { workspace_mode: 'main', workspace_generation: 7 })

      const role = raw
        .prepare("SELECT pinned_skills_json FROM session_roles WHERE id = 'builtin:advisor'")
        .get()
      assert.equal(role.pinned_skills_json, '[]')
    } finally {
      raw.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('W2.4 blocks unsafe states (writer lock, unconfirmed/legacy active lease, legacy role, retired anchor/table, abandoned body inputs unless explicitly pruned)', async () => {
  // 1. Writer lock blocks both dry-run and apply with DATABASE_IN_USE.
  {
    const dir = mkdtempSync(join(tmpdir(), 'pact-w2-4-lock-'))
    let writer
    try {
      const { filePath, db } = createLegacyDb(dir, 156)
      seedBaselineEntities(db, { version: 156 })
      db.close()
      writer = new Database(join(dir, '.pact-writer.sqlite'))
      writer.exec('BEGIN EXCLUSIVE')

      await assert.rejects(
        () => runBaselineCutover({ mode: 'dry-run', dbPath: filePath }),
        (err) => err?.code === 'DATABASE_IN_USE',
      )
      await assert.rejects(
        () => runBaselineCutover({ mode: 'apply', dbPath: filePath }),
        (err) => err?.code === 'DATABASE_IN_USE',
      )
    } finally {
      writer?.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // 2. Unconfirmed recording lease, legacy role, retired anchor, dead-table rows, and abandoned body inputs all block fail-closed.
  {
    const dir = mkdtempSync(join(tmpdir(), 'pact-w2-4-blockers-'))
    try {
      const { filePath, db } = createLegacyDb(dir, 156)
      const ids = seedBaselineEntities(db, { version: 156 })

      // Unconfirmed recording=1 legacy lease (must NOT be silently dropped!).
      db.prepare(
        `INSERT INTO workspace_write_leases(token,session_id,checkout_id,canonical_root,git_common_dir,run_id,effect_run_id,prior_run_id,recording,created_at)
         VALUES ('legacy:recording-live',?,'chk-1',?,?,?,NULL,NULL,1,?)`,
      ).run(ids.sessionId, ids.activeWtPath, `${ids.dirPath}/.git`, ids.run1, ids.now)

      // Legacy role_id in native_agent_contexts.
      db.prepare(
        `INSERT INTO native_agent_contexts(session_id,agent_id,role_id,native_session_id,binding_generation,state,updated_at)
         VALUES (?,'codex','legacy:codex','old-thread',1,'active',?)`,
      ).run(ids.sessionId, ids.now)

      // Retired markdown-visible-v1 anchor.
      db.prepare(
        `INSERT INTO anchored_comments(id,session_id,position,anchor_json,body,created_at,updated_at)
         VALUES (?,?,1,?,'Old v1 comment',?,?)`,
      ).run(
        randomUUID(),
        ids.sessionId,
        JSON.stringify({
          type: 'message',
          messageId: ids.assistantMsg1,
          contentHash: 'a'.repeat(64),
          textBasis: 'markdown-visible-v1',
          startOffset: 0,
          endOffset: 5,
          quote: 'First',
        }),
        ids.now,
        ids.now,
      )

      // Abandoned uncommitted body input.
      const abandonedId = randomUUID()
      db.prepare(
        `INSERT INTO conversation_body_inputs(id,session_id,client_message_id,owner_key,purpose,bytes,chars,parts,created_at,updated_at)
         VALUES (?,?,?,'local','answer',5,5,1,?,?)`,
      ).run(abandonedId, ids.sessionId, randomUUID(), ids.now, ids.now)
      db.prepare(
        `INSERT INTO conversation_body_parts(input_id,offset,end_bytes,text) VALUES (?,0,5,'draft')`,
      ).run(abandonedId)
      db.close()

      const dry = await runBaselineCutover({ mode: 'dry-run', dbPath: filePath })
      assert.equal(dry.ok, false)
      const codes = new Set(dry.blockers.map((b) => b.code))
      assert.ok(codes.has('UNCONFIRMED_LEASE'))
      assert.ok(codes.has('LEGACY_ROLE'))
      assert.ok(codes.has('INVALID_ANCHOR'))
      assert.ok(codes.has('ABANDONED_BODY_INPUTS'))

      await assert.rejects(
        () => runBaselineCutover({ mode: 'apply', dbPath: filePath }),
        (err) => err?.code === 'CUTOVER_BLOCKED',
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // 3. Explicit --prune-abandoned-body-inputs clears only abandoned body inputs and still passes Gate 4 strictly.
  {
    const dir = mkdtempSync(join(tmpdir(), 'pact-w2-4-prune-'))
    try {
      const { filePath, db } = createLegacyDb(dir, 156)
      const ids = seedBaselineEntities(db, { version: 156 })
      const abandonedId = randomUUID()
      db.prepare(
        `INSERT INTO conversation_body_inputs(id,session_id,client_message_id,owner_key,purpose,bytes,chars,parts,created_at,updated_at)
         VALUES (?,?,?,'local','answer',5,5,1,?,?)`,
      ).run(abandonedId, ids.sessionId, randomUUID(), ids.now, ids.now)
      db.prepare(
        `INSERT INTO conversation_body_parts(input_id,offset,end_bytes,text) VALUES (?,0,5,'draft')`,
      ).run(abandonedId)
      db.close()

      const blocked = await runBaselineCutover({ mode: 'dry-run', dbPath: filePath })
      assert.equal(blocked.ok, false)
      assert.deepEqual(
        blocked.blockers.map((b) => b.code),
        ['ABANDONED_BODY_INPUTS'],
      )

      const applied = await runBaselineCutover({
        mode: 'apply',
        dbPath: filePath,
        pruneAbandonedBodyInputs: true,
      })
      assert.equal(applied.ok, true)
      assert.equal(applied.committed, true)
      assert.equal(applied.abandonedBodyInputs, 1)
      assert.equal(applied.abandonedBodyParts, 1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

void test('W2.4 CLI bootstraps via plain node -> ELECTRON_RUN_AS_NODE + tsx end-to-end', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pact-w2-4-cli-'))
  try {
    const { filePath, db } = createLegacyDb(dir, 155)
    seedBaselineEntities(db, { version: 155 })
    db.close()

    const cleanEnv = { ...process.env }
    delete cleanEnv.ELECTRON_RUN_AS_NODE
    delete cleanEnv.PACT_CUTOVER_BOOTSTRAPPED

    const dryOut = JSON.parse(
      execFileSync('node', [cutoverScript, '--dry-run', '--db', filePath], {
        cwd: root,
        env: cleanEnv,
        encoding: 'utf8',
      }),
    )
    assert.equal(dryOut.ok, true)
    assert.equal(dryOut.version, 155)

    const applyOut = JSON.parse(
      execFileSync('node', [cutoverScript, '--apply', '--db', filePath], {
        cwd: root,
        env: cleanEnv,
        encoding: 'utf8',
      }),
    )
    assert.equal(applyOut.ok, true)
    assert.equal(applyOut.committed, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('W2.4 Finding #1: preserves uncheckpointed non-empty WAL both without -shm and with -shm without SQLITE_READONLY_RECOVERY', async () => {
  await Promise.all(
    [false, true].map(async (includeShm) => {
      const srcDir = mkdtempSync(join(tmpdir(), 'pact-w2-4-wal-src-'))
      const workDir = mkdtempSync(join(tmpdir(), 'pact-w2-4-wal-work-'))
      let reader
      try {
        const { filePath: srcPath, db } = createLegacyDb(srcDir, 156)
        const ids = seedBaselineEntities(db, { version: 156 })
        // Keep a concurrent reader + disable autocheckpoint so new WAL frames remain uncheckpointed.
        db.pragma('wal_autocheckpoint = 0')
        reader = new Database(srcPath, { readonly: true, fileMustExist: true })
        reader.prepare('SELECT count(*) FROM sessions').get()
        const walMsgId = randomUUID()
        db.prepare(
          `INSERT INTO conversation_messages(id,session_id,role,content,state,sequence,created_at,updated_at)
           VALUES (?,?,'user','Uncheckpointed WAL message 🚀','complete',4,?,?)`,
        ).run(walMsgId, ids.sessionId, ids.now, ids.now)
        db.prepare('UPDATE sessions SET next_message_sequence = 5 WHERE id = ?').run(ids.sessionId)
        db.close()

        // Copy pact.sqlite + non-empty -wal (and optionally -shm) into workDir BEFORE closing reader.
        const workPath = join(workDir, 'pact.sqlite')
        copyFileSync(srcPath, workPath)
        copyFileSync(`${srcPath}-wal`, `${workPath}-wal`)
        if (includeShm) copyFileSync(`${srcPath}-shm`, `${workPath}-shm`)
        reader.close()
        reader = undefined

        assert.ok(lstatSync(`${workPath}-wal`).size > 0, 'Expected genuine non-empty -wal file')
        assert.equal(Boolean(lstatSync(`${workPath}-shm`, { throwIfNoEntry: false })), includeShm)

        const beforeEntries = readdirSync(workDir).toSorted()
        const dry = await runBaselineCutover({ mode: 'dry-run', dbPath: workPath })
        assert.equal(dry.ok, true)
        assert.deepEqual(readdirSync(workDir).toSorted(), beforeEntries)
        assert.ok(lstatSync(`${workPath}-wal`).size > 0)

        const applied = await runBaselineCutover({ mode: 'apply', dbPath: workPath })
        assert.equal(applied.ok, true)
        assert.equal(applied.committed, true)
        assert.equal(
          readdirSync(workDir).some((n) => n.endsWith('-wal') || n.endsWith('-shm')),
          false,
        )

        const verify = new Database(workPath, { readonly: true, fileMustExist: true })
        try {
          const msg = verify
            .prepare(
              'SELECT content, content_bytes, content_chars FROM conversation_messages WHERE id = ?',
            )
            .get(walMsgId)
          assert.equal(msg?.content, 'Uncheckpointed WAL message 🚀')
          assert.equal(
            msg?.content_bytes,
            Buffer.byteLength('Uncheckpointed WAL message 🚀', 'utf8'),
          )
          assert.equal(msg?.content_chars, 'Uncheckpointed WAL message 🚀'.length)
        } finally {
          verify.close()
        }
      } finally {
        reader?.close()
        rmSync(srcDir, { recursive: true, force: true })
        rmSync(workDir, { recursive: true, force: true })
      }
    }),
  )
})

void test('W2.4 Finding #2: handles plain-visible-v1 fallback and interrupted projection_basis=NULL markdown pages cleanly while blocking broken v2 projections in dry-run', async () => {
  // 1. plain-visible-v1 with partial pages + interrupted projection_basis=NULL with partial pages both pass all 4 gates.
  {
    const dir = mkdtempSync(join(tmpdir(), 'pact-w2-4-md-fallback-'))
    try {
      const { filePath, db } = createLegacyDb(dir, 156)
      const ids = seedBaselineEntities(db, { version: 156 })
      const plainDocId = randomUUID()
      const interruptedDocId = randomUUID()
      const plainText = 'Plain fallback document'
      const plainHash = createHash('sha256').update(plainText).digest('hex')
      const partialTree = {
        type: 'root',
        children: [
          { type: 'element', tagName: 'p', children: [{ type: 'text', value: plainText }] },
        ],
      }

      // Sealed plain-visible-v1 doc with leftover partial markdown page and projection_pages = NULL.
      db.prepare(
        `INSERT INTO conversation_body_inputs(id,session_id,client_message_id,owner_key,purpose,source_run_id,committed_message_id,hash,bytes,chars,parts,sealed,projection_basis,projection_pages,created_at,updated_at)
         VALUES (?,?,?,'local','answer',?,?,?,?,?,1,1,'plain-visible-v1',NULL,?,?)`,
      ).run(
        plainDocId,
        ids.sessionId,
        randomUUID(),
        ids.run2,
        ids.assistantMsg1,
        plainHash,
        Buffer.byteLength(plainText, 'utf8'),
        plainText.length,
        ids.now,
        ids.now,
      )
      db.prepare(
        `INSERT INTO conversation_body_parts(input_id,offset,end_bytes,text) VALUES (?,0,?,?)`,
      ).run(plainDocId, Buffer.byteLength(plainText, 'utf8'), plainText)
      db.prepare(
        `INSERT INTO collaboration_markdown_pages(document_id,ordinal,visible_start,visible_end,tree_json,visible_text)
         VALUES (?,0,0,?,?,?)`,
      ).run(plainDocId, plainText.length, JSON.stringify(partialTree), plainText)

      // Interrupted unsealed projection (projection_basis = NULL, projection_pages = NULL) with committed_message_id so not abandoned.
      db.prepare(
        `INSERT INTO conversation_body_inputs(id,session_id,client_message_id,owner_key,purpose,source_run_id,committed_message_id,hash,bytes,chars,parts,sealed,projection_basis,projection_pages,created_at,updated_at)
         VALUES (?,?,?,'local','answer',?,?,?,?,?,1,0,NULL,NULL,?,?)`,
      ).run(
        interruptedDocId,
        ids.sessionId,
        randomUUID(),
        ids.run2,
        ids.assistantMsg1,
        plainHash,
        Buffer.byteLength(plainText, 'utf8'),
        plainText.length,
        ids.now,
        ids.now,
      )
      db.prepare(
        `INSERT INTO collaboration_markdown_pages(document_id,ordinal,visible_start,visible_end,tree_json,visible_text)
         VALUES (?,0,0,?,?,?)`,
      ).run(interruptedDocId, plainText.length, JSON.stringify(partialTree), plainText)
      db.close()

      const dry = await runBaselineCutover({ mode: 'dry-run', dbPath: filePath })
      assert.equal(dry.ok, true)
      const applied = await runBaselineCutover({ mode: 'apply', dbPath: filePath })
      assert.equal(applied.ok, true)
      assert.equal(applied.committed, true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // 2. Broken markdown-visible-v2 (projection_pages=2 but only 1 page) blocks immediately in dry-run.
  {
    const dir = mkdtempSync(join(tmpdir(), 'pact-w2-4-md-broken-'))
    try {
      const { filePath, db } = createLegacyDb(dir, 156)
      const ids = seedBaselineEntities(db, { version: 156 })
      db.prepare('UPDATE conversation_body_inputs SET projection_pages = 2 WHERE id = ?').run(
        ids.docId,
      )
      db.close()

      const dry = await runBaselineCutover({ mode: 'dry-run', dbPath: filePath })
      assert.equal(dry.ok, false)
      assert.ok(
        dry.blockers.some((b) => b.code === 'INVALID_MARKDOWN' && b.document_id === ids.docId),
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

void test('W2.4 Finding #3 & Advisories: canonicalizes collaboration_inputs metadata_json, blocks legacy/invalid inputs, empty comments, and legacy checkout leases', async () => {
  // 1. Canonicalizes retired rolePolicy / planningAction / replyIntentBasis.stageRoles and passes Gate 3 queueState + sent comments readback.
  {
    const dir = mkdtempSync(join(tmpdir(), 'pact-w2-4-inputs-ok-'))
    try {
      const { filePath, db } = createLegacyDb(dir, 156)
      const ids = seedBaselineEntities(db, { version: 156 })
      const inputRowId = randomUUID()
      const meta = {
        planningAction: 'draft',
        rolePolicy: 'split-stages-v1',
        workflowCommand: false,
        skills: [],
        imageIds: [],
        commentIds: [],
        replyIntentBasis: {
          kind: 'ask_only',
          inputId: ids.docId,
          inputDigest: 'd'.repeat(64),
          priorInputSequence: 1,
          taskRevision: 2,
          askCheckpoint: {
            runId: ids.run1,
            stage: 'plan',
            actor: 'claude',
            status: 'ready',
            automation: 'paused',
          },
          stageRoles: { plan: 'lead' },
        },
      }
      db.prepare(
        `INSERT INTO collaboration_inputs(id,session_id,anchor_run_id,input_id,metadata_json,digest,actor,policy,state,created_at,deadline)
         VALUES (?,?,?,?,?,?,'claude','steer','accepted',?,?)`,
      ).run(
        inputRowId,
        ids.sessionId,
        ids.run1,
        ids.docId,
        JSON.stringify(meta),
        'd'.repeat(64),
        ids.now,
        ids.now,
      )
      // Also seed a sent comment (sent_with_message_id IS NOT NULL) to verify Gate 3 scope='comments' readback.
      db.prepare(
        `INSERT INTO anchored_comments(id,session_id,position,anchor_json,body,sent_with_message_id,created_at,updated_at)
         VALUES (?,?,1,?,'Sent comment body',?,?,?)`,
      ).run(
        randomUUID(),
        ids.sessionId,
        JSON.stringify({
          type: 'message',
          messageId: ids.assistantMsg1,
          contentHash: createHash('sha256').update(ids.assistantText1).digest('hex'),
          textBasis: 'markdown-visible-v2',
          startOffset: 0,
          endOffset: 5,
          quote: ids.assistantText1.slice(0, 5),
        }),
        ids.userMsg1,
        ids.now,
        ids.now,
      )
      db.close()

      const dry = await runBaselineCutover({ mode: 'dry-run', dbPath: filePath })
      assert.equal(dry.ok, true)
      assert.equal(dry.canonicalized, 3) // 2 workspace_changes_json + 1 collaboration_inputs

      const applied = await runBaselineCutover({ mode: 'apply', dbPath: filePath })
      assert.equal(applied.ok, true)
      assert.equal(applied.committed, true)

      const raw = new Database(filePath, { readonly: true, fileMustExist: true })
      try {
        const stored = JSON.parse(
          raw.prepare('SELECT metadata_json FROM collaboration_inputs WHERE id = ?').get(inputRowId)
            .metadata_json,
        )
        assert.equal('planningAction' in stored, false)
        assert.equal('rolePolicy' in stored, false)
        assert.equal('stageRoles' in (stored.replyIntentBasis ?? {}), false)
        assert.equal(stored.replyIntentBasis?.kind, 'ask_only')
        assert.equal(stored.replyIntentBasis?.askCheckpoint?.runId, ids.run1)
      } finally {
        raw.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // 2. Blocks invalid collaboration_inputs (legacy targetRoleId + ask_only without askCheckpoint), empty comment body, and legacy checkout_id lease.
  {
    const dir = mkdtempSync(join(tmpdir(), 'pact-w2-4-inputs-block-'))
    try {
      const { filePath, db } = createLegacyDb(dir, 156)
      const ids = seedBaselineEntities(db, { version: 156 })
      db.prepare(
        `INSERT INTO collaboration_inputs(id,session_id,anchor_run_id,input_id,metadata_json,digest,actor,policy,state,created_at,deadline)
         VALUES (?,?,?,?,?,?,'claude','steer','materialized',?,?)`,
      ).run(
        randomUUID(),
        ids.sessionId,
        ids.run1,
        ids.docId,
        JSON.stringify({
          workflowCommand: false,
          skills: [],
          imageIds: [],
          commentIds: [],
          targetRoleId: 'legacy:codex',
        }),
        'e'.repeat(64),
        ids.now,
        ids.now,
      )
      db.prepare(
        `INSERT INTO collaboration_inputs(id,session_id,anchor_run_id,input_id,metadata_json,digest,actor,policy,state,created_at,deadline)
         VALUES (?,?,?,?,?,?,'claude','steer','materialized',?,?)`,
      ).run(
        randomUUID(),
        ids.sessionId,
        ids.run1,
        ids.docId,
        JSON.stringify({
          workflowCommand: false,
          skills: [],
          imageIds: [],
          commentIds: [],
          replyIntentBasis: {
            kind: 'ask_only',
            inputId: ids.docId,
            inputDigest: 'f'.repeat(64),
            priorInputSequence: 1,
            taskRevision: 2,
          },
        }),
        'f'.repeat(64),
        ids.now,
        ids.now,
      )
      // Empty body on non-cutoff comment (Advisory 1).
      db.prepare(
        `INSERT INTO anchored_comments(id,session_id,position,anchor_json,body,created_at,updated_at)
         VALUES (?,?,2,?,'   ',?,?)`,
      ).run(
        randomUUID(),
        ids.sessionId,
        JSON.stringify({
          type: 'message',
          messageId: ids.assistantMsg1,
          contentHash: createHash('sha256').update(ids.assistantText1).digest('hex'),
          textBasis: 'markdown-visible-v2',
          startOffset: 0,
          endOffset: 5,
          quote: ids.assistantText1.slice(0, 5),
        }),
        ids.now,
        ids.now,
      )
      // Non-legacy token lease with legacy: checkout_id (Advisory 2).
      db.prepare(
        `INSERT INTO workspace_write_leases(token,session_id,checkout_id,canonical_root,git_common_dir,run_id,effect_run_id,prior_run_id,recording,created_at)
         VALUES ('settled-tok',?,'legacy:chk-1',?,?,?,NULL,NULL,0,?)`,
      ).run(ids.sessionId, ids.activeWtPath, `${ids.dirPath}/.git`, ids.run1, ids.now)
      db.close()

      const dry = await runBaselineCutover({ mode: 'dry-run', dbPath: filePath })
      assert.equal(dry.ok, false)
      const codes = dry.blockers.map((b) => b.code)
      assert.equal(codes.filter((c) => c === 'INVALID_COLLABORATION_INPUT').length, 2)
      assert.ok(codes.includes('EMPTY_COMMENT_BODY'))
      assert.ok(codes.includes('LEGACY_LEASE_CHECKOUT'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

void test('W2.4 Finding #4: sameFilesystemPath normalizes Windows drive-letter, directory casing, and separators while staying case-sensitive on POSIX', () => {
  assert.equal(
    sameFilesystemPath(
      'c:\\Users\\Alice\\Pact\\scripts\\one-time-baseline-cutover.mjs',
      'C:\\users\\alice\\pact\\Scripts\\one-time-baseline-cutover.mjs',
      'win32',
    ),
    true,
  )
  assert.equal(
    sameFilesystemPath('C:/Repo/scripts/a.mjs', 'c:\\repo\\Scripts\\a.mjs', 'win32'),
    true,
  )
  assert.equal(sameFilesystemPath('C:\\Repo\\a.mjs', 'D:\\Repo\\a.mjs', 'win32'), false)
  assert.equal(sameFilesystemPath('/tmp/Pact/a.mjs', '/tmp/pact/a.mjs', 'darwin'), false)
  assert.equal(sameFilesystemPath('/tmp/Pact/a.mjs', '/tmp/Pact/a.mjs', 'darwin'), true)
})

void test('Shard A2: dry-run reports structured blockers for legacy /build tasks and active divergent split-stages-v1 tasks without mutating source DB', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pact-cutover-shard-a2-'))
  try {
    const { filePath, db } = createLegacyDb(dir, 156)
    const ids = seedBaselineEntities(db, { version: 156 })
    const buildTaskId = randomUUID()
    const activeSplitTaskId = randomUUID()
    const doc = {
      id: ids.docId,
      sha256: createHash('sha256').update(ids.assistantText1).digest('hex'),
      bytes: Buffer.byteLength(ids.assistantText1, 'utf8'),
      chars: ids.assistantText1.length,
    }
    db.prepare(
      `INSERT INTO collaboration_tasks(id,session_id,state_json,input_sequence,active,updated_at)
       VALUES (?,?,?,1,0,?)`,
    ).run(
      buildTaskId,
      ids.sessionId,
      JSON.stringify({
        protocol: 'native-workflow-v1',
        id: buildTaskId,
        sessionId: ids.sessionId,
        kind: 'build',
        revision: 1,
        owner: 'claude',
        reviewer: 'codex',
        task: 'Old build task',
        taskDocument: doc,
        taskMessageId: ids.userMsg1,
        stage: 'implement',
        actor: 'claude',
        status: 'complete',
        automation: 'paused',
        runId: ids.run1,
        inputSequence: 1,
        handledInputSequence: 1,
        planVersion: 0,
        discussionRounds: 0,
        reviewCycles: 0,
        repairAttempts: 0,
      }),
      ids.now,
    )
    db.prepare(
      `INSERT INTO collaboration_tasks(id,session_id,state_json,input_sequence,active,updated_at)
       VALUES (?,?,?,1,1,?)`,
    ).run(
      activeSplitTaskId,
      ids.sessionId,
      JSON.stringify({
        protocol: 'native-workflow-v1',
        id: activeSplitTaskId,
        sessionId: ids.sessionId,
        kind: 'plan',
        revision: 2,
        owner: 'claude',
        reviewer: 'codex',
        rolePolicy: 'split-stages-v1',
        stageRoles: {
          version: 'task-stage-roles-v1',
          revision: 0,
          planAuthor: 'claude',
          planReviewer: 'codex',
          codeAuthor: 'codex',
          codeReviewer: 'claude',
        },
        task: 'Active divergent split task',
        taskDocument: doc,
        taskMessageId: ids.userMsg1,
        stage: 'plan',
        actor: 'claude',
        status: 'failed',
        automation: 'paused',
        runId: ids.run1,
        inputSequence: 1,
        handledInputSequence: 1,
        planVersion: 0,
        discussionRounds: 1,
        reviewCycles: 0,
        repairAttempts: 0,
      }),
      ids.now,
    )
    db.close()

    const dry = await runBaselineCutover({ mode: 'dry-run', dbPath: filePath })
    assert.equal(dry.ok, false)
    const codes = new Set(dry.blockers.map((b) => b.code))
    assert.ok(codes.has('UNSUPPORTED_LEGACY_BUILD_TASK'))
    assert.ok(codes.has('UNSUPPORTED_ACTIVE_SPLIT_STAGES'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
