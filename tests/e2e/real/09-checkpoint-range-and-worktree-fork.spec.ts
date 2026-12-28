import { expect } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { DesktopBridge, WorkspaceChangesPage } from '../../../packages/contracts/src/index.js'

import {
  authMarker,
  closeRealWorkspace,
  launchRealWorkspace,
  readRealConversation,
  selectRealSession,
  sendRealMessage,
  waitForRealCompletion,
  type RealWorkspace,
} from '../real-harness.js'
import { test } from '../runtime-fixture.js'

const aBaseline = 'export const step = "v0";\nexport const extra = "base";\n'
const aAfterTurn1 = 'export const step = "v1";\nexport const extra = "base";\n'
const aAfterTurn2 = 'export const step = "v1";\nexport const extra = "v2";\n'
const bBaseline = 'export const onlyStep2 = "before";\n'
const bAfterTurn2 = 'export const onlyStep2 = "after";\n'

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

async function finishWithOwnedClaudeApprovals(
  ctx: RealWorkspace,
  count: number,
  sessionId: string,
  allowedRoot: string,
  allowedTools: readonly string[],
): Promise<void> {
  const observer = new AbortController()
  let settled = false
  let failure: unknown
  const completion = waitForRealCompletion(ctx, count, sessionId, [], observer.signal).then(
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
    // oxlint-disable-next-line no-unmodified-loop-condition -- Independently observed real completion settles this bounded approval loop.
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
        // oxlint-disable-next-line no-await-in-loop -- Grant only owned operations inside allowedRoot.
        const text = await card.innerText()
        const ownedScope =
          text.includes(allowedRoot) && allowedTools.some((tool) => text.includes(tool))
        if (++approved > 6 || !ownedScope) throw new Error('Unexpected Native permission scope')
        // oxlint-disable-next-line no-await-in-loop -- Grant one owned call at a time.
        await once.click()
      }
      // oxlint-disable-next-line no-await-in-loop -- Keep bounded approval polling gentle.
      await new Promise((resume) => setTimeout(resume, 200))
    }
    if (!settled) throw new Error('Actual Native turn did not finish within its approval deadline')
    await completion
    if (failure) throw failure
  } finally {
    observer.abort()
    await completion
  }
}

test(
  'real Claude multi-step edits support checkpoint range diff, session line origins, and dual-state worktree fork across Claude dual-store CWD',
  { tag: ['@real', '@real-extended'] },
  async () => {
    test.setTimeout(600_000)
    const ctx = await launchRealWorkspace('real-checkpoint-fork', {
      activePair: ['claude', 'codex'],
    })
    try {
      await writeFile(join(ctx.projectDirectory, 'a.ts'), aBaseline, { mode: 0o644 })
      await writeFile(join(ctx.projectDirectory, 'b.ts'), bBaseline, { mode: 0o644 })
      // Establish an initial HEAD commit so Git worktree creation has a valid base commit.
      const gitEnv = {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'Pact Real E2E',
        GIT_AUTHOR_EMAIL: 'pact-real-e2e@example.com',
        GIT_COMMITTER_NAME: 'Pact Real E2E',
        GIT_COMMITTER_EMAIL: 'pact-real-e2e@example.com',
      }
      execFileSync('git', ['add', 'a.ts', 'b.ts'], { cwd: ctx.projectDirectory, env: gitEnv })
      execFileSync(
        'git',
        [
          '-c',
          'commit.gpgsign=false',
          '-c',
          'core.hooksPath=/dev/null',
          'commit',
          '--quiet',
          '-m',
          'Initial real E2E baseline',
        ],
        { cwd: ctx.projectDirectory, env: gitEnv },
      )

      // Turn 1: real Claude Lead edits ONLY a.ts (v0 -> v1) and remembers step1Token.
      const step1Token = authMarker('CLAUDE_STEP1')
      await sendRealMessage(
        ctx,
        `Remember the exact non-sensitive continuity token ${step1Token}. Use only the native Read and Edit tools on the existing a.ts file to replace step = "v0" with step = "v1". Keep every other byte unchanged. Do not edit b.ts, do not create files, and do not use Bash. Reply briefly when done.`,
        'primary',
      )
      await finishWithOwnedClaudeApprovals(ctx, 1, ctx.sessionId, ctx.projectDirectory, [
        'Edit',
        'Read',
      ])

      const afterTurn1 = await readRealConversation(ctx)
      const run1 = afterTurn1.runs[0]!
      if (!run1.nativeSessionId) throw new Error('Actual Claude Turn 1 native session ID missing')
      const cs1 = await settledChanges(ctx, run1.id)
      expect(cs1.changeSet).toMatchObject({ state: 'ready', fileCount: 1 })
      expect(await readFile(join(ctx.projectDirectory, 'a.ts'), 'utf8')).toBe(aAfterTurn1)
      expect(await readFile(join(ctx.projectDirectory, 'b.ts'), 'utf8')).toBe(bBaseline)

      // Turn 2: real Claude Lead edits a.ts (extra -> v2) AND b.ts (before -> after) with future token.
      const step2Token = authMarker('CLAUDE_STEP2')
      await sendRealMessage(
        ctx,
        `Remember the exact non-sensitive future token ${step2Token}. Use only the native Read and Edit tools to edit existing a.ts (replace extra = "base" with extra = "v2") and existing b.ts (replace onlyStep2 = "before" with onlyStep2 = "after"). Keep every other byte unchanged. Do not create files and do not use Bash. Reply briefly when done.`,
        'primary',
      )
      await finishWithOwnedClaudeApprovals(ctx, 2, ctx.sessionId, ctx.projectDirectory, [
        'Edit',
        'Read',
      ])

      const afterTurn2 = await readRealConversation(ctx)
      const run2 = afterTurn2.runs[1]!
      const cs2 = await settledChanges(ctx, run2.id)
      expect(cs2.changeSet).toMatchObject({ state: 'ready', fileCount: 2 })
      expect(await readFile(join(ctx.projectDirectory, 'a.ts'), 'utf8')).toBe(aAfterTurn2)
      expect(await readFile(join(ctx.projectDirectory, 'b.ts'), 'utf8')).toBe(bAfterTurn2)

      // Verify M1-A (Step Range Diff) & M1-B (Session Line Origins) on real CLI checkpoints.
      const m1Results = await ctx.page.evaluate(
        async ({ sessionId }) => {
          const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
          const steps = await bridge.listSessionChangeSteps?.({ sessionId })
          if (!steps?.ok) return { ok: false as const, stage: 'steps' }
          const step1 = steps.value.steps.at(-1)
          const step2 = steps.value.steps[0]
          if (!step1?.preCheckpointId || !step1.postCheckpointId || !step2?.postCheckpointId) {
            return { ok: false as const, stage: 'missing_checkpoints', steps: steps.value.steps }
          }
          const rangeStep1 = await bridge.readSessionDiff?.({
            sessionId,
            target: 'checkpoint_range',
            fromCheckpointId: step1.preCheckpointId,
            toCheckpointId: step1.postCheckpointId,
          })
          const origins = await bridge.readSessionLineOrigins?.({
            sessionId,
            path: 'a.ts',
            target: 'working_tree',
          })
          return { ok: true as const, steps: steps.value.steps, rangeStep1, origins }
        },
        { sessionId: ctx.sessionId },
      )
      expect(m1Results.ok).toBe(true)
      if (!m1Results.ok) throw new Error(`M1 real verification failed at ${m1Results.stage}`)
      expect(m1Results.steps).toHaveLength(2)
      expect(m1Results.rangeStep1).toMatchObject({ ok: true, value: { fileCount: 1 } })
      if (m1Results.rangeStep1?.ok) {
        expect(m1Results.rangeStep1.value.files.map((f) => f.path)).toEqual(['a.ts'])
      }
      expect(m1Results.origins).toMatchObject({
        ok: true,
        value: { completeness: 'complete' },
      })
      if (m1Results.origins.ok) {
        const originBlocks = m1Results.origins.value.blocks
        const atLine = (line: number) =>
          originBlocks.find((b) => line >= b.startLine && line <= b.endLine)?.origin
        expect(atLine(1)).toMatchObject({ kind: 'recorded_step', runId: run1.id })
        expect(atLine(2)).toMatchObject({ kind: 'recorded_step', runId: run2.id })
      }

      // Execute Real M2 Dual-State Time-Travel Fork from Turn 1 into an Isolated worktree!
      const forkButtons = ctx.page.getByRole('button', {
        name: 'Fork conversation from this reply',
      })
      await expect(forkButtons).toHaveCount(2)
      await forkButtons.nth(0).click()
      const forkDialog = ctx.page.getByRole('dialog')
      await expect(forkDialog).toBeVisible()
      await expect(forkDialog.getByText('Checking agent history…')).toHaveCount(0, {
        timeout: 25_000,
      })
      const worktreeRadio = forkDialog.getByRole('radio', { name: 'Isolated worktree' })
      if (!(await worktreeRadio.isVisible())) {
        throw new Error(`Worktree radio missing from fork dialog: ${await forkDialog.innerText()}`)
      }
      await expect(worktreeRadio).toBeEnabled({ timeout: 15_000 })
      await worktreeRadio.click()
      await forkDialog.getByRole('button', { name: 'Create fork', exact: true }).click()
      await expect(forkDialog).toHaveCount(0, { timeout: 30_000 })

      // Wait for child session active worktree + native Claude dual-store fork ready!
      let childSessionId = ''
      let childWorktreePath = ''
      let lastForkSnapshot: unknown = null
      await expect
        .poll(
          async () => {
            const state = await ctx.page.evaluate(
              async ({ projectId, sourceSessionId }) => {
                const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
                const catalog = await bridge.getSessionCatalog(projectId)
                if (!catalog.ok) return { ready: false as const, stage: 'catalog' }
                const child = catalog.value.sessions.find(
                  (s) => s.id !== sourceSessionId && s.worktree?.status === 'active',
                )
                if (!child?.worktree)
                  return {
                    ready: false as const,
                    stage: 'no_child',
                    sessions: catalog.value.sessions.map((s) => ({
                      id: s.id,
                      worktree: s.worktree?.status ?? null,
                    })),
                  }
                const forkRead = await bridge.forkSession({
                  action: 'read',
                  sessionId: child.id,
                })
                const op =
                  forkRead.ok && forkRead.value.kind === 'state' ? forkRead.value.operation : null
                return {
                  ready: Boolean(op?.ready),
                  failed: Boolean(
                    op?.sides.some((s) => s.state === 'error' || s.state === 'unconfirmed'),
                  ),
                  operation: op,
                  childId: child.id,
                  worktreePath: child.worktree.canonicalPath,
                }
              },
              { projectId: ctx.projectId, sourceSessionId: ctx.sessionId },
            )
            lastForkSnapshot = state
            if ('failed' in state && state.failed) {
              throw new Error(
                `Real Claude worktree fork failed: ${JSON.stringify(state.operation)}`,
              )
            }
            if (!state.ready) return false
            childSessionId = state.childId
            childWorktreePath = state.worktreePath
            return true
          },
          { timeout: 60_000, intervals: [500, 1000] },
        )
        .toBe(true)
      expect(lastForkSnapshot).toBeTruthy()

      expect(childWorktreePath).not.toBe(ctx.projectDirectory)
      // Child worktree matches Turn 1 EXACTLY; Main stays untouched at Turn 2!
      expect(await readFile(join(childWorktreePath, 'a.ts'), 'utf8')).toBe(aAfterTurn1)
      expect(await readFile(join(childWorktreePath, 'b.ts'), 'utf8')).toBe(bBaseline)
      expect(await readFile(join(ctx.projectDirectory, 'a.ts'), 'utf8')).toBe(aAfterTurn2)
      expect(await readFile(join(ctx.projectDirectory, 'b.ts'), 'utf8')).toBe(bAfterTurn2)

      // Send a real follow-up prompt in the child worktree session -> proves Claude Dual-Store
      // Cross-CWD transcript fork + <pact_workspace_transition> + zero Turn-2 memory leakage!
      await selectRealSession(ctx, childSessionId)
      const childBefore = await readRealConversation(ctx, childSessionId)
      const priorRunCount = childBefore.runs.length
      await sendRealMessage(
        ctx,
        'Read a.ts in your current isolated worktree (relative path a.ts; do not read or modify any files outside your current worktree). Reply concisely with: (1) the exact continuity token starting with CLAUDE_STEP1_ from our conversation, (2) the exact value of extra in a.ts, and (3) NO_STEP2 if no token starting with CLAUDE_STEP2_ exists in our conversation.',
        'primary',
      )
      await finishWithOwnedClaudeApprovals(
        ctx,
        priorRunCount + 1,
        childSessionId,
        childWorktreePath,
        ['Read'],
      )

      const childAfter = await readRealConversation(ctx, childSessionId)
      const childReply = childAfter.messages.findLast((m) => m.role === 'assistant')?.content ?? ''
      expect(childReply).toContain(step1Token)
      expect(childReply).toContain('base')
      expect(childReply).not.toContain(step2Token)

      // Main directory files remain 100% untouched after the child worktree turn!
      expect(await readFile(join(ctx.projectDirectory, 'a.ts'), 'utf8')).toBe(aAfterTurn2)
      expect(await readFile(join(ctx.projectDirectory, 'b.ts'), 'utf8')).toBe(bAfterTurn2)
    } finally {
      await closeRealWorkspace(ctx)
    }
  },
)
