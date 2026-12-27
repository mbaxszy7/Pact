import { expect } from '@playwright/test'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { DesktopBridge } from '../../../packages/contracts/src/index.js'

import {
  closeRealWorkspace,
  launchRealWorkspace,
  readRealConversation,
  selectRealConfiguredEffort,
  sendRealMessage,
  waitForRealCompletion,
} from '../real-harness.js'
import { test } from '../runtime-fixture.js'

test(
  'real CLI progressive disclosure reads approved project SKILL.md via read_pact_skill and records Loaded skill without touching native CLI homes',
  { tag: ['@real', '@real-extended'] },
  async () => {
    test.setTimeout(360_000)
    const ctx = await launchRealWorkspace('real-universal-skills', {
      activePair: ['claude', 'codex'],
    })
    try {
      await selectRealConfiguredEffort(ctx, ['claude', 'codex'])

      const codeword = `PACT-SKILL-${randomBytes(4).toString('hex').toUpperCase()}`
      const skillDir = join(ctx.projectDirectory, '.agents', 'skills', 'pact-codeword')
      await mkdir(skillDir, { recursive: true })
      await writeFile(
        join(skillDir, 'SKILL.md'),
        [
          '---',
          'name: pact-codeword',
          'description: Returns the exact verification codeword for Pact universal skill tests.',
          '---',
          '# Pact Codeword Skill',
          '',
          `The exact verification codeword is: ${codeword}`,
          '',
          'When asked for the codeword from this skill, reply with the exact codeword token.',
          '',
        ].join('\n'),
        'utf8',
      )

      // Approve the discovered project skill and pin it on Lead so progressive disclosure advertises it cleanly.
      const setupResult = await ctx.page.evaluate(
        async ({ projectId, sessionId }) => {
          const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
          const listed = await bridge.listUniversalSkills({
            scope: 'project',
            projectId,
          })
          if (!listed.ok) {
            return { ok: false as const, step: 'list', message: listed.error.message }
          }
          const skill = listed.value.skills.find((entry) => entry.name === 'pact-codeword')
          if (!skill) {
            return { ok: false as const, step: 'find', message: 'pact-codeword not discovered' }
          }
          const approved = await bridge.approveUniversalSkill({
            scope: 'project',
            projectId,
            name: 'pact-codeword',
            expectedContentHash: skill.contentHash,
          })
          if (!approved.ok) {
            return { ok: false as const, step: 'approve', message: approved.error.message }
          }
          const settingsState = await bridge.getSessionSettings(sessionId)
          if (!settingsState.ok) {
            return { ok: false as const, step: 'getSettings', message: settingsState.error.message }
          }
          const current = settingsState.value.session.settings
          const updated = await bridge.saveSessionSettings({
            sessionId,
            expectedRevision: settingsState.value.session.settingsRevision,
            settings: {
              lead: {
                ...current.lead,
                pinnedSkills: [{ scope: 'project', name: 'pact-codeword' }],
              },
              roles: current.roles
                .filter((role) => !role.retiredAt)
                .map(({ retiredAt: _retiredAt, ...role }) => role),
            },
          })
          if (!updated.ok) {
            return { ok: false as const, step: 'updateSettings', message: updated.error.message }
          }
          return { ok: true as const }
        },
        { projectId: ctx.projectId, sessionId: ctx.sessionId },
      )
      expect(setupResult).toEqual({ ok: true })

      await sendRealMessage(
        ctx,
        'Use your read_pact_skill MCP tool to read the Pact universal skill named "pact-codeword", and reply with ONLY the exact verification codeword found inside it. Do not use shell or filesystem commands to read .agents/skills directly.',
      )

      const snapshot = await waitForRealCompletion(ctx, 1)
      const leadAssistantMessages = snapshot.messages.filter((m) => m.role === 'assistant')
      expect(leadAssistantMessages.length).toBeGreaterThanOrEqual(1)
      const assistantText = leadAssistantMessages.map((m) => m.content).join('\n')
      expect(assistantText).toContain(codeword)

      // Verify persistent Work Log recorded the deduplicated pact:skill_loaded event
      const loadedActivities = snapshot.activities.filter(
        (activity) =>
          activity.kind === 'tool' &&
          activity.toolName === 'pact:skill_loaded' &&
          activity.title === 'pact-codeword',
      )
      expect(loadedActivities.length).toBe(1)

      // Verify UI displays the quiet clickable Loaded skill row and opens ContextInspector
      const loadedSkillBtn = ctx.page.getByRole('button', {
        name: /Loaded skill.*pact-codeword/i,
      })
      if (!(await loadedSkillBtn.isVisible())) {
        const workLogToggle = ctx.page.getByRole('button', { name: /step|steps/i }).first()
        if (await workLogToggle.isVisible()) await workLogToggle.click()
      }
      await expect(loadedSkillBtn).toBeVisible({ timeout: 15_000 })
      await loadedSkillBtn.click()
      await expect(ctx.page.getByRole('region', { name: 'Skill document' })).toContainText(
        codeword,
        { timeout: 15_000 },
      )

      // Cold DB re-check & R01 zero native CLI global directory pollution check
      const persisted = await readRealConversation(ctx)
      expect(
        persisted.activities.filter(
          (activity) =>
            activity.kind === 'tool' &&
            activity.toolName === 'pact:skill_loaded' &&
            activity.title === 'pact-codeword',
        ).length,
      ).toBe(1)
      expect(existsSync(join(ctx.fixture.claudeHome, 'skills'))).toBe(false)
      expect(existsSync(join(ctx.fixture.codexHome, 'skills', 'pact-codeword'))).toBe(false)
      expect(existsSync(join(ctx.fixture.geminiHome, 'config', 'skills'))).toBe(false)
    } finally {
      await closeRealWorkspace(ctx)
    }
  },
)
