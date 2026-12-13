import { expect } from '@playwright/test'
import { createHash } from 'node:crypto'
import { chmod, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { DesktopBridge, WorkspaceChangesPage } from '../../../packages/contracts/src/index.js'

import {
  authMarker,
  closeRealWorkspace,
  launchRealWorkspace,
  readRealConversation,
  restartRealWorkspace,
  sendRealMessage,
  waitForRealCompletion,
  type RealWorkspace,
} from '../real-harness.js'
import { findNativeRecord } from '../real-native-evidence.js'
import { test } from '../runtime-fixture.js'

const baseline = [
  'export const agent = "before";',
  '',
  ...Array.from({ length: 12 }, (_, i) => `// stable ${i}`),
  '',
  'export const user = "before";',
  '',
].join('\n')
const edited = baseline.replace('agent = "before"', 'agent = "after"')
const digest = (value: string) => createHash('sha256').update(value).digest('hex')

async function settledChanges(ctx: RealWorkspace, id: string): Promise<WorkspaceChangesPage> {
  let value: WorkspaceChangesPage | undefined
  await expect
    .poll(
      async () => {
        const result = await ctx.page.evaluate(async (changeSetId) => {
          const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
          return bridge.readWorkspaceChanges({ changeSetId })
        }, id)
        if (result.ok) value = result.value
        return result.ok && result.value.changeSet.state !== 'recording'
      },
      { timeout: 60_000, intervals: [250, 500] },
    )
    .toBe(true)
  if (!value) throw new Error('Actual Native file-change record is unavailable')
  return value
}

async function finishWithOwnedClaudeApprovals(ctx: RealWorkspace, count: number): Promise<void> {
  const observer = new AbortController()
  let settled = false
  let failure: unknown
  const completion = waitForRealCompletion(ctx, count, ctx.sessionId, [], observer.signal).then(
    () => {
      settled = true
      return undefined
    },
    (error) => {
      failure = error
      settled = true
      return undefined
    },
  )
  const deadline = Date.now() + 180_000
  let approved = 0
  try {
    // oxlint-disable-next-line no-unmodified-loop-condition -- The independently observed real completion settles this bounded approval loop.
    while (!settled && Date.now() < deadline) {
      const card = ctx.page.getByRole('region', {
        name: 'Claude Code permission request',
        exact: true,
      })
      // oxlint-disable-next-line no-await-in-loop -- Inspect each live approval before granting.
      if (await card.isVisible()) {
        const once = card.getByRole('button', { name: 'Allow this tool call', exact: true })
        // oxlint-disable-next-line no-await-in-loop -- Wait for action rendering.
        await expect(once).toBeVisible({ timeout: 20_000 })
        // oxlint-disable-next-line no-await-in-loop -- Grant only owned Edit operations.
        const text = await card.innerText()
        const ownedScope = text.includes(ctx.projectDirectory) && text.includes('Edit')
        if (++approved > 4 || !ownedScope) throw new Error('Unexpected Native permission scope')
        // oxlint-disable-next-line no-await-in-loop -- Grant one owned edit call at a time.
        await once.click()
      }
      // oxlint-disable-next-line no-await-in-loop -- Keep bounded approval polling gentle.
      await new Promise((resume) => setTimeout(resume, 200))
    }
    if (!settled)
      throw new Error('Actual Native editing did not finish within its approval deadline')
    await completion
    if (failure) throw failure
  } finally {
    observer.abort()
    await completion
  }
}

async function diskState(
  ctx: RealWorkspace,
): Promise<Array<{ path: string; hash: string; mode: number }>> {
  return Promise.all(
    ['a.ts', 'z.ts', 'unrelated.txt'].map(async (path) => ({
      path,
      hash: digest(await readFile(join(ctx.projectDirectory, path), 'utf8')),
      mode: (await stat(join(ctx.projectDirectory, path))).mode & 0o777,
    })),
  )
}

test(
  'real Claude persistent session edits files, rejects Undo conflicts, and resumes cold via --resume',
  { tag: ['@real', '@real-core'] },
  async () => {
    test.setTimeout(600_000)
    const ctx = await launchRealWorkspace('real-claude-core', {
      activePair: ['claude', 'codex'],
    })
    try {
      for (const name of ['a.ts', 'z.ts']) {
        // oxlint-disable-next-line no-await-in-loop -- Establish both owned input files before asking Claude to edit them.
        await writeFile(join(ctx.projectDirectory, name), baseline, { mode: 0o644 })
      }
      await writeFile(join(ctx.projectDirectory, 'unrelated.txt'), 'user-owned file\n')

      const memoryToken = authMarker('CLAUDE_PERSIST')
      await sendRealMessage(
        ctx,
        `Remember the exact secret code ${memoryToken}. Also use the native Read and Edit tools to edit the existing a.ts and z.ts files. In each replace only agent = "before" with agent = "after". Keep every other byte unchanged. Do not use Bash, create files, or edit any other file. Reply briefly when finished.`,
        'primary',
      )
      await finishWithOwnedClaudeApprovals(ctx, 1)

      const completed = await readRealConversation(ctx)
      const run = completed.runs[0]!
      if (!run.nativeSessionId) throw new Error('Actual Claude native session ID is unavailable')
      const page = await settledChanges(ctx, run.id)
      expect(page.changeSet).toMatchObject({
        state: 'ready',
        fileCount: 2,
        undoUnavailableReason: null,
      })
      expect(page.files.map((file) => file.path).toSorted()).toEqual(['a.ts', 'z.ts'])
      for (const file of page.files) {
        // oxlint-disable-next-line no-await-in-loop -- Verify exact disk writes match requested edits.
        expect(await readFile(join(ctx.projectDirectory, file.path), 'utf8')).toBe(edited)
      }

      // Conflict detection rejects Undo without partial writes; resolving conflict lets Undo merge cleanly.
      const card = ctx.page.locator(`[data-pact-workspace-changes="${run.id}"]`)
      await expect(card.getByRole('button', { name: 'Undo', exact: true })).toBeEnabled()
      await writeFile(
        join(ctx.projectDirectory, 'z.ts'),
        edited.replace('agent = "after"', 'agent = "external conflict"'),
      )
      const conflictBefore = await diskState(ctx)
      await card.getByRole('button', { name: 'Undo', exact: true }).click()
      await expect(ctx.page.locator('[data-pact-toast-tone="warning"]')).toContainText(
        /conflict|No files were changed/iu,
      )
      expect(await diskState(ctx)).toEqual(conflictBefore)

      await writeFile(join(ctx.projectDirectory, 'z.ts'), edited)
      await writeFile(
        join(ctx.projectDirectory, 'a.ts'),
        edited.replace('user = "before"', 'user = "external edit"'),
      )
      await chmod(join(ctx.projectDirectory, 'a.ts'), 0o600)
      const currentMode = (await stat(join(ctx.projectDirectory, 'a.ts'))).mode & 0o777
      await card.getByRole('button', { name: 'Undo', exact: true }).click()
      await expect(card).toContainText('Undone')
      expect(await readFile(join(ctx.projectDirectory, 'a.ts'), 'utf8')).toBe(
        baseline.replace('user = "before"', 'user = "external edit"'),
      )
      expect((await stat(join(ctx.projectDirectory, 'a.ts'))).mode & 0o777).toBe(
        process.platform === 'win32' ? currentMode : 0o600,
      )
      expect(await readFile(join(ctx.projectDirectory, 'z.ts'), 'utf8')).toBe(baseline)
      expect(await readFile(join(ctx.projectDirectory, 'unrelated.txt'), 'utf8')).toBe(
        'user-owned file\n',
      )

      // Cold restart and continue via real Claude --resume -> recalls Turn 1 secret code in the SAME nativeSessionId!
      await restartRealWorkspace(ctx)
      await expect(ctx.page.locator(`[data-pact-workspace-changes="${run.id}"]`)).toContainText(
        'Undone',
      )
      await sendRealMessage(
        ctx,
        'What exact secret code did I ask you to remember in my previous message? Reply with only the code and do not use tools.',
        'primary',
      )
      const resumed = await waitForRealCompletion(ctx, 2)
      expect(resumed.runs[1]?.nativeSessionId).toBe(run.nativeSessionId)
      const lastAnswer = resumed.messages.findLast((msg) => msg.role === 'assistant')?.content
      expect(lastAnswer).toContain(memoryToken)
      expect((await findNativeRecord(ctx, 'claude', run.nativeSessionId)).claudeUserInputs).toBe(2)
    } finally {
      await closeRealWorkspace(ctx)
    }
  },
)
