import { sql } from 'drizzle-orm'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  defaultBuiltInAdvisorRole,
  type DefaultSessionSettings,
  type SessionChangeStep,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import { defaultResolveSessionWorkspaceRoot } from '../session-workspace/session-workspace-root'
import { computeSessionLineOrigins, type SessionLineTransition } from './session-line-origins'
import { WorkspaceChanges } from './workspace-changes'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const defaultSettings: DefaultSessionSettings = {
  lead: { agentId: 'codex', model: null, effort: null },
  roles: [defaultBuiltInAdvisorRole('claude')],
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    // oxlint-disable-next-line no-await-in-loop -- Sequential fixture teardown.
    await fn()
  }
})

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim()
}

function makeStep(overrides: Partial<SessionChangeStep> = {}): SessionChangeStep {
  return {
    runId: randomUUID(),
    changeSetId: randomUUID(),
    userMessageId: randomUUID(),
    agentId: 'codex',
    roleId: 'lead',
    roleSlug: null,
    roleDisplayName: null,
    promptSummary: 'Update logic',
    promptKind: 'text',
    createdAt: '2026-12-28T03:00:00.000Z',
    finalizedAt: '2026-12-28T03:00:10.000Z',
    fileCount: 1,
    additions: 1,
    deletions: 0,
    state: 'ready',
    preCheckpointId: randomUUID(),
    postCheckpointId: randomUUID(),
    preCheckpointState: 'available',
    postCheckpointState: 'available',
    ...overrides,
  }
}

async function createGitSessionFixture() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pact-line-origins-')))
  const rootDir = join(base, 'repo')
  const storageRoot = join(base, 'storage')
  const dbPath = join(base, 'pact.sqlite')
  await mkdir(rootDir, { recursive: true })
  await mkdir(storageRoot, { recursive: true })

  git(rootDir, ['init', '-b', 'main', '--quiet'])
  await writeFile(join(rootDir, 'shared.ts'), 'const header = 0\nconst tail = 0\n', 'utf8')
  git(rootDir, ['add', '.'])
  git(rootDir, ['commit', '--quiet', '-m', 'initial'])

  const canonicalRoot = await realpath(rootDir)
  const db = await PactDatabase.open({ filePath: dbPath, migrationsFolder })
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const createdAt = new Date().toISOString()

  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Line Origins Repo',
    directoryPath: canonicalRoot,
    kind: 'git',
    createdAt,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Line Origins Session', createdAt },
    defaultSettings,
  )

  const workspace = new WorkspaceChanges(
    db.workspaceChangesRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    storageRoot,
    dbPath,
    defaultResolveSessionWorkspaceRoot,
  )
  await workspace.initialize()

  cleanups.push(async () => {
    await workspace.dispose()
    db.close()
    await rm(base, { recursive: true, force: true })
  })

  let lastRunId: string | undefined
  async function runStep(prompt: string, mutate: () => Promise<void>) {
    if (lastRunId) {
      db.conversationRepository.applyEvent(sessionId, lastRunId, {
        agentId: 'codex',
        type: 'turn.completed',
        turnId: lastRunId,
        outcome: 'completed',
      })
    }
    const revRow = db.drizzle.all<{ commentsRevision: number; settingsRevision: number }>(
      sql`SELECT comments_revision AS commentsRevision, settings_revision AS settingsRevision FROM sessions WHERE id = ${sessionId}`,
    )[0]
    const run = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: prompt,
      expectedCommentsRevision: revRow?.commentsRevision ?? 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: revRow?.settingsRevision ?? 1,
      model: null,
      effort: null,
    }).run
    lastRunId = run.id
    const issue = await workspace.start(run, new AbortController().signal)
    expect(issue).toBeUndefined()
    await mutate()
    const settled = await workspace.finish(run.id)
    return { run, settled }
  }

  return { canonicalRoot, db, projectId, sessionId, workspace, runStep }
}

describe('Session Line Origins (M1-B R03, R04, R12)', () => {
  it('merges contiguous lines by runId (never formatted HH:mm) and emits a single block for a brand-new single-step file', async () => {
    const sessionId = randomUUID()
    // Two distinct runs sharing the exact same minute timestamp MUST NOT merge into one block.
    const stepA = makeStep({
      promptSummary: 'Step A',
      finalizedAt: '2026-12-28T03:12:05.000Z',
    })
    const stepB = makeStep({
      promptSummary: 'Step B',
      finalizedAt: '2026-12-28T03:12:45.000Z',
    })
    const blobs = new Map<string, string>([
      ['oid-0', 'const base = 1\n'],
      ['oid-a', 'const base = 1\nconst fromA1 = 2\nconst fromA2 = 3\n'],
      ['oid-b', 'const base = 1\nconst fromA1 = 2\nconst fromA2 = 3\nconst fromB = 4\n'],
    ])
    const transitions: SessionLineTransition[] = [
      { step: stepB, preBlobOid: 'oid-a', postBlobOid: 'oid-b', undone: false },
      { step: stepA, preBlobOid: 'oid-0', postBlobOid: 'oid-a', undone: false },
    ]
    const shared = await computeSessionLineOrigins({
      sessionId,
      path: 'src/shared.ts',
      targetText: blobs.get('oid-b')!,
      targetBlobOid: 'oid-b',
      transitions,
      isLiveTarget: false,
      blobs,
    })
    expect(shared.completeness).toBe('complete')
    expect(shared.blocks.map((b) => [b.startLine, b.endLine, b.sourceKey])).toEqual([
      [1, 1, 'before_window'],
      [2, 3, `run:${stepA.runId}`],
      [4, 4, `run:${stepB.runId}`],
      [5, 5, 'before_window'],
    ])

    // Brand-new single-step file emits ONE single block covering Lines 1..N.
    const brandNew = await computeSessionLineOrigins({
      sessionId,
      path: 'src/new.ts',
      targetText: 'line 1\nline 2\nline 3\nline 4',
      targetBlobOid: 'oid-new',
      transitions: [{ step: stepA, preBlobOid: null, postBlobOid: 'oid-new', undone: false }],
      isLiveTarget: false,
      blobs: new Map([['oid-new', 'line 1\nline 2\nline 3\nline 4']]),
    })
    expect(brandNew.completeness).toBe('complete')
    expect(brandNew.blocks).toHaveLength(1)
    expect(brandNew.blocks[0]).toMatchObject({
      startLine: 1,
      endLine: 4,
      sourceKey: `run:${stepA.runId}`,
    })
  })

  it('degrades gracefully on >2048 edit distance, binary files, and >1 MiB files (R04)', async () => {
    const sessionId = randomUUID()
    const step = makeStep()

    // >2048 full reformat degrades cleanly to partial.
    const oldLines = Array.from({ length: 2400 }, (_, i) => `old_line_${i}`).join('\n')
    const newLines = Array.from({ length: 2400 }, (_, i) => `new_line_${i}`).join('\n')
    const partial = await computeSessionLineOrigins({
      sessionId,
      path: 'src/reformat.ts',
      targetText: newLines,
      targetBlobOid: 'oid-new',
      transitions: [{ step, preBlobOid: 'oid-old', postBlobOid: 'oid-new', undone: false }],
      isLiveTarget: false,
      blobs: new Map([
        ['oid-old', oldLines],
        ['oid-new', newLines],
      ]),
    })
    expect(partial.completeness).toBe('partial')
    expect(partial.unavailableReasonCode).toBe('edit_distance_exceeded')
    expect(partial.unavailableReason).toContain('edit distance')

    // Binary content returns unavailable cleanly.
    const binary = await computeSessionLineOrigins({
      sessionId,
      path: 'src/bin.dat',
      targetText: 'abc\0def',
      transitions: [],
      isLiveTarget: false,
      blobs: new Map(),
    })
    expect(binary.completeness).toBe('unavailable')
    expect(binary.unavailableReasonCode).toBe('binary_file')

    // > 1 MiB file returns unavailable cleanly.
    const huge = await computeSessionLineOrigins({
      sessionId,
      path: 'src/huge.ts',
      targetText: 'a'.repeat(1024 * 1024 + 16),
      transitions: [],
      isLiveTarget: false,
      blobs: new Map(),
    })
    expect(huge.completeness).toBe('unavailable')
    expect(huge.unavailableReasonCode).toBe('too_large')
  })

  it('tracks multi-step edits, inter-step external edits, pure rename+chmod, and live edits end-to-end via WorkspaceChanges (R03, R04)', async () => {
    const f = await createGitSessionFixture()

    // Step 1 adds a line to shared.ts.
    const step1 = await f.runStep('Add auth helper', async () => {
      await writeFile(
        join(f.canonicalRoot, 'shared.ts'),
        'const header = 0\nconst auth = 1\nconst tail = 0\n',
        'utf8',
      )
    })

    // External manual edit between steps (MUST NOT be misattributed to Step 1 or Step 2).
    await writeFile(
      join(f.canonicalRoot, 'shared.ts'),
      'const header = 0\nconst auth = 1\nconst manualGap = true\nconst tail = 0\n',
      'utf8',
    )

    // Step 2 renames shared.ts -> renamed.ts and sets executable mode without changing contents (OID shortcut).
    await f.runStep('Rename and chmod only', async () => {
      await rename(join(f.canonicalRoot, 'shared.ts'), join(f.canonicalRoot, 'renamed.ts'))
      await chmod(join(f.canonicalRoot, 'renamed.ts'), 0o755)
    })

    // Step 3 adds another line in renamed.ts.
    const step3 = await f.runStep('Add audit log', async () => {
      await writeFile(
        join(f.canonicalRoot, 'renamed.ts'),
        'const header = 0\nconst auth = 1\nconst manualGap = true\nconst audit = 3\nconst tail = 0\n',
        'utf8',
      )
    })

    // Live manual edit on disk after Step 3.
    await writeFile(
      join(f.canonicalRoot, 'renamed.ts'),
      'const header = 0\nconst auth = 1\nconst manualGap = true\nconst audit = 3\nconst liveManual = 9\nconst tail = 0\n',
      'utf8',
    )

    const origins = await f.workspace.readSessionLineOrigins({
      sessionId: f.sessionId,
      path: 'renamed.ts',
      target: 'working_tree',
    })
    expect(origins.completeness).toBe('complete')
    expect(origins.contentHash).toMatch(/^[a-f\d]{64}$/u)

    const byLine = (line: number) =>
      origins.blocks.find((b) => line >= b.startLine && line <= b.endLine)?.origin.kind
    const runByLine = (line: number) => {
      const origin = origins.blocks.find((b) => line >= b.startLine && line <= b.endLine)?.origin
      return origin?.kind === 'recorded_step' ? origin.runId : null
    }

    // Line 1 ('const header = 0') predates session window.
    expect(byLine(1)).toBe('before_retained_window')
    // Line 2 ('const auth = 1') survives pure rename+chmod and still points to Step 1!
    expect(runByLine(2)).toBe(step1.run.id)
    // Line 3 ('const manualGap = true') was introduced externally between Step 1 and Step 2!
    expect(byLine(3)).toBe('external_or_unrecorded')
    // Line 4 ('const audit = 3') belongs to Step 3!
    expect(runByLine(4)).toBe(step3.run.id)
    // Line 5 ('const liveManual = 9') was edited live on disk after Step 3!
    expect(byLine(5)).toBe('external_or_unrecorded')
    // Line 6 ('const tail = 0') predates session window.
    expect(byLine(6)).toBe('before_retained_window')

    // Immutable checkpoint_range ending at Step 3 excludes the live manual edit on line 5.
    const immutableOrigins = await f.workspace.readSessionLineOrigins({
      sessionId: f.sessionId,
      path: 'renamed.ts',
      target: 'checkpoint_range',
      fromCheckpointId: step1.settled!.postCheckpointId!,
      toCheckpointId: step3.settled!.postCheckpointId!,
    })
    expect(immutableOrigins.completeness).toBe('complete')
    expect(immutableOrigins.lineCount).toBe(6) // 5 lines + trailing newline empty line
    expect(
      immutableOrigins.blocks.some(
        (b) => b.origin.kind === 'recorded_step' && b.origin.runId === step3.run.id,
      ),
    ).toBe(true)

    // Superseding concurrency check: firing two rapid reads resolves cleanly and never blocks readSessionDiff.
    const [first, second, diff] = await Promise.all([
      f.workspace.readSessionLineOrigins({
        sessionId: f.sessionId,
        path: 'renamed.ts',
        target: 'working_tree',
      }),
      f.workspace.readSessionLineOrigins({
        sessionId: f.sessionId,
        path: 'renamed.ts',
        target: 'checkpoint_range',
        fromCheckpointId: step1.settled!.postCheckpointId!,
        toCheckpointId: step3.settled!.postCheckpointId!,
      }),
      f.workspace.readSessionDiff({ sessionId: f.sessionId, target: 'working_tree' }),
    ])
    expect(second.completeness).toBe('complete')
    expect(first.completeness === 'complete' || first.completeness === 'unavailable').toBe(true)
    expect(diff.fileCount).toBeGreaterThan(0)
  })

  it('treats FIFO-pruned older checkpoints as before_retained_window with completeness=complete and hits LRU cache (Finding #2 guard)', async () => {
    const f = await createGitSessionFixture()

    const step1 = await f.runStep('Older step 1', async () => {
      await writeFile(
        join(f.canonicalRoot, 'shared.ts'),
        'const header = 0\nconst olderLine = 1\nconst tail = 0\n',
        'utf8',
      )
    })
    const step2 = await f.runStep('Recent step 2', async () => {
      await writeFile(
        join(f.canonicalRoot, 'shared.ts'),
        'const header = 0\nconst olderLine = 1\nconst recentLine = 2\nconst tail = 0\n',
        'utf8',
      )
    })

    // Prune step1's post checkpoint (leaving step2's preCheckpointId pruned, postCheckpointId alive).
    f.db.workspaceChangesRepository.deleteCheckpoints([step1.settled!.postCheckpointId!])

    const first = await f.workspace.readSessionLineOrigins({
      sessionId: f.sessionId,
      path: 'shared.ts',
      target: 'working_tree',
    })
    expect(first.completeness).toBe('complete')
    expect(first.unavailableReason).toBeNull()
    const kindAt = (line: number) =>
      first.blocks.find((b) => line >= b.startLine && line <= b.endLine)?.origin.kind
    expect(kindAt(1)).toBe('before_retained_window')
    expect(kindAt(2)).toBe('before_retained_window')
    expect(kindAt(3)).toBe('before_retained_window')
    expect(first.blocks.some((b) => b.origin.kind === 'untracked_or_unavailable')).toBe(false)

    // Repeat identical read -> must return exact same complete payload (cached).
    const second = await f.workspace.readSessionLineOrigins({
      sessionId: f.sessionId,
      path: 'shared.ts',
      target: 'working_tree',
    })
    expect(second).toEqual(first)

    // Also add step3 whose pre & post are both alive -> step3 lines recorded, step1/step2 lines before_retained_window.
    const step3 = await f.runStep('Newest step 3', async () => {
      await writeFile(
        join(f.canonicalRoot, 'shared.ts'),
        'const header = 0\nconst olderLine = 1\nconst recentLine = 2\nconst newestLine = 3\nconst tail = 0\n',
        'utf8',
      )
    })
    const afterStep3 = await f.workspace.readSessionLineOrigins({
      sessionId: f.sessionId,
      path: 'shared.ts',
      target: 'working_tree',
    })
    expect(afterStep3.completeness).toBe('complete')
    const line4Origin = afterStep3.blocks.find((b) => 4 >= b.startLine && 4 <= b.endLine)?.origin
    expect(line4Origin).toMatchObject({ kind: 'recorded_step', runId: step3.run.id })
    const line2Origin = afterStep3.blocks.find((b) => 2 >= b.startLine && 2 <= b.endLine)?.origin
    expect(line2Origin).toEqual({ kind: 'before_retained_window' })
    expect(step2.run.id).toBeTruthy()
  })

  it('attributes restored lines to Step A and post-Undo manual lines to external_or_unrecorded after partial single-file Undo, while keeping immutable Step B post attribution intact (Astra XHigh A-r2-1)', async () => {
    const f = await createGitSessionFixture()

    const stepA = await f.runStep('Step A creates f.ts', async () => {
      await writeFile(join(f.canonicalRoot, 'f.ts'), 'const a = 1\nconst z = 2\n', 'utf8')
    })
    const stepB = await f.runStep('Step B edits f.ts and g.ts', async () => {
      await writeFile(join(f.canonicalRoot, 'f.ts'), 'const b = 1\nconst z = 2\n', 'utf8')
      await writeFile(join(f.canonicalRoot, 'g.ts'), 'export const g = 1\n', 'utf8')
    })

    // Undo only f.ts from Step B (g.ts remains active so Step B change set stays non-undone).
    await f.workspace.undo(stepB.settled!.id, undefined, 'f.ts')
    // Manually append an extra line to f.ts after partial Undo.
    await writeFile(
      join(f.canonicalRoot, 'f.ts'),
      'const a = 1\nconst z = 2\nconst manual = 3\n',
      'utf8',
    )

    const liveOrigins = await f.workspace.readSessionLineOrigins({
      sessionId: f.sessionId,
      path: 'f.ts',
      target: 'working_tree',
    })
    expect(liveOrigins.completeness).toBe('complete')
    const atLine = (line: number) =>
      liveOrigins.blocks.find((b) => line >= b.startLine && line <= b.endLine)?.origin
    expect(atLine(1)).toMatchObject({ kind: 'recorded_step', runId: stepA.run.id })
    expect(atLine(2)).toMatchObject({ kind: 'recorded_step', runId: stepA.run.id })
    expect(atLine(3)).toEqual({ kind: 'external_or_unrecorded' })

    // Immutable historical endpoint at Step B post still attributes line 1 to Step B even if Step B is later fully undone!
    await f.workspace.undo(stepB.settled!.id)
    const historicalB = await f.workspace.readSessionLineOrigins({
      sessionId: f.sessionId,
      path: 'f.ts',
      target: 'checkpoint_range',
      fromCheckpointId: stepA.settled!.postCheckpointId!,
      toCheckpointId: stepB.settled!.postCheckpointId!,
    })
    expect(historicalB.completeness).toBe('complete')
    const histLine1 = historicalB.blocks.find((b) => 1 >= b.startLine && 1 <= b.endLine)?.origin
    expect(histLine1).toMatchObject({ kind: 'recorded_step', runId: stepB.run.id })
  })

  it('enforces remoteRestricted across sensitive entry paths, historical rename previousPath, and LRU cache isolation (R19)', async () => {
    const f = await createGitSessionFixture()

    await f.runStep('Create secret env file', async () => {
      await writeFile(join(f.canonicalRoot, '.env.secret'), 'SECRET=1\n', 'utf8')
    })
    await f.runStep('Rename secret env file to public.ts', async () => {
      await rename(join(f.canonicalRoot, '.env.secret'), join(f.canonicalRoot, 'public.ts'))
    })
    await f.runStep('Create live .env.local', async () => {
      await writeFile(join(f.canonicalRoot, '.env.local'), 'TOKEN=abc\n', 'utf8')
    })

    // Local unrestricted read succeeds and warms the local origins LRU cache.
    const localEnv = await f.workspace.readSessionLineOrigins({
      sessionId: f.sessionId,
      path: '.env.local',
      target: 'working_tree',
    })
    expect(localEnv.completeness).toBe('complete')

    // Remote restricted read of .env.local MUST NOT reuse local cache and MUST reject with PERMISSION_DENIED.
    await expect(
      f.workspace.readSessionLineOrigins(
        { sessionId: f.sessionId, path: '.env.local', target: 'working_tree' },
        { remoteRestricted: true },
      ),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })

    // Local read of renamed public.ts succeeds and warms local cache; remoteRestricted MUST reject historical .env.secret previousPath!
    const localPublic = await f.workspace.readSessionLineOrigins({
      sessionId: f.sessionId,
      path: 'public.ts',
      target: 'working_tree',
    })
    expect(localPublic.completeness).toBe('complete')
    await expect(
      f.workspace.readSessionLineOrigins(
        { sessionId: f.sessionId, path: 'public.ts', target: 'working_tree' },
        { remoteRestricted: true },
      ),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
  })

  it('skips untouched sibling rounds after Undo (Step A -> Step B -> Step C on other.ts -> Undo Step B) and keeps session baseline consistent across working_tree vs latest_checkpoint', async () => {
    const f = await createGitSessionFixture()

    // External edit between session creation and Step 1 (baseline exists from first step pre-checkpoint).
    const stepA = await f.runStep('Step A creates f.ts', async () => {
      await writeFile(join(f.canonicalRoot, 'f.ts'), 'const fromA = 1\nconst keep = 2\n', 'utf8')
    })
    const stepB = await f.runStep('Step B modifies f.ts', async () => {
      await writeFile(join(f.canonicalRoot, 'f.ts'), 'const fromB = 1\nconst keep = 2\n', 'utf8')
    })
    await f.runStep('Step C touches only other.ts', async () => {
      await writeFile(join(f.canonicalRoot, 'other.ts'), 'export const other = true\n', 'utf8')
    })

    // Undo Step B on f.ts -> Step C never touched f.ts, so restored lines MUST stay attributed to Step A.
    await f.workspace.undo(stepB.settled!.id, undefined, 'f.ts')
    const afterUndo = await f.workspace.readSessionLineOrigins({
      sessionId: f.sessionId,
      path: 'f.ts',
      target: 'working_tree',
    })
    expect(afterUndo.completeness).toBe('complete')
    expect(afterUndo.unavailableReasonCode).toBeNull()
    const line1 = afterUndo.blocks.find((b) => 1 >= b.startLine && 1 <= b.endLine)?.origin
    const line2 = afterUndo.blocks.find((b) => 2 >= b.startLine && 2 <= b.endLine)?.origin
    expect(line1).toMatchObject({ kind: 'recorded_step', runId: stepA.run.id })
    expect(line2).toMatchObject({ kind: 'recorded_step', runId: stepA.run.id })

    // Consistency across working_tree vs latest_checkpoint on shared.ts after external edit + step edit.
    await writeFile(
      join(f.canonicalRoot, 'shared.ts'),
      'const header = 0\nconst preStepExternal = 1\nconst tail = 0\n',
      'utf8',
    )
    const stepD = await f.runStep('Step D adds line to shared.ts', async () => {
      await writeFile(
        join(f.canonicalRoot, 'shared.ts'),
        'const header = 0\nconst preStepExternal = 1\nconst fromD = 2\nconst tail = 0\n',
        'utf8',
      )
    })
    const liveShared = await f.workspace.readSessionLineOrigins({
      sessionId: f.sessionId,
      path: 'shared.ts',
      target: 'working_tree',
    })
    const latestShared = await f.workspace.readSessionLineOrigins({
      sessionId: f.sessionId,
      path: 'shared.ts',
      target: 'latest_checkpoint',
    })
    expect(liveShared.completeness).toBe('complete')
    expect(latestShared.completeness).toBe('complete')
    expect(latestShared.blocks).toEqual(liveShared.blocks)
    expect(latestShared.blocks.find((b) => 2 >= b.startLine && 2 <= b.endLine)?.origin).toEqual({
      kind: 'external_or_unrecorded',
    })
    expect(
      latestShared.blocks.find((b) => 3 >= b.startLine && 3 <= b.endLine)?.origin,
    ).toMatchObject({ kind: 'recorded_step', runId: stepD.run.id })
  })

  it('preserves null -> null absent-file boundary when a file is manually deleted, a sibling round runs, and the file is recreated with identical content (Astra XHigh R2 #2)', async () => {
    const f = await createGitSessionFixture()

    await f.runStep('Step A creates recreated.ts', async () => {
      await writeFile(join(f.canonicalRoot, 'recreated.ts'), 'const alpha = 1\n', 'utf8')
    })

    // User manually deletes recreated.ts before Step B.
    await rm(join(f.canonicalRoot, 'recreated.ts'))

    // Step B modifies only another file (recreated.ts is absent in both pre & post checkpoints: null -> null).
    await f.runStep('Step B touches sibling file', async () => {
      await writeFile(join(f.canonicalRoot, 'sibling.ts'), 'export const s = 1\n', 'utf8')
    })

    // User manually recreates recreated.ts with identical content.
    await writeFile(join(f.canonicalRoot, 'recreated.ts'), 'const alpha = 1\n', 'utf8')

    const origins = await f.workspace.readSessionLineOrigins({
      sessionId: f.sessionId,
      path: 'recreated.ts',
      target: 'working_tree',
    })
    expect(origins.completeness).toBe('complete')
    const line1 = origins.blocks.find((b) => 1 >= b.startLine && 1 <= b.endLine)?.origin
    expect(line1).toEqual({ kind: 'external_or_unrecorded' })
  })
})
