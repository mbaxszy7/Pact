import { expect } from '@playwright/test'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import type { DesktopBridge, WorkspaceChangesPage } from '../../../packages/contracts/src/index.js'

import {
  authMarker,
  closeRealWorkspace,
  launchRealWorkspace,
  readRealConversation,
  restartRealWorkspace,
  selectRealAskPermission,
  sendRealMessage,
  waitForRealCompletion,
  type RealWorkspace,
} from '../real-harness.js'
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

async function finishWithOwnedCodexApprovals(ctx: RealWorkspace, count: number): Promise<void> {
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
    // oxlint-disable-next-line no-unmodified-loop-condition -- Independently observed completion settles this loop.
    while (!settled && Date.now() < deadline) {
      const card = ctx.page.getByRole('region', { name: 'Codex permission request', exact: true })
      // oxlint-disable-next-line no-await-in-loop -- Inspect each approval before answering.
      if (await card.isVisible()) {
        const once = card.getByRole('button', { name: 'Allow these file changes', exact: true })
        // oxlint-disable-next-line no-await-in-loop -- Wait for action visibility.
        await expect(once).toBeVisible({ timeout: 20_000 })
        // oxlint-disable-next-line no-await-in-loop -- Verify exact file scope.
        const text = await card.innerText()
        const paths = [...text.matchAll(/^File: (.+)$/gmu)].map((match) => match[1]!)
        const ownedScope =
          paths.length === 1 &&
          resolve(ctx.projectDirectory, paths[0]!) === join(ctx.projectDirectory, 'a.ts')
        if (++approved > 4 || !ownedScope) throw new Error('Unexpected Native permission scope')
        // oxlint-disable-next-line no-await-in-loop -- Grant single edit action.
        await once.click()
      }
      // oxlint-disable-next-line no-await-in-loop -- Keep bounded approval polling gentle.
      await new Promise((resume) => setTimeout(resume, 200))
    }
    if (!settled) throw new Error('Actual Codex editing did not finish within its deadline')
    await completion
    if (failure) throw failure
  } finally {
    observer.abort()
    await completion
  }
}

test(
  'real Codex app-server edits via apply_patch, records Git checkpoints with Undo, and resumes cold via thread/resume',
  { tag: ['@real', '@real-core'] },
  async () => {
    test.setTimeout(600_000)
    const ctx = await launchRealWorkspace('real-codex-core')
    try {
      await writeFile(join(ctx.projectDirectory, 'a.ts'), baseline, { mode: 0o644 })
      if (process.platform === 'win32') {
        await selectRealAskPermission(ctx, 'codex')
      }
      const memoryToken = authMarker('CODEX_PERSIST')
      await sendRealMessage(
        ctx,
        process.platform === 'win32'
          ? `Note this non-sensitive test continuity token for later verification: ${memoryToken}. Use only the native apply_patch tool to apply this exact patch to the existing a.ts. Do not use shell commands, read other files, create files, or change other bytes. Reply briefly when finished.\n*** Begin Patch\n*** Update File: a.ts\n@@\n-export const agent = "before";\n+export const agent = "after";\n*** End Patch`
          : `Note this non-sensitive test continuity token for later verification: ${memoryToken}. Read a.ts and use the native apply_patch tool to replace only agent = "before" with agent = "after". Do not use shell commands to write files, create files, or change other bytes. Reply briefly when finished.`,
        'codex',
      )
      if (process.platform === 'win32') await finishWithOwnedCodexApprovals(ctx, 1)
      else await waitForRealCompletion(ctx, 1)

      const run = (await readRealConversation(ctx)).runs[0]!
      if (!run.nativeSessionId) throw new Error('Actual Codex thread ID is unavailable')
      const page = await settledChanges(ctx, run.id)
      expect(await readFile(join(ctx.projectDirectory, 'a.ts'), 'utf8')).toBe(edited)
      expect(page.changeSet).toMatchObject({
        state: 'ready',
        fileCount: 1,
        undoUnavailableReason: null,
      })

      const versionsAndCheckpoints = await ctx.page.evaluate(
        async ({ id, sessionId }) => {
          const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
          return {
            before: await bridge.readWorkspaceChangeFile({
              changeSetId: id,
              path: 'a.ts',
              side: 'before',
            }),
            after: await bridge.readWorkspaceChangeFile({
              changeSetId: id,
              path: 'a.ts',
              side: 'after',
            }),
            checkpoints: await bridge.listSessionCheckpoints?.({ sessionId }),
          }
        },
        { id: run.id, sessionId: ctx.sessionId },
      )
      expect(versionsAndCheckpoints.before).toMatchObject({
        ok: true,
        value: { status: 'available', file: { content: baseline } },
      })
      expect(versionsAndCheckpoints.after).toMatchObject({
        ok: true,
        value: { status: 'available', file: { content: edited } },
      })
      expect(versionsAndCheckpoints.checkpoints).toMatchObject({
        ok: true,
        value: { gitSupported: true, unavailableReason: null },
      })
      expect(
        versionsAndCheckpoints.checkpoints?.ok
          ? versionsAndCheckpoints.checkpoints.value.checkpoints.length
          : 0,
      ).toBeGreaterThanOrEqual(2)

      // Preview changes & Undo restores baseline cleanly.
      const card = ctx.page.locator(`[data-pact-workspace-changes="${run.id}"]`)
      await card.getByRole('button', { name: 'View changes', exact: true }).click()
      await expect(ctx.page.getByRole('button', { name: 'Close changes preview' })).toBeVisible()
      await ctx.page.getByRole('button', { name: 'Close changes preview' }).click()
      await card.getByRole('button', { name: 'Undo', exact: true }).click()
      await expect(card).toContainText('Undone')
      expect(await readFile(join(ctx.projectDirectory, 'a.ts'), 'utf8')).toBe(baseline)

      // Cold restart and resume via real codex thread/resume -> recalls Turn 1 continuity token in same thread!
      await restartRealWorkspace(ctx)
      await expect(ctx.page.locator(`[data-pact-workspace-changes="${run.id}"]`)).toContainText(
        'Undone',
      )
      await sendRealMessage(
        ctx,
        'What exact non-sensitive test continuity token (starting with CODEX_PERSIST_) appeared in my first message in this conversation? Reply with only that token and do not use tools.',
        'codex',
      )
      const resumed = await waitForRealCompletion(ctx, 2)
      expect(resumed.runs[1]?.nativeSessionId).toBe(run.nativeSessionId)
      const lastAnswer = resumed.messages.findLast((msg) => msg.role === 'assistant')?.content
      expect(lastAnswer).toContain(memoryToken)
    } finally {
      await closeRealWorkspace(ctx)
    }
  },
)
