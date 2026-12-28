import { expect, test, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import type { SecretStorageAdapter } from '../../../apps/desktop/src/main/modules/remote-host/remote-control-store.js'
import type { UtilityProcessClient } from '../../../apps/desktop/src/main/utility-process/client.js'
import type {
  DesktopBridge,
  RpcResult,
  RuntimePreparation,
  SessionCatalogPushEvent,
} from '../../../packages/contracts/src/index.js'

import { RemoteHostService } from '../../../apps/desktop/src/main/modules/remote-host/remote-host-service.js'
import {
  createPactWebServer,
  hashWebPassword,
  resolveWebServerConfig,
} from '../../../apps/web/src/server/index.js'
import { defaultBuiltInAdvisorRole } from '../../../packages/contracts/src/index.js'
import { PactDatabase } from '../../../packages/persistence/src/index.js'
import { createRemoteRelayServer } from '../../../packages/remote-relay/src/relay-server.js'

const migrationsFolder = resolve(import.meta.dirname, '../../../packages/persistence/drizzle')
const webClientDistDir = resolve(import.meta.dirname, '../../../apps/web/dist/client')
const screenshotDir = process.env.PACT_CAPTURE_SCREENSHOT_DIR

function callPeer<T>(fn: () => T): RpcResult<T> {
  try {
    return { ok: true as const, value: fn() }
  } catch (error) {
    return {
      ok: false as const,
      error: {
        code: 'VALIDATION' as const,
        message: error instanceof Error ? error.message : String(error),
      },
    }
  }
}

interface SimulatedPeerHost {
  readonly dataDir: string
  readonly db: PactDatabase
  readonly host: RemoteHostService
  readonly projectId: string
  readonly sessions: readonly { id: string; title: string; marker: string }[]
  emitCatalogPush: (event: SessionCatalogPushEvent) => void
}

async function createSimulatedPeerHost(params: {
  readonly hostDeviceName: string
  readonly projectName: string
  readonly relayUrl: string
  readonly relayToken: string
  readonly sessionSpecs: readonly { title: string; marker: string }[]
}): Promise<SimulatedPeerHost> {
  const dataDir = await mkdtemp(join(tmpdir(), `pact-web-peer-${params.hostDeviceName}-`))
  const dbPath = join(dataDir, 'peer.sqlite')
  const repoDir = join(dataDir, params.projectName)
  await mkdir(repoDir, { recursive: true })
  const db = await PactDatabase.open({ filePath: dbPath, migrationsFolder })
  const projectId = randomUUID()
  const now = new Date().toISOString()

  db.projectCatalogRepository.add({
    id: projectId,
    name: params.projectName,
    directoryPath: repoDir,
    kind: 'git',
    createdAt: now,
  })

  const sessions: Array<{ id: string; title: string; marker: string }> = []
  for (const [idx, spec] of params.sessionSpecs.entries()) {
    const id = randomUUID()
    db.sessionRepository.create(
      {
        id,
        projectId,
        title: spec.title,
        createdAt: new Date(Date.now() - (params.sessionSpecs.length - idx) * 1000).toISOString(),
      },
      {
        lead: { agentId: 'codex', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('claude')],
      },
      null,
      undefined,
      undefined,
      { titleSource: 'user' },
    )
    const run = db.conversationRepository.beginRun({
      sessionId: id,
      clientMessageId: randomUUID(),
      content: `Prompt for ${spec.title}`,
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    db.conversationRepository.applyEvent(id, run.run.id, {
      type: 'turn.started',
      agentId: 'codex',
      turnId: `turn-${idx}`,
    })
    db.conversationRepository.applyEvent(id, run.run.id, {
      type: 'text.completed',
      agentId: 'codex',
      turnId: `turn-${idx}`,
      outputId: `out-${idx}`,
      text: spec.marker,
    })
    db.conversationRepository.applyEvent(id, run.run.id, {
      type: 'turn.completed',
      agentId: 'codex',
      turnId: `turn-${idx}`,
      outcome: 'completed',
    })
    db.conversationRepository.recordNativeEffects(run.run.id, 'settled')
    sessions.push({ id, title: spec.title, marker: spec.marker })
  }

  const preparation: RuntimePreparation = {
    firstUse: false,
    agents: [
      {
        agentId: 'codex',
        enabled: true,
        state: 'ready',
        version: 'codex-cli 0.180.0',
        executablePath: '/usr/local/bin/codex',
        checkedAt: now,
      },
      {
        agentId: 'claude',
        enabled: true,
        state: 'ready',
        version: '2.1.358',
        executablePath: '/usr/local/bin/claude',
        checkedAt: now,
      },
      { agentId: 'agy', enabled: false, state: 'missing', checkedAt: now },
    ],
  }

  const catalogListeners = new Set<(event: SessionCatalogPushEvent) => void>()

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Real PactDatabase-backed utility client for E2E peer host.
  const utilityClient = new Proxy(
    {
      subscribeConversation: () => () => undefined,
      subscribeSessionCatalogPush: (listener: (event: SessionCatalogPushEvent) => void) => {
        catalogListeners.add(listener)
        return () => catalogListeners.delete(listener)
      },
      subscribeRuntimePreparationInvalidated: () => () => undefined,
      setConversationInterests: async () => ({
        ok: true as const,
        value: { ready: true as const },
      }),
      releaseConversationInputs: async () => ({
        ok: true as const,
        value: { ready: true as const },
      }),
      releaseProviderUsageOwner: async () => ({
        ok: true as const,
        value: { ready: true as const },
      }),
      getRuntimePreparation: async () => ({ ok: true as const, value: preparation }),
      getProjectCatalog: async () => callPeer(() => db.projectCatalogRepository.read()),
      getSessionCatalog: async (input: { projectId: string; cursor?: never }) =>
        callPeer(() => {
          const page = db.sessionRepository.readPage(input.projectId, input.cursor)
          return {
            ...page,
            sessions: page.sessions.map((session) =>
              Object.assign({}, session, { workspaceGeneration: 0 }),
            ),
          }
        }),
      getSessionPage: async (input: Parameters<typeof db.sessionRepository.readSessionPage>[0]) =>
        callPeer(() => {
          const page = db.sessionRepository.readSessionPage(input)
          return {
            ...page,
            sessions: page.sessions.map((session) =>
              Object.assign({}, session, { workspaceGeneration: 0 }),
            ),
          }
        }),
      getSessionGroups: async (
        input: Parameters<typeof db.sessionRepository.readSessionGroups>[0],
      ) => callPeer(() => db.sessionRepository.readSessionGroups(input)),
      getConversation: async (input: Parameters<typeof db.conversationRepository.readPage>[0]) =>
        callPeer(() => {
          const page = db.conversationRepository.readPage(input)
          return page.scope === 'messages'
            ? {
                ...page,
                header: {
                  ...page.header,
                  session: { ...page.header.session, workspaceGeneration: 0 },
                },
              }
            : page
        }),
      getSessionSettings: async (sessionId: string) =>
        callPeer(() => {
          const page = db.sessionRepository.readPage(projectId)
          const session = page.sessions.find((item) => item.id === sessionId)
          if (!session) throw new Error('Session not found')
          return {
            session: Object.assign({}, session, { workspaceGeneration: 0 }),
            availableAgents: ['codex', 'claude'] as const,
            savedAt: now,
          }
        }),
      renameProject: async (input: { projectId: string; name: string }) =>
        callPeer(() => db.projectCatalogRepository.rename(input)),
      renameSession: async (input: { sessionId: string; title: string }) =>
        callPeer(() => {
          const change = db.sessionRepository.rename(input.sessionId, input.title)
          return {
            ...change,
            session: Object.assign({}, change.session, { workspaceGeneration: 0 }),
          }
        }),
      listTerminals: async (input: { projectId: string }) => ({
        ok: true as const,
        value: { projectId: input.projectId, terminals: [], activeTerminalId: null },
      }),
      listProjectScripts: async () => ({ ok: true as const, value: { scripts: [] } }),
      readWorkspaceChanges: async (input: { sessionId: string }) => ({
        ok: true as const,
        value: { sessionId: input.sessionId, files: [], totalCount: 0, hasMore: false },
      }),
      readWorkingTreeDiff: async (input: { sessionId: string }) => ({
        ok: true as const,
        value: {
          sessionId: input.sessionId,
          files: [],
          totalCount: 0,
          hasMore: false,
          isGitRepository: true,
        },
      }),
      readSessionDiff: async (input: { sessionId: string }) => ({
        ok: true as const,
        value: {
          sessionId: input.sessionId,
          files: [],
          totalCount: 0,
          hasMore: false,
          isGitRepository: true,
        },
      }),
      getSessionUsage: async (input: { sessionId: string }) => ({
        ok: true as const,
        value: {
          sessionId: input.sessionId,
          totalInputTokens: 0,
          totalOutputTokens: 0,
          totalCachedInputTokens: 0,
          totalReasoningTokens: 0,
          totalCostUsd: null,
          byAgent: [],
        },
      }),
    },
    {
      get(target, prop) {
        if (Reflect.has(target, prop)) return Reflect.get(target, prop)
        return async () => ({
          ok: false as const,
          error: { code: 'RUNTIME_UNAVAILABLE' as const, message: `stub:${String(prop)}` },
        })
      },
    },
  ) as unknown as UtilityProcessClient

  const memStorage: SecretStorageAdapter = {
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from(text, 'utf8'),
    decryptString: (bytes) => bytes.toString('utf8'),
  }

  const host = new RemoteHostService({
    userDataDir: dataDir,
    utilityClient,
    secretStorage: memStorage,
    hostDeviceName: params.hostDeviceName,
  })
  const saved = await host.saveRelaySettings({
    relayUrl: params.relayUrl,
    relayToken: params.relayToken,
  })
  expect(saved.ok).toBe(true)
  expect(host.setHostEnabled(true).ok).toBe(true)
  await expect.poll(() => host.getStatus().relayConnected, { timeout: 15_000 }).toBe(true)

  return {
    dataDir,
    db,
    host,
    projectId,
    sessions,
    emitCatalogPush: (event) => {
      for (const listener of catalogListeners) listener(event)
    },
  }
}

async function pairHostViaUi(page: Page, peerHost: RemoteHostService, hostName: string) {
  const pairStart = await peerHost.startPairing()
  expect(pairStart.ok).toBe(true)
  const pairCode = pairStart.ok ? pairStart.value.activePairing?.code : undefined
  expect(pairCode).toBeTruthy()

  await page.getByRole('button', { name: 'Add remote device' }).click()
  await page.getByPlaceholder('K7M9-482913').fill(pairCode!)
  await page.getByRole('button', { name: 'Connect', exact: true }).click()

  const addDialog = page.getByRole('dialog', { name: 'Add remote device' })
  await expect(addDialog.getByText('Confirm this 6-digit code on')).toBeVisible({
    timeout: 15_000,
  })
  const sasDigits = await page.evaluate(async () => {
    const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
    const status = await bridge.getRemoteControlStatus?.()
    return status?.ok ? (status.value.clientPairing?.sasCode ?? null) : null
  })
  expect(sasDigits).toMatch(/^\d{6}$/u)
  await expect
    .poll(() => peerHost.getStatus().activePairing?.phase, { timeout: 15_000 })
    .toBe('verify_sas')
  expect(peerHost.confirmPairingSas(sasDigits!).ok).toBe(true)
  await expect(page.getByText(`Added “${hostName}” to your remote devices.`)).toBeVisible({
    timeout: 15_000,
  })
  await page.getByRole('button', { name: 'Done' }).click()
}

async function measureClickToPaintMs(
  page: Page,
  buttonName: string,
  expectedMarker: string,
): Promise<number> {
  return page.evaluate(
    async ({ btnLabel, marker }) => {
      const buttons = Array.from(
        document.querySelectorAll<HTMLButtonElement>('button[data-nav-primary]'),
      )
      const targetBtn = buttons.find((btn) => btn.textContent?.trim() === btnLabel)
      if (!targetBtn) throw new Error(`Button not found: ${btnLabel}`)
      return new Promise<number>((resolveMs, reject) => {
        const timeout = window.setTimeout(
          () => reject(new Error(`Timed out waiting for transcript marker: ${marker}`)),
          5000,
        )
        const startFrame = () => {
          const start = performance.now()
          const check = () => {
            if (document.body.textContent?.includes(marker)) {
              window.requestAnimationFrame(() => {
                window.clearTimeout(timeout)
                observer.disconnect()
                resolveMs(performance.now() - start)
              })
              return true
            }
            return false
          }
          const observer = new MutationObserver(() => {
            check()
          })
          observer.observe(document.body, { childList: true, subtree: true, characterData: true })
          targetBtn.click()
          check()
        }
        window.requestAnimationFrame(startFrame)
      })
    },
    { btnLabel: buttonName, marker: expectedMarker },
  )
}

function percentile95(values: readonly number[]): number {
  const sorted = [...values].toSorted((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * 0.95))
  return sorted[Math.max(0, index)]!
}

async function setLocale(page: Page, locale: 'en' | 'zh-Hans') {
  await page.evaluate(async (nextLocale) => {
    const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
    await bridge.updateLocaleSettings({ preference: nextLocale })
  }, locale)
}

async function maybeCapture(page: Page, filename: string) {
  if (!screenshotDir) return
  await mkdir(screenshotDir, { recursive: true })
  await page.screenshot({ path: join(screenshotDir, filename) })
}

test('Pact Web Multi-Host Concurrent Online, Zero-Lag Cross-Host Switching Benchmark, Desktop 720px Boundary & Mobile 390px UI', async ({
  browser,
}) => {
  test.setTimeout(150_000)

  const webPassword = 'fixture-web-multihost-e2e'
  const passwordHash = await hashWebPassword(webPassword)
  const webServer = await createPactWebServer(
    resolveWebServerConfig(
      {},
      {
        host: '127.0.0.1',
        port: 0,
        authMode: 'password',
        passwordHash,
        staticDir: webClientDistDir,
      },
    ),
  )

  const relayToken = 'pact-web-multihost-relay-token'
  const relay = await createRemoteRelayServer({
    host: '127.0.0.1',
    port: 0,
    relayToken,
    allowedWebOrigins: new Set([webServer.url]),
  })

  const peerA = await createSimulatedPeerHost({
    hostDeviceName: 'Studio-Mac-mini',
    projectName: 'Pact-Core',
    relayUrl: relay.url,
    relayToken,
    sessionSpecs: [
      { title: 'Mac Session Alpha', marker: 'MAC_ALPHA_TRANSCRIPT_OK' },
      { title: 'Mac Session Beta', marker: 'MAC_BETA_TRANSCRIPT_OK' },
    ],
  })
  const peerB = await createSimulatedPeerHost({
    hostDeviceName: 'Workstation-Win',
    projectName: 'web-portal-win',
    relayUrl: relay.url,
    relayToken,
    sessionSpecs: [
      { title: 'Win Session Gamma', marker: 'WIN_GAMMA_TRANSCRIPT_OK' },
      { title: 'Win Session Delta', marker: 'WIN_DELTA_TRANSCRIPT_OK' },
    ],
  })

  const desktopContext = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await desktopContext.newPage()

  try {
    // 1. Sign in & pair BOTH remote hosts against the same live relay.
    await page.goto(webServer.url)
    await page.getByLabel('Access password').fill(webPassword)
    await page.getByRole('button', { name: 'Sign in' }).click()
    await page.getByRole('button', { name: 'Configure relay & pair device' }).click()
    await page.getByLabel('Relay URL (required)').fill(relay.url)
    await page.getByLabel('Access token (optional)').fill(relayToken)
    await page.getByRole('button', { name: 'Test & save' }).click()
    await expect(page.getByRole('button', { name: 'Add remote device' })).toBeEnabled({
      timeout: 15_000,
    })

    await pairHostViaUi(page, peerA.host, 'Studio-Mac-mini')
    await pairHostViaUi(page, peerB.host, 'Workstation-Win')

    // Return to workspace: BOTH hosts auto-expand and stay concurrently online!
    await page.getByRole('button', { name: 'Back to app' }).click()
    await expect(page.getByRole('button', { name: 'Mac Session Alpha', exact: true })).toBeVisible({
      timeout: 20_000,
    })
    await expect(page.getByRole('button', { name: 'Win Session Gamma', exact: true })).toBeVisible({
      timeout: 20_000,
    })

    // Confirm BOTH transports are simultaneously 'connected' in status map.
    await expect
      .poll(
        async () =>
          page.evaluate(async () => {
            const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
            const res = await bridge.getRemoteControlStatus?.()
            if (!res?.ok) return []
            return res.value.addedHosts.map((h) => `${h.name}:${h.connectionState}`)
          }),
        { timeout: 15_000 },
      )
      .toEqual(expect.arrayContaining(['Studio-Mac-mini:connected', 'Workstation-Win:connected']))

    // 2. Reload -> both expanded host trees restore from localStorage & stay concurrently online.
    const storedExpanded = await page.evaluate(() =>
      window.localStorage.getItem('pact-web:expanded-hosts'),
    )
    expect(JSON.parse(storedExpanded ?? '[]')).toHaveLength(2)

    await page.reload()
    await expect(page.getByRole('button', { name: 'Mac Session Alpha', exact: true })).toBeVisible({
      timeout: 20_000,
    })
    await expect(page.getByRole('button', { name: 'Win Session Gamma', exact: true })).toBeVisible({
      timeout: 20_000,
    })

    // 3. Hydrate sessions across BOTH hosts into WarmWindowCache.
    await page.getByRole('button', { name: 'Mac Session Alpha', exact: true }).click()
    await expect(page.getByText('MAC_ALPHA_TRANSCRIPT_OK')).toBeVisible({ timeout: 15_000 })

    // Standby live catalog push on Host B MUST update Host B's sidebar without hijacking Host A!
    const hostBId = peerB.host.getStatus().hostDeviceId!
    const renamedStandby = peerB.db.sessionRepository.rename(
      peerB.sessions[1]!.id,
      'Win Session Delta Live',
    )
    peerB.emitCatalogPush({
      kind: 'session-change',
      change: {
        ...renamedStandby,
        session: Object.assign({}, renamedStandby.session, { workspaceGeneration: 0 }),
      },
      created: false,
    })
    await expect(
      page.getByRole('button', { name: 'Win Session Delta Live', exact: true }),
    ).toBeVisible({
      timeout: 15_000,
    })
    await expect(page.getByText('MAC_ALPHA_TRANSCRIPT_OK')).toBeVisible()

    // Standby sidebar RPC mutation (renameProject with targetHostKey) does not hijack active Host A.
    const standbyRenameOk = await page.evaluate(
      async ({ projectId, targetHostKey }) => {
        const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
        const res = await bridge.renameProject({
          projectId,
          name: 'web-portal-win-standby',
          targetHostKey,
        })
        return res.ok
      },
      { projectId: peerB.projectId, targetHostKey: `remote:${hostBId}` },
    )
    expect(standbyRenameOk).toBe(true)
    await expect(page.getByText('MAC_ALPHA_TRANSCRIPT_OK')).toBeVisible()

    // Warm up Mac Beta and Win Gamma as well.
    await page.getByRole('button', { name: 'Mac Session Beta', exact: true }).click()
    await expect(page.getByText('MAC_BETA_TRANSCRIPT_OK')).toBeVisible({ timeout: 15_000 })
    await page.getByRole('button', { name: 'Win Session Gamma', exact: true }).click()
    await expect(page.getByText('WIN_GAMMA_TRANSCRIPT_OK')).toBeVisible({ timeout: 15_000 })
    await page.getByRole('button', { name: 'Mac Session Alpha', exact: true }).click()
    await expect(page.getByText('MAC_ALPHA_TRANSCRIPT_OK')).toBeVisible({ timeout: 15_000 })
    // Wait briefly for background warm verification to finish before timed iterations.
    await page.waitForTimeout(150)

    // 4. Same-fixture click -> first paint latency benchmark: Same-Host Warm vs Cross-Host Warm!
    const sameHostLatencies: number[] = []
    for (let i = 0; i < 10; i += 1) {
      const toBeta = i % 2 === 0
      // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential user clicks for latency benchmark.
      const ms = await measureClickToPaintMs(
        page,
        toBeta ? 'Mac Session Beta' : 'Mac Session Alpha',
        toBeta ? 'MAC_BETA_TRANSCRIPT_OK' : 'MAC_ALPHA_TRANSCRIPT_OK',
      )
      sameHostLatencies.push(ms)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Let background revalidation settle so outgoing window re-stashes.
      await page.waitForTimeout(100)
    }

    const crossHostLatencies: number[] = []
    for (let i = 0; i < 10; i += 1) {
      const toWin = i % 2 === 0
      // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential cross-host clicks for latency benchmark.
      const ms = await measureClickToPaintMs(
        page,
        toWin ? 'Win Session Gamma' : 'Mac Session Alpha',
        toWin ? 'WIN_GAMMA_TRANSCRIPT_OK' : 'MAC_ALPHA_TRANSCRIPT_OK',
      )
      crossHostLatencies.push(ms)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Let background revalidation settle so outgoing window re-stashes.
      await page.waitForTimeout(100)
    }

    const sameHostP95 = percentile95(sameHostLatencies)
    const crossHostP95 = percentile95(crossHostLatencies)
    const deltaP95 = crossHostP95 - sameHostP95
    console.log(
      `[BENCH] sameHostWarmMs=${JSON.stringify(sameHostLatencies.map((v) => Number(v.toFixed(2))))} P95=${sameHostP95.toFixed(2)}ms | crossHostWarmMs=${JSON.stringify(crossHostLatencies.map((v) => Number(v.toFixed(2))))} P95=${crossHostP95.toFixed(2)}ms | deltaP95=${deltaP95.toFixed(2)}ms`,
    )
    expect(deltaP95).toBeLessThanOrEqual(16)

    // Rapid A -> B -> A switching settles cleanly on Host A with zero bleed.
    await page.getByRole('button', { name: 'Win Session Gamma', exact: true }).click()
    await page.getByRole('button', { name: 'Mac Session Alpha', exact: true }).click()
    await expect(page.getByText('MAC_ALPHA_TRANSCRIPT_OK')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByText('WIN_GAMMA_TRANSCRIPT_OK')).toHaveCount(0)

    // 5. Bilingual Desktop 1440x900 & Desktop Boundary 720x800 visual proof + assertions.
    await maybeCapture(page, 'desktop-1440-multihost-en.png')
    await setLocale(page, 'zh-Hans')
    await page.waitForTimeout(150)
    await maybeCapture(page, 'desktop-1440-multihost-zh.png')

    await page.setViewportSize({ width: 720, height: 800 })
    await expect(page.locator('[data-workspace-shell]')).toHaveAttribute(
      'data-workspace-viewport',
      'narrow',
    )
    await expect(page.locator('.workspace-nav-drawer')).toHaveCount(0)
    await maybeCapture(page, 'desktop-720-boundary-zh.png')
    await setLocale(page, 'en')
    await page.waitForTimeout(150)
    await maybeCapture(page, 'desktop-720-boundary-en.png')

    // 6. Mobile 390x844 (emulating coarse touch pointer) assertions & bilingual screenshots!
    const cdp = await desktopContext.newCDPSession(page)
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    })
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(page.locator('[data-workspace-shell]')).toHaveAttribute(
      'data-workspace-viewport',
      'mobile',
    )

    // Open mobile slide-over drawer -> both online hosts visible, zero horizontal overflow.
    const navToggle = page.getByRole('button', { name: /Show navigation|Hide navigation/iu })
    await navToggle.click()
    await expect(page.locator('.workspace-nav-drawer')).toHaveAttribute('data-open', 'true')
    await expect(page.getByRole('button', { name: 'Win Session Gamma', exact: true })).toBeVisible()
    await page.waitForTimeout(300)
    const drawerOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    )
    expect(drawerOverflow).toBe(true)
    await maybeCapture(page, 'mobile-390-drawer-en.png')

    // Tap Win Session Gamma inside mobile drawer -> drawer auto-closes & chat renders cleanly!
    await page.getByRole('button', { name: 'Win Session Gamma', exact: true }).click()
    await expect(page.locator('.workspace-nav-drawer')).toHaveAttribute('data-open', 'false')
    await expect(page.getByText('WIN_GAMMA_TRANSCRIPT_OK')).toBeVisible({ timeout: 15_000 })

    // Verify zero horizontal overflow + 16px header margins + composer editor >= 16px + single-row pill strip + no open dialog when drawer closed.
    const mobileChatMetrics = await page.evaluate(() => {
      const titlebar = document.querySelector<HTMLElement>(
        '.workspace-titlebar .pact-titlebar-content',
      )
      const editor = document.querySelector<HTMLElement>('.pact-composer-editor')
      const controls = document.querySelector<HTMLElement>('.pact-composer-controls')
      const agentControls = document.querySelector<HTMLElement>('.pact-agent-controls')
      const controlsRect = controls?.getBoundingClientRect()
      const titlebarStyle = titlebar ? window.getComputedStyle(titlebar) : undefined
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        headerPadLeft: titlebarStyle ? Number.parseFloat(titlebarStyle.paddingLeft) : 0,
        headerPadRight: titlebarStyle ? Number.parseFloat(titlebarStyle.paddingRight) : 0,
        editorFontSize: editor ? Number.parseFloat(window.getComputedStyle(editor).fontSize) : 0,
        controlsRight: controlsRect ? controlsRect.right : 0,
        controlsHeight: controlsRect ? controlsRect.height : 999,
        controlsDisplay: controls ? window.getComputedStyle(controls).display : '',
        agentDisplay: agentControls ? window.getComputedStyle(agentControls).display : '',
        openDialogCount: document.querySelectorAll('dialog[open]').length,
      }
    })
    expect(mobileChatMetrics.scrollWidth).toBeLessThanOrEqual(mobileChatMetrics.innerWidth)
    expect(mobileChatMetrics.headerPadLeft).toBeGreaterThanOrEqual(16)
    expect(mobileChatMetrics.headerPadRight).toBeGreaterThanOrEqual(16)
    expect(mobileChatMetrics.controlsRight).toBeLessThanOrEqual(mobileChatMetrics.innerWidth + 1)
    expect(mobileChatMetrics.controlsHeight).toBeLessThanOrEqual(36)
    expect(mobileChatMetrics.editorFontSize).toBeGreaterThanOrEqual(16)
    expect(mobileChatMetrics.controlsDisplay).toBe('flex')
    expect(mobileChatMetrics.agentDisplay).toBe('flex')
    expect(mobileChatMetrics.openDialogCount).toBe(0)
    // Verify bottom pill popovers stay strictly within 390px viewport bounds (R03).
    await page.locator('.pact-agent-controls button.pact-agent-trigger').nth(1).click()
    const speedPopoverBounds = await page.evaluate(() => {
      const openPopover = document.querySelector<HTMLElement>('.pact-agent-popover:popover-open')
      const rect = openPopover?.getBoundingClientRect()
      return rect ? { left: rect.left, right: rect.right, innerWidth: window.innerWidth } : null
    })
    expect(speedPopoverBounds).not.toBeNull()
    expect(speedPopoverBounds!.left).toBeGreaterThanOrEqual(15)
    expect(speedPopoverBounds!.right).toBeLessThanOrEqual(speedPopoverBounds!.innerWidth - 15)
    await page.keyboard.press('Escape')
    await page.waitForTimeout(250)
    await maybeCapture(page, 'mobile-390-chat-en.png')

    // Re-clicking the ALREADY-SELECTED session inside the mobile drawer MUST still auto-close it.
    await navToggle.click()
    await expect(page.locator('.workspace-nav-drawer')).toHaveAttribute('data-open', 'true')
    await page.getByRole('button', { name: 'Win Session Gamma', exact: true }).click()
    await expect(page.locator('.workspace-nav-drawer')).toHaveAttribute('data-open', 'false')

    // Verify 490px viewport keeps composer controls clean single-row flex with zero overflow.
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 490,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    })
    await page.setViewportSize({ width: 490, height: 844 })
    const midWidthMetrics = await page.evaluate(() => {
      const controls = document.querySelector<HTMLElement>('.pact-composer-controls')
      const controlsRect = controls?.getBoundingClientRect()
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        controlsDisplay: controls ? window.getComputedStyle(controls).display : '',
        controlsHeight: controlsRect ? controlsRect.height : 999,
      }
    })
    expect(midWidthMetrics.scrollWidth).toBeLessThanOrEqual(midWidthMetrics.innerWidth)
    expect(midWidthMetrics.controlsDisplay).toBe('flex')
    expect(midWidthMetrics.controlsHeight).toBeLessThanOrEqual(36)
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    })
    await page.setViewportSize({ width: 390, height: 844 })

    // Open Session Settings inspector overlay at 390x844 -> floating rounded sheet with real margins!
    await page.getByRole('button', { name: 'Session settings' }).click()
    await expect(page.locator('.workspace-context-dialog')).toHaveAttribute('data-open', 'true')
    await page.waitForTimeout(300)
    const inspectorMetrics = await page.evaluate(() => {
      const dialog = document.querySelector<HTMLElement>('.workspace-context-dialog')
      const rect = dialog?.getBoundingClientRect()
      return {
        left: rect ? rect.left : 0,
        rightGap: rect ? window.innerWidth - rect.right : 0,
        borderRadius: dialog ? window.getComputedStyle(dialog).borderRadius : '',
      }
    })
    expect(inspectorMetrics.left).toBeGreaterThanOrEqual(8)
    expect(inspectorMetrics.rightGap).toBeGreaterThanOrEqual(8)
    expect(inspectorMetrics.borderRadius).toBe('18px')
    await maybeCapture(page, 'mobile-390-inspector-en.png')
    await page.keyboard.press('Escape')

    // Open Settings -> inline mobile top bar with ← Back to app & section pills!
    await navToggle.click()
    await expect(page.locator('.workspace-nav-drawer')).toHaveAttribute('data-open', 'true')
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await expect(page.getByTestId('mobile-settings-header')).toBeVisible()
    await maybeCapture(page, 'mobile-390-settings-en.png')

    // Switch to zh-Hans on Mobile and capture full zh-Hans mobile set (Light + Dark mode)!
    await setLocale(page, 'zh-Hans')
    await page.waitForTimeout(150)
    await maybeCapture(page, 'mobile-390-settings-zh.png')
    await page
      .getByTestId('mobile-settings-header')
      .getByRole('button', { name: /返回应用/u })
      .click()
    await expect(page.getByText('WIN_GAMMA_TRANSCRIPT_OK')).toBeVisible()
    await maybeCapture(page, 'mobile-390-chat-zh.png')
    await page.getByRole('button', { name: /显示导航栏|隐藏导航栏/u }).click()
    await expect(page.locator('.workspace-nav-drawer')).toHaveAttribute('data-open', 'true')
    await page.waitForTimeout(300)
    await maybeCapture(page, 'mobile-390-drawer-zh.png')
    await page.keyboard.press('Escape')

    // Capture Dark-mode zh-Hans mobile screenshots (matching real user dark theme!).
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark'
    })
    await page.waitForTimeout(150)
    await maybeCapture(page, 'mobile-390-chat-dark-zh.png')
    await page.getByRole('button', { name: '会话设置' }).click()
    await expect(page.locator('.workspace-context-dialog')).toHaveAttribute('data-open', 'true')
    await page.waitForTimeout(300)
    await maybeCapture(page, 'mobile-390-inspector-dark-zh.png')
    await page.keyboard.press('Escape')
  } finally {
    await desktopContext.close()
    peerA.host.dispose()
    peerB.host.dispose()
    peerA.db.close()
    peerB.db.close()
    await relay.close()
    await webServer.close()
    await rm(peerA.dataDir, { recursive: true, force: true })
    await rm(peerB.dataDir, { recursive: true, force: true })
  }
})
