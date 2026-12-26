import { expect } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { DesktopBridge } from '../../../packages/contracts/src/index.js'

import {
  authMarker,
  closeRealWorkspace,
  launchRealWorkspace,
  readRealConversation,
  sendRealMessage,
  waitForRealCompletion,
} from '../real-harness.js'
import { test } from '../runtime-fixture.js'

test(
  'real mid-session Lead model change, CLI default reset, and Lead CLI switch carry context across Claude and Codex',
  { tag: ['@real', '@real-extended'] },
  async () => {
    test.setTimeout(600_000)
    const ctx = await launchRealWorkspace('real-mid-session-switch', {
      activePair: ['claude', 'codex'],
    })
    try {
      const token = authMarker('MID_SWITCH')
      const instrMarkerV1 = authMarker('LEAD_INSTR_V1')
      const instrMarkerV2 = authMarker('LEAD_INSTR_V2')

      // 1. Turn 1 on real Claude Lead establishes a unique continuity token.
      await sendRealMessage(
        ctx,
        `Remember this non-sensitive continuity token for later verification: ${token}. Reply with only ACK and do not use tools.`,
        'primary',
      )
      const afterTurn1 = await waitForRealCompletion(ctx, 1)
      const run1 = afterTurn1.runs[0]!
      expect(run1.agentId).toBe('claude')
      if (!run1.nativeSessionId) throw new Error('Actual Claude native session ID is unavailable')

      // 2. Use inline Composer quick-picker to select a concrete Claude model (+ effort if supported),
      //    then send Turn 2 on the SAME live Claude native thread.
      await ctx.page.locator('[data-pact-role-strip-trigger]').click()
      const modelSelect = ctx.page.locator('[data-pact-composer-lead-model]')
      await expect(modelSelect).toBeEnabled({ timeout: 30_000 })
      const concreteModel = await modelSelect.evaluate((element) => {
        if (!(element instanceof HTMLSelectElement)) return null
        const option = [...element.options].find((item) => item.value.trim().length > 0)
        return option?.value ?? null
      })
      if (!concreteModel) throw new Error('Real Claude model catalog returned no selectable model')

      await modelSelect.selectOption(concreteModel)
      await expect
        .poll(
          async () =>
            ctx.page.evaluate(async (id) => {
              const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
              const res = await bridge.getSessionSettings(id, ['claude'])
              return res.ok ? res.value.session.settings.lead.model : null
            }, ctx.sessionId),
          { timeout: 20_000 },
        )
        .toBe(concreteModel)

      const effortSelect = ctx.page.locator('[data-pact-composer-lead-effort]')
      if (await effortSelect.isEnabled()) {
        const concreteEffort = await effortSelect.evaluate((element) => {
          if (!(element instanceof HTMLSelectElement)) return null
          const option = [...element.options].find((item) => item.value.trim().length > 0)
          return option?.value ?? null
        })
        if (concreteEffort) {
          await effortSelect.selectOption(concreteEffort)
          await expect
            .poll(
              async () =>
                ctx.page.evaluate(async (id) => {
                  const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
                  const res = await bridge.getSessionSettings(id, ['claude'])
                  return res.ok ? res.value.session.settings.lead.effort : null
                }, ctx.sessionId),
              { timeout: 20_000 },
            )
            .toBe(concreteEffort)
        }
      }

      await ctx.page.keyboard.press('Escape')
      await sendRealMessage(
        ctx,
        'What exact non-sensitive continuity token (starting with MID_SWITCH_) did I ask you to remember? Reply with only that token and do not use tools.',
        'primary',
      )
      const afterTurn2 = await waitForRealCompletion(ctx, 2)
      const run2 = afterTurn2.runs[1]!
      expect(run2.agentId).toBe('claude')
      expect(run2.nativeSessionId).toBe(run1.nativeSessionId)
      const answer2 = afterTurn2.messages.findLast((msg) => msg.role === 'assistant')?.content ?? ''
      expect(answer2).toContain(token)

      // 3. Reset Lead model back to CLI default via inline Composer quick-picker, then click "Switch CLI…".
      await ctx.page.locator('[data-pact-role-strip-trigger]').click()
      await expect(modelSelect).toBeEnabled({ timeout: 20_000 })
      await modelSelect.selectOption('')
      await expect
        .poll(
          async () =>
            ctx.page.evaluate(async (id) => {
              const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
              const res = await bridge.getSessionSettings(id, ['claude'])
              return res.ok
                ? {
                    model: res.value.session.settings.lead.model,
                    effort: res.value.session.settings.lead.effort,
                  }
                : null
            }, ctx.sessionId),
          { timeout: 20_000 },
        )
        .toEqual({ model: null, effort: null })

      await ctx.page.locator('[data-pact-composer-switch-cli]').click()
      const leadCliSelect = ctx.page.getByRole('combobox', { name: 'Lead Agent CLI', exact: true })
      await expect(leadCliSelect).toBeVisible({ timeout: 30_000 })
      await expect(leadCliSelect).toBeEnabled({ timeout: 30_000 })
      await leadCliSelect.selectOption('codex')
      await expect(
        ctx.page.getByText(
          'Switching Lead CLI starts a fresh session and carries recent context automatically.',
        ),
      ).toBeVisible()
      const leadInstructionsInput = ctx.page.getByRole('textbox', {
        name: 'Instructions (Markdown)',
        exact: true,
      })
      await leadInstructionsInput.fill(
        `### Output format\n- Always include the exact token ${instrMarkerV1} on a new line at the end of every reply.`,
      )
      const saveChanges = ctx.page.getByRole('button', { name: 'Save changes', exact: true })
      await expect(saveChanges).toBeEnabled({ timeout: 30_000 })
      await saveChanges.click()
      await expect(ctx.page.getByText('Up to date', { exact: true })).toBeVisible({
        timeout: 30_000,
      })
      await ctx.page.getByRole('button', { name: 'Close Session settings', exact: true }).click()

      // 4. Turn 3 on real Codex Lead recalls Turn 1's exact continuity token via cross-CLI incremental handoff
      //    and obeys Lead Markdown instructions V1 on thread/start.
      await sendRealMessage(
        ctx,
        'What exact non-sensitive continuity token (starting with MID_SWITCH_) appeared in my first message in this conversation? State that token clearly and do not use tools.',
        'primary',
      )
      const afterTurn3 = await waitForRealCompletion(ctx, 3)
      const latest = await readRealConversation(ctx)
      const run3 = afterTurn3.runs[2]!
      expect(run3.agentId).toBe('codex')
      if (!run3.nativeSessionId) throw new Error('Actual Codex thread ID is unavailable')
      expect(run3.nativeSessionId).not.toBe(run1.nativeSessionId)
      expect(
        latest.nativeContexts.some(
          (entry) => entry.agentId === 'codex' && entry.nativeSessionId === run3.nativeSessionId,
        ),
      ).toBe(true)
      const answer3 = afterTurn3.messages.findLast((msg) => msg.role === 'assistant')?.content ?? ''
      expect(answer3).toContain(token)
      expect(answer3).toContain(instrMarkerV1)

      // 5. Update Lead Markdown instructions mid-session (V1 -> V2) on the SAME persistent Codex thread
      //    and verify Turn 4 receives the live developer update without starting a new thread.
      await ctx.page.locator('[data-pact-role-strip-trigger]').click()
      await ctx.page.locator('[data-pact-composer-switch-cli]').click()
      await expect(leadInstructionsInput).toBeVisible({ timeout: 30_000 })
      await leadInstructionsInput.fill(
        `### Output format\n- Always include the exact token ${instrMarkerV2} at the end of every reply, and never output ${instrMarkerV1}.`,
      )
      await expect(saveChanges).toBeEnabled({ timeout: 30_000 })
      await saveChanges.click()
      await expect(ctx.page.getByText('Up to date', { exact: true })).toBeVisible({
        timeout: 30_000,
      })
      await ctx.page.getByRole('button', { name: 'Close Session settings', exact: true }).click()

      await sendRealMessage(
        ctx,
        'Reply with READY and follow your current output format instructions. Do not use tools.',
        'primary',
      )
      const afterTurn4 = await waitForRealCompletion(ctx, 4)
      const run4 = afterTurn4.runs[3]!
      expect(run4.agentId).toBe('codex')
      expect(run4.nativeSessionId).toBe(run3.nativeSessionId)
      const answer4 = afterTurn4.messages.findLast((msg) => msg.role === 'assistant')?.content ?? ''
      expect(answer4).toContain(instrMarkerV2)
      expect(answer4).not.toContain(instrMarkerV1)
    } finally {
      await closeRealWorkspace(ctx)
    }
  },
)

test(
  'real post-Q&A dirty-Main promotion to worktree carries uncommitted edits and conversation context across workspace generations',
  { tag: ['@real', '@real-extended'] },
  async () => {
    test.setTimeout(420_000)
    const ctx = await launchRealWorkspace('real-worktree-promote-handoff', {
      activePair: ['claude', 'codex'],
    })
    try {
      const token = authMarker('WT_PROMOTE')
      const carriedMarker = authMarker('WT_FILE')

      // Seed an initial Git commit so the repo has a valid HEAD branch for worktree creation.
      await writeFile(
        join(ctx.projectDirectory, 'README.md'),
        '# Real Worktree Promotion\n',
        'utf8',
      )
      const gitEnv = {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
        GIT_AUTHOR_NAME: 'Pact E2E',
        GIT_AUTHOR_EMAIL: 'pact-e2e@example.com',
        GIT_COMMITTER_NAME: 'Pact E2E',
        GIT_COMMITTER_EMAIL: 'pact-e2e@example.com',
      }
      execFileSync('git', ['-c', 'commit.gpgsign=false', 'checkout', '-B', 'dev'], {
        cwd: ctx.projectDirectory,
        env: gitEnv,
      })
      execFileSync('git', ['add', 'README.md'], { cwd: ctx.projectDirectory, env: gitEnv })
      execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'init', '--quiet'], {
        cwd: ctx.projectDirectory,
        env: gitEnv,
      })

      // 1. Turn 1 on Main establishes a continuity token with the real CLI Lead.
      await sendRealMessage(
        ctx,
        `Remember this non-sensitive continuity token for later verification: ${token}. Reply with only ACK and do not use tools.`,
        'primary',
      )
      const afterTurn1 = await waitForRealCompletion(ctx, 1)
      expect(afterTurn1.runs[0]?.status).toBe('completed')

      // 2. Create an uncommitted untracked file on Main and promote via ProjectContextMenu + Dirty-Main modal.
      const carriedFileName = 'carried-note.txt'
      await writeFile(join(ctx.projectDirectory, carriedFileName), `${carriedMarker}\n`, 'utf8')

      const folderTrigger = ctx.page
        .locator('.pact-project-context button[popovertarget^="project-folder-"]')
        .first()
      await expect(folderTrigger).toBeVisible({ timeout: 20_000 })
      await folderTrigger.click()
      await expect(ctx.page.getByText('Context carries over')).toBeVisible({ timeout: 20_000 })
      await ctx.page.getByText('Create & switch worktree').first().click()

      const modal = ctx.page.locator('[data-pact-worktree-dirty-modal]')
      await expect(modal).toBeVisible({ timeout: 20_000 })
      await expect(modal.locator('input[type="checkbox"]')).toHaveCount(0)
      await ctx.page.locator('[data-pact-worktree-dirty-confirm]').click()
      await expect(modal).toHaveCount(0)

      await expect(ctx.page.getByText('Switched to worktree').first()).toBeVisible({
        timeout: 30_000,
      })
      await expect(ctx.page.getByText(/Auto-continued|已自动续跑/i)).toHaveCount(0)

      // Verify Main directory was kept untouched and the new worktree holds the carried-over file.
      expect(await readFile(join(ctx.projectDirectory, carriedFileName), 'utf8')).toBe(
        `${carriedMarker}\n`,
      )
      const worktreePath = await ctx.page.evaluate(async (id) => {
        const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
        const res = await bridge.getSessionSettings(id, ['claude'])
        return res.ok ? (res.value.session.worktree?.canonicalPath ?? null) : null
      }, ctx.sessionId)
      expect(worktreePath).toBeTruthy()
      expect(worktreePath).not.toBe(ctx.projectDirectory)
      expect(await readFile(join(worktreePath!, carriedFileName), 'utf8')).toBe(
        `${carriedMarker}\n`,
      )

      // 3. Turn 2 inside the promoted worktree recalls Turn 1's continuity token after workspace_generation handoff.
      await sendRealMessage(
        ctx,
        'What exact non-sensitive continuity token (starting with WT_PROMOTE_) did I ask you to remember before we switched to the worktree? Reply with only that token and do not use tools.',
        'primary',
      )
      const afterTurn2 = await waitForRealCompletion(ctx, 2)
      const answer2 = afterTurn2.messages.findLast((msg) => msg.role === 'assistant')?.content ?? ''
      expect(answer2).toContain(token)

      // 4. Switch back from dirty Worktree -> Main (Keep) and verify Turn 3 on Main still carries context across generation 2.
      const wtTrigger = ctx.page.getByRole('button', { name: /^Isolated worktree:/ })
      await expect(wtTrigger).toBeVisible({ timeout: 20_000 })
      await wtTrigger.click()
      await expect(ctx.page.locator('[data-worktree-popover-delivery="dirty"]')).toBeVisible({
        timeout: 20_000,
      })
      const exitTrigger = ctx.page.locator('[data-pact-worktree-exit-trigger]')
      await expect(exitTrigger).toBeVisible({ timeout: 20_000 })
      await exitTrigger.click()

      const exitModal = ctx.page.locator('[data-pact-worktree-exit-modal]')
      await expect(exitModal).toBeVisible({ timeout: 20_000 })
      await expect(exitModal.locator('input[type="checkbox"]')).toHaveCount(0)
      await ctx.page.locator('[data-pact-worktree-exit-confirm]').click()
      await expect(exitModal).toHaveCount(0)
      await expect(ctx.page.getByText('Switched back to Main').first()).toBeVisible({
        timeout: 30_000,
      })
      await expect(ctx.page.getByText(/Auto-continued|已自动续跑/i)).toHaveCount(0)

      const backToMainState = await ctx.page.evaluate(async (id) => {
        const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
        const res = await bridge.getSessionSettings(id, ['claude'])
        return res.ok
          ? {
              hasWorktree: Boolean(res.value.session.worktree),
              workspaceGeneration: res.value.session.workspaceGeneration ?? 0,
            }
          : null
      }, ctx.sessionId)
      expect(backToMainState).toEqual({ hasWorktree: false, workspaceGeneration: 2 })

      await sendRealMessage(
        ctx,
        'What exact non-sensitive continuity token (starting with WT_PROMOTE_) did I ask you to remember at the start of this conversation? Reply with only that token and do not use tools.',
        'primary',
      )
      const afterTurn3 = await waitForRealCompletion(ctx, 3)
      const answer3 = afterTurn3.messages.findLast((msg) => msg.role === 'assistant')?.content ?? ''
      expect(answer3).toContain(token)
    } finally {
      await closeRealWorkspace(ctx)
    }
  },
)
