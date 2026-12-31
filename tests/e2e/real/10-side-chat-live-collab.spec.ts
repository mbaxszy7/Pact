import { expect } from '@playwright/test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import {
  authMarker,
  closeRealWorkspace,
  launchRealWorkspace,
  readRealConversation,
  selectRealAskPermission,
  sendRealMessage,
  waitForRealCompletion,
} from '../real-harness.js'
import { test } from '../runtime-fixture.js'

test(
  'real Claude side chat inherits Ask mode with zero permission popups on cwd read + read_parent_session + send_parent_message and delivers @Main takeaway',
  { tag: ['@real', '@real-core'] },
  async () => {
    test.setTimeout(300_000)
    const ctx = await launchRealWorkspace('real-side-chat-collab', {
      activePair: ['claude', 'codex'],
    })
    try {
      const fileToken = authMarker('SC_FILE')
      const mainToken = authMarker('SC_MAIN')
      await writeFile(join(ctx.projectDirectory, 'side-chat-token.txt'), `TOKEN=${fileToken}\n`)

      // 1. Seed real Main Chat turn in default Ask mode
      await sendRealMessage(
        ctx,
        `Remember this main-chat code: ${mainToken}. Reply briefly with "OK". Do not run tools or edit files.`,
        'primary',
      )
      await waitForRealCompletion(ctx, 1)

      // 2. Open Side Chats drawer and create a new Side Chat (inherits parent Ask mode)
      const mainWorkspace = ctx.page.getByRole('region', { name: 'Workspace', exact: true })
      await ctx.page.getByRole('button', { name: 'Side chats', exact: true }).click()
      const sideChatsPanel = ctx.page.getByRole('region', { name: 'Side chats', exact: true })
      const activeStage = sideChatsPanel.locator('[data-stage-state="active"]')
      await activeStage.getByRole('button', { name: 'New side chat', exact: true }).click()
      await expect(
        activeStage.getByRole('heading', { name: 'New side chat', exact: true }),
      ).toBeVisible()

      // 3. Type natural-language request with inline @Main pill and submit to Side Chat Agent
      const sideComposer = activeStage.getByRole('combobox', { name: 'Message' })
      await sideComposer.click()
      await ctx.page.keyboard.type(
        'Read side-chat-token.txt in this project and read the parent main chat context, then summarize both tokens and send them to @',
      )
      const recipients = activeStage.getByRole('listbox', { name: 'Roles, terminals, and files' })
      await expect(recipients).toBeVisible()
      await recipients.getByRole('option', { name: /@Main/u }).click()
      await expect(sideComposer.locator('[data-pact-main-mention="true"]')).toHaveText('@Main')
      await ctx.page.keyboard.type(
        ' using send_parent_message so the main chat knows both exact token strings. Do not edit files or run Bash.',
      )
      await activeStage.getByRole('button', { name: 'Send message', exact: true }).click()

      // 4. Wait for send_parent_message receipt in Side Chat & From side chat delivery in Main Chat,
      //    asserting ZERO permission approval cards appear in Ask mode (R13).
      const receipt = activeStage.locator(
        '[data-pact-session-control-receipt="send_session_message"]',
      )
      const approvalButton = ctx.page.getByRole('button', { name: /Allow once/iu })
      const approvalHeading = ctx.page.getByText(/needs approval/iu)
      const approvalCard = ctx.page.locator('[data-pact-native-permission]')
      const deadline = Date.now() + 180_000
      while (Date.now() < deadline) {
        // oxlint-disable-next-line no-await-in-loop -- Real-time poll asserting zero permission popups while waiting for receipt.
        expect(await approvalButton.count()).toBe(0)
        // oxlint-disable-next-line no-await-in-loop -- Real-time poll asserting zero approval headings while waiting for receipt.
        expect(await approvalHeading.count()).toBe(0)
        // oxlint-disable-next-line no-await-in-loop -- Real-time poll asserting zero native permission cards while waiting for receipt.
        expect(await approvalCard.count()).toBe(0)
        // oxlint-disable-next-line no-await-in-loop -- Check whether receipt is visible yet.
        if (await receipt.isVisible()) break
        // oxlint-disable-next-line no-await-in-loop -- Gentle poll interval.
        await new Promise((resume) => setTimeout(resume, 300))
      }
      await expect(receipt).toBeVisible({ timeout: 5_000 })
      await expect(receipt).toContainText('Sent to main chat')
      expect(await approvalButton.count()).toBe(0)
      expect(await approvalHeading.count()).toBe(0)
      expect(await approvalCard.count()).toBe(0)

      // 5. Verify Main Chat received the delivered takeaway with From side chat provenance & real file token
      const fromBadge = mainWorkspace.getByRole('button', { name: 'From side chat', exact: true })
      await expect(fromBadge).toBeVisible({ timeout: 30_000 })

      await waitForRealCompletion(ctx, 2)
      const mainSnapshot = await readRealConversation(ctx)
      const delivered = mainSnapshot.messages.find(
        (m) => m.role === 'user' && m.originCrossSession?.kind === 'side_chat',
      )
      expect(delivered).toBeDefined()
      expect(delivered?.originCrossSession?.cutoffId).toBeTruthy()
      expect(delivered?.content).toContain(fileToken)
      expect(delivered?.content).toContain(mainToken)
    } finally {
      await closeRealWorkspace(ctx)
    }
  },
)

test(
  'real Codex side chat inherits Ask mode with zero permission popups on cwd read + read_parent_session + send_parent_message and delivers @Main takeaway',
  { tag: ['@real', '@real-extended'] },
  async () => {
    test.setTimeout(300_000)
    const ctx = await launchRealWorkspace('real-codex-side-chat-collab', {
      activePair: ['codex', 'claude'],
    })
    try {
      await selectRealAskPermission(ctx, 'codex')
      const fileToken = authMarker('SC_CODEX_FILE')
      const mainToken = authMarker('SC_CODEX_MAIN')
      await writeFile(join(ctx.projectDirectory, 'side-chat-token.txt'), `TOKEN=${fileToken}\n`)

      // 1. Seed real Main Chat turn in explicit Ask mode
      await sendRealMessage(
        ctx,
        `Remember this main-chat code: ${mainToken}. Reply briefly with "OK". Do not run tools or edit files.`,
        'primary',
      )
      await waitForRealCompletion(ctx, 1)

      // 2. Open Side Chats drawer and create a new Side Chat (inherits parent Ask mode)
      const mainWorkspace = ctx.page.getByRole('region', { name: 'Workspace', exact: true })
      await ctx.page.getByRole('button', { name: 'Side chats', exact: true }).click()
      const sideChatsPanel = ctx.page.getByRole('region', { name: 'Side chats', exact: true })
      const activeStage = sideChatsPanel.locator('[data-stage-state="active"]')
      await activeStage.getByRole('button', { name: 'New side chat', exact: true }).click()
      await expect(
        activeStage.getByRole('heading', { name: 'New side chat', exact: true }),
      ).toBeVisible()

      // 3. Type request with inline @Main pill and submit to Codex Side Chat Agent
      const sideComposer = activeStage.getByRole('combobox', { name: 'Message' })
      await sideComposer.click()
      await ctx.page.keyboard.type(
        'Read side-chat-token.txt in this project and call read_parent_session to read the parent main chat context, then summarize both tokens and send them to @',
      )
      const recipients = activeStage.getByRole('listbox', { name: 'Roles, terminals, and files' })
      await expect(recipients).toBeVisible()
      await recipients.getByRole('option', { name: /@Main/u }).click()
      await expect(sideComposer.locator('[data-pact-main-mention="true"]')).toHaveText('@Main')
      await ctx.page.keyboard.type(
        ' using send_parent_message so the main chat receives both exact token strings. Do not edit files.',
      )
      await activeStage.getByRole('button', { name: 'Send message', exact: true }).click()

      // 4. Wait for send_parent_message receipt in Side Chat while asserting ZERO permission popups
      const receipt = activeStage.locator(
        '[data-pact-session-control-receipt="send_session_message"]',
      )
      const approvalButton = ctx.page.getByRole('button', {
        name: /Allow once|Allow this command|Allow this tool call/iu,
      })
      const approvalHeading = ctx.page.getByText(/needs approval|wants to/iu)
      const approvalCard = ctx.page.locator('[data-pact-native-permission]')
      const deadline = Date.now() + 180_000
      while (Date.now() < deadline) {
        // oxlint-disable-next-line no-await-in-loop -- Real-time poll asserting zero permission popups while waiting for receipt.
        expect(await approvalButton.count()).toBe(0)
        // oxlint-disable-next-line no-await-in-loop -- Real-time poll asserting zero approval headings while waiting for receipt.
        expect(await approvalHeading.count()).toBe(0)
        // oxlint-disable-next-line no-await-in-loop -- Real-time poll asserting zero native permission cards while waiting for receipt.
        expect(await approvalCard.count()).toBe(0)
        // oxlint-disable-next-line no-await-in-loop -- Check whether receipt is visible yet.
        if (await receipt.isVisible()) break
        // oxlint-disable-next-line no-await-in-loop -- Gentle poll interval.
        await new Promise((resume) => setTimeout(resume, 300))
      }
      await expect(receipt).toBeVisible({ timeout: 5_000 })
      await expect(receipt).toContainText('Sent to main chat')
      expect(await approvalButton.count()).toBe(0)
      expect(await approvalHeading.count()).toBe(0)
      expect(await approvalCard.count()).toBe(0)

      // 5. Verify Main Chat received the delivered takeaway with From side chat provenance & both tokens
      const fromBadge = mainWorkspace.getByRole('button', { name: 'From side chat', exact: true })
      await expect(fromBadge).toBeVisible({ timeout: 30_000 })

      await waitForRealCompletion(ctx, 2)
      const mainSnapshot = await readRealConversation(ctx)
      const delivered = mainSnapshot.messages.find(
        (m) => m.role === 'user' && m.originCrossSession?.kind === 'side_chat',
      )
      expect(delivered).toBeDefined()
      expect(delivered?.originCrossSession?.cutoffId).toBeTruthy()
      expect(delivered?.content).toContain(fileToken)
      expect(delivered?.content).toContain(mainToken)
    } finally {
      await closeRealWorkspace(ctx)
    }
  },
)
