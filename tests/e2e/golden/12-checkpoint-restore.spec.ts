import { expect, type ElectronApplication } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { access, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

import { defaultBuiltInAdvisorRole } from '../../../packages/contracts/src/index.js'
import { workspaceRestoreMessageMetaSchema } from '../../../packages/contracts/src/index.js'
import { PactDatabase } from '../../../packages/persistence/src/index.js'
import {
  conversationMessages,
  sessionCheckpoints,
  sessionForkOperations,
  sessions,
  workspaceRestoreOps,
} from '../../../packages/persistence/src/schema/index.js'
import { quitPact } from '../native-quit.js'
import { ReadonlyFixtureDatabase } from '../readonly-fixture-database.js'
import { createRuntimeFixture, test, type RuntimeFixture } from '../runtime-fixture.js'

const migrationsFolder = resolve(import.meta.dirname, '../../../packages/persistence/drizzle')
const seededCreatedAt = '2026-12-01T00:00:00.000Z'
const resolvedClaudeModel = 'claude-fixture-resolved'

function isolatedGitEnv(extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_')) env[key] = value
  }
  return {
    ...env,
    // Git for Windows maps /dev/null itself; its config reader can reject NUL.
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Pact E2E',
    GIT_AUTHOR_EMAIL: 'pact-e2e@example.com',
    GIT_COMMITTER_NAME: 'Pact E2E',
    GIT_COMMITTER_EMAIL: 'pact-e2e@example.com',
    ...extraEnv,
  }
}

function git(cwd: string, args: string[], extraEnv?: Record<string, string>): string {
  return execFileSync(
    'git',
    ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
    {
      cwd,
      encoding: 'utf8',
      env: isolatedGitEnv(extraEnv),
    },
  ).trim()
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath)
    return true
  } catch {
    return false
  }
}

async function ensureWideWindow(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    if (!win) return
    const bounds = win.getBounds()
    win.setSize(Math.max(bounds.width, 1360), Math.max(bounds.height, 860))
  })
}

async function captureHiddenGitCheckpoint(
  repoPath: string,
  tempDir: string,
  sessionId: string,
  sequence: number,
): Promise<{ treeOid: string; commitOid: string; headCommitOid: string }> {
  const indexFile = join(tempDir, `checkpoint-index-${sequence}-${randomUUID()}`)
  try {
    const env = { GIT_INDEX_FILE: indexFile }
    git(repoPath, ['read-tree', '--empty'], env)
    git(repoPath, ['add', '-A'], env)
    const treeOid = git(repoPath, ['write-tree'], env)
    const commitOid = git(repoPath, ['commit-tree', treeOid, '-m', `Pact checkpoint ${sequence}`])
    const refName = `refs/pact/checkpoints/${sessionId}/${sequence}`
    git(repoPath, ['update-ref', refName, commitOid])
    const headCommitOid = git(repoPath, ['rev-parse', 'HEAD'])
    return { treeOid, commitOid, headCommitOid }
  } finally {
    await rm(indexFile, { force: true })
  }
}

function hashFileState(repoPath: string, relPath: string, text: string) {
  const bytes = Buffer.byteLength(text, 'utf8')
  const sha256 = createHash('sha256').update(text, 'utf8').digest('hex')
  const blobOid = git(repoPath, ['hash-object', '-w', join(repoPath, relPath)])
  return { bytes, sha256, blobOid }
}

async function seedMainGitSessionWithCheckpoints(fixture: RuntimeFixture): Promise<{
  projectId: string
  sessionId: string
  sessionTitle: string
  directoryPath: string
  turn1RunId: string
  turn2RunId: string
  turn1CheckpointId: string
  turn2CheckpointId: string
  turn1AssistantMessageId: string
  turn2AssistantMessageId: string
}> {
  const directoryPath = await realpath(
    await fixture.createProjectDirectory('checkpoint-project', true),
  )
  git(directoryPath, ['config', 'user.name', 'Pact E2E'])
  git(directoryPath, ['config', 'user.email', 'pact-e2e@example.com'])
  await mkdir(join(directoryPath, 'src'), { recursive: true })
  const appV0 = "export const step = 'v0'\n"
  const appV1 = "export const step = 'v1'\n"
  const appV2 = "export const step = 'v2'\n"
  const appV3 = "export const step = 'v3'\n"
  const turn1Text = 'from turn 1\n'
  const turn2Text = 'from turn 2\n'
  const turn3Text = 'from turn 3\n'
  await writeFile(join(directoryPath, 'src', 'app.ts'), appV0)
  await writeFile(join(directoryPath, 'notes.txt'), 'baseline\n')
  git(directoryPath, ['add', '-A'])
  git(directoryPath, ['commit', '-m', 'initial checkpoint baseline', '--quiet'])

  const rootStat = await stat(directoryPath, { bigint: true })
  const rootDevice = String(rootStat.dev)
  const rootInode = String(rootStat.ino)

  const projectId = randomUUID()
  const sessionId = randomUUID()
  const sessionTitle = 'Checkpoint Restore Session'
  const nativeClaudeSessionId = randomUUID()
  const claudeTurnId = randomUUID()
  const claudeAnswerId = randomUUID()
  const claudeTurn3Id = randomUUID()
  const claudeAnswer3Id = randomUUID()
  const codexTurnId = randomUUID()

  const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
  let turn1RunId = ''
  let turn2RunId = ''
  let turn1CheckpointId = ''
  let turn2CheckpointId = ''
  let turn1AssistantMessageId = ''
  let turn2AssistantMessageId = ''

  try {
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'checkpoint-project',
      directoryPath,
      kind: 'git',
      createdAt: seededCreatedAt,
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: sessionTitle, createdAt: seededCreatedAt },
      {
        lead: { agentId: 'codex', model: 'gpt-fixture', effort: 'medium' },
        roles: [
          defaultBuiltInAdvisorRole('claude', { model: 'opus', effort: 'high' }),
          {
            id: randomUUID(),
            slug: 'builder',
            displayName: 'Builder',
            specialty: 'Implements file changes',
            capability: 'write',
            agentId: 'claude',
            model: 'opus',
            effort: 'high',
            speed: 'native',
            instructions: '',
            writeScope: [],
            isBuiltin: false,
            position: 1,
          },
        ],
      },
    )
    db.sessionRepository.rename(sessionId, sessionTitle)

    // Capture task_baseline (seq 1) before Turn 1 edits.
    const appV0Meta = hashFileState(directoryPath, 'src/app.ts', appV0)
    const cpBaselineGit = await captureHiddenGitCheckpoint(
      directoryPath,
      fixture.directory,
      sessionId,
      1,
    )
    const cpBaseline = db.workspaceChangesRepository.recordCheckpoint({
      sessionId,
      projectId,
      sequence: 1,
      kind: 'task_baseline',
      commitOid: cpBaselineGit.commitOid,
      treeOid: cpBaselineGit.treeOid,
      headCommitOid: cpBaselineGit.headCommitOid,
      rootDevice,
      rootInode,
      createdAt: seededCreatedAt,
    })

    // Turn 1 (Claude): edits src/app.ts -> v1, adds turn1.txt, records turn_settled checkpoint #2.
    const started1 = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Implement step v1',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'claude',
      settingsRevision: 1,
      model: 'opus',
      effort: 'high',
    })
    db.workspaceChangesRepository.begin({
      runId: started1.run.id,
      sessionId,
      projectId,
      agentId: 'claude',
      root: directoryPath,
      rootDevice,
      rootInode,
      preCheckpointId: cpBaseline.id,
      preTreeOid: cpBaseline.treeOid,
    })
    await writeFile(join(directoryPath, 'src', 'app.ts'), appV1)
    await writeFile(join(directoryPath, 'turn1.txt'), turn1Text)
    const appV1Meta = hashFileState(directoryPath, 'src/app.ts', appV1)
    const turn1Meta = hashFileState(directoryPath, 'turn1.txt', turn1Text)
    const cp1Git = await captureHiddenGitCheckpoint(directoryPath, fixture.directory, sessionId, 2)
    const cp1 = db.workspaceChangesRepository.recordCheckpoint({
      sessionId,
      projectId,
      runId: started1.run.id,
      sequence: 2,
      kind: 'turn_settled',
      commitOid: cp1Git.commitOid,
      treeOid: cp1Git.treeOid,
      headCommitOid: cp1Git.headCommitOid,
      rootDevice,
      rootInode,
      createdAt: seededCreatedAt,
    })
    const changeSet1 = db.workspaceChangesRepository.settle({
      id: started1.run.id,
      postCheckpointId: cp1.id,
      postTreeOid: cp1.treeOid,
      files: [
        {
          path: 'src/app.ts',
          previousPath: null,
          kind: 'modified',
          before: { hash: appV0Meta.sha256, bytes: appV0Meta.bytes, mode: 0o100644 },
          after: { hash: appV1Meta.sha256, bytes: appV1Meta.bytes, mode: 0o100644 },
          beforeBlobOid: appV0Meta.blobOid,
          afterBlobOid: appV1Meta.blobOid,
          additions: 1,
          deletions: 1,
          hidden: false,
          reason: null,
          beforeAvailable: true,
          afterAvailable: true,
          modeKnown: true,
          undoStrategy: 'three_way',
        },
        {
          path: 'turn1.txt',
          previousPath: null,
          kind: 'added',
          before: { hash: null, bytes: 0, mode: 0 },
          after: { hash: turn1Meta.sha256, bytes: turn1Meta.bytes, mode: 0o100644 },
          beforeBlobOid: null,
          afterBlobOid: turn1Meta.blobOid,
          additions: 1,
          deletions: 0,
          hidden: false,
          reason: null,
          beforeAvailable: false,
          afterAvailable: true,
          modeKnown: true,
          undoStrategy: 'three_way',
        },
      ],
    })
    db.conversationRepository.recordDispatch(started1.run.id, 'accepted', nativeClaudeSessionId)
    db.conversationRepository.applyEvent(sessionId, started1.run.id, {
      agentId: 'claude',
      type: 'session.started',
      nativeSessionId: nativeClaudeSessionId,
    })
    db.conversationRepository.applyEvent(sessionId, started1.run.id, {
      agentId: 'claude',
      type: 'turn.started',
      turnId: claudeTurnId,
    })
    db.conversationRepository.applyEvent(sessionId, started1.run.id, {
      agentId: 'claude',
      type: 'text.completed',
      turnId: claudeTurnId,
      outputId: 'turn1-out',
      text: 'Completed step v1 in src/app.ts and turn1.txt.',
    })
    db.conversationRepository.applyEvent(sessionId, started1.run.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: claudeTurnId,
      outcome: 'completed',
    })
    db.conversationRepository.recordWorkspaceChanges(changeSet1)

    // Turn 2 (Codex): edits src/app.ts -> v2, adds turn2.txt, records turn_settled checkpoint #3.
    // Both Claude and Codex now have confirmed native history at Turn 2, making Turn 2 fork-eligible.
    const sessionRow = db.drizzle
      .select({ id: sessions.id, commentsRevision: sessions.commentsRevision })
      .from(sessions)
      .all()
      .find((row) => row.id === sessionId)
    const started2 = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Advance to step v2',
      expectedCommentsRevision: sessionRow?.commentsRevision ?? 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: 'gpt-fixture',
      effort: 'medium',
    })
    db.workspaceChangesRepository.begin({
      runId: started2.run.id,
      sessionId,
      projectId,
      agentId: 'codex',
      root: directoryPath,
      rootDevice,
      rootInode,
      preCheckpointId: cp1.id,
      preTreeOid: cp1.treeOid,
    })
    await writeFile(join(directoryPath, 'src', 'app.ts'), appV2)
    await writeFile(join(directoryPath, 'turn2.txt'), turn2Text)
    const appV2Meta = hashFileState(directoryPath, 'src/app.ts', appV2)
    const turn2Meta = hashFileState(directoryPath, 'turn2.txt', turn2Text)
    const cp2Git = await captureHiddenGitCheckpoint(directoryPath, fixture.directory, sessionId, 3)
    const cp2 = db.workspaceChangesRepository.recordCheckpoint({
      sessionId,
      projectId,
      runId: started2.run.id,
      sequence: 3,
      kind: 'turn_settled',
      commitOid: cp2Git.commitOid,
      treeOid: cp2Git.treeOid,
      headCommitOid: cp2Git.headCommitOid,
      rootDevice,
      rootInode,
      createdAt: seededCreatedAt,
    })
    const changeSet2 = db.workspaceChangesRepository.settle({
      id: started2.run.id,
      postCheckpointId: cp2.id,
      postTreeOid: cp2.treeOid,
      files: [
        {
          path: 'src/app.ts',
          previousPath: null,
          kind: 'modified',
          before: { hash: appV1Meta.sha256, bytes: appV1Meta.bytes, mode: 0o100644 },
          after: { hash: appV2Meta.sha256, bytes: appV2Meta.bytes, mode: 0o100644 },
          beforeBlobOid: appV1Meta.blobOid,
          afterBlobOid: appV2Meta.blobOid,
          additions: 1,
          deletions: 1,
          hidden: false,
          reason: null,
          beforeAvailable: true,
          afterAvailable: true,
          modeKnown: true,
          undoStrategy: 'three_way',
        },
        {
          path: 'turn2.txt',
          previousPath: null,
          kind: 'added',
          before: { hash: null, bytes: 0, mode: 0 },
          after: { hash: turn2Meta.sha256, bytes: turn2Meta.bytes, mode: 0o100644 },
          beforeBlobOid: null,
          afterBlobOid: turn2Meta.blobOid,
          additions: 1,
          deletions: 0,
          hidden: false,
          reason: null,
          beforeAvailable: false,
          afterAvailable: true,
          modeKnown: true,
          undoStrategy: 'three_way',
        },
      ],
    })
    db.conversationRepository.recordDispatch(started2.run.id, 'accepted', 'native-source-codex')
    db.conversationRepository.applyEvent(sessionId, started2.run.id, {
      agentId: 'codex',
      type: 'session.started',
      nativeSessionId: 'native-source-codex',
    })
    db.conversationRepository.applyEvent(sessionId, started2.run.id, {
      agentId: 'codex',
      type: 'turn.started',
      turnId: codexTurnId,
    })
    db.conversationRepository.applyEvent(sessionId, started2.run.id, {
      agentId: 'codex',
      type: 'text.completed',
      turnId: codexTurnId,
      outputId: 'turn2-out',
      text: 'Completed step v2 in src/app.ts and turn2.txt.',
    })
    db.conversationRepository.applyEvent(sessionId, started2.run.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: codexTurnId,
      outcome: 'completed',
    })
    db.conversationRepository.recordWorkspaceChanges(changeSet2)

    // Turn 3 (Claude): latest settled checkpoint #4 (v3 + turn3.txt) so Turn 1 & Turn 2 both offer Restore.
    const sessionRow3 = db.drizzle
      .select({ id: sessions.id, commentsRevision: sessions.commentsRevision })
      .from(sessions)
      .all()
      .find((row) => row.id === sessionId)
    const started3 = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Advance to step v3',
      expectedCommentsRevision: sessionRow3?.commentsRevision ?? 0,
      commentIds: [],
      agentId: 'claude',
      settingsRevision: 1,
      model: 'opus',
      effort: 'high',
    })
    db.workspaceChangesRepository.begin({
      runId: started3.run.id,
      sessionId,
      projectId,
      agentId: 'claude',
      root: directoryPath,
      rootDevice,
      rootInode,
      preCheckpointId: cp2.id,
      preTreeOid: cp2.treeOid,
    })
    await writeFile(join(directoryPath, 'src', 'app.ts'), appV3)
    await writeFile(join(directoryPath, 'turn3.txt'), turn3Text)
    const appV3Meta = hashFileState(directoryPath, 'src/app.ts', appV3)
    const turn3Meta = hashFileState(directoryPath, 'turn3.txt', turn3Text)
    const cp3Git = await captureHiddenGitCheckpoint(directoryPath, fixture.directory, sessionId, 4)
    const cp3 = db.workspaceChangesRepository.recordCheckpoint({
      sessionId,
      projectId,
      runId: started3.run.id,
      sequence: 4,
      kind: 'turn_settled',
      commitOid: cp3Git.commitOid,
      treeOid: cp3Git.treeOid,
      headCommitOid: cp3Git.headCommitOid,
      rootDevice,
      rootInode,
      createdAt: seededCreatedAt,
    })
    const changeSet3 = db.workspaceChangesRepository.settle({
      id: started3.run.id,
      postCheckpointId: cp3.id,
      postTreeOid: cp3.treeOid,
      files: [
        {
          path: 'src/app.ts',
          previousPath: null,
          kind: 'modified',
          before: { hash: appV2Meta.sha256, bytes: appV2Meta.bytes, mode: 0o100644 },
          after: { hash: appV3Meta.sha256, bytes: appV3Meta.bytes, mode: 0o100644 },
          beforeBlobOid: appV2Meta.blobOid,
          afterBlobOid: appV3Meta.blobOid,
          additions: 1,
          deletions: 1,
          hidden: false,
          reason: null,
          beforeAvailable: true,
          afterAvailable: true,
          modeKnown: true,
          undoStrategy: 'three_way',
        },
        {
          path: 'turn3.txt',
          previousPath: null,
          kind: 'added',
          before: { hash: null, bytes: 0, mode: 0 },
          after: { hash: turn3Meta.sha256, bytes: turn3Meta.bytes, mode: 0o100644 },
          beforeBlobOid: null,
          afterBlobOid: turn3Meta.blobOid,
          additions: 1,
          deletions: 0,
          hidden: false,
          reason: null,
          beforeAvailable: false,
          afterAvailable: true,
          modeKnown: true,
          undoStrategy: 'three_way',
        },
      ],
    })
    db.conversationRepository.recordDispatch(started3.run.id, 'accepted', nativeClaudeSessionId)
    db.conversationRepository.applyEvent(sessionId, started3.run.id, {
      agentId: 'claude',
      type: 'turn.started',
      turnId: claudeTurn3Id,
    })
    db.conversationRepository.applyEvent(sessionId, started3.run.id, {
      agentId: 'claude',
      type: 'text.completed',
      turnId: claudeTurn3Id,
      outputId: 'turn3-out',
      text: 'Completed step v3 in src/app.ts and turn3.txt.',
    })
    db.conversationRepository.applyEvent(sessionId, started3.run.id, {
      agentId: 'claude',
      type: 'turn.completed',
      turnId: claudeTurn3Id,
      outcome: 'completed',
    })
    db.conversationRepository.recordWorkspaceChanges(changeSet3)

    turn1RunId = started1.run.id
    turn2RunId = started2.run.id
    turn1CheckpointId = cp1.id
    turn2CheckpointId = cp2.id

    const messages = db.drizzle
      .select()
      .from(conversationMessages)
      .all()
      .filter((m) => m.sessionId === sessionId)
    turn1AssistantMessageId =
      messages.find((m) => m.runId === started1.run.id && m.role === 'assistant')?.id ?? ''
    turn2AssistantMessageId =
      messages.find((m) => m.runId === started2.run.id && m.role === 'assistant')?.id ?? ''
    if (!turn1AssistantMessageId || !turn2AssistantMessageId) {
      throw new Error('Expected seeded assistant messages for both turns.')
    }
  } finally {
    db.close()
  }

  // Write deterministic synthetic native transcripts matching session-fork.spec.ts so Restore & fork works offline.
  const projectKey = directoryPath.replace(/[^a-zA-Z0-9]/gu, '-')
  await mkdir(join(fixture.claudeHome, 'projects', projectKey), { recursive: true })
  await writeFile(
    join(fixture.claudeHome, 'projects', projectKey, `${nativeClaudeSessionId}.jsonl`),
    [
      {
        type: 'user',
        uuid: claudeTurnId,
        parentUuid: null,
        sessionId: nativeClaudeSessionId,
        timestamp: seededCreatedAt,
        cwd: directoryPath,
        message: { role: 'user', content: 'Implement step v1' },
      },
      {
        type: 'assistant',
        uuid: claudeAnswerId,
        parentUuid: claudeTurnId,
        sessionId: nativeClaudeSessionId,
        timestamp: seededCreatedAt,
        cwd: directoryPath,
        message: {
          role: 'assistant',
          id: 'checkpoint-claude-v1',
          model: resolvedClaudeModel,
          content: [{ type: 'text', text: 'Completed step v1 in src/app.ts and turn1.txt.' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      },
      {
        type: 'user',
        uuid: claudeTurn3Id,
        parentUuid: claudeAnswerId,
        sessionId: nativeClaudeSessionId,
        timestamp: seededCreatedAt,
        cwd: directoryPath,
        message: { role: 'user', content: 'Advance to step v3' },
      },
      {
        type: 'assistant',
        uuid: claudeAnswer3Id,
        parentUuid: claudeTurn3Id,
        sessionId: nativeClaudeSessionId,
        timestamp: seededCreatedAt,
        cwd: directoryPath,
        message: {
          role: 'assistant',
          id: 'checkpoint-claude-v3',
          model: resolvedClaudeModel,
          content: [{ type: 'text', text: 'Completed step v3 in src/app.ts and turn3.txt.' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      },
    ]
      .map((record) => `${JSON.stringify(record)}\n`)
      .join(''),
  )
  await mkdir(join(fixture.codexHome, 'sessions'), { recursive: true })
  const codexTranscriptPath = join(fixture.codexHome, 'sessions', 'source.jsonl')
  await writeFile(
    codexTranscriptPath,
    [
      { type: 'session_meta', payload: { id: 'native-source-codex', history_mode: 'legacy' } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: codexTurnId } },
      {
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Advance to step v2' }],
        },
      },
      {
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [
            { type: 'output_text', text: 'Completed step v2 in src/app.ts and turn2.txt.' },
          ],
        },
        metadata: { client_authored: false },
      },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: codexTurnId } },
    ]
      .map((record) => `${JSON.stringify({ timestamp: seededCreatedAt, ...record })}\n`)
      .join(''),
  )
  await writeFile(
    join(dirname(fixture.databaseFile), 'codex-app-server-state.json'),
    JSON.stringify({
      methods: [],
      modelStarts: [],
      threadStarts: 0,
      threads: {
        'native-source-codex': {
          path: codexTranscriptPath,
          status: 'idle',
          model: 'gpt-fixture',
          reasoningEffort: 'medium',
          turns: [{ id: codexTurnId, status: 'completed', error: null }],
          items: [],
        },
      },
    }),
  )

  return {
    projectId,
    sessionId,
    sessionTitle,
    directoryPath,
    turn1RunId,
    turn2RunId,
    turn1CheckpointId,
    turn2CheckpointId,
    turn1AssistantMessageId,
    turn2AssistantMessageId,
  }
}

test('previews checkpoint impact, performs protective restore with SQLite audit, and undoes restore back to pre-restore dirty state', async () => {
  test.setTimeout(120_000)
  const fixture = await createRuntimeFixture()
  let app: ElectronApplication | undefined

  try {
    const seeded = await seedMainGitSessionWithCheckpoints(fixture)
    // Add dirty edits on top of Turn 3 so protective restore must capture & recover them.
    await writeFile(join(seeded.directoryPath, 'src', 'app.ts'), "export const step = 'dirty-v3'\n")
    await writeFile(join(seeded.directoryPath, 'extra-dirty.txt'), 'unsaved user edits\n')

    app = await fixture.launch()
    await ensureWideWindow(app)
    const window = await app.firstWindow()

    await window.getByRole('button', { name: seeded.sessionTitle, exact: true }).click()
    await expect(window.getByText('Completed step v1 in src/app.ts and turn1.txt.')).toBeVisible()
    await expect(window.getByText('Completed step v2 in src/app.ts and turn2.txt.')).toBeVisible()

    // Only Turn 1 and Turn 2 render Restore; latest Turn 3 omits Restore.
    await expect(window.getByRole('button', { name: 'Restore', exact: true })).toHaveCount(2)
    const turn1RestoreButton = window
      .locator(`[data-pact-workspace-changes="${seeded.turn1RunId}"]`)
      .getByRole('button', { name: 'Restore', exact: true })
    await expect(turn1RestoreButton).toBeVisible()
    await turn1RestoreButton.click()

    // Verify Restore Preview modal lists affected files and impact summary.
    const restoreDialog = window.getByRole('dialog')
    await expect(
      restoreDialog.getByRole('heading', { name: 'Restore files to this point?' }),
    ).toBeVisible()
    await expect(restoreDialog.getByText('Files to update on disk')).toBeVisible()
    await expect(restoreDialog.getByText('src/app.ts', { exact: true })).toBeVisible()
    await expect(restoreDialog.getByText('turn2.txt', { exact: true })).toBeVisible()
    await expect(restoreDialog.getByText('turn3.txt', { exact: true })).toBeVisible()
    await expect(restoreDialog.getByText('extra-dirty.txt', { exact: true })).toBeVisible()

    // Execute protective restore.
    await restoreDialog.getByRole('button', { name: 'Restore files', exact: true }).click()
    await expect(restoreDialog).toHaveCount(0)

    // Files match Turn 1 checkpoint exactly.
    expect(await readFile(join(seeded.directoryPath, 'src', 'app.ts'), 'utf8')).toBe(
      "export const step = 'v1'\n",
    )
    expect(await readFile(join(seeded.directoryPath, 'turn1.txt'), 'utf8')).toBe('from turn 1\n')
    expect(await pathExists(join(seeded.directoryPath, 'turn2.txt'))).toBe(false)
    expect(await pathExists(join(seeded.directoryPath, 'turn3.txt'))).toBe(false)
    expect(await pathExists(join(seeded.directoryPath, 'extra-dirty.txt'))).toBe(false)

    // Verify workspace_restore_ops and protective_restore checkpoint persisted in SQLite & Git ref.
    let protectiveCheckpointId = ''
    const roDb = ReadonlyFixtureDatabase.open(fixture)
    try {
      const ops = roDb.drizzle
        .select()
        .from(workspaceRestoreOps)
        .all()
        .filter((row) => row.sessionId === seeded.sessionId && row.kind === 'checkpoint_restore')
      expect(ops).toHaveLength(1)
      expect(ops[0]?.status).toBe('completed')
      expect(ops[0]?.targetCheckpointId).toBe(seeded.turn1CheckpointId)
      expect(ops[0]?.protectiveCheckpointId).toBeTruthy()

      const protective = roDb.drizzle
        .select()
        .from(sessionCheckpoints)
        .all()
        .filter((row) => row.sessionId === seeded.sessionId && row.kind === 'protective_restore')
      expect(protective).toHaveLength(1)
      expect(protective[0]?.id).toBe(ops[0]?.protectiveCheckpointId)
      protectiveCheckpointId = protective[0]!.id
      expect(git(seeded.directoryPath, ['show', `${protective[0]!.refName}:extra-dirty.txt`])).toBe(
        'unsaved user edits',
      )
    } finally {
      roDb.close()
    }

    // Click Undo strictly inside the restore divider (never racing with Turn 3's card Undo button).
    const restoreDivider = window.locator('[data-pact-restore-divider]').last()
    await expect(restoreDivider).toBeVisible()
    const undoDividerButton = restoreDivider.getByRole('button', { name: 'Undo', exact: true })
    await expect(undoDividerButton).toBeVisible()
    await undoDividerButton.click()

    const undoDialog = window.getByRole('dialog')
    await expect(undoDialog.getByRole('heading', { name: 'Undo last restore?' })).toBeVisible()
    await undoDialog.getByRole('button', { name: 'Undo restore', exact: true }).click()
    await expect(undoDialog).toHaveCount(0)

    expect(await readFile(join(seeded.directoryPath, 'src', 'app.ts'), 'utf8')).toBe(
      "export const step = 'dirty-v3'\n",
    )
    expect(await readFile(join(seeded.directoryPath, 'turn2.txt'), 'utf8')).toBe('from turn 2\n')
    expect(await readFile(join(seeded.directoryPath, 'turn3.txt'), 'utf8')).toBe('from turn 3\n')
    expect(await readFile(join(seeded.directoryPath, 'extra-dirty.txt'), 'utf8')).toBe(
      'unsaved user edits\n',
    )

    // Post-Undo SQLite audit: a 2nd completed restore op targets the protective checkpoint.
    const roDbAfterUndo = ReadonlyFixtureDatabase.open(fixture)
    try {
      const opsAfterUndo = roDbAfterUndo.drizzle
        .select()
        .from(workspaceRestoreOps)
        .all()
        .filter((row) => row.sessionId === seeded.sessionId && row.kind === 'checkpoint_restore')
      expect(opsAfterUndo).toHaveLength(2)
      expect(
        opsAfterUndo.some(
          (row) => row.targetCheckpointId === protectiveCheckpointId && row.status === 'completed',
        ),
      ).toBe(true)
    } finally {
      roDbAfterUndo.close()
    }
  } finally {
    try {
      if (app) await quitPact(app)
    } finally {
      await fixture.dispose()
    }
  }
})

test('restores checkpoint files and forks a new session at the turn cut boundary while keeping the source session intact', async () => {
  test.setTimeout(120_000)
  const fixture = await createRuntimeFixture({
    claudeConversation: 'fork_complete',
    claudeResolvedModel: resolvedClaudeModel,
    codexAppServer: 'fork_complete',
  })
  let app: ElectronApplication | undefined

  try {
    const seeded = await seedMainGitSessionWithCheckpoints(fixture)
    app = await fixture.launch()
    await ensureWideWindow(app)
    const window = await app.firstWindow()

    await window.getByRole('button', { name: seeded.sessionTitle, exact: true }).click()
    await expect(window.getByText('Completed step v3 in src/app.ts and turn3.txt.')).toBeVisible()

    // Click Restore strictly on Turn 2's card, where BOTH Claude and Codex have confirmed native history.
    await expect(window.getByRole('button', { name: 'Restore', exact: true })).toHaveCount(2)
    await window
      .locator(`[data-pact-workspace-changes="${seeded.turn2RunId}"]`)
      .getByRole('button', { name: 'Restore', exact: true })
      .click()
    const dialog = window.getByRole('dialog')
    await expect(
      dialog.getByRole('heading', { name: 'Restore files to this point?' }),
    ).toBeVisible()

    const forkCheckbox = dialog.getByRole('checkbox', { name: 'Also fork to a new session' })
    await expect(forkCheckbox).toBeEnabled()
    await forkCheckbox.check()

    const restoreAndForkButton = dialog.getByRole('button', {
      name: 'Restore & fork',
      exact: true,
    })
    await expect(restoreAndForkButton).toBeEnabled()
    await restoreAndForkButton.click()
    await expect(dialog).toHaveCount(0, { timeout: 30_000 })

    // Workspace files on disk were restored to Turn 2's checkpoint tree (v2 + turn1/turn2, no turn3).
    expect(await readFile(join(seeded.directoryPath, 'src', 'app.ts'), 'utf8')).toBe(
      "export const step = 'v2'\n",
    )
    expect(await readFile(join(seeded.directoryPath, 'turn1.txt'), 'utf8')).toBe('from turn 1\n')
    expect(await readFile(join(seeded.directoryPath, 'turn2.txt'), 'utf8')).toBe('from turn 2\n')
    expect(await pathExists(join(seeded.directoryPath, 'turn3.txt'))).toBe(false)

    // Verify forked session in SQLite & UI: inherits Turn 1 & Turn 2 cut boundary (excluding Turn 3) while source retains all 3 turns.
    await expect
      .poll(() => {
        const roDb = ReadonlyFixtureDatabase.open(fixture)
        try {
          return (
            roDb.drizzle
              .select()
              .from(sessionForkOperations)
              .all()
              .find((op) => op.sourceSessionId === seeded.sessionId && op.ready)?.sessionId ?? null
          )
        } finally {
          roDb.close()
        }
      })
      .not.toBeNull()

    const roDb = ReadonlyFixtureDatabase.open(fixture)
    try {
      const forkOp = roDb.drizzle
        .select()
        .from(sessionForkOperations)
        .all()
        .find((op) => op.sourceSessionId === seeded.sessionId && op.ready)
      if (!forkOp) throw new Error('Expected completed session_fork_operations row.')
      expect(forkOp.sourceMessageId).toBe(seeded.turn2AssistantMessageId)

      const restoreOps = roDb.drizzle
        .select()
        .from(workspaceRestoreOps)
        .all()
        .filter((row) => row.sessionId === seeded.sessionId && row.kind === 'checkpoint_restore')
      expect(restoreOps).toHaveLength(1)
      expect(restoreOps[0]?.status).toBe('completed')
      expect(restoreOps[0]?.targetCheckpointId).toBe(seeded.turn2CheckpointId)

      const forkedMessages = roDb.drizzle
        .select()
        .from(conversationMessages)
        .all()
        .filter((m) => m.sessionId === forkOp.sessionId)
      expect(forkedMessages.some((m) => m.content.includes('Completed step v1'))).toBe(true)
      expect(forkedMessages.some((m) => m.content.includes('Completed step v2'))).toBe(true)
      expect(forkedMessages.some((m) => m.content.includes('Completed step v3'))).toBe(false)

      const sourceMessages = roDb.drizzle
        .select()
        .from(conversationMessages)
        .all()
        .filter((m) => m.sessionId === seeded.sessionId)
      expect(sourceMessages.some((m) => m.content.includes('Completed step v1'))).toBe(true)
      expect(sourceMessages.some((m) => m.content.includes('Completed step v2'))).toBe(true)
      expect(sourceMessages.some((m) => m.content.includes('Completed step v3'))).toBe(true)

      const restoreDividerMsg = sourceMessages.find((m) => m.workspaceRestoreJson !== null)
      expect(restoreDividerMsg).toBeDefined()
      const dividerMeta = workspaceRestoreMessageMetaSchema.parse(
        JSON.parse(restoreDividerMsg!.workspaceRestoreJson!),
      )
      expect(dividerMeta.targetCheckpointId).toBe(seeded.turn2CheckpointId)
      expect(dividerMeta.forkedSessionId).toBe(forkOp.sessionId)
    } finally {
      roDb.close()
    }

    // Active view transitioned to the forked session showing Turn 1 & Turn 2 (NOT Turn 3) with unlocked composer.
    await expect(window.getByText('Completed step v1 in src/app.ts and turn1.txt.')).toBeVisible()
    await expect(window.getByText('Completed step v2 in src/app.ts and turn2.txt.')).toBeVisible()
    await expect(window.getByText('Completed step v3 in src/app.ts and turn3.txt.')).toHaveCount(0)
    await expect(window.getByRole('combobox', { name: 'Message', exact: true })).toBeEnabled()
  } finally {
    try {
      if (app) await quitPact(app)
    } finally {
      await fixture.dispose()
    }
  }
})

test('suppresses passive recording-unavailable banners under completed turns while preserving real change cards', async () => {
  const fixture = await createRuntimeFixture()
  let app: ElectronApplication | undefined
  try {
    const seeded = await seedMainGitSessionWithCheckpoints(fixture)
    const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
    let qaRunId = ''
    try {
      const rootStat = await stat(seeded.directoryPath, { bigint: true })
      const latestCp = db.workspaceChangesRepository.findLatestCheckpoint(seeded.sessionId)
      if (!latestCp) throw new Error('Expected seeded checkpoint.')
      const sessionRow = db.drizzle
        .select({ id: sessions.id, commentsRevision: sessions.commentsRevision })
        .from(sessions)
        .all()
        .find((row) => row.id === seeded.sessionId)
      const qaTurn = db.conversationRepository.beginRun({
        sessionId: seeded.sessionId,
        clientMessageId: randomUUID(),
        content: 'Summarize the layout delta for Jira.',
        expectedCommentsRevision: sessionRow?.commentsRevision ?? 0,
        commentIds: [],
        agentId: 'claude',
        settingsRevision: 1,
        model: 'opus',
        effort: 'high',
      })
      qaRunId = qaTurn.run.id
      const nativeSessionId = randomUUID()
      const qaTurnId = randomUUID()
      db.conversationRepository.recordDispatch(qaRunId, 'accepted', nativeSessionId)
      db.conversationRepository.applyEvent(seeded.sessionId, qaRunId, {
        agentId: 'claude',
        type: 'turn.started',
        turnId: qaTurnId,
      })
      db.conversationRepository.applyEvent(seeded.sessionId, qaRunId, {
        agentId: 'claude',
        type: 'text.completed',
        turnId: qaTurnId,
        outputId: 'qa-out',
        text: 'Layout verified with zero repository edits.',
      })
      db.conversationRepository.applyEvent(seeded.sessionId, qaRunId, {
        agentId: 'claude',
        type: 'turn.completed',
        turnId: qaTurnId,
        outcome: 'completed',
      })
      db.workspaceChangesRepository.begin({
        runId: qaRunId,
        sessionId: seeded.sessionId,
        projectId: seeded.projectId,
        agentId: 'claude',
        root: seeded.directoryPath,
        rootDevice: String(rootStat.dev),
        rootInode: String(rootStat.ino),
        preCheckpointId: latestCp.id,
        preTreeOid: latestCp.treeOid,
      })
      const recovered = db.workspaceChangesRepository.recoverInterruptedRecording(qaRunId)
      db.conversationRepository.recordWorkspaceRecordingUnavailable(
        qaRunId,
        recovered.undoUnavailableReason!,
      )
    } finally {
      db.close()
    }

    app = await fixture.launch({ PACT_TEST_SYSTEM_LOCALE: 'en-US' })
    const window = await app.firstWindow()
    await ensureWideWindow(app)
    await window.getByText(seeded.sessionTitle).first().click()
    await expect(window.getByText('Layout verified with zero repository edits.')).toBeVisible()
    await expect(window.locator('[data-pact-workspace-warning]')).toHaveCount(0)
    await expect(window.getByText(/closing Git checkpoint/u)).toHaveCount(0)
    await expect(
      window.locator(`[data-pact-workspace-changes="${seeded.turn1RunId}"]`),
    ).toBeVisible()
  } finally {
    try {
      if (app) await quitPact(app)
    } finally {
      await fixture.dispose()
    }
  }
})

test('suppresses bogus branch-switch Changes Cards, gates cross-HEAD Undo in en and zh-Hans, and re-anchors Whole session live on external checkout', async () => {
  test.setTimeout(120_000)
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    claudeConversation: 'complete',
  })
  let app: ElectronApplication | undefined
  try {
    const directoryPath = await realpath(
      await fixture.createProjectDirectory('head-epoch-e2e', true),
    )
    git(directoryPath, ['config', 'user.name', 'Pact E2E'])
    git(directoryPath, ['config', 'user.email', 'pact-e2e@example.com'])
    await mkdir(join(directoryPath, 'src'), { recursive: true })
    await writeFile(join(directoryPath, 'src', 'list.ts'), 'export const mode = "legacy"\n')
    await writeFile(join(directoryPath, 'src', 'dialog.ts'), 'export const open = false\n')
    git(directoryPath, ['add', '-A'])
    git(directoryPath, ['commit', '-m', 'base', '--quiet'])

    // Branch 3/9 with 40 historical branch-only files
    git(directoryPath, ['checkout', '-q', '-b', 'feature/epoch-gamma'])
    await Promise.all(
      Array.from({ length: 40 }, (_, idx) => {
        const i = idx + 1
        return writeFile(join(directoryPath, 'src', `b39-${i}.ts`), `export const m${i} = ${i}\n`)
      }),
    )
    git(directoryPath, ['add', '-A'])
    git(directoryPath, ['commit', '-m', '3/9 branch files', '--quiet'])

    // Branch 4/9 off base
    git(directoryPath, ['checkout', '-q', '-b', 'feature/epoch-alpha', 'HEAD~1'])
    await writeFile(
      join(directoryPath, 'src', 'upstream-change.ts'),
      'export const upstreamChange = true\n',
    )
    git(directoryPath, ['add', '-A'])
    git(directoryPath, ['commit', '-m', '4/9 teammate commit', '--quiet'])

    // Branch 5/9 off 4/9
    git(directoryPath, ['checkout', '-q', '-b', 'feature/epoch-beta'])
    await writeFile(join(directoryPath, 'src', 'seed-59.ts'), 'export const s59 = true\n')
    git(directoryPath, ['add', '-A'])
    git(directoryPath, ['commit', '-m', '5/9 seed', '--quiet'])

    // Start directory on 3/9 before Session 4/9 begins
    git(directoryPath, ['checkout', '-q', 'feature/epoch-gamma'])

    // Patch synthetic Claude SDK fixture so real Electron Utility drives 3 live turns:
    // Turn 1: clean branch switch 3/9 -> 4/9 (0 uncommitted edits -> NO card!)
    // Turn 2: branch switch 4/9 -> 5/9 + 2 uncommitted file edits (2-file card, Undo disabled)
    // Turn 3: same-HEAD edit on 5/9 (1-file card, Undo enabled)
    const claudeFixturePath = join(fixture.directory, 'claude-sdk-fixture.mjs')
    const claudeFixtureSource = await readFile(claudeFixturePath, 'utf8')
    await writeFile(
      claudeFixturePath,
      claudeFixtureSource
        .replace(
          "import { randomUUID } from 'node:crypto'",
          "import { execFileSync } from 'node:child_process'\nimport { randomUUID } from 'node:crypto'",
        )
        .replace(
          "let answer='Claude fixture response.'",
          [
            "let answer='Claude fixture response.'",
            "if (count === 1) { execFileSync('git', ['checkout', '-q', 'feature/epoch-alpha'], { cwd: process.cwd() }); answer = 'Switched cleanly to feature/epoch-alpha.' }",
            "else if (count === 2) { execFileSync('git', ['checkout', '-q', 'feature/epoch-beta'], { cwd: process.cwd() }); writeFileSync(join(process.cwd(), 'src', 'list.ts'), 'export const mode = \"standalone\"\\n'); writeFileSync(join(process.cwd(), 'src', 'dialog.ts'), 'export const open = true\\n'); answer = 'Migrated 2 components on feature/epoch-beta.' }",
            "else if (count === 3) { writeFileSync(join(process.cwd(), 'src', 'list.spec.ts'), 'export const spec = true\\n'); answer = 'Added list.spec.ts.' }",
          ].join('\n    '),
        ),
    )

    const projectId = randomUUID()
    const sessionId = randomUUID()
    const sessionTitle = 'Branch Epoch Session'
    const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
    try {
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'head-epoch-e2e',
        directoryPath,
        kind: 'git',
        createdAt: seededCreatedAt,
      })
      db.sessionRepository.create(
        { id: sessionId, projectId, title: sessionTitle, createdAt: seededCreatedAt },
        {
          lead: { agentId: 'claude', model: 'opus', effort: 'high' },
          roles: [defaultBuiltInAdvisorRole('codex', { model: 'gpt-fixture', effort: 'medium' })],
        },
      )
      db.sessionRepository.rename(sessionId, sessionTitle)
    } finally {
      db.close()
    }

    app = await fixture.launch({ PACT_TEST_SYSTEM_LOCALE: 'en-US' })
    const window = await app.firstWindow()
    await ensureWideWindow(app)
    await window.getByRole('button', { name: sessionTitle, exact: true }).click()
    const composer = window.getByRole('combobox', { name: 'Message', exact: true })

    // Turn 1: Clean branch switch 3/9 -> 4/9
    await composer.fill('Checkout feature/epoch-alpha')
    await composer.press('Enter')
    await expect(
      window.getByText('Switched cleanly to feature/epoch-alpha.', { exact: true }),
    ).toBeVisible({ timeout: 30_000 })
    await expect(window.locator('[data-pact-live-activity-bar]')).toHaveCount(0)
    await expect(window.locator('section[aria-label="Changes from this response"]')).toHaveCount(0)

    // Turn 2: Cross-HEAD branch switch 4/9 -> 5/9 + 2 uncommitted edits
    await composer.fill('Checkout feature/epoch-beta and edit 2 components')
    await composer.press('Enter')
    await expect(
      window.getByText('Migrated 2 components on feature/epoch-beta.', { exact: true }),
    ).toBeVisible({ timeout: 30_000 })
    await expect(window.locator('[data-pact-live-activity-bar]')).toHaveCount(0)

    // Turn 3: Same-HEAD follow-up edit on 5/9
    await composer.fill('Add spec on feature/epoch-beta')
    await composer.press('Enter')
    await expect(window.getByText('Added list.spec.ts.', { exact: true })).toBeVisible({
      timeout: 30_000,
    })
    await expect(window.locator('[data-pact-live-activity-bar]')).toHaveCount(0)

    // Turn 1 clean branch switch produced zero card; Turn 2 (cross-HEAD) & Turn 3 (same-HEAD) exist.
    const cards = window.locator('section[aria-label="Changes from this response"]')
    await expect(cards).toHaveCount(2)
    const card2 = cards.nth(0)
    const card3 = cards.nth(1)
    await expect(card2.getByText('Edited 2 files')).toBeVisible()
    await expect(card2.getByRole('button', { name: 'Undo', exact: true })).toBeDisabled()
    await expect(
      card2.getByText('Git HEAD changed during this reply; automatic Undo is unavailable.'),
    ).toBeAttached()
    await expect(card3.getByRole('button', { name: 'Undo', exact: true })).toBeEnabled()

    // Open Whole session -> must show only post-epoch list.spec.ts (1 file), zero 40-file branch pollution!
    await card2.getByRole('button', { name: 'View changes' }).click()
    await window.getByRole('tab', { name: /Whole session/u }).click()
    await expect(window.getByRole('tab', { name: /^Whole session\s*1$/u })).toBeVisible()
    await expect(window.getByRole('button', { name: 'Revert all' })).toBeVisible()

    // External terminal runs `git checkout -f feature/epoch-gamma` + edits `ext-39.ts`, then user focuses window!
    git(directoryPath, ['checkout', '-q', '-f', 'feature/epoch-gamma'])
    await writeFile(join(directoryPath, 'src', 'ext-39.ts'), 'export const ext = 1\n')
    await window.evaluate(() => {
      globalThis.dispatchEvent(new Event('focus'))
    })
    await expect(window.getByRole('button', { name: 'Revert all' })).toHaveCount(0)
    await expect(window.getByText('ext-39.ts').first()).toBeVisible()

    // Switch live to zh-Hans and verify localized cross-HEAD Undo reason!
    await window.getByRole('button', { name: /^(?:Open settings|Settings\b)/u }).click()
    await window.getByRole('button', { name: 'Appearance', exact: true }).click()
    await window.getByRole('combobox', { name: 'Language' }).selectOption('zh-Hans')
    await expect(window.locator('html')).toHaveAttribute('lang', 'zh-Hans')
    await window.keyboard.press('Escape')
    const zhCards = window.locator('[data-pact-workspace-changes]')
    await expect(
      zhCards.nth(0).getByText('此轮回复期间 Git 基准已变化，无法自动撤销。'),
    ).toBeAttached()
  } finally {
    try {
      if (app) await quitPact(app)
    } finally {
      await fixture.dispose()
    }
  }
})
