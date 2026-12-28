import { expect, type ElectronApplication } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import {
  defaultBuiltInAdvisorRole,
  fileCommentAnchorSchema,
} from '../../../packages/contracts/src/index.js'
import { PactDatabase } from '../../../packages/persistence/src/index.js'
import { quitPact } from '../native-quit.js'
import { createRuntimeFixture, test, type RuntimeFixture } from '../runtime-fixture.js'

const migrationsFolder = resolve(import.meta.dirname, '../../../packages/persistence/drizzle')

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'E2E User',
      GIT_AUTHOR_EMAIL: 'e2e@example.com',
      GIT_COMMITTER_NAME: 'E2E User',
      GIT_COMMITTER_EMAIL: 'e2e@example.com',
    },
  }).trim()
}

function sha256(content: string): string {
  return createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex')
}

function makeContextLines(tag: string, count: number): string[] {
  return Array.from({ length: count }, (_, idx) => `// ${tag} context line ${idx + 1}`)
}

async function seedCodeTrailFixture(fixture: RuntimeFixture) {
  const repoRoot = await fixture.createProjectDirectory('code-trail-e2e')
  await mkdir(join(repoRoot, 'src/auth'), { recursive: true })
  await mkdir(join(repoRoot, 'src/transport'), { recursive: true })
  await mkdir(join(repoRoot, 'src/queue'), { recursive: true })

  const tokenGuardSource = [
    'export interface AuthToken {',
    '  readonly accessToken: string',
    '  readonly expiresAt: number',
    '}',
    '',
    'let inFlightRefresh: Promise<AuthToken> | null = null',
    '',
    ...makeContextLines('auth-top', 24),
    'export async function ensureFreshToken(',
    '  current: AuthToken,',
    '  fetcher: () => Promise<AuthToken>,',
    '): Promise<AuthToken> {',
    '  if (Date.now() < current.expiresAt - 15_000) {',
    '    return current',
    '  }',
    ...makeContextLines('auth-mid', 20),
    '  if (!inFlightRefresh) {',
    '    inFlightRefresh = fetcher().finally(() => {',
    '      inFlightRefresh = null',
    '    })',
    '  }',
    '  return inFlightRefresh',
    '}',
    ...makeContextLines('auth-bottom', 12),
    '',
  ].join('\n')

  const wsClientBefore = [
    "import { ensureFreshToken, type AuthToken } from '../auth/token-guard'",
    '',
    'export class WsClient {',
    '  private seq = 0',
    '  private token: AuthToken',
    '',
    ...makeContextLines('ws-top', 24),
    '  constructor(token: AuthToken) {',
    '    this.token = token',
    '  }',
    '',
    '  async sendFrame(payload: string): Promise<number> {',
    '    const seq = ++this.seq',
    '    return seq',
    '  }',
    ...makeContextLines('ws-bottom', 20),
    '}',
    '',
  ].join('\n')

  const wsClientAfter = [
    "import { ensureFreshToken, type AuthToken } from '../auth/token-guard'",
    "import { ReplayBuffer } from '../queue/replay-buffer'",
    '',
    'export class WsClient {',
    '  private seq = 0',
    '  private token: AuthToken',
    '  private readonly replay = new ReplayBuffer(128)',
    '',
    ...makeContextLines('ws-top', 24),
    '  constructor(token: AuthToken) {',
    '    this.token = token',
    '  }',
    '',
    '  async sendFrame(payload: string, refresh: () => Promise<AuthToken>): Promise<number> {',
    '    this.token = await ensureFreshToken(this.token, refresh)',
    '    const seq = ++this.seq',
    '    this.replay.enqueue(seq, payload)',
    '    return seq',
    '  }',
    ...makeContextLines('ws-bottom', 20),
    '}',
    '',
  ].join('\n')

  const replayBufferSource = [
    'export interface BufferedFrame {',
    '  readonly seq: number',
    '  readonly payload: string',
    '}',
    '',
    ...makeContextLines('queue-top', 40),
    'export class ReplayBuffer {',
    '  private readonly frames: BufferedFrame[] = []',
    '  constructor(private readonly maxFrames: number) {}',
    '',
    '  enqueue(seq: number, payload: string): void {',
    '    this.frames.push({ seq, payload })',
    '  }',
    '}',
    '',
  ].join('\n')

  await writeFile(join(repoRoot, 'src/auth/token-guard.ts'), tokenGuardSource, 'utf8')
  await writeFile(join(repoRoot, 'src/transport/ws-client.ts'), wsClientBefore, 'utf8')
  git(repoRoot, ['init', '-b', 'main', '--quiet'])
  git(repoRoot, ['add', '.'])
  git(repoRoot, ['commit', '--quiet', '-m', 'init'])

  const shortStaleSource = 'export const shortLine1 = 1\nexport const shortLine2 = 2\n'
  await writeFile(join(repoRoot, 'src/auth/short-stale.ts'), shortStaleSource, 'utf8')
  await writeFile(join(repoRoot, 'src/transport/ws-client.ts'), wsClientAfter, 'utf8')
  await writeFile(join(repoRoot, 'src/queue/replay-buffer.ts'), replayBufferSource, 'utf8')

  const canonicalRoot = await realpath(repoRoot)
  const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
  const projectId = randomUUID()
  const sessionId = randomUUID()
  const sessionTitle = 'Code Trail E2E Session'
  const createdAt = new Date().toISOString()

  const exploreTrailId = randomUUID()
  const exploreStep1Id = randomUUID()
  const exploreStep2Id = randomUUID()
  const exploreStep3Id = randomUUID()
  const exploreStep4DeletedId = randomUUID()
  const exploreStep5ShortStaleId = randomUUID()
  const changesTrailId = randomUUID()
  const changesStep1Id = randomUUID()
  const deletedFileSource = 'export const legacyFallback = () => true\n'
  let historicalAssistantMessageId = ''

  try {
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'sync-core',
      directoryPath: canonicalRoot,
      kind: 'git',
      createdAt,
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: sessionTitle, createdAt },
      {
        lead: { agentId: 'codex', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('claude')],
      },
    )

    // Run 1: explore Code Trail
    const run1 = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Explain the reconnect and token refresh flow.',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    db.conversationRepository.applyEvent(sessionId, run1.run.id, {
      agentId: 'codex',
      type: 'text.completed',
      turnId: 'e2e-t1',
      outputId: 'e2e-o1',
      text: 'Here is a 3-step Code Trail covering sendFrame, token refresh, and replay.',
    })
    db.conversationRepository.recordRunCodeTrail({
      sessionId,
      runId: run1.run.id,
      trail: {
        trailId: exploreTrailId,
        segmentOrdinal: 0,
        title: 'Reconnect & Single-Flight Auth Trail',
        mode: 'explore',
        scope: 'files',
        createdAt,
        steps: [
          {
            stepId: exploreStep1Id,
            title: 'Stage frame in WsClient',
            body: 'Ensure token freshness before incrementing `this.seq`.',
            filePath: 'src/transport/ws-client.ts',
            viewMode: 'file',
            startLine: 37,
            endLine: 42,
            contentHash: sha256(wsClientAfter),
          },
          {
            stepId: exploreStep2Id,
            title: 'Share inFlightRefresh promise',
            body: 'Clear `inFlightRefresh` inside `.finally()`.',
            filePath: 'src/auth/token-guard.ts',
            viewMode: 'file',
            startLine: 32,
            endLine: 64,
            contentHash: sha256(tokenGuardSource),
          },
          {
            stepId: exploreStep3Id,
            title: 'Buffer frames in ReplayBuffer',
            body: 'Keep unacked frames in `this.frames`.',
            filePath: 'src/queue/replay-buffer.ts',
            viewMode: 'file',
            startLine: 46,
            endLine: 53,
            contentHash: sha256(replayBufferSource),
          },
          {
            stepId: exploreStep4DeletedId,
            title: 'Legacy fallback removed later',
            body: 'Historical step pointing to a file that was later deleted on disk.',
            filePath: 'src/auth/legacy-removed.ts',
            viewMode: 'file',
            startLine: 1,
            endLine: 1,
            contentHash: sha256(deletedFileSource),
          },
          {
            stepId: exploreStep5ShortStaleId,
            title: 'Shortened stale file guard',
            body: 'Step anchored beyond current EOF after the file was shortened.',
            filePath: 'src/auth/short-stale.ts',
            viewMode: 'file',
            startLine: 25,
            endLine: 40,
            contentHash: sha256('old longer version of short-stale.ts\n'.repeat(45)),
          },
        ],
      },
    })
    db.conversationRepository.applyEvent(sessionId, run1.run.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: 'e2e-t1',
      outcome: 'completed',
    })

    // Seed a historical follow-up anchored to exploreTrailId + exploreStep2Id
    const revBeforeComment = db.conversationRepository.read(sessionId).commentsRevision
    const histCommentId = randomUUID()
    db.conversationRepository.saveCommentDraft({
      mode: 'create',
      sessionId,
      commentId: histCommentId,
      expectedCommentsRevision: revBeforeComment,
      anchor: fileCommentAnchorSchema.parse({
        type: 'file',
        path: 'src/auth/token-guard.ts',
        contentHash: sha256(tokenGuardSource),
        startLine: 32,
        startColumn: 1,
        endLine: 64,
        endColumn: 20,
        quote: 'if (!inFlightRefresh) {',
        trail: { trailId: exploreTrailId, stepId: exploreStep2Id },
      }),
      body: 'Does a rejected refresh clear inFlightRefresh immediately?',
    })
    const revAfterComment = db.conversationRepository.read(sessionId).commentsRevision
    const run2 = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Follow up on single-flight failure handling.',
      expectedCommentsRevision: revAfterComment,
      commentIds: [histCommentId],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    db.conversationRepository.applyEvent(sessionId, run2.run.id, {
      agentId: 'codex',
      type: 'text.completed',
      turnId: 'e2e-t2',
      outputId: 'e2e-o2',
      text: 'Yes — `.finally()` always clears `inFlightRefresh` even when `fetcher()` rejects.',
    })
    db.conversationRepository.applyEvent(sessionId, run2.run.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: 'e2e-t2',
      outcome: 'completed',
    })
    const snapAfterRun2 = db.conversationRepository.read(sessionId)
    historicalAssistantMessageId =
      snapAfterRun2.messages.find((m) => m.runId === run2.run.id && m.role === 'assistant')?.id ??
      ''

    // Run 3: changes Code Trail + WorkspaceChangeSet
    const run3 = db.conversationRepository.beginRun({
      sessionId,
      clientMessageId: randomUUID(),
      content: 'Walk through the uncommitted ReplayBuffer changes.',
      expectedCommentsRevision: snapAfterRun2.commentsRevision,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    db.conversationRepository.applyEvent(sessionId, run3.run.id, {
      agentId: 'codex',
      type: 'text.completed',
      turnId: 'e2e-t3',
      outputId: 'e2e-o3',
      text: 'Here is the changes walkthrough.',
    })
    db.conversationRepository.recordRunCodeTrail({
      sessionId,
      runId: run3.run.id,
      trail: {
        trailId: changesTrailId,
        segmentOrdinal: 0,
        title: 'ReplayBuffer Changes Trail',
        mode: 'changes',
        scope: 'uncommitted',
        createdAt,
        steps: [
          {
            stepId: changesStep1Id,
            title: 'Wire ReplayBuffer in WsClient',
            body: 'Await `ensureFreshToken` before enqueuing into `this.replay`.',
            filePath: 'src/transport/ws-client.ts',
            viewMode: 'diff',
            startLine: 37,
            endLine: 42,
            contentHash: sha256(wsClientAfter),
          },
        ],
      },
    })
    const changeSet = db.workspaceChangesRepository.begin({
      runId: run3.run.id,
      sessionId,
      projectId,
      agentId: 'codex',
      root: canonicalRoot,
      preCheckpointId: null,
      preTreeOid: null,
    })
    const settled = db.workspaceChangesRepository.settle({
      id: changeSet.id,
      postCheckpointId: null,
      postTreeOid: null,
      files: [
        {
          path: 'src/transport/ws-client.ts',
          previousPath: null,
          kind: 'modified',
          beforeBlobOid: null,
          afterBlobOid: null,
          before: {
            hash: sha256(wsClientBefore),
            bytes: Buffer.byteLength(wsClientBefore),
            mode: 0o100644,
          },
          after: {
            hash: sha256(wsClientAfter),
            bytes: Buffer.byteLength(wsClientAfter),
            mode: 0o100644,
          },
          additions: 5,
          deletions: 1,
          hidden: false,
          reason: null,
          beforeAvailable: true,
          afterAvailable: true,
          modeKnown: true,
          undoStrategy: 'three_way',
        },
      ],
    })
    db.conversationRepository.recordWorkspaceChanges(settled)
    db.conversationRepository.applyEvent(sessionId, run3.run.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: 'e2e-t3',
      outcome: 'completed',
    })
  } finally {
    db.close()
  }

  return {
    repoRoot,
    sessionId,
    sessionTitle,
    exploreTrailId,
    exploreStep1Id,
    exploreStep2Id,
    exploreStep3Id,
    exploreStep4DeletedId,
    exploreStep5ShortStaleId,
    changesTrailId,
    changesStep1Id,
    historicalAssistantMessageId,
  }
}

test('Code Trail end-to-end: explore walkthrough, historical Q&A, off-step return pill, + Ask trail anchor persistence, changes diff coexistence & exit zero residue', async () => {
  const fixture = await createRuntimeFixture({ mode: 'ui' })
  let app: ElectronApplication | undefined

  try {
    const seeded = await seedCodeTrailFixture(fixture)
    app = await fixture.launch()
    const page = await app.firstWindow()
    await page.setViewportSize({ width: 1440, height: 900 })

    // Open session and verify both CodeTrailCards render in Chat.
    await page.getByRole('button', { name: seeded.sessionTitle, exact: true }).click()
    await expect(
      page.locator(`[data-pact-code-trail-card="${seeded.exploreTrailId}"]`),
    ).toBeVisible()
    await expect(
      page.locator(`[data-pact-code-trail-card="${seeded.changesTrailId}"]`),
    ).toBeVisible()

    // Open Step 2 of explore trail directly from step row.
    await page
      .locator(
        `[data-pact-code-trail-card="${seeded.exploreTrailId}"] [data-pact-code-trail-step-row="${seeded.exploreStep2Id}"]`,
      )
      .click()

    const workbench = page.locator('[data-pact-code-review-workbench]')
    await expect(workbench).toBeVisible()

    // R08: Adaptive explore chrome hides Diff scope switcher & progress counter, shows Files tree with step badges.
    await expect(page.locator('[data-pact-cr-scope="session"]')).toHaveCount(0)
    await expect(page.locator('[data-pact-cr-files-progress]')).toHaveCount(0)
    await expect(
      page.locator(`[data-pact-code-trail-callout="${seeded.exploreStep2Id}"]`),
    ).toBeVisible({
      timeout: 15_000,
    })
    await expect(page.locator('[data-pact-cr-tree-item="src/auth/token-guard.ts"]')).toBeVisible()
    await expect(
      page.locator('[data-pact-cr-tree-item="src/queue/replay-buffer.ts"]'),
    ).toBeVisible()

    // R01/R02: Verify Next/Prev step transitions have zero loading/return-pill flash and optical viewport centering.
    await page.waitForTimeout(300)
    await page.evaluate(() => {
      const stats = { loadingFlashes: 0, returnPillFlashes: 0 }
      Reflect.set(window, 'codeTrailTransitionStats', stats)
      const observer = new MutationObserver(() => {
        if (document.querySelector('[data-pact-code-trail-return-pill]')) {
          stats.returnPillFlashes += 1
        }
        const sheet = document.querySelector('[data-pact-cr-editor-sheet]')
        if (
          sheet &&
          (sheet.querySelector('[aria-busy="true"]') ||
            /Loading file preview|Loading code view|Loading diff/u.test(sheet.textContent ?? ''))
        ) {
          stats.loadingFlashes += 1
        }
      })
      observer.observe(document.body, { childList: true, subtree: true })
      Reflect.set(window, 'codeTrailTransitionObserver', observer)
    })

    // Step 2 (tall 33-line range) -> Step 3 (near-EOF in replay-buffer.ts) -> back to Step 2
    await page.locator('[data-pact-code-trail-next]').click()
    await expect(
      page.locator(`[data-pact-code-trail-callout="${seeded.exploreStep3Id}"]`),
    ).toBeVisible({ timeout: 10_000 })
    await page.waitForTimeout(300)
    const step3SheetBox = await page.locator('[data-pact-cr-editor-sheet]').boundingBox()
    const step3CardBox = await page
      .locator(`[data-pact-code-trail-callout="${seeded.exploreStep3Id}"]`)
      .boundingBox()
    expect(step3SheetBox).not.toBeNull()
    expect(step3CardBox).not.toBeNull()
    if (step3SheetBox && step3CardBox) {
      const relTop = (step3CardBox.y - step3SheetBox.y) / step3SheetBox.height
      const relBottom =
        (step3CardBox.y + step3CardBox.height - step3SheetBox.y) / step3SheetBox.height
      const relCenter = (relTop + relBottom) / 2
      expect(relTop).toBeGreaterThanOrEqual(0.14)
      expect(relBottom).toBeLessThanOrEqual(0.85)
      expect(relCenter).toBeGreaterThanOrEqual(0.32)
      expect(relCenter).toBeLessThanOrEqual(0.72)
    }

    await page.locator('[data-pact-code-trail-prev]').click()
    await expect(
      page.locator(`[data-pact-code-trail-callout="${seeded.exploreStep2Id}"]`),
    ).toBeVisible({ timeout: 10_000 })
    await page.waitForTimeout(300)
    const step2SheetBox = await page.locator('[data-pact-cr-editor-sheet]').boundingBox()
    const step2CardBox = await page
      .locator(`[data-pact-code-trail-callout="${seeded.exploreStep2Id}"]`)
      .boundingBox()
    expect(step2SheetBox).not.toBeNull()
    expect(step2CardBox).not.toBeNull()
    if (step2SheetBox && step2CardBox) {
      const relTop = (step2CardBox.y - step2SheetBox.y) / step2SheetBox.height
      const relBottom =
        (step2CardBox.y + step2CardBox.height - step2SheetBox.y) / step2SheetBox.height
      const relCenter = (relTop + relBottom) / 2
      expect(relTop).toBeGreaterThanOrEqual(0.14)
      expect(relBottom).toBeLessThanOrEqual(0.85)
      expect(relCenter).toBeGreaterThanOrEqual(0.32)
      expect(relCenter).toBeLessThanOrEqual(0.72)
    }

    const transitionStats = await page.evaluate(() => {
      const obs: unknown = Reflect.get(window, 'codeTrailTransitionObserver')
      if (obs instanceof MutationObserver) obs.disconnect()
      const raw: unknown = Reflect.get(window, 'codeTrailTransitionStats')
      if (!raw || typeof raw !== 'object') return undefined
      return {
        loadingFlashes: Number(Reflect.get(raw, 'loadingFlashes')),
        returnPillFlashes: Number(Reflect.get(raw, 'returnPillFlashes')),
      }
    })
    expect(transitionStats).toEqual({ loadingFlashes: 0, returnPillFlashes: 0 })

    // R10: Historical Q&A starts collapsed, expands to show question + Agent reply excerpt.
    await expect(page.locator('[data-pact-code-trail-qa-body]')).toHaveCount(0)
    await page.locator('[data-pact-code-trail-qa-toggle]').click()
    await expect(page.locator('[data-pact-code-trail-qa-body]')).toBeVisible()
    await expect(page.locator('[data-pact-code-trail-qa-body]')).toContainText(
      'Does a rejected refresh clear inFlightRefresh immediately?',
    )
    await expect(page.locator('[data-pact-code-trail-qa-body]')).toContainText('always clears')

    // Navigate off-step to replay-buffer.ts -> 3-element floating return pill appears and returns cleanly.
    await page.locator('[data-pact-cr-tree-item="src/queue/replay-buffer.ts"]').click()
    const returnPill = page.locator('[data-pact-code-trail-return-pill]')
    await expect(returnPill).toBeVisible({ timeout: 10_000 })
    await page.locator('[data-pact-code-trail-return-btn]').click()
    await expect(
      page.locator(`[data-pact-code-trail-callout="${seeded.exploreStep2Id}"]`),
    ).toBeVisible({ timeout: 10_000 })
    await expect(returnPill).toBeHidden()

    // Click `+ Ask` inside callout -> empty inline composer shows Trail Step badge and saves authoritative 7-field anchor.trail in real SQLite!
    await page.locator('[data-pact-code-trail-ask]').click()
    const composerBadge = page.locator('[data-pact-inline-composer-trail-badge]')
    await expect(composerBadge).toBeVisible()
    await expect(composerBadge).toContainText('2/5')
    const composer = page.locator('[data-pact-inline-comment-textarea]')
    await expect(composer).toBeVisible()
    await expect(composer).toHaveValue('')
    await composer.fill('Should we add a 5s timeout guard around fetcher()?')
    await page.locator('[data-pact-inline-comment-save]').click()
    await expect(composer).toBeHidden()
    await expect(page.locator('[data-pact-inline-comment-trail-badge]')).toContainText('2/5')
    await expect(page.locator('[data-pact-cr-send-feedback-btn]')).toContainText('(1)')

    // R07: Step 4 points to a deleted file -> renders CodeTrailMissingFileStage (unavailable badge, disabled + Ask) and recovers cleanly via Next!
    await page.locator('[data-pact-code-trail-step-menu-btn]').click()
    await page.locator('[data-pact-code-trail-menu-item="3"]').click()
    await expect(
      page.locator(`[data-pact-code-trail-missing-file-stage="${seeded.exploreStep4DeletedId}"]`),
    ).toBeVisible({ timeout: 10_000 })
    await expect(page.locator('[data-pact-code-trail-unavailable-badge]')).toBeVisible()
    await expect(page.locator('[data-pact-code-trail-ask]')).toBeDisabled()
    await expect(page.locator('[data-pact-code-trail-return-pill]')).toHaveCount(0)

    // R06: Next from deleted Step 4 -> Step 5 (shortened stale file: 3 lines vs step lines 25-40) -> + Ask clamps cleanly and persists!
    await page.locator('[data-pact-code-trail-next]').click()
    await expect(
      page.locator(`[data-pact-code-trail-callout="${seeded.exploreStep5ShortStaleId}"]`),
    ).toBeVisible({ timeout: 10_000 })
    await expect(page.locator('[data-pact-code-trail-stale-badge]')).toBeVisible()
    await page.locator('[data-pact-code-trail-ask]').click()
    await expect(page.locator('[data-pact-inline-composer-trail-badge]')).toContainText('5/5')
    await page
      .locator('[data-pact-inline-comment-textarea]')
      .fill('Clamped follow-up on shortened stale file.')
    await page.locator('[data-pact-inline-comment-save]').click()
    await expect(page.locator('[data-pact-cr-send-feedback-btn]')).toContainText('(2)')

    // Return to Step 2 via step menu so Resume (2/5) check remains deterministic.
    await page.locator('[data-pact-code-trail-step-menu-btn]').click()
    await page.locator('[data-pact-code-trail-menu-item="1"]').click()
    await expect(
      page.locator(`[data-pact-code-trail-callout="${seeded.exploreStep2Id}"]`),
    ).toBeVisible({ timeout: 10_000 })

    // R05 (Opus Finding 1 regression guard): Open `+ Ask` on Step 2, exit trail while composer remains open, then save -> full 7-field step snapshot MUST still persist!
    await page.locator('[data-pact-code-trail-ask]').click()
    await expect(page.locator('[data-pact-inline-composer-trail-badge]')).toContainText('2/5')
    await page
      .locator('[data-pact-inline-comment-textarea]')
      .fill('Follow-up saved after exiting trail.')

    // R10: Exit trail -> zero callout, zero Q&A block, zero return pill, and Diff chrome returns.
    await page.locator('[data-pact-code-trail-exit]').click()
    await expect(page.locator('[data-pact-code-trail-callout]')).toHaveCount(0)
    await expect(page.locator('[data-pact-code-trail-qa-block]')).toHaveCount(0)
    await expect(page.locator('[data-pact-code-trail-return-pill]')).toHaveCount(0)
    await expect(page.locator('[data-pact-cr-scope="uncommitted"]')).toBeVisible()

    // Save the still-open trail-step composer after exitTrail() -> must keep stepId & stamp full 7-field snapshot.
    await page.locator('[data-pact-inline-comment-save]').click()
    await expect(page.locator('[data-pact-cr-send-feedback-btn]')).toContainText('(3)')

    // Return to Chat -> verify `Resume (2/5)` remembered progress on explore card -> open changes trail!
    await page.locator('[data-pact-cr-back-to-chat]').click()
    await expect(
      page.locator(`[data-pact-code-trail-start="${seeded.exploreTrailId}"]`),
    ).toContainText('Resume (2/5)')

    // Single-active mutex: open changes trail -> opens Diff mode with hunk pill + trail callout coexisting cleanly.
    await page.locator(`[data-pact-code-trail-start="${seeded.changesTrailId}"]`).click()
    await expect(
      page.locator(`[data-pact-code-trail-callout="${seeded.changesStep1Id}"]`),
    ).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('[data-pact-cr-hunk-pill]').first()).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('[data-pact-cr-scope="uncommitted"]')).toBeVisible()

    // Quit Electron cleanly before opening SQLite directly to verify persisted authoritative 7-field anchor.trail.
    await quitPact(app)
    app = undefined

    const verifyDb = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
    try {
      const snapshot = verifyDb.conversationRepository.read(seeded.sessionId)
      const savedDraft = snapshot.comments.find((c) =>
        c.body.includes('5s timeout guard around fetcher'),
      )
      expect(savedDraft).toBeDefined()
      expect(savedDraft?.anchor.type).toBe('file')
      if (savedDraft?.anchor.type === 'file') {
        expect(savedDraft.anchor.trail).toEqual({
          trailId: seeded.exploreTrailId,
          trailTitle: 'Reconnect & Single-Flight Auth Trail',
          totalSteps: 5,
          stepId: seeded.exploreStep2Id,
          stepNumber: 2,
          stepTitle: 'Share inFlightRefresh promise',
          stepBody: 'Clear `inFlightRefresh` inside `.finally()`.',
        })
      }
      const clampedDraft = snapshot.comments.find((c) =>
        c.body.includes('Clamped follow-up on shortened stale file'),
      )
      expect(clampedDraft).toBeDefined()
      expect(clampedDraft?.anchor.type).toBe('file')
      if (clampedDraft?.anchor.type === 'file') {
        expect(clampedDraft.anchor.startLine).toBeLessThanOrEqual(3)
        expect(clampedDraft.anchor.endLine).toBeLessThanOrEqual(3)
        expect(clampedDraft.anchor.trail).toEqual({
          trailId: seeded.exploreTrailId,
          trailTitle: 'Reconnect & Single-Flight Auth Trail',
          totalSteps: 5,
          stepId: seeded.exploreStep5ShortStaleId,
          stepNumber: 5,
          stepTitle: 'Shortened stale file guard',
          stepBody: 'Step anchored beyond current EOF after the file was shortened.',
        })
      }
      const postExitDraft = snapshot.comments.find((c) =>
        c.body.includes('Follow-up saved after exiting trail'),
      )
      expect(postExitDraft).toBeDefined()
      expect(postExitDraft?.anchor.type).toBe('file')
      if (postExitDraft?.anchor.type === 'file') {
        expect(postExitDraft.anchor.trail).toEqual({
          trailId: seeded.exploreTrailId,
          trailTitle: 'Reconnect & Single-Flight Auth Trail',
          totalSteps: 5,
          stepId: seeded.exploreStep2Id,
          stepNumber: 2,
          stepTitle: 'Share inFlightRefresh promise',
          stepBody: 'Clear `inFlightRefresh` inside `.finally()`.',
        })
      }
    } finally {
      verifyDb.close()
    }
  } finally {
    if (app) {
      await quitPact(app)
    }
    await fixture.dispose()
  }
})
