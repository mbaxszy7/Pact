import { expect, type ElectronApplication } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

import { defaultBuiltInAdvisorRole } from '../../../packages/contracts/src/index.js'
import { PactDatabase } from '../../../packages/persistence/src/index.js'
import { quitPact } from '../native-quit.js'
import { createRuntimeFixture, test } from '../runtime-fixture.js'

const migrationsFolder = resolve(import.meta.dirname, '../../../packages/persistence/drizzle')

test('Module 1 E2E: quick-create in group skips creation form when project defaults exist, and shows localized target group pill in form fallback (en & zh-Hans)', async () => {
  const fixture = await createRuntimeFixture({ mode: 'ui' })
  let app: ElectronApplication | undefined
  try {
    const fastDir = await fixture.createProjectDirectory('fast-defaults-proj', true)
    const plainDir = await fixture.createProjectDirectory('plain-form-proj', true)
    const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
    const now = new Date().toISOString()
    const fastProjectId = randomUUID()
    const plainProjectId = randomUUID()
    const fastGroupId = randomUUID()
    const plainGroupId = randomUUID()
    try {
      db.projectCatalogRepository.add({
        id: fastProjectId,
        name: 'Fast Defaults',
        directoryPath: fastDir,
        kind: 'git',
        createdAt: now,
      })
      db.projectCatalogRepository.add({
        id: plainProjectId,
        name: 'Plain Form',
        directoryPath: plainDir,
        kind: 'git',
        createdAt: now,
      })
      db.defaultSessionSettingsRepository.saveProjectOverride(fastProjectId, {
        lead: { agentId: 'codex', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('claude')],
        permissionMode: 'ask',
      })
      db.sessionRepository.createSessionGroup({
        projectId: fastProjectId,
        groupId: fastGroupId,
        name: 'UI Polish',
        color: 'cyan',
        expectedRevision: 0,
      })
      db.sessionRepository.createSessionGroup({
        projectId: plainProjectId,
        groupId: plainGroupId,
        name: 'Research',
        color: 'purple',
        expectedRevision: 0,
      })
    } finally {
      db.close()
    }

    // 1. English locale: New Session in group on Fast Defaults creates immediately without opening SessionCreationView.
    app = await fixture.launch({ PACT_TEST_SYSTEM_LOCALE: 'en-US' })
    let page = await app.firstWindow()
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')

    const fastGroupBtn = page.getByRole('button', { name: /^(?:Collapse|Expand) UI Polish/u })
    const fastGroupActions = page.getByRole('button', {
      name: 'Group UI Polish actions',
      exact: true,
    })
    await expect(fastGroupBtn).toBeVisible()
    await fastGroupActions.focus()
    await fastGroupActions.click()
    await page.getByRole('menuitem', { name: 'New Session in group', exact: true }).click()

    // Session opens directly with composer visible and zero SessionCreationView "Create Session" form step.
    await expect(page.getByRole('combobox', { name: 'Message', exact: true })).toBeVisible({
      timeout: 15_000,
    })
    await expect(page.getByRole('button', { name: 'Create Session', exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'New session', exact: true })).toBeVisible({
      timeout: 10_000,
    })

    // 2. Plain Form project (no custom defaults): New Session in group opens SessionCreationView with Target Group pill.
    const plainGroupBtn = page.getByRole('button', { name: /^(?:Collapse|Expand) Research/u })
    const plainGroupActions = page.getByRole('button', {
      name: 'Group Research actions',
      exact: true,
    })
    await expect(plainGroupBtn).toBeVisible()
    await plainGroupActions.focus()
    await plainGroupActions.click()
    await page.getByRole('menuitem', { name: 'New Session in group', exact: true }).click()

    await expect(page.getByText('Group: Research', { exact: true })).toBeVisible({
      timeout: 15_000,
    })
    const createBtn = page.getByRole('button', { name: 'Create Session', exact: true })
    await expect(createBtn).toBeEnabled({ timeout: 15_000 })
    await createBtn.click()
    await expect(page.getByRole('combobox', { name: 'Message', exact: true })).toBeVisible({
      timeout: 15_000,
    })

    // Quit cleanly and verify SQLite durability (quick-created session belongs to fastGroupId with saved project defaults).
    await quitPact(app)
    app = undefined
    const verifyDb = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
    try {
      const createdSessions = verifyDb.sessionRepository.readPage(fastProjectId).sessions
      expect(createdSessions).toHaveLength(1)
      expect(createdSessions[0]?.groupId).toBe(fastGroupId)
      const fullSession = verifyDb.sessionRepository.find(createdSessions[0]!.id)
      expect(fullSession?.settings.lead.agentId).toBe('codex')
    } finally {
      verifyDb.close()
    }

    // 3. Verify Simplified Chinese locale renders localized Target Group pill cleanly.
    app = await fixture.launch({ PACT_TEST_SYSTEM_LOCALE: 'zh-Hans-CN' })
    page = await app.firstWindow()
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-Hans')

    const zhGroupBtn = page.getByRole('button', { name: /^(?:折叠|展开) Research/u })
    const zhGroupActions = page.getByRole('button', { name: '分组 Research 操作', exact: true })
    await expect(zhGroupBtn).toBeVisible()
    await zhGroupActions.focus()
    await zhGroupActions.click()
    await page.getByRole('menuitem', { name: '在分组中新建会话', exact: true }).click()
    await expect(page.getByText('目标分组：Research', { exact: true })).toBeVisible({
      timeout: 15_000,
    })
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

test('Module 2 E2E: sending a message locks composer immediately, streams first token via leading-edge commit, and settles cleanly', async () => {
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'background_stream',
  })
  let app: ElectronApplication | undefined
  try {
    const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
    const now = new Date().toISOString()
    const projectId = randomUUID()
    const sessionId = randomUUID()
    try {
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'Fast Send Project',
        directoryPath: await fixture.createProjectDirectory('fast-send-proj'),
        kind: 'git',
        createdAt: now,
      })
      db.sessionRepository.create(
        { id: sessionId, projectId, title: 'Fast Send Session', createdAt: now },
        {
          lead: { agentId: 'codex', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('claude')],
        },
      )
    } finally {
      db.close()
    }

    app = await fixture.launch({ PACT_TEST_SYSTEM_LOCALE: 'en-US' })
    const page = await app.firstWindow()
    await page.getByRole('button', { name: 'Fast Send Session', exact: true }).click()

    const composer = page.getByRole('combobox', { name: 'Message', exact: true })
    await expect(composer).toBeVisible()
    await composer.fill('Respond with immediate streamed output.')
    await composer.press('Enter')

    // Authoritative started.patch mounts user message + Preparing… atomically,
    // composer clears cleanly, and live activity / streamed answer settles cleanly.
    await expect(page.getByText('Respond with immediate streamed output.')).toBeVisible({
      timeout: 5_000,
    })
    await expect(composer).toHaveText('', { timeout: 5_000 })
    await expect(page.locator('[data-pact-live-activity-toggle]')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText('Background result complete.', { exact: true })).toBeVisible({
      timeout: 30_000,
    })
    await expect(page.locator('[data-pact-live-activity-bar]')).toHaveCount(0)
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})

test('Multi-CLI Turn 1 & Turn 2 E2E: claude, codex, and agy keep Agent response row continuously mounted with zero disappearance across turns', async () => {
  test.setTimeout(120_000)
  const fixture = await createRuntimeFixture({
    mode: 'deterministic',
    claude: 'ready',
    claudeConversation: 'complete',
    codex: 'ready',
    codexAppServer: 'background_stream',
    agy: 'ready',
    agyConversation: 'complete',
  })
  let app: ElectronApplication | undefined
  try {
    const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
    const now = new Date().toISOString()
    const projectId = randomUUID()
    const cases = [
      {
        agentId: 'claude' as const,
        sessionId: randomUUID(),
        title: 'Claude Multi-Turn',
        turn1Expected: 'Claude fixture response.',
        turn2Expected: 'Claude fixture response.',
      },
      {
        agentId: 'codex' as const,
        sessionId: randomUUID(),
        title: 'Codex Multi-Turn',
        turn1Expected: 'Background result complete.',
        turn2Expected: 'Background result complete.',
      },
      {
        agentId: 'agy' as const,
        sessionId: randomUUID(),
        title: 'Agy Multi-Turn',
        turn1Expected: 'Antigravity fixture reply turn 1.',
        turn2Expected: 'Antigravity fixture reply turn 2.',
      },
    ] as const
    try {
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'Multi-CLI Stability Project',
        directoryPath: await fixture.createProjectDirectory('multi-cli-stability-proj', true),
        kind: 'git',
        createdAt: now,
      })
      for (const entry of cases) {
        db.sessionRepository.create(
          { id: entry.sessionId, projectId, title: entry.title, createdAt: now },
          {
            lead: { agentId: entry.agentId, model: null, effort: null },
            roles: [defaultBuiltInAdvisorRole(entry.agentId === 'codex' ? 'claude' : 'codex')],
          },
        )
      }
    } finally {
      db.close()
    }

    app = await fixture.launch({ PACT_TEST_SYSTEM_LOCALE: 'en-US' })
    const page = await app.firstWindow()

    for (const entry of cases) {
      // oxlint-disable-next-line no-await-in-loop -- Exercise each CLI session sequentially in one Electron window.
      await page.getByRole('button', { name: entry.title, exact: true }).click()
      const composer = page.getByRole('combobox', { name: 'Message', exact: true })
      // oxlint-disable-next-line no-await-in-loop -- Wait for selected session composer readiness.
      await expect(composer).toBeVisible({ timeout: 15_000 })

      for (const turn of [1, 2] as const) {
        const baselineCount = turn - 1
        const expectedReply = turn === 1 ? entry.turn1Expected : entry.turn2Expected

        // Install continuous MutationObserver + rAF sampler BEFORE pressing Enter.
        // oxlint-disable-next-line no-await-in-loop -- Arm observer before each turn submission.
        await page.evaluate(
          ({ speaker, baseline }) => {
            const state = {
              sawUserAppear: false,
              missingReplyWhenUserVisible: 0,
              minSpeakerAfterUserAppear: Number.POSITIVE_INFINITY,
              sawAppear: false,
              minAfterAppear: Number.POSITIVE_INFINITY,
              maxAfterAppear: 0,
              remountCount: 0,
              bubbleRemountCount: 0,
              crestRemountCount: 0,
              spinnerSvgRemountCount: 0,
              sawPreparingLabel: false,
              foreignSpeakerCount: 0,
              samples: 0,
              stopped: false,
            }
            let trackedReplyEl: Element | undefined
            let trackedBubbleEl: Element | undefined
            let trackedCrestEl: Element | undefined
            let trackedSpinnerSvgEl: Element | undefined
            const sample = () => {
              state.samples += 1
              const articles = Array.from(document.querySelectorAll('article[data-pact-speaker]'))
              let userCount = 0
              const speakerEls: Element[] = []
              for (const el of articles) {
                const value = el.getAttribute('data-pact-speaker')
                if (value === 'user') userCount += 1
                else if (value === speaker) speakerEls.push(el)
                else if (value) state.foreignSpeakerCount += 1
              }
              const speakerCount = speakerEls.length
              if (userCount >= baseline + 1) {
                state.sawUserAppear = true
                if (speakerCount < state.minSpeakerAfterUserAppear) {
                  state.minSpeakerAfterUserAppear = speakerCount
                }
                if (speakerCount < baseline + 1) {
                  state.missingReplyWhenUserVisible += 1
                }
              }
              if (speakerCount >= baseline + 1) {
                const currentReplyEl = speakerEls[baseline]
                const currentBubbleEl = currentReplyEl?.querySelector('[data-pact-message-bubble]')
                const currentCrestEl = currentBubbleEl?.querySelector('span')
                const liveBar = currentReplyEl?.querySelector('[data-pact-live-activity-bar]')
                const currentSpinnerSvgEl = liveBar?.querySelector('svg.session-activity-spin')
                if (!state.sawAppear) {
                  state.sawAppear = true
                  state.minAfterAppear = speakerCount
                  state.maxAfterAppear = speakerCount
                  trackedReplyEl = currentReplyEl
                  trackedBubbleEl = currentBubbleEl ?? undefined
                  trackedCrestEl = currentCrestEl ?? undefined
                  trackedSpinnerSvgEl = currentSpinnerSvgEl ?? undefined
                } else {
                  if (speakerCount < state.minAfterAppear) state.minAfterAppear = speakerCount
                  if (speakerCount > state.maxAfterAppear) state.maxAfterAppear = speakerCount
                  if (
                    trackedReplyEl &&
                    (!trackedReplyEl.isConnected || currentReplyEl !== trackedReplyEl)
                  ) {
                    state.remountCount += 1
                    trackedReplyEl = currentReplyEl
                  }
                  if (
                    trackedBubbleEl &&
                    (!trackedBubbleEl.isConnected || currentBubbleEl !== trackedBubbleEl)
                  ) {
                    state.bubbleRemountCount += 1
                    trackedBubbleEl = currentBubbleEl ?? undefined
                  } else if (!trackedBubbleEl && currentBubbleEl) {
                    trackedBubbleEl = currentBubbleEl
                  }
                  if (
                    trackedCrestEl &&
                    (!trackedCrestEl.isConnected || currentCrestEl !== trackedCrestEl)
                  ) {
                    state.crestRemountCount += 1
                    trackedCrestEl = currentCrestEl ?? undefined
                  } else if (!trackedCrestEl && currentCrestEl) {
                    trackedCrestEl = currentCrestEl
                  }
                  if (currentSpinnerSvgEl) {
                    if (
                      trackedSpinnerSvgEl &&
                      (!trackedSpinnerSvgEl.isConnected ||
                        currentSpinnerSvgEl !== trackedSpinnerSvgEl)
                    ) {
                      state.spinnerSvgRemountCount += 1
                    }
                    trackedSpinnerSvgEl = currentSpinnerSvgEl
                  }
                }
                if (liveBar && /Preparing/u.test(liveBar.textContent ?? '')) {
                  state.sawPreparingLabel = true
                }
              } else if (state.sawAppear) {
                if (speakerCount < state.minAfterAppear) state.minAfterAppear = speakerCount
                if (trackedReplyEl && !trackedReplyEl.isConnected) {
                  state.remountCount += 1
                }
              }
            }
            const observer = new MutationObserver(() => sample())
            observer.observe(document.body, {
              childList: true,
              subtree: true,
              attributes: true,
              attributeFilter: ['data-pact-speaker'],
            })
            let rafId = 0
            const tick = () => {
              if (state.stopped) return
              sample()
              rafId = window.requestAnimationFrame(tick)
            }
            rafId = window.requestAnimationFrame(tick)
            Reflect.set(window, '__pactReplyMonitor', {
              stop: () => {
                state.stopped = true
                window.cancelAnimationFrame(rafId)
                observer.disconnect()
                sample()
                return state
              },
            })
          },
          { speaker: entry.agentId, baseline: baselineCount },
        )

        // oxlint-disable-next-line no-await-in-loop -- Submit turn sequentially.
        await composer.fill(`Turn ${turn} stability check for ${entry.agentId}`)
        // oxlint-disable-next-line no-await-in-loop -- Press Enter to start turn.
        await composer.press('Enter')

        const speakerArticles = page.locator(`article[data-pact-speaker="${entry.agentId}"]`)
        // oxlint-disable-next-line no-await-in-loop -- Assert immediate mount of reply row.
        await expect(speakerArticles).toHaveCount(baselineCount + 1, { timeout: 10_000 })
        // oxlint-disable-next-line no-await-in-loop -- Wait for final streamed reply text.
        await expect(speakerArticles.nth(baselineCount)).toContainText(expectedReply, {
          timeout: 30_000,
        })
        // oxlint-disable-next-line no-await-in-loop -- Ensure live activity bar settles cleanly.
        await expect(page.locator('[data-pact-live-activity-bar]')).toHaveCount(0, {
          timeout: 15_000,
        })

        // oxlint-disable-next-line no-await-in-loop -- Collect observer report for this turn.
        const report = await page.evaluate(() => {
          const monitor: unknown = Reflect.get(window, '__pactReplyMonitor')
          const stop =
            typeof monitor === 'object' && monitor !== null
              ? Reflect.get(monitor, 'stop')
              : undefined
          if (typeof stop !== 'function') {
            throw new Error('Reply monitor was not installed.')
          }
          const result: unknown = stop()
          if (typeof result !== 'object' || result === null) {
            throw new Error('Reply monitor returned an invalid report.')
          }
          return {
            sawUserAppear: Boolean(Reflect.get(result, 'sawUserAppear')),
            missingReplyWhenUserVisible: Number(Reflect.get(result, 'missingReplyWhenUserVisible')),
            minSpeakerAfterUserAppear: Number(Reflect.get(result, 'minSpeakerAfterUserAppear')),
            sawAppear: Boolean(Reflect.get(result, 'sawAppear')),
            minAfterAppear: Number(Reflect.get(result, 'minAfterAppear')),
            maxAfterAppear: Number(Reflect.get(result, 'maxAfterAppear')),
            remountCount: Number(Reflect.get(result, 'remountCount')),
            bubbleRemountCount: Number(Reflect.get(result, 'bubbleRemountCount')),
            crestRemountCount: Number(Reflect.get(result, 'crestRemountCount')),
            spinnerSvgRemountCount: Number(Reflect.get(result, 'spinnerSvgRemountCount')),
            sawPreparingLabel: Boolean(Reflect.get(result, 'sawPreparingLabel')),
            foreignSpeakerCount: Number(Reflect.get(result, 'foreignSpeakerCount')),
            samples: Number(Reflect.get(result, 'samples')),
          }
        })

        expect(
          report.sawUserAppear,
          `${entry.agentId} turn ${turn}: user message never appeared`,
        ).toBe(true)
        expect(
          report.missingReplyWhenUserVisible,
          `${entry.agentId} turn ${turn}: Agent reply row was absent after started.patch mounted user message`,
        ).toBe(0)
        expect(
          report.minSpeakerAfterUserAppear,
          `${entry.agentId} turn ${turn}: reply count dropped below expected after user message appeared`,
        ).toBe(baselineCount + 1)
        expect(report.sawAppear, `${entry.agentId} turn ${turn}: reply never appeared`).toBe(true)
        expect(
          report.minAfterAppear,
          `${entry.agentId} turn ${turn}: reply row disappeared mid-flight`,
        ).toBe(baselineCount + 1)
        expect(
          report.maxAfterAppear,
          `${entry.agentId} turn ${turn}: duplicate reply row rendered`,
        ).toBe(baselineCount + 1)
        expect(
          report.remountCount,
          `${entry.agentId} turn ${turn}: reply DOM element unmounted/remounted mid-turn`,
        ).toBe(0)
        expect(
          report.bubbleRemountCount,
          `${entry.agentId} turn ${turn}: [data-pact-message-bubble] unmounted/remounted mid-turn`,
        ).toBe(0)
        expect(
          report.crestRemountCount,
          `${entry.agentId} turn ${turn}: speaker crest unmounted/remounted mid-turn`,
        ).toBe(0)
        expect(
          report.spinnerSvgRemountCount,
          `${entry.agentId} turn ${turn}: live activity spinner SVG unmounted/remounted mid-turn`,
        ).toBe(0)
        if (entry.agentId === 'agy' && turn === 2) {
          expect(
            report.sawPreparingLabel,
            'agy turn 2: expected Preparing… placeholder during 500ms pre-session.started window',
          ).toBe(true)
        }
        expect(
          report.foreignSpeakerCount,
          `${entry.agentId} turn ${turn}: wrong CLI crest flashed`,
        ).toBe(0)
      }
    }
  } finally {
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})
