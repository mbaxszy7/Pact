import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { access, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { PactDatabase } from '../../../packages/persistence/src/index.js'
import {
  agentRuns,
  sessionWorktrees,
  sessions,
} from '../../../packages/persistence/src/schema/index.js'
import { quitPact } from '../native-quit.js'
import { ReadonlyFixtureDatabase } from '../readonly-fixture-database.js'
import { createRuntimeFixture, test, type RuntimeFixture } from '../runtime-fixture.js'

const migrationsFolder = resolve(import.meta.dirname, '../../../packages/persistence/drizzle')

function isolatedGitEnv(): NodeJS.ProcessEnv {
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
  }
}

function git(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
    {
      cwd,
      encoding: 'utf8',
      env: isolatedGitEnv(),
    },
  ).trim()
}

function normalizeWorktreePath(targetPath: string): string {
  return process.platform === 'win32' ? resolve(targetPath).toLowerCase() : resolve(targetPath)
}

function listRegisteredWorktreePaths(repoPath: string): string[] {
  return git(repoPath, ['worktree', 'list', '--porcelain'])
    .split(/\r?\n/u)
    .filter((line) => line.startsWith('worktree '))
    .map((line) => normalizeWorktreePath(line.slice('worktree '.length)))
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath)
    return true
  } catch {
    return false
  }
}

async function seedGitProject(
  fixture: RuntimeFixture,
  options: { name: string; branch: string },
): Promise<{
  projectId: string
  projectName: string
  directoryPath: string
  baseBranch: string
  initialHeadOid: string
}> {
  const directoryPath = await realpath(await fixture.createProjectDirectory(options.name, true))
  git(directoryPath, ['config', 'user.name', 'Pact E2E'])
  git(directoryPath, ['config', 'user.email', 'pact-e2e@example.com'])
  git(directoryPath, ['checkout', '-B', options.branch])
  await mkdir(join(directoryPath, 'src'), { recursive: true })
  await writeFile(join(directoryPath, 'README.md'), '# Worktree Delivery E2E\n')
  await writeFile(join(directoryPath, 'src', 'app.ts'), "export const version = 'base'\n")
  git(directoryPath, ['add', '-A'])
  git(directoryPath, ['commit', '-m', 'initial base commit', '--quiet'])
  const initialHeadOid = git(directoryPath, ['rev-parse', options.branch])

  const projectId = randomUUID()
  const createdAt = new Date().toISOString()
  const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
  try {
    db.projectCatalogRepository.add({
      id: projectId,
      name: options.name,
      directoryPath,
      kind: 'git',
      createdAt,
    })
  } finally {
    db.close()
  }

  return {
    projectId,
    projectName: options.name,
    directoryPath,
    baseBranch: options.branch,
    initialHeadOid,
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

function readWorktreeRows(fixture: RuntimeFixture, projectId: string) {
  const db = ReadonlyFixtureDatabase.open(fixture)
  try {
    return db.drizzle
      .select()
      .from(sessionWorktrees)
      .all()
      .filter((row) => row.projectId === projectId)
  } finally {
    db.close()
  }
}

function readSessionRows(fixture: RuntimeFixture, projectId: string) {
  const db = ReadonlyFixtureDatabase.open(fixture)
  try {
    return db.drizzle
      .select()
      .from(sessions)
      .all()
      .filter((row) => row.projectId === projectId)
  } finally {
    db.close()
  }
}

async function createIsolatedWorktreeSession(
  window: Page,
  projectName: string,
  fixture: RuntimeFixture,
  projectId: string,
  expectedBaseRef: string,
) {
  const newSessionTrigger = window.getByRole('button', { name: `New Session in ${projectName}` })
  await newSessionTrigger.focus()
  await newSessionTrigger.click()
  await expect(window.getByText(`Session in ${projectName}`)).toBeVisible()

  const worktreeToggle = window.getByRole('button', { name: /Isolated worktree/ })
  await expect(worktreeToggle).toBeVisible()
  await worktreeToggle.click()
  await expect(worktreeToggle).toHaveAttribute('aria-pressed', 'true')
  await window.getByRole('button', { name: 'Create Session in Worktree', exact: true }).click()

  await expect
    .poll(() => {
      const rows = readWorktreeRows(fixture, projectId)
      return rows.find((row) => row.status === 'active')?.canonicalPath ?? null
    })
    .not.toBeNull()

  const activeWorktree = readWorktreeRows(fixture, projectId).find((row) => row.status === 'active')
  if (!activeWorktree) throw new Error('Expected an active session_worktrees row.')
  expect(activeWorktree.baseRef).toBe(expectedBaseRef)

  // Send one deterministic turn so the session locks its isolated worktree and enables delivery actions.
  const composer = window.getByRole('combobox', { name: 'Message', exact: true })
  await expect(composer).toBeVisible()
  await composer.fill('Prepare isolated worktree baseline')
  await composer.press('Enter')
  await expect(window.getByText('Bounded lifecycle response.', { exact: true })).toBeVisible()
  // Wait for the agent run to fully settle in SQLite so WorkspaceChanges releases its lock before delivery inspection.
  await expect
    .poll(() => {
      const db = ReadonlyFixtureDatabase.open(fixture)
      try {
        const session = db.drizzle
          .select()
          .from(sessions)
          .all()
          .find((row) => row.worktreeId === activeWorktree.id)
        if (!session) return null
        const runs = db.drizzle
          .select()
          .from(agentRuns)
          .all()
          .filter((row) => row.sessionId === session.id)
        return runs.length > 0 && runs.every((row) => row.status === 'completed')
      } finally {
        db.close()
      }
    })
    .toBe(true)
  return activeWorktree
}

async function openWorktreePopoverAction(
  window: Page,
  kind: 'dirty' | 'ready' | 'merged',
): Promise<void> {
  const trigger = window.getByRole('button', { name: /^Isolated worktree:/ })
  await expect(trigger).toBeVisible()
  await trigger.click()
  const action = window.locator(`[data-worktree-popover-delivery="${kind}"]`)
  await expect(action).toBeVisible()
  await action.click()
}

test('creates an isolated worktree session, isolates edits from main directory, commits offline, and squash-merges into dynamic target branch', async () => {
  test.setTimeout(120_000)
  const fixture = await createRuntimeFixture({
    claudeConversation: 'complete',
    codexAppServer: 'complete',
  })
  let app: ElectronApplication | undefined

  try {
    const seeded = await seedGitProject(fixture, {
      name: 'wt-delivery-project',
      branch: 'release/delivery-test',
    })
    app = await fixture.launch()
    await ensureWideWindow(app)
    const window = await app.firstWindow()

    const worktree = await createIsolatedWorktreeSession(
      window,
      seeded.projectName,
      fixture,
      seeded.projectId,
      seeded.baseBranch,
    )
    expect(worktree.canonicalPath).not.toBe(seeded.directoryPath)

    // Modify & add files inside the isolated worktree and prove main directory is untouched.
    await writeFile(join(worktree.canonicalPath, 'src', 'app.ts'), "export const version = 'wt'\n")
    await writeFile(
      join(worktree.canonicalPath, 'src', 'feature.ts'),
      "export const feature = 'delivered'\n",
    )
    expect(await readFile(join(seeded.directoryPath, 'src', 'app.ts'), 'utf8')).toBe(
      "export const version = 'base'\n",
    )
    expect(await pathExists(join(seeded.directoryPath, 'src', 'feature.ts'))).toBe(false)

    // Commit changes offline on the worktree branch via the locked worktree popover and commit modal.
    await openWorktreePopoverAction(window, 'dirty')
    const commitModal = window.locator('[data-worktree-delivery-modal="commit"]')
    await expect(commitModal).toBeVisible()
    await commitModal.getByLabel('Commit message').fill('feat: add worktree feature')
    await commitModal.getByRole('button', { name: 'Commit changes', exact: true }).click()
    await expect(commitModal).toHaveCount(0)

    // Worktree branch advances by 1 commit while dynamic target branch stays at initial HEAD.
    expect(git(seeded.directoryPath, ['rev-parse', seeded.baseBranch])).toBe(seeded.initialHeadOid)
    const worktreeHead = git(worktree.canonicalPath, ['rev-parse', 'HEAD'])
    expect(worktreeHead).not.toBe(seeded.initialHeadOid)

    // Squash merge into the dynamic non-main target branch.
    await openWorktreePopoverAction(window, 'ready')
    const mergeModal = window.locator('[data-worktree-delivery-modal="merge"]')
    await expect(mergeModal).toBeVisible()
    await mergeModal
      .getByRole('button', { name: `Squash merge into ${seeded.baseBranch}`, exact: true })
      .click()
    await expect(mergeModal).toHaveCount(0)

    // Verify target branch HEAD, clean git status, main directory files, and SQLite delivery state.
    const mergedHeadOid = git(seeded.directoryPath, ['rev-parse', seeded.baseBranch])
    expect(mergedHeadOid).not.toBe(seeded.initialHeadOid)
    expect(git(seeded.directoryPath, ['rev-parse', `${seeded.baseBranch}^`])).toBe(
      seeded.initialHeadOid,
    )
    expect(git(seeded.directoryPath, ['status', '--porcelain'])).toBe('')
    expect(await readFile(join(seeded.directoryPath, 'README.md'), 'utf8')).toBe(
      '# Worktree Delivery E2E\n',
    )
    expect(await readFile(join(seeded.directoryPath, 'src', 'app.ts'), 'utf8')).toBe(
      "export const version = 'wt'\n",
    )
    expect(await readFile(join(seeded.directoryPath, 'src', 'feature.ts'), 'utf8')).toBe(
      "export const feature = 'delivered'\n",
    )

    const persistedWorktree = readWorktreeRows(fixture, seeded.projectId).find(
      (row) => row.id === worktree.id,
    )
    expect(persistedWorktree?.mergedCommitOid).toBe(mergedHeadOid)
    expect(persistedWorktree?.preMergeBaseOid).toBe(seeded.initialHeadOid)
    expect(persistedWorktree?.pendingDeliveryJson).toBeNull()
  } finally {
    try {
      if (app) await quitPact(app)
    } finally {
      await fixture.dispose()
    }
  }
})

test('undoes a squash merge cleanly on target branch and archives with worktree cleanup', async () => {
  test.setTimeout(120_000)
  const fixture = await createRuntimeFixture({
    claudeConversation: 'complete',
    codexAppServer: 'complete',
  })
  let app: ElectronApplication | undefined

  try {
    const seeded = await seedGitProject(fixture, {
      name: 'wt-undo-clean-project',
      branch: 'feature/target-branch',
    })
    app = await fixture.launch()
    await ensureWideWindow(app)
    const window = await app.firstWindow()

    const worktree = await createIsolatedWorktreeSession(
      window,
      seeded.projectName,
      fixture,
      seeded.projectId,
      seeded.baseBranch,
    )
    await writeFile(join(worktree.canonicalPath, 'src', 'app.ts'), "export const version = 'v2'\n")
    await writeFile(join(worktree.canonicalPath, 'src', 'undoable.ts'), 'export const ok = true\n')

    // Commit and squash merge to reach merged_undoable state.
    await openWorktreePopoverAction(window, 'dirty')
    const commitModal = window.locator('[data-worktree-delivery-modal="commit"]')
    await expect(commitModal).toBeVisible()
    await commitModal.getByLabel('Commit message').fill('feat: undoable commit')
    await commitModal.getByRole('button', { name: 'Commit changes', exact: true }).click()
    await expect(commitModal).toHaveCount(0)

    await openWorktreePopoverAction(window, 'ready')
    const mergeModal = window.locator('[data-worktree-delivery-modal="merge"]')
    await expect(mergeModal).toBeVisible()
    await mergeModal
      .getByRole('button', { name: `Squash merge into ${seeded.baseBranch}`, exact: true })
      .click()
    await expect(mergeModal).toHaveCount(0)

    const firstMergedOid = git(seeded.directoryPath, ['rev-parse', seeded.baseBranch])
    expect(firstMergedOid).not.toBe(seeded.initialHeadOid)
    expect(listRegisteredWorktreePaths(seeded.directoryPath)).toContain(
      normalizeWorktreePath(worktree.canonicalPath),
    )

    // 1) Undo merge and verify target branch HEAD, clean status, main directory files, worktree preservation, and SQLite reconciliation.
    await openWorktreePopoverAction(window, 'merged')
    const undoModal = window.locator('[data-worktree-delivery-modal="undo"]')
    await expect(undoModal).toBeVisible()
    await undoModal.getByRole('button', { name: 'Undo merge', exact: true }).click()
    await expect(undoModal).toHaveCount(0)

    expect(git(seeded.directoryPath, ['rev-parse', seeded.baseBranch])).toBe(seeded.initialHeadOid)
    expect(git(seeded.directoryPath, ['status', '--porcelain'])).toBe('')
    expect(await readFile(join(seeded.directoryPath, 'README.md'), 'utf8')).toBe(
      '# Worktree Delivery E2E\n',
    )
    expect(await readFile(join(seeded.directoryPath, 'src', 'app.ts'), 'utf8')).toBe(
      "export const version = 'base'\n",
    )
    expect(await pathExists(join(seeded.directoryPath, 'src', 'undoable.ts'))).toBe(false)
    expect(await pathExists(join(worktree.canonicalPath, 'src', 'undoable.ts'))).toBe(true)

    const afterUndo = readWorktreeRows(fixture, seeded.projectId).find(
      (row) => row.id === worktree.id,
    )
    expect(afterUndo?.mergedCommitOid).toBeNull()
    expect(afterUndo?.preMergeBaseOid).toBeNull()
    expect(afterUndo?.pendingDeliveryJson).toBeNull()

    // 2) Re-merge and archive the session with permanent worktree removal via ArchiveConfirmation.
    await openWorktreePopoverAction(window, 'ready')
    await expect(mergeModal).toBeVisible()
    await mergeModal
      .getByRole('button', { name: `Squash merge into ${seeded.baseBranch}`, exact: true })
      .click()
    await expect(mergeModal).toHaveCount(0)
    const finalMergedOid = git(seeded.directoryPath, ['rev-parse', seeded.baseBranch])
    expect(finalMergedOid).not.toBe(seeded.initialHeadOid)

    const archiveSessionButton = window.getByRole('button', { name: /^Archive Session /u })
    await archiveSessionButton.focus()
    await archiveSessionButton.click()
    const archiveDialog = window.getByRole('dialog')
    await expect(archiveDialog).toBeVisible()
    await expect(archiveDialog).toContainText(`Squash-merged into ${seeded.baseBranch}`)
    await archiveDialog.getByText('Archive and remove worktree', { exact: true }).click()
    await expect(
      archiveDialog.getByRole('button', { name: 'Archive & delete worktree', exact: true }),
    ).toBeVisible()
    await archiveDialog
      .getByRole('button', { name: 'Archive & delete worktree', exact: true })
      .click()
    await expect(archiveDialog).toHaveCount(0)

    await expect
      .poll(
        () => readWorktreeRows(fixture, seeded.projectId).find((r) => r.id === worktree.id)?.status,
      )
      .toBe('removed')
    expect(await pathExists(worktree.canonicalPath)).toBe(false)
    expect(listRegisteredWorktreePaths(seeded.directoryPath)).not.toContain(
      normalizeWorktreePath(worktree.canonicalPath),
    )
    expect(git(seeded.directoryPath, ['rev-parse', seeded.baseBranch])).toBe(finalMergedOid)
    expect(git(seeded.directoryPath, ['status', '--porcelain'])).toBe('')
    expect(await readFile(join(seeded.directoryPath, 'README.md'), 'utf8')).toBe(
      '# Worktree Delivery E2E\n',
    )
    expect(await readFile(join(seeded.directoryPath, 'src', 'undoable.ts'), 'utf8')).toBe(
      'export const ok = true\n',
    )
    const sessionRows = readSessionRows(fixture, seeded.projectId)
    expect(
      sessionRows.some((row) => row.worktreeId === worktree.id && row.status === 'archived'),
    ).toBe(true)
  } finally {
    try {
      if (app) await quitPact(app)
    } finally {
      await fixture.dispose()
    }
  }
})

test('promotes a post-Q&A dirty Main session into a worktree with lossless copy, inline receipt without auto-continued badge, and generation fence', async () => {
  test.setTimeout(120_000)
  const fixture = await createRuntimeFixture({
    claudeConversation: 'complete',
    codexAppServer: 'complete',
  })
  let app: ElectronApplication | undefined

  try {
    const seeded = await seedGitProject(fixture, {
      name: 'wt-promote-dirty-project',
      branch: 'dev',
    })
    app = await fixture.launch()
    await ensureWideWindow(app)
    const window = await app.firstWindow()

    // 1. Create a Main session and complete 1 Q&A turn so it is non-empty and settled.
    const newSessionTrigger = window.getByRole('button', {
      name: `New Session in ${seeded.projectName}`,
    })
    await newSessionTrigger.focus()
    await newSessionTrigger.click()
    await window.getByRole('button', { name: 'Create Session', exact: true }).click()

    const composer = window.getByRole('combobox', { name: 'Message', exact: true })
    await expect(composer).toBeVisible()
    await composer.fill('Discuss architecture on Main before isolating')
    await composer.press('Enter')
    await expect(window.getByText('Bounded lifecycle response.', { exact: true })).toBeVisible()

    await expect
      .poll(() => {
        const ro = ReadonlyFixtureDatabase.open(fixture)
        try {
          const s = ro.drizzle
            .select()
            .from(sessions)
            .all()
            .find((row) => row.projectId === seeded.projectId)
          if (!s) return false
          const runs = ro.drizzle
            .select()
            .from(agentRuns)
            .all()
            .filter((r) => r.sessionId === s.id)
          return runs.length > 0 && runs.every((r) => r.status === 'completed')
        } finally {
          ro.close()
        }
      })
      .toBe(true)

    // 2. Dirty Main (staged + modified + untracked) and promote via ProjectContextMenu + Dirty-Main modal.
    await writeFile(join(seeded.directoryPath, 'README.md'), '# Staged Main Edit\n')
    git(seeded.directoryPath, ['add', 'README.md'])
    await writeFile(join(seeded.directoryPath, 'src', 'app.ts'), "export const version = 'dirty'\n")
    await writeFile(join(seeded.directoryPath, 'src', 'untracked.ts'), 'export const u = 1\n')

    const folderTrigger = window
      .locator('.pact-project-context button[popovertarget^="project-folder-"]')
      .first()
    await expect(folderTrigger).toBeVisible()
    await folderTrigger.click()
    await expect(window.getByText('Context carries over')).toBeVisible()
    const createPromoteBtn = window.getByText('Create & switch worktree').first()
    await expect(createPromoteBtn).toBeVisible()
    await createPromoteBtn.click()

    const modal = window.locator('[data-pact-worktree-dirty-modal]')
    await expect(modal).toBeVisible()
    await expect(modal).toContainText('Bring current changes over')
    await expect(modal).toContainText('Recommended')
    await expect(modal).toContainText('Start clean from HEAD')
    await expect(modal.locator('input[type="checkbox"]')).toHaveCount(0)
    await expect(modal).not.toContainText(/protective snapshot|保护快照/i)

    await window.locator('[data-pact-worktree-dirty-confirm]').click()
    await expect(modal).toHaveCount(0)

    // 3. Verify inline 'enter_worktree' receipt (zero Auto-continued badge) & lossless copy into worktree.
    const receiptRow = window.getByText('Switched to worktree').first()
    await expect(receiptRow).toBeVisible({ timeout: 20_000 })
    await expect(window.getByText('3 changes carried over')).toBeVisible()
    await expect(window.getByText(/Auto-continued|已自动续跑/i)).toHaveCount(0)

    await expect
      .poll(
        () =>
          readWorktreeRows(fixture, seeded.projectId).find((r) => r.status === 'active')
            ?.canonicalPath ?? null,
      )
      .not.toBeNull()
    const activeWt = readWorktreeRows(fixture, seeded.projectId).find((r) => r.status === 'active')!
    expect(await readFile(join(activeWt.canonicalPath, 'README.md'), 'utf8')).toBe(
      '# Staged Main Edit\n',
    )
    expect(git(activeWt.canonicalPath, ['show', ':README.md'])).toBe('# Staged Main Edit')
    expect(await readFile(join(activeWt.canonicalPath, 'src', 'app.ts'), 'utf8')).toBe(
      "export const version = 'dirty'\n",
    )
    expect(await readFile(join(activeWt.canonicalPath, 'src', 'untracked.ts'), 'utf8')).toBe(
      'export const u = 1\n',
    )
    // Main MUST stay untouched
    expect(await readFile(join(seeded.directoryPath, 'src', 'untracked.ts'), 'utf8')).toBe(
      'export const u = 1\n',
    )
    const promotedSession = readSessionRows(fixture, seeded.projectId).find(
      (row) => row.worktreeId === activeWt.id,
    )!
    expect(promotedSession.workspaceGeneration).toBe(1)

    // 4. Verify real-time WorktreeDelivery CTA on dirty promoted worktree + unlocked 'Switch back to Main'.
    const wtTrigger = window.getByRole('button', { name: /^Isolated worktree:/ })
    await expect(wtTrigger).toBeVisible({ timeout: 20_000 })
    await wtTrigger.click()
    await expect(window.locator('[data-worktree-popover-delivery="dirty"]')).toBeVisible({
      timeout: 20_000,
    })
    const exitTrigger = window.locator('[data-pact-worktree-exit-trigger]')
    await expect(exitTrigger).toBeVisible()
    await exitTrigger.click()

    // 5. Dirty worktree exit shows 2-choice WorktreeExitConfirmModal (zero checkboxes / zero protective snapshot).
    const exitModal = window.locator('[data-pact-worktree-exit-modal]')
    await expect(exitModal).toBeVisible({ timeout: 20_000 })
    await expect(exitModal).toContainText('Keep worktree & switch to Main')
    await expect(exitModal).toContainText('Recommended')
    await expect(exitModal).toContainText('Discard uncommitted changes & remove worktree folder')
    await expect(exitModal.locator('input[type="checkbox"]')).toHaveCount(0)
    await expect(exitModal).not.toContainText(/protective snapshot|保护快照/i)

    // Confirm default 'Keep' -> switches back to Main, preserves worktree folder, renders collapsed 'exit_worktree' receipt.
    await window.locator('[data-pact-worktree-exit-confirm]').click()
    await expect(exitModal).toHaveCount(0)
    await expect(window.getByText('Switched back to Main').first()).toBeVisible({ timeout: 20_000 })
    await expect(window.getByText(/Auto-continued|已自动续跑/i)).toHaveCount(0)

    const exitedSession = readSessionRows(fixture, seeded.projectId).find(
      (row) => row.id === promotedSession.id,
    )!
    expect(exitedSession.worktreeId).toBeNull()
    expect(exitedSession.workspaceGeneration).toBe(2)
    expect(await pathExists(activeWt.canonicalPath)).toBe(true)
    expect(
      readWorktreeRows(fixture, seeded.projectId).find((r) => r.id === activeWt.id)?.status,
    ).toBe('preserved')

    // Folder menu back on Main immediately exposes 'Create & switch worktree' again.
    await expect(folderTrigger).toBeVisible({ timeout: 20_000 })
    await folderTrigger.click()
    await expect(window.getByText('Create & switch worktree').first()).toBeVisible({
      timeout: 20_000,
    })
  } finally {
    try {
      if (app) await quitPact(app)
    } finally {
      await fixture.dispose()
    }
  }
})
