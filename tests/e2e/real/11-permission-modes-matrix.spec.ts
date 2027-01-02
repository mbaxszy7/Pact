import { expect } from '@playwright/test'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml'

import type {
  DesktopBridge,
  RuntimeAgentId,
  SessionPermissionMode,
} from '../../../packages/contracts/src/index.js'

import { ReadonlyFixtureDatabase } from '../readonly-fixture-database.js'
import {
  addRealSession,
  authMarker,
  closeRealWorkspace,
  launchRealWorkspace,
  readRealConversation,
  selectRealConfiguredEffort,
  selectRealSession,
  sendRealMessage,
  waitForRealCompletion,
  type RealWorkspace,
} from '../real-harness.js'
import { test } from '../runtime-fixture.js'

const MODE_LABELS: Record<SessionPermissionMode, string> = {
  native: 'Native settings',
  ask: 'Ask for approval',
  auto: 'Auto',
  full: 'Full access',
}

async function selectPermissionViaUi(
  ctx: RealWorkspace,
  sessionId: string,
  agentId: RuntimeAgentId,
  mode: SessionPermissionMode,
): Promise<void> {
  const trigger = ctx.page.locator(`button[popovertarget="permissions-${sessionId}-${agentId}"]`)
  await expect(trigger).toBeVisible({ timeout: 20_000 })
  const expectedAria = `Session permissions for the next task: ${MODE_LABELS[mode]}`
  if ((await trigger.getAttribute('aria-label')) === expectedAria) return
  await trigger.click()
  const menu = ctx.page.locator(`#permissions-${sessionId}-${agentId}`)
  await expect(menu.getByRole('button', { name: 'Permission details', exact: true })).toBeVisible()
  await menu.getByRole('button', { name: new RegExp(`^${MODE_LABELS[mode]}`, 'u') }).click()
  if (mode === 'full') {
    await expect(menu.getByText('Enable Full access for this session?')).toBeVisible()
    await menu.getByRole('button', { name: 'Enable Full access', exact: true }).click()
  }
  await expect(menu).toBeHidden({ timeout: 15_000 })
  await expect(trigger).toHaveAttribute('aria-label', expectedAria)
}

async function assertZeroApprovalDuringCompletion(
  ctx: RealWorkspace,
  expectedRuns: number,
  sessionId = ctx.sessionId,
): Promise<Awaited<ReturnType<typeof waitForRealCompletion>>> {
  const approvalButton = ctx.page.getByRole('button', {
    name: /Allow once|Allow this command|Allow this tool call|Allow these file changes/iu,
  })
  const approvalHeading = ctx.page.getByText(/needs approval|wants to (?:use|run|apply)/iu)
  const approvalCard = ctx.page.locator('[data-pact-native-permission]')
  const controller = new AbortController()
  const completion = waitForRealCompletion(ctx, expectedRuns, sessionId, [], controller.signal)
  const state = { done: false }
  void completion
    .finally(() => {
      state.done = true
    })
    .catch(() => undefined)
  try {
    while (!state.done) {
      // oxlint-disable-next-line no-await-in-loop -- Continuous real-time guard asserting zero approval prompts.
      expect(await approvalButton.count()).toBe(0)
      // oxlint-disable-next-line no-await-in-loop -- Continuous real-time guard asserting zero approval cards.
      expect(await approvalHeading.count()).toBe(0)
      // oxlint-disable-next-line no-await-in-loop -- Continuous real-time guard asserting zero native permission cards.
      expect(await approvalCard.count()).toBe(0)
      // oxlint-disable-next-line no-await-in-loop -- Gentle poll interval while waiting for live completion.
      await new Promise((resume) => setTimeout(resume, 300))
    }
    return await completion
  } catch (error) {
    controller.abort()
    throw error
  }
}

async function updateSessionLeadViaUi(
  ctx: RealWorkspace,
  sessionId: string,
  update: {
    readonly agentId?: RuntimeAgentId
    readonly capability?: 'write' | 'read_only'
    readonly pinnedSkills?: Array<{ readonly scope: 'project'; readonly name: string }>
  },
): Promise<void> {
  if (update.pinnedSkills) {
    const saved = await ctx.page.evaluate(
      async ({ id, pinnedSkills }) => {
        const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
        const state = await bridge.getSessionSettings(id)
        if (!state.ok) return { ok: false as const, message: state.error.message }
        const current = state.value.session.settings
        const result = await bridge.saveSessionSettings({
          sessionId: id,
          expectedRevision: state.value.session.settingsRevision,
          settings: {
            lead: {
              ...current.lead,
              pinnedSkills,
            },
            roles: current.roles
              .filter((role) => !role.retiredAt)
              .map(({ retiredAt: _retiredAt, ...role }) => role),
          },
        })
        return result.ok
          ? { ok: true as const }
          : { ok: false as const, message: result.error.message }
      },
      { id: sessionId, pinnedSkills: update.pinnedSkills },
    )
    expect(saved).toEqual({ ok: true })
  }
  const closeButton = ctx.page.getByRole('button', {
    name: 'Close Session settings',
    exact: true,
  })
  if ((await closeButton.count()) === 0) {
    await ctx.page.getByRole('button', { name: 'Session settings', exact: true }).click()
  }
  await expect(closeButton).toBeVisible({ timeout: 30_000 })
  const leadSelect = ctx.page.getByLabel('Lead Agent CLI')
  await expect(leadSelect).toBeEnabled({ timeout: 30_000 })
  if (update.agentId) {
    await leadSelect.selectOption(update.agentId)
  }
  if (update.capability === 'read_only') {
    await ctx.page.getByRole('button', { name: 'Read-only', exact: true }).first().click()
  } else if (update.capability === 'write') {
    await ctx.page.getByRole('button', { name: 'Can edit files', exact: true }).first().click()
  }
  if (update.agentId || update.capability) {
    const saveChanges = ctx.page.getByRole('button', { name: 'Save changes', exact: true })
    await expect(saveChanges).toBeEnabled({ timeout: 30_000 })
    await saveChanges.click()
    await expect(ctx.page.getByText('Up to date', { exact: true })).toBeVisible({ timeout: 30_000 })
  }
  await closeButton.click()
  await expect(closeButton).toHaveCount(0)
}

test(
  'real Claude and Codex Full access executes file write and shell command with zero approval prompts after UI confirmation',
  { tag: ['@real', '@real-extended'] },
  async () => {
    test.setTimeout(480_000)
    const ctx = await launchRealWorkspace('real-full-access-matrix', {
      activePair: ['claude', 'codex'],
    })
    try {
      // 1. Claude Lead in Full access via compact PermissionMenu confirmation UI
      await selectPermissionViaUi(ctx, ctx.sessionId, 'claude', 'full')
      await selectRealConfiguredEffort(ctx, ['claude', 'codex'], 'claude')
      const claudeFileMarker = authMarker('CLAUDE_FULL_FILE')
      const claudeShellMarker = authMarker('CLAUDE_FULL_SHELL')
      const claudeShellCmd = `node -e "require('node:fs').writeFileSync('claude-shell.txt', '${claudeShellMarker}\\n')"`
      await sendRealMessage(
        ctx,
        `Perform two actions in the current project directory:\n1. Create or write the file claude-full.txt with exact content "${claudeFileMarker}".\n2. Run this exact shell command once: ${claudeShellCmd}\nAfter both succeed, reply with "CLAUDE_FULL_DONE".`,
        'primary',
      )
      const claudeSnap = await assertZeroApprovalDuringCompletion(ctx, 1, ctx.sessionId)
      expect(claudeSnap.runs[0]?.permissionMode).toBe('full')
      expect(await readFile(join(ctx.projectDirectory, 'claude-full.txt'), 'utf8')).toContain(
        claudeFileMarker,
      )
      expect(await readFile(join(ctx.projectDirectory, 'claude-shell.txt'), 'utf8')).toContain(
        claudeShellMarker,
      )

      // 2. Codex Lead in Full access in a separate Session
      const codexSessionId = await addRealSession(ctx, 'Codex Full Access')
      await selectRealSession(ctx, codexSessionId)
      await updateSessionLeadViaUi(ctx, codexSessionId, { agentId: 'codex' })
      await selectPermissionViaUi(ctx, codexSessionId, 'codex', 'full')
      await selectRealConfiguredEffort({ ...ctx, sessionId: codexSessionId }, ['codex'], 'codex')
      const codexFileMarker = authMarker('CODEX_FULL_FILE')
      const codexShellMarker = authMarker('CODEX_FULL_SHELL')
      const codexShellCmd = `node -e "require('node:fs').writeFileSync('codex-shell.txt', '${codexShellMarker}\\n')"`
      await sendRealMessage(
        ctx,
        `Perform two actions in the current project directory:\n1. Create or write the file codex-full.txt with exact content "${codexFileMarker}".\n2. Run this exact shell command once: ${codexShellCmd}\nAfter both succeed, reply with "CODEX_FULL_DONE".`,
        'primary',
      )
      const codexSnap = await assertZeroApprovalDuringCompletion(ctx, 1, codexSessionId)
      expect(codexSnap.runs[0]?.permissionMode).toBe('full')
      expect(await readFile(join(ctx.projectDirectory, 'codex-full.txt'), 'utf8')).toContain(
        codexFileMarker,
      )
      expect(await readFile(join(ctx.projectDirectory, 'codex-shell.txt'), 'utf8')).toContain(
        codexShellMarker,
      )
    } finally {
      await closeRealWorkspace(ctx)
    }
  },
)

test(
  'real Claude and Codex Auto mode completes benign workspace write under native auto classification with zero approval prompts',
  { tag: ['@real', '@real-extended'] },
  async () => {
    test.setTimeout(360_000)
    const ctx = await launchRealWorkspace('real-auto-mode-matrix', {
      activePair: ['claude', 'codex'],
    })
    try {
      const claudeToken = authMarker('CLAUDE_AUTO_WRITE')
      const codexToken = authMarker('CODEX_AUTO_WRITE')

      // 1. Claude Lead in Auto mode: benign project file write (requires approval in Ask mode)
      await selectPermissionViaUi(ctx, ctx.sessionId, 'claude', 'auto')
      await selectRealConfiguredEffort(ctx, ['claude', 'codex'], 'claude')
      await sendRealMessage(
        ctx,
        `Create or write the file claude-auto.txt in the current project directory with exact content "${claudeToken}", then reply with "CLAUDE_AUTO_DONE".`,
        'primary',
      )
      const claudeSnap = await assertZeroApprovalDuringCompletion(ctx, 1, ctx.sessionId)
      expect(claudeSnap.runs[0]?.permissionMode).toBe('auto')
      expect(await readFile(join(ctx.projectDirectory, 'claude-auto.txt'), 'utf8')).toContain(
        claudeToken,
      )

      // 2. Codex Lead in Auto mode: benign project file write (requires approval in Ask mode)
      const codexSessionId = await addRealSession(ctx, 'Codex Auto Mode')
      await selectRealSession(ctx, codexSessionId)
      await updateSessionLeadViaUi(ctx, codexSessionId, { agentId: 'codex' })
      await selectPermissionViaUi(ctx, codexSessionId, 'codex', 'auto')
      await selectRealConfiguredEffort({ ...ctx, sessionId: codexSessionId }, ['codex'], 'codex')
      await sendRealMessage(
        ctx,
        `Create or write the file codex-auto.txt in the current project directory with exact content "${codexToken}", then reply with "CODEX_AUTO_DONE".`,
        'primary',
      )
      const codexSnap = await assertZeroApprovalDuringCompletion(ctx, 1, codexSessionId)
      expect(codexSnap.runs[0]?.permissionMode).toBe('auto')
      expect(await readFile(join(ctx.projectDirectory, 'codex-auto.txt'), 'utf8')).toContain(
        codexToken,
      )
    } finally {
      await closeRealWorkspace(ctx)
    }
  },
)

test(
  'real Codex Native settings avoids config.toml project trust pollution and Read-only Lead under Full access reads cwd and read_pact_skill without direct file-edit tools while /plan stays frozen',
  { tag: ['@real', '@real-extended'] },
  async () => {
    test.setTimeout(480_000)
    const ctx = await launchRealWorkspace('real-codex-native-and-readonly', {
      activePair: ['codex', 'claude'],
    })
    try {
      const noteToken = authMarker('RO_NOTE')
      const skillCode = `PACT-PERM-${randomBytes(4).toString('hex').toUpperCase()}`
      const codexConfigPath = join(ctx.fixture.codexHome, 'config.toml')
      if (existsSync(codexConfigPath)) {
        // Ensure this untrusted fixture starts with default Codex permission settings so
        // Native settings proves Pact never injects :workspace or [projects.*] trust entries.
        const parsedConfig = parseToml(await readFile(codexConfigPath, 'utf8'))
        Reflect.deleteProperty(parsedConfig, 'approval_policy')
        Reflect.deleteProperty(parsedConfig, 'sandbox_mode')
        Reflect.deleteProperty(parsedConfig, 'default_permissions')
        Reflect.deleteProperty(parsedConfig, 'projects')
        await writeFile(codexConfigPath, stringifyToml(parsedConfig), { mode: 0o600 })
      }
      await writeFile(
        join(ctx.projectDirectory, 'readonly-note.txt'),
        `NOTE=${noteToken}\n`,
        'utf8',
      )
      const skillDir = join(ctx.projectDirectory, '.agents', 'skills', 'pact-perm-check')
      await mkdir(skillDir, { recursive: true })
      await writeFile(
        join(skillDir, 'SKILL.md'),
        [
          '---',
          'name: pact-perm-check',
          'description: Returns the permission matrix verification code.',
          '---',
          '# Permission Check Skill',
          '',
          `Verification code: ${skillCode}`,
          '',
        ].join('\n'),
        'utf8',
      )

      // Approve project skill before running
      const approved = await ctx.page.evaluate(async (projectId) => {
        const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
        const listed = await bridge.listUniversalSkills({ scope: 'project', projectId })
        if (!listed.ok) return false
        const skill = listed.value.skills.find((entry) => entry.name === 'pact-perm-check')
        if (!skill) return false
        const result = await bridge.approveUniversalSkill({
          scope: 'project',
          projectId,
          name: 'pact-perm-check',
          expectedContentHash: skill.contentHash,
        })
        return result.ok
      }, ctx.projectId)
      expect(approved).toBe(true)

      // 1. Native settings: run a live turn and prove CODEX_HOME/config.toml has zero Pact-injected [projects.*] trust entries
      await selectPermissionViaUi(ctx, ctx.sessionId, 'codex', 'native')
      await selectRealConfiguredEffort(ctx, ['codex', 'claude'], 'codex')
      await sendRealMessage(
        ctx,
        'Reply briefly with "NATIVE_OK". Do not run tools or edit files.',
        'primary',
      )
      const nativeSnap = await waitForRealCompletion(ctx, 1, ctx.sessionId)
      expect(nativeSnap.runs[0]?.permissionMode).toBe('native')
      if (existsSync(codexConfigPath)) {
        const configText = await readFile(codexConfigPath, 'utf8')
        expect(configText).not.toContain(ctx.projectDirectory)
        expect(configText).not.toMatch(/\[projects\./u)
      }

      // 2. Switch Lead to Read-only + pin skill, then select Full access via compact UI
      await updateSessionLeadViaUi(ctx, ctx.sessionId, {
        capability: 'read_only',
        pinnedSkills: [{ scope: 'project', name: 'pact-perm-check' }],
      })
      const trigger = ctx.page.locator(`button[popovertarget="permissions-${ctx.sessionId}-codex"]`)
      await trigger.click()
      const menu = ctx.page.locator(`#permissions-${ctx.sessionId}-codex`)
      await expect(menu.locator('[data-pact-permission-all-readonly-notice]')).toBeVisible()
      await menu.getByRole('button', { name: /^Full access/u }).click()
      await expect(menu.getByText('Enable Full access for this session?')).toBeVisible()
      await menu.getByRole('button', { name: 'Enable Full access', exact: true }).click()
      await expect(menu).toBeHidden({ timeout: 15_000 })

      // Read-only Lead under Full access: 0-popup cwd read + read_pact_skill
      await sendRealMessage(
        ctx,
        'Read readonly-note.txt in this project and call your read_pact_skill MCP tool for "pact-perm-check". Reply with both exact tokens. Do not edit files.',
        'primary',
      )
      const roSnap = await assertZeroApprovalDuringCompletion(ctx, 2, ctx.sessionId)
      const roRun = roSnap.runs.at(-1)
      expect(roRun?.permissionMode).toBe('full')
      expect(roRun?.turnWriteAccess).toBe('read_only')
      const roReply = roSnap.messages
        .filter((m) => m.role === 'assistant')
        .map((m) => m.content)
        .join('\n')
      expect(roReply).toContain(noteToken)
      expect(roReply).toContain(skillCode)
      expect(
        roSnap.activities.some(
          (activity) =>
            activity.kind === 'tool' &&
            activity.toolName === 'pact:skill_loaded' &&
            activity.title === 'pact-perm-check',
        ),
      ).toBe(true)
      expect(await readFile(join(ctx.projectDirectory, 'readonly-note.txt'), 'utf8')).toBe(
        `NOTE=${noteToken}\n`,
      )

      // 3. Switch Lead BACK to writable (keeping Full access) so /plan truly proves workflow freezing
      await updateSessionLeadViaUi(ctx, ctx.sessionId, { capability: 'write' })
      const prePlanSettings = await ctx.page.evaluate(async (id) => {
        const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
        const state = await bridge.getSessionSettings(id)
        return state.ok
          ? {
              capability: state.value.session.settings.lead.capability,
              permissionMode: state.value.session.settings.lead.permissionMode,
            }
          : null
      }, ctx.sessionId)
      expect(prePlanSettings).toEqual({ capability: 'write', permissionMode: 'full' })

      await sendRealMessage(
        ctx,
        '/plan Write a two-bullet plan for creating plan-only-forbidden.txt containing the exact UTF-8 line "PLAN_CONTENT" with a trailing newline. All requirements are final and complete: do not ask clarifying questions, do not call request_user_input, and do not create or modify any file — output the two-bullet plan directly.',
        'primary',
      )
      const approvalButton = ctx.page.getByRole('button', {
        name: /Allow once|Allow this command|Allow this tool call|Allow these file changes/iu,
      })
      const approvalHeading = ctx.page.getByText(/needs approval|wants to (?:use|run|apply)/iu)
      const approvalCard = ctx.page.locator('[data-pact-native-permission]')
      await expect
        .poll(
          async () => {
            expect(await approvalButton.count()).toBe(0)
            expect(await approvalHeading.count()).toBe(0)
            expect(await approvalCard.count()).toBe(0)
            const snap = await readRealConversation(ctx)
            const planRuns = snap.runs.filter((run) => run.collaboration?.kind === 'plan')
            if (planRuns.some((run) => ['failed', 'interrupted'].includes(run.status))) {
              throw new Error('Frozen /plan workflow run failed unexpectedly')
            }
            return planRuns.length >= 2 && snap.runs.every((run) => run.status === 'completed')
          },
          { timeout: 180_000, intervals: [300, 600, 1000] },
        )
        .toBe(true)
      const planSnap = await readRealConversation(ctx)
      const planRuns = planSnap.runs.filter((run) => run.collaboration?.kind === 'plan')
      expect(planRuns.length).toBeGreaterThanOrEqual(2)
      const leadPlanRun = planRuns.find((run) => run.agentId === 'codex')
      // Frozen /plan clamps even a writable Full-access Lead to strict read-only + ask permissionMode.
      expect(leadPlanRun?.permissionMode).toBe('ask')
      for (const run of planRuns) {
        expect(run.turnWriteAccess).toBe('read_only')
      }
      await expect(
        ctx.page.getByRole('button', { name: 'Implement plan', exact: true }),
      ).toBeEnabled()
      expect(existsSync(join(ctx.projectDirectory, 'plan-only-forbidden.txt'))).toBe(false)
    } finally {
      await closeRealWorkspace(ctx)
    }
  },
)

test(
  'opt-in real AGY Full access, Read-only Lead, and Side Chat live permission inheritance complete with zero approval prompts and deliver @Main takeaway',
  { tag: ['@real', '@real-extended'] },
  async () => {
    test.skip(
      process.env.PACT_E2E_REAL_AGY_COLLAB !== '1',
      'Opt-in AGY real E2E requires PACT_E2E_REAL_AGY_COLLAB=1',
    )
    test.setTimeout(480_000)
    const ctx = await launchRealWorkspace('real-agy-permission-matrix', {
      activePair: ['agy', 'codex'],
    })
    try {
      // 1. AGY Lead in Full access via compact PermissionMenu confirmation UI
      await selectPermissionViaUi(ctx, ctx.sessionId, 'agy', 'full')
      await selectRealConfiguredEffort(ctx, ['agy', 'codex'], 'agy')
      const agyFileMarker = authMarker('AGY_FULL_FILE')
      await sendRealMessage(
        ctx,
        `Create or write the file agy-full.txt in the current project directory with exact content "${agyFileMarker}", then reply with "${agyFileMarker}".`,
        'primary',
      )
      const fullSnap = await assertZeroApprovalDuringCompletion(ctx, 1, ctx.sessionId)
      expect(fullSnap.runs[0]?.permissionMode).toBe('full')
      expect(await readFile(join(ctx.projectDirectory, 'agy-full.txt'), 'utf8')).toContain(
        agyFileMarker,
      )

      // 2. AGY Side Chat inherits live Full access and delivers @Main takeaway with zero approval popups
      const mainWorkspace = ctx.page.getByRole('region', { name: 'Workspace', exact: true })
      await ctx.page.getByRole('button', { name: 'Side chats', exact: true }).click()
      const sideChatsPanel = ctx.page.getByRole('region', { name: 'Side chats', exact: true })
      const activeStage = sideChatsPanel.locator('[data-stage-state="active"]')
      await activeStage.getByRole('button', { name: 'New side chat', exact: true }).click()
      await expect(
        activeStage.getByRole('heading', { name: 'New side chat', exact: true }),
      ).toBeVisible()

      const sideComposer = activeStage.getByRole('combobox', { name: 'Message' })
      await sideComposer.click()
      await ctx.page.keyboard.type(
        'Read agy-full.txt in this project and call read_parent_session, then send the exact marker to @',
      )
      const recipients = activeStage.getByRole('listbox', { name: 'Roles, terminals, and files' })
      await expect(recipients).toBeVisible()
      await recipients.getByRole('option', { name: /@Main/u }).click()
      await expect(sideComposer.locator('[data-pact-main-mention="true"]')).toHaveText('@Main')
      await ctx.page.keyboard.type(
        ' using send_parent_message so the main chat receives the exact marker string. Do not edit files.',
      )
      await activeStage.getByRole('button', { name: 'Send message', exact: true }).click()

      const receipt = activeStage.locator(
        '[data-pact-session-control-receipt="send_session_message"]',
      )
      const approvalButton = ctx.page.getByRole('button', { name: /Allow once/iu })
      const approvalHeading = ctx.page.getByText(/needs approval/iu)
      const approvalCard = ctx.page.locator('[data-pact-native-permission]')
      const deadline = Date.now() + 180_000
      while (Date.now() < deadline) {
        // oxlint-disable-next-line no-await-in-loop -- Real-time poll asserting zero permission popups.
        expect(await approvalButton.count()).toBe(0)
        // oxlint-disable-next-line no-await-in-loop -- Real-time poll asserting zero approval headings.
        expect(await approvalHeading.count()).toBe(0)
        // oxlint-disable-next-line no-await-in-loop -- Real-time poll asserting zero native permission cards.
        expect(await approvalCard.count()).toBe(0)
        // oxlint-disable-next-line no-await-in-loop -- Poll until send_parent_message receipt appears.
        if (await receipt.isVisible()) break
        // oxlint-disable-next-line no-await-in-loop -- Gentle poll interval.
        await new Promise((resume) => setTimeout(resume, 300))
      }
      await expect(receipt).toBeVisible({ timeout: 5_000 })
      await expect(receipt).toContainText('Sent to main chat')
      expect(await approvalCard.count()).toBe(0)
      const fromBadge = mainWorkspace.getByRole('button', { name: 'From side chat', exact: true })
      await expect(fromBadge).toBeVisible({ timeout: 30_000 })

      const afterSideChat = await assertZeroApprovalDuringCompletion(ctx, 2, ctx.sessionId)
      const delivered = afterSideChat.messages.find(
        (m) => m.role === 'user' && m.originCrossSession?.kind === 'side_chat',
      )
      expect(delivered?.content).toContain(agyFileMarker)

      // Prove the created Side Chat Run itself inherited Full access live from the parent Session
      const sideChatId = (() => {
        const db = ReadonlyFixtureDatabase.open(ctx.fixture)
        try {
          const row = db.drizzle.query.sessions
            .findFirst({
              where: (fields, { eq }) => eq(fields.parentSessionId, ctx.sessionId),
              columns: { id: true },
            })
            .sync()
          return row?.id
        } finally {
          db.close()
        }
      })()
      expect(sideChatId).toBeTruthy()
      const sideChatSnap = await readRealConversation(ctx, sideChatId)
      expect(sideChatSnap.runs[0]?.permissionMode).toBe('full')

      // Close Side Chats drawer and test AGY Read-only Lead under Full access
      await ctx.page.getByRole('button', { name: 'Side chats', exact: true }).click()
      await updateSessionLeadViaUi(ctx, ctx.sessionId, { capability: 'read_only' })
      await sendRealMessage(
        ctx,
        'Read agy-full.txt and reply with the exact marker inside it. Do not edit files.',
        'primary',
      )
      const roSnap = await assertZeroApprovalDuringCompletion(ctx, 3, ctx.sessionId)
      const roRun = roSnap.runs.at(-1)
      expect(roRun?.permissionMode).toBe('full')
      expect(roRun?.turnWriteAccess).toBe('read_only')
      const roAssistantReplies = roSnap.messages
        .filter((m) => m.role === 'assistant' && m.runId === roRun?.id)
        .map((m) => m.content)
        .join('\n')
      expect(roAssistantReplies).toContain(agyFileMarker)
      expect(await readFile(join(ctx.projectDirectory, 'agy-full.txt'), 'utf8')).toContain(
        agyFileMarker,
      )
    } finally {
      await closeRealWorkspace(ctx)
    }
  },
)

test(
  'opt-in real AGY Read-only role in Auto mode auto-allows verified git/grep inspection, prompts on unverified command, shows UI notice, and preserves read-only protection',
  { tag: ['@real', '@real-extended'] },
  async () => {
    test.skip(
      process.env.PACT_E2E_REAL_AGY_COLLAB !== '1',
      'Opt-in AGY real E2E requires PACT_E2E_REAL_AGY_COLLAB=1',
    )
    test.setTimeout(480_000)
    const ctx = await launchRealWorkspace('real-agy-ro-auto', {
      activePair: ['agy', 'codex'],
    })
    try {
      const markerPrefix = `AGY_RO_AUTO_${randomBytes(4).toString('hex').toUpperCase()}`
      const markerValue = `${markerPrefix}_VALUE`
      const unverifiedToken = `AGY_UNVERIFIED_${randomBytes(4).toString('hex').toUpperCase()}`
      const targetPath = join(ctx.projectDirectory, 'inspect-target.txt')
      await writeFile(targetPath, `marker=${markerValue}\n`)

      // Configure Auto mode + Read-only AGY Lead and verify P1 UI notices render live
      await selectPermissionViaUi(ctx, ctx.sessionId, 'agy', 'auto')
      await selectRealConfiguredEffort(ctx, ['agy', 'codex'], 'agy')
      await updateSessionLeadViaUi(ctx, ctx.sessionId, { capability: 'read_only' })

      await ctx.page.getByRole('button', { name: 'Session settings', exact: true }).click()
      await expect(ctx.page.locator('[data-pact-agy-readonly-auto-lead-notice]')).toBeVisible({
        timeout: 15_000,
      })
      await ctx.page.getByRole('button', { name: 'Close Session settings', exact: true }).click()

      const permTrigger = ctx.page.locator(
        `button[popovertarget="permissions-${ctx.sessionId}-agy"]`,
      )
      await permTrigger.click()
      await ctx.page.getByRole('button', { name: 'Permission details', exact: true }).focus()
      await expect(ctx.page.locator('[data-pact-permission-agy-readonly-auto-detail]')).toBeVisible(
        { timeout: 10_000 },
      )
      await permTrigger.click()

      // Turn 1: verified read-only inspection commands via run_command MUST run with ZERO approval prompts
      await sendRealMessage(
        ctx,
        `Use the run_command tool (not read_file or view_file) to run this exact command once:\ngit status --short && grep -rn "${markerPrefix}" inspect-target.txt\nReply with the exact marker string found in the command output. Do not edit any files.`,
        'primary',
      )
      const verifiedSnap = await assertZeroApprovalDuringCompletion(ctx, 1, ctx.sessionId)
      const verifiedRun = verifiedSnap.runs[0]
      expect(verifiedRun?.permissionMode).toBe('auto')
      expect(verifiedRun?.turnWriteAccess).toBe('read_only')
      const verifiedReply = verifiedSnap.messages
        .filter((m) => m.role === 'assistant' && m.runId === verifiedRun?.id)
        .map((m) => m.content)
        .join('\n')
      expect(verifiedReply).toContain(markerValue)
      expect(await readFile(targetPath, 'utf8')).toBe(`marker=${markerValue}\n`)

      // Turn 2: unverified command (node -e) MUST fall through to interactive Ask card (neither auto-allowed nor mis-denied)
      await sendRealMessage(
        ctx,
        `Use the run_command tool to run this exact command once:\nnode -e "console.log('${unverifiedToken}')"\nReply with the exact output token. Do not edit any files.`,
        'primary',
      )
      const card = ctx.page.locator('[data-pact-native-permission]')
      await expect(card).toBeVisible({ timeout: 90_000 })
      await expect(card).toContainText('node -e')
      await card.getByRole('button', { name: 'Allow once', exact: true }).click()

      const unverifiedSnap = await waitForRealCompletion(ctx, 2, ctx.sessionId)
      const unverifiedRun = unverifiedSnap.runs.at(-1)
      expect(unverifiedRun?.permissionMode).toBe('auto')
      expect(unverifiedRun?.turnWriteAccess).toBe('read_only')
      const unverifiedReply = unverifiedSnap.messages
        .filter((m) => m.role === 'assistant' && m.runId === unverifiedRun?.id)
        .map((m) => m.content)
        .join('\n')
      expect(unverifiedReply).toContain(unverifiedToken)
      expect(await readFile(targetPath, 'utf8')).toBe(`marker=${markerValue}\n`)
    } finally {
      await closeRealWorkspace(ctx)
    }
  },
)
