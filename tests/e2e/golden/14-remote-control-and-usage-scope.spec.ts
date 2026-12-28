import { expect, type ElectronApplication } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import type { SecretStorageAdapter } from '../../../apps/desktop/src/main/modules/remote-host/remote-control-store.js'
import type { UtilityProcessClient } from '../../../apps/desktop/src/main/utility-process/client.js'
import type {
  ConversationPatch,
  DesktopBridge,
  ProviderUsageSnapshot,
  RpcResult,
  RuntimePreparation,
} from '../../../packages/contracts/src/index.js'

import { RemoteHostService } from '../../../apps/desktop/src/main/modules/remote-host/remote-host-service.js'
import { defaultBuiltInAdvisorRole } from '../../../packages/contracts/src/index.js'
import { PactDatabase } from '../../../packages/persistence/src/index.js'
import { createRemoteRelayServer } from '../../../packages/remote-relay/src/relay-server.js'
import { quitPact } from '../native-quit.js'
import { createRuntimeFixture, test } from '../runtime-fixture.js'

const migrationsFolder = resolve(import.meta.dirname, '../../../packages/persistence/drizzle')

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

function makeUsageSnapshot(
  provider: 'codex' | 'claude' | 'agy',
  usedPercent: number,
  nowIso: string,
): ProviderUsageSnapshot {
  return {
    provider,
    revision: 1,
    status: 'ready',
    identityConfirmed: true,
    checkedAt: nowIso,
    fiveHour: {
      usedPercent,
      resetsAt: new Date(Date.now() + 90 * 60_000).toISOString(),
    },
    sevenDay: null,
    cooldownUntil: null,
  }
}

async function writeLocalUsageCodexCli(directory: string): Promise<string> {
  const codexPath = join(directory, 'codex-local-usage.mjs')
  await writeFile(
    codexPath,
    `#!${process.execPath}
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args[0] === '--version') { console.log('codex-cli 0.159.2'); process.exit(0) }
if (args[0] === 'login' && args[1] === 'status') process.exit(0)
if (args[0] === 'features' && args[1] === 'list') { console.log('shell_tool stable true'); process.exit(0) }
if (args[0] !== 'app-server') process.exit(2)
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n')
const rl = createInterface({ input: process.stdin })
for await (const line of rl) {
  const req = JSON.parse(line)
  if (req.method === 'initialize') send({ id: req.id, result: {} })
  else if (req.method === 'account/read') send({ id: req.id, result: { account: { type: 'chatgpt' }, userId: 'local-u', requiresOpenaiAuth: false } })
  else if (req.method === 'account/rateLimits/read') {
    const resetsAt = Math.floor(Date.now() / 1000) + 90 * 60
    send({ id: req.id, result: { rateLimitsByLimitId: { codex: { primary: { windowDurationMins: 300, usedPercent: 82, resetsAt } } } } })
  } else if (req.method === 'model/list') send({ id: req.id, result: { data: [] } })
}
`,
    { mode: 0o755 },
  )
  await chmod(codexPath, 0o755)
  return codexPath
}

test('Remote Control pairs over loopback E2EE relay, isolates Local vs Remote Usage host scope without cache bleed, retains warm standby transport, and reflects disconnect cleanly', async () => {
  test.skip(process.platform === 'win32', 'Uses POSIX executable node scripts')
  test.setTimeout(120_000)

  const relayToken = 'e2e-loopback-relay-token'
  const relay = await createRemoteRelayServer({
    host: '127.0.0.1',
    port: 0,
    relayToken,
  })
  const peerDataDir = await mkdtemp(join(tmpdir(), 'pact-remote-peer-e2e-'))
  const fixture = await createRuntimeFixture({ mode: 'deterministic' })

  const peerDbPath = join(peerDataDir, 'peer.sqlite')
  const peerRepoDir = join(peerDataDir, 'remote-web-portal')
  await mkdir(peerRepoDir, { recursive: true })
  const peerDb = await PactDatabase.open({ filePath: peerDbPath, migrationsFolder })
  const remoteProjectId = randomUUID()
  const remoteSessionId = randomUUID()
  const remoteNow = new Date().toISOString()

  peerDb.projectCatalogRepository.add({
    id: remoteProjectId,
    name: 'remote-web-portal',
    directoryPath: peerRepoDir,
    kind: 'git',
    createdAt: remoteNow,
  })
  peerDb.sessionRepository.create(
    {
      id: remoteSessionId,
      projectId: remoteProjectId,
      title: 'Remote Audit Session',
      createdAt: remoteNow,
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
  const peerRun = peerDb.conversationRepository.beginRun({
    sessionId: remoteSessionId,
    clientMessageId: randomUUID(),
    content: 'Audit remote workspace state.',
    expectedCommentsRevision: 0,
    commentIds: [],
    agentId: 'codex',
    settingsRevision: 1,
    model: null,
    effort: null,
  })
  peerDb.conversationRepository.applyEvent(remoteSessionId, peerRun.run.id, {
    type: 'turn.started',
    agentId: 'codex',
    turnId: 'remote-turn-1',
  })
  peerDb.conversationRepository.applyEvent(remoteSessionId, peerRun.run.id, {
    type: 'text.completed',
    agentId: 'codex',
    turnId: 'remote-turn-1',
    outputId: 'remote-out-1',
    text: 'Remote peer session message hydrated over E2EE.',
  })
  peerDb.conversationRepository.applyEvent(remoteSessionId, peerRun.run.id, {
    type: 'turn.completed',
    agentId: 'codex',
    turnId: 'remote-turn-1',
    outcome: 'completed',
  })
  peerDb.conversationRepository.recordNativeEffects(peerRun.run.id, 'settled')

  const remotePreparation: RuntimePreparation = {
    firstUse: false,
    agents: [
      {
        agentId: 'codex',
        enabled: true,
        state: 'ready',
        version: 'codex-cli 0.159.2',
        executablePath: '/usr/local/bin/codex',
        checkedAt: remoteNow,
      },
      {
        agentId: 'claude',
        enabled: true,
        state: 'ready',
        version: '2.1.272 (Claude Code)',
        executablePath: '/usr/local/bin/claude',
        checkedAt: remoteNow,
      },
      {
        agentId: 'agy',
        enabled: false,
        state: 'missing',
        checkedAt: remoteNow,
      },
    ],
  }

  const remoteTerminalId = randomUUID()
  let remoteTerminalController: string = 'local'
  let remoteTerminalSeq = 2
  let remoteTerminalOutput = 'REMOTE_TERMINAL_E2EE_OUTPUT_OK\r\n'
  let peerPatchListener: ((patch: ConversationPatch, progress: boolean) => void) | undefined
  const buildRemoteTerminalSummary = (ownerKey?: string) => ({
    id: remoteTerminalId,
    projectId: remoteProjectId,
    index: 1,
    title: 'vitest',
    shell: 'zsh',
    cwd: peerRepoDir,
    state: 'running' as const,
    hasActiveChild: false,
    childCount: 0,
    exitCode: null,
    cols: 100,
    rows: 24,
    seq: remoteTerminalSeq,
    inputEpoch: 1,
    inputModes: { bracketedPaste: false, applicationCursor: false },
    ...(ownerKey
      ? {
          controlRole:
            remoteTerminalController === ownerKey ? ('controller' as const) : ('observer' as const),
        }
      : {}),
  })

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Loopback peer host test double implements the UtilityProcessClient RPC surface backed by a real PactDatabase.
  const fakeRemoteUtility = new Proxy(
    {
      subscribeConversation: (listener: (patch: ConversationPatch, progress: boolean) => void) => {
        peerPatchListener = listener
        return () => {
          peerPatchListener = undefined
        }
      },
      subscribeSessionCatalogPush: () => () => undefined,
      setConversationInterests: async () => ({
        ok: true as const,
        value: { ready: true as const },
      }),
      setConversationInterest: async () => ({ ok: true as const, value: { ready: true as const } }),
      releaseConversationInputs: async (): Promise<RpcResult<{ ready: true }>> => ({
        ok: true,
        value: { ready: true },
      }),
      releaseProviderUsageOwner: async (): Promise<RpcResult<{ ready: true }>> => ({
        ok: true,
        value: { ready: true },
      }),
      getRuntimePreparation: async () => ({ ok: true as const, value: remotePreparation }),
      getProjectCatalog: async () => callPeer(() => peerDb.projectCatalogRepository.read()),
      getSessionCatalog: async (input: { projectId: string; cursor?: never }) =>
        callPeer(() => peerDb.sessionRepository.readPage(input.projectId, input.cursor)),
      getSessionPage: async (
        input: Parameters<typeof peerDb.sessionRepository.readSessionPage>[0],
      ) => callPeer(() => peerDb.sessionRepository.readSessionPage(input)),
      getSessionGroups: async (
        input: Parameters<typeof peerDb.sessionRepository.readSessionGroups>[0],
      ) => callPeer(() => peerDb.sessionRepository.readSessionGroups(input)),
      getConversation: async (
        input: Parameters<typeof peerDb.conversationRepository.readPage>[0],
      ) => callPeer(() => peerDb.conversationRepository.readPage(input)),
      listTerminals: async (input: { projectId: string }, ownerKey?: string) => ({
        ok: true as const,
        value: {
          projectId: input.projectId,
          terminals:
            input.projectId === remoteProjectId ? [buildRemoteTerminalSummary(ownerKey)] : [],
          activeTerminalId: input.projectId === remoteProjectId ? remoteTerminalId : null,
        },
      }),
      readRemoteTerminalView: async (_input: unknown, ownerKey?: string) => ({
        ok: true as const,
        value: {
          kind: 'snapshot' as const,
          terminal: buildRemoteTerminalSummary(ownerKey),
          snapshotVersion: remoteTerminalSeq,
          seq: remoteTerminalSeq,
          cols: 100,
          rows: 24,
          offset: 0,
          totalBytes: Buffer.byteLength(remoteTerminalOutput, 'utf8'),
          text: remoteTerminalOutput,
          nextOffset: null,
          inputModes: { bracketedPaste: false, applicationCursor: false },
        },
      }),
      claimTerminalControl: async (_input: unknown, ownerKey?: string) => {
        if (ownerKey) remoteTerminalController = ownerKey
        return {
          ok: true as const,
          value: { claimed: true, terminal: buildRemoteTerminalSummary(ownerKey) },
        }
      },
      writeTerminal: async (input: { data: string }, ownerKey?: string) => {
        if (ownerKey && remoteTerminalController !== ownerKey) {
          return {
            ok: false as const,
            error: { code: 'CONFLICT' as const, message: 'Another device controls this terminal.' },
          }
        }
        remoteTerminalSeq += 1
        remoteTerminalOutput += input.data
        return { ok: true as const, value: { written: true as const, acceptedSeq: 0 } }
      },
      resizeTerminal: async () => ({ ok: true as const, value: { resized: true } }),
      releaseRemoteTerminalControl: async () => {
        remoteTerminalController = 'local'
        return { ok: true as const, value: { released: 1 } }
      },
      readTerminalTail: async () => ({
        ok: true as const,
        value: {
          terminalId: remoteTerminalId,
          text: remoteTerminalOutput.trim(),
          truncated: false,
          exitCode: null,
        },
      }),
      getProviderUsage: async (input?: { provider?: 'codex' | 'claude' | 'agy' }) => {
        const provider = input?.provider ?? 'codex'
        const used = provider === 'codex' ? 28 : 40
        return {
          ok: true as const,
          value: makeUsageSnapshot(provider, used, new Date().toISOString()),
        }
      },
      refreshProviderUsage: async (input?: { provider?: 'codex' | 'claude' | 'agy' }) => {
        const provider = input?.provider ?? 'codex'
        const used = provider === 'codex' ? 28 : 40
        return {
          ok: true as const,
          value: makeUsageSnapshot(provider, used, new Date().toISOString()),
        }
      },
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
    encryptString: (t) => Buffer.from(t, 'utf8'),
    decryptString: (b) => b.toString('utf8'),
  }

  const peerHost = new RemoteHostService({
    userDataDir: peerDataDir,
    utilityClient: fakeRemoteUtility,
    secretStorage: memStorage,
    hostDeviceName: 'Workstation-Win',
  })

  let app: ElectronApplication | undefined
  try {
    // Seed a local project & session + custom local Codex usage CLI (18% left vs remote 72% left).
    const localCodexCli = await writeLocalUsageCodexCli(fixture.directory)
    const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
    const localProjectId = randomUUID()
    const localSessionId = randomUUID()
    try {
      db.runtimePreparationRepository.saveSelectedExecutablePath('codex', localCodexCli)
      db.projectCatalogRepository.add({
        id: localProjectId,
        name: 'Local Pact Repo',
        directoryPath: await fixture.createProjectDirectory('local-pact-repo'),
        kind: 'git',
        createdAt: remoteNow,
      })
      db.sessionRepository.create(
        {
          id: localSessionId,
          projectId: localProjectId,
          title: 'Local Work Session',
          createdAt: remoteNow,
        },
        {
          lead: { agentId: 'codex', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('claude')],
        },
      )
    } finally {
      db.close()
    }

    // Connect peer host Workstation-Win to loopback relay and start pairing.
    const peerRelaySaved = await peerHost.saveRelaySettings({
      relayUrl: relay.url,
      relayToken,
    })
    expect(peerRelaySaved.ok).toBe(true)
    peerHost.setHostEnabled(true)
    await expect.poll(() => peerHost.getStatus().relayConnected, { timeout: 15_000 }).toBe(true)

    const startedPairing = await peerHost.startPairing()
    expect(startedPairing.ok).toBe(true)
    const pairingCode = startedPairing.ok ? startedPairing.value.activePairing?.code : undefined
    expect(pairingCode).toBeTruthy()

    // Launch real Electron client and pair with Workstation-Win over the real E2EE handshake.
    app = await fixture.launch()
    const page = await app.firstWindow()
    await page.getByRole('button', { name: 'Local Work Session', exact: true }).click()

    const saveClientRelay = await page.evaluate(
      async ({ url, token }) => {
        const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
        return bridge.saveRemoteRelaySettings!({ relayUrl: url, relayToken: token })
      },
      { url: relay.url, token: relayToken },
    )
    expect(saveClientRelay.ok).toBe(true)

    // Initiate client pairing in the background, read the client-displayed SAS, and confirm SAS on peerHost.
    const pairPromise = page.evaluate(async (code) => {
      const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
      return bridge.pairWithRemoteHost!({ code })
    }, pairingCode!)

    let clientSas: string | undefined
    await expect
      .poll(
        async () => {
          const status = await page.evaluate(async () => {
            const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
            return bridge.getRemoteControlStatus!()
          })
          if (status.ok && status.value.clientPairing?.sasCode) {
            clientSas = status.value.clientPairing.sasCode
          }
          return peerHost.getStatus().activePairing?.phase === 'verify_sas' && Boolean(clientSas)
        },
        { timeout: 15_000 },
      )
      .toBe(true)
    expect(peerHost.confirmPairingSas(clientSas!).ok).toBe(true)

    const pairResult = await pairPromise
    expect(pairResult.ok).toBe(true)

    // 1. Expand newly paired peer Workstation-Win in the sidebar to connect over E2EE and hydrate its remote project & session.
    const peerToggle = page.getByRole('button', { name: /Remote control - Workstation-Win/u })
    await expect(peerToggle).toBeVisible({ timeout: 15_000 })
    await peerToggle.click()
    await expect(page.getByText('Remote Audit Session', { exact: true })).toBeVisible({
      timeout: 20_000,
    })

    // Verify simplified sidebar row icons and hover preview card across Local (empty) and Remote (prompted) rows.
    const nav = page.getByRole('navigation', { name: 'Projects and Sessions' })
    const localRowBtn = nav.getByRole('button', { name: 'Local Work Session', exact: true })
    const remoteRowBtn = nav.getByRole('button', { name: 'Remote Audit Session', exact: true })
    await expect(localRowBtn.locator('.lucide-message-square, .lucide-git-branch')).toHaveCount(0)
    await expect(remoteRowBtn.locator('.lucide-message-square, .lucide-git-branch')).toHaveCount(0)

    const hoverCard = page.locator('[data-pact-session-hover-card][data-open="true"]')
    await localRowBtn.hover()
    await expect(hoverCard).toBeVisible({ timeout: 5_000 })
    const navBox = await nav.boundingBox()
    const localCardBox = await hoverCard.boundingBox()
    expect(navBox).not.toBeNull()
    expect(localCardBox).not.toBeNull()
    expect(localCardBox!.x).toBeGreaterThanOrEqual(navBox!.x + navBox!.width + 6)
    await expect(hoverCard).toContainText('Local Work Session')
    await expect(hoverCard).toContainText('Local Pact Repo')
    await expect(hoverCard.locator('[data-pact-session-hover-prompt]')).toHaveCount(0)

    await remoteRowBtn.hover()
    await expect(hoverCard).toContainText('Remote Audit Session')
    await expect(hoverCard).toContainText('Workstation-Win / remote-web-portal')
    await expect(hoverCard.locator('[data-pact-session-hover-prompt]')).toContainText(
      'Audit remote workspace state.',
    )
    await page.keyboard.press('Escape')
    await expect(hoverCard).toHaveCount(0)

    // First inspect Usage on Local session -> shows "This computer" and local Codex 18% left.
    const usageTrigger = page.getByRole('button', { name: 'Usage', exact: true })
    await usageTrigger.click()
    const usagePopover = page.locator('[data-provider-usage-popover="detailed"]')
    await expect(usagePopover).toBeVisible()
    await expect(usagePopover.locator('[data-provider-usage-host="local"]')).toContainText('Local')
    await expect(usagePopover).toContainText('18% left', { timeout: 15_000 })
    await page.keyboard.press('Escape')

    // 2. Switch to Remote Audit Session -> ZERO 3-CLI onboarding screen, neutral host breadcrumb, and remote message visible.
    await page.getByRole('button', { name: 'Remote Audit Session', exact: true }).click()
    await expect(
      page.getByText('Remote peer session message hydrated over E2EE.', { exact: true }),
    ).toBeVisible({ timeout: 20_000 })
    await expect(page.getByRole('heading', { name: 'Connect your coding agents' })).toHaveCount(0)

    // 3. Open Usage while on remote session -> switches scope to Workstation-Win and shows remote Codex 72% left (zero local 18% bleed!).
    await usageTrigger.click()
    await expect(usagePopover).toBeVisible()
    await expect(usagePopover.locator('[data-provider-usage-host^="remote:"]')).toContainText(
      'Workstation-Win',
    )
    await expect(usagePopover).toContainText('72% left', { timeout: 15_000 })
    await expect(usagePopover).not.toContainText('18% left')
    await page.keyboard.press('Escape')

    // 3.5. Remote read-only Terminal panel opens over E2EE, renders sanitized remote output,
    //      shows Read-only badge with hidden write controls, and hides cleanly when Host sets Off.
    const remoteTerminalBtn = page.getByRole('button', { name: 'Terminal', exact: true })
    await expect(remoteTerminalBtn).toBeVisible({ timeout: 15_000 })
    await remoteTerminalBtn.click()
    await expect(page.locator('[data-terminal-readonly-badge]')).toContainText('Read-only')
    await expect
      .poll(
        async () =>
          page.evaluate(() =>
            [...document.querySelectorAll('.xterm-rows')]
              .map((el) => el.textContent ?? '')
              .join(''),
          ),
        { timeout: 15_000 },
      )
      .toContain('REMOTE_TERMINAL_E2EE_OUTPUT_OK')
    await expect(page.locator('.pact-terminal-tab-close')).toHaveCount(0)

    // Verify Host CWD was sanitized to '.' over E2EE (never leaks peerRepoDir).
    const listedRemote = await page.evaluate(async (pid) => {
      const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
      return bridge.listTerminals({ projectId: pid })
    }, remoteProjectId)
    expect(listedRemote.ok).toBe(true)
    if (listedRemote.ok) {
      expect(listedRemote.value.terminals).toHaveLength(1)
      expect(listedRemote.value.terminals[0]?.cwd).toBe('.')
      expect(JSON.stringify(listedRemote.value)).not.toContain(peerRepoDir)
    }

    // Host switches terminalAccess to 'interactive' -> Client drops Read-only badge, claims control, and sends input over E2EE.
    expect(peerHost.setTerminalAccess('interactive').ok).toBe(true)
    await expect(page.locator('[data-terminal-readonly-badge]')).toHaveCount(0, { timeout: 15_000 })
    const claimRes = await page.evaluate(async (tid) => {
      const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
      return bridge.claimTerminalControl!({ terminalId: tid })
    }, remoteTerminalId)
    expect(claimRes.ok).toBe(true)
    const writeRes = await page.evaluate(
      async ({ tid, streamId }) => {
        const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
        return bridge.writeTerminal({
          terminalId: tid,
          streamId,
          chunkSeq: 0,
          expectedEpoch: 1,
          data: 'INTERACTIVE_E2EE_OK\r\n',
        })
      },
      { tid: remoteTerminalId, streamId: randomUUID() },
    )
    expect(writeRes).toMatchObject({ ok: true, value: { written: true } })
    await expect
      .poll(
        async () =>
          page.evaluate(() =>
            [...document.querySelectorAll('.xterm-rows')]
              .map((el) => el.textContent ?? '')
              .join(''),
          ),
        { timeout: 15_000 },
      )
      .toContain('INTERACTIVE_E2EE_OK')

    // Host narrows interactive -> readonly -> Client restores Read-only badge cleanly.
    expect(peerHost.setTerminalAccess('readonly').ok).toBe(true)
    await expect(page.locator('[data-terminal-readonly-badge]')).toContainText('Read-only', {
      timeout: 15_000,
    })

    // Host switches terminalAccess to 'off' -> Client hides panel and toggle button cleanly.
    expect(peerHost.setTerminalAccess('off').ok).toBe(true)
    await expect(page.locator('[data-terminal-readonly-badge]')).toHaveCount(0, { timeout: 15_000 })
    await expect(remoteTerminalBtn).toHaveCount(0, { timeout: 15_000 })

    // 4. Switch back to Local Work Session while interactive terminal control is held:
    //    - Remote host stays Online in Warm Standby (ZERO disconnect churn)
    //    - Host terminal control lease is released immediately back to 'local' via workspace.deactivate.request
    //    - Usage immediately returns to "This computer" (18% left), zero remote 72% bleed.
    expect(peerHost.setTerminalAccess('interactive').ok).toBe(true)
    await expect(remoteTerminalBtn).toBeVisible({ timeout: 15_000 })
    const reclaimRes = await page.evaluate(async (tid) => {
      const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
      return bridge.claimTerminalControl!({ terminalId: tid })
    }, remoteTerminalId)
    expect(reclaimRes.ok).toBe(true)
    expect(remoteTerminalController).not.toBe('local')

    const remotePeerRow = page.locator('[data-remote-host-id]').first()
    await page.getByRole('button', { name: 'Local Work Session', exact: true }).click()
    await expect(
      page.getByRole('button', { name: 'Local Work Session', exact: true }),
    ).toHaveAttribute('aria-current', 'page')
    await expect(remotePeerRow).toHaveAttribute('data-remote-connection-state', 'connected')
    await expect.poll(() => remoteTerminalController, { timeout: 10_000 }).toBe('local')

    await usageTrigger.click()
    await expect(usagePopover.locator('[data-provider-usage-host="local"]')).toContainText('Local')
    await expect(usagePopover).toContainText('18% left', { timeout: 15_000 })
    await expect(usagePopover).not.toContainText('72% left')
    await page.keyboard.press('Escape')

    // 4.2. While active workspace stays on Local Work Session, live remote session transitions
    //      (idle -> agent_working -> waiting_for_user -> idle + hasUnread) update sidebar in real time.
    const remoteSessionBtn = page.getByRole('button', { name: 'Remote Audit Session', exact: true })
    const workingAt = new Date(Date.now() + 2_000).toISOString()
    peerPatchListener?.(
      {
        version: 'conversation-patch-v1',
        sessionId: remoteSessionId,
        observation: { incarnation: remoteProjectId, sequence: 10 },
        session: {
          id: remoteSessionId,
          title: 'Remote Audit Session',
          titleSource: 'user',
          status: 'discussing',
          activity: { state: 'agent_working', agentId: 'claude' },
          hasUnread: false,
          updatedAt: workingAt,
        },
        messages: [],
        runs: [],
        activities: [],
        activityStates: [],
      },
      false,
    )
    await expect(remoteSessionBtn.locator('output[aria-label*="working" i]')).toBeVisible({
      timeout: 10_000,
    })
    await page.screenshot({ path: test.info().outputPath('e2e-warm-en-local-remote-working.png') })

    const waitingAt = new Date(Date.now() + 4_000).toISOString()
    peerPatchListener?.(
      {
        version: 'conversation-patch-v1',
        sessionId: remoteSessionId,
        observation: { incarnation: remoteProjectId, sequence: 11 },
        session: {
          id: remoteSessionId,
          title: 'Remote Audit Session',
          titleSource: 'user',
          status: 'waiting_for_user',
          activity: { state: 'waiting_for_user', agentId: 'claude' },
          hasUnread: false,
          updatedAt: waitingAt,
        },
        messages: [],
        runs: [],
        activities: [],
        activityStates: [],
      },
      false,
    )
    await expect(remoteSessionBtn.locator('output[aria-label*="Waiting" i]')).toBeVisible({
      timeout: 10_000,
    })

    const unreadAt = new Date(Date.now() + 6_000).toISOString()
    peerPatchListener?.(
      {
        version: 'conversation-patch-v1',
        sessionId: remoteSessionId,
        observation: { incarnation: remoteProjectId, sequence: 12 },
        session: {
          id: remoteSessionId,
          title: 'Remote Audit Session',
          titleSource: 'user',
          status: 'idle',
          activity: { state: 'idle' },
          hasUnread: true,
          updatedAt: unreadAt,
        },
        messages: [],
        runs: [],
        activities: [],
        activityStates: [],
      },
      false,
    )
    await expect(remoteSessionBtn.locator('output[aria-label*="New reply" i]')).toBeVisible({
      timeout: 10_000,
    })
    await expect(
      page.getByRole('button', { name: 'Local Work Session', exact: true }),
    ).toHaveAttribute('aria-current', 'page')
    await expect(remotePeerRow).toHaveAttribute('data-remote-connection-state', 'connected')

    // 4.5. Warm 0ms AND explicit-disconnect cold-reconnect Local → Remote → Local switching in both
    //      en and zh-Hans MUST NEVER flash "Start with a project" / "从项目开始" AND MUST NEVER
    //      flicker <html> appearance attributes (data-material, data-theme, data-text-size,
    //      data-conversation-width, style).
    await page.evaluate(async () => {
      const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
      const current = await bridge.getAppearanceSettings()
      if (current.ok) {
        await bridge.updateAppearanceSettings({
          theme: 'dark',
          windowMaterial: 'translucent',
          textSize: 'large',
          conversationWidth: 'wide',
          expectedRevision: current.value.requested.revision,
        })
      }
    })
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    await expect(page.locator('html')).toHaveAttribute('data-text-size', 'large')
    await expect(page.locator('html')).toHaveAttribute('data-conversation-width', 'wide')

    await page.evaluate(() => {
      Reflect.set(globalThis, 'pactEmptyStateFlashes', 0)
      Reflect.set(globalThis, 'pactAppearanceMutations', [])
      const observer = new MutationObserver(() => {
        const text = document.body.textContent ?? ''
        if (text.includes('Start with a project') || text.includes('从项目开始')) {
          const prev = Number(Reflect.get(globalThis, 'pactEmptyStateFlashes') ?? 0)
          Reflect.set(globalThis, 'pactEmptyStateFlashes', prev + 1)
        }
      })
      observer.observe(document.body, { childList: true, subtree: true, characterData: true })
      Reflect.set(globalThis, 'pactEmptyObserver', observer)

      const rootObserver = new MutationObserver((records) => {
        const list = Reflect.get(globalThis, 'pactAppearanceMutations')
        if (!Array.isArray(list)) return
        for (const rec of records) {
          if (rec.attributeName) {
            list.push(
              `${rec.attributeName}=${document.documentElement.getAttribute(rec.attributeName) ?? ''}`,
            )
          }
        }
      })
      rootObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: [
          'data-material',
          'data-theme',
          'data-text-size',
          'data-conversation-width',
          'style',
        ],
      })
      Reflect.set(globalThis, 'pactRootAppearanceObserver', rootObserver)
    })

    // en: Warm 0ms Local -> Remote -> Local (Workstation-Win stays connected throughout)
    await remoteSessionBtn.click()
    await expect(
      page.getByText('Remote peer session message hydrated over E2EE.', { exact: true }),
    ).toBeVisible({ timeout: 20_000 })
    await expect(remoteSessionBtn).toHaveAttribute('aria-current', 'page')
    await expect(remotePeerRow).toHaveAttribute('data-remote-connection-state', 'connected')
    await page.screenshot({ path: test.info().outputPath('e2e-warm-en-remote.png') })

    await page.getByRole('button', { name: 'Local Work Session', exact: true }).click()
    await expect(
      page.getByRole('button', { name: 'Local Work Session', exact: true }),
    ).toHaveAttribute('aria-current', 'page')
    await expect(remotePeerRow).toHaveAttribute('data-remote-connection-state', 'connected')

    // zh-Hans: Explicit disconnect -> cold E2EE reconnect Local -> Remote -> Local (remains warm on return)
    const remoteHostId = peerHost.getStatus().hostDeviceId
    if (!remoteHostId) throw new Error('Expected remote peer hostDeviceId')
    await page.evaluate(async (hostId) => {
      const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
      await bridge.disconnectRemoteHost!({ deviceId: hostId })
      await bridge.updateLocaleSettings({ preference: 'zh-Hans' })
    }, remoteHostId)
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-Hans')
    await expect(remotePeerRow).toHaveAttribute('data-remote-connection-state', 'disconnected')

    await remoteSessionBtn.click()
    await expect(
      page.getByText('Remote peer session message hydrated over E2EE.', { exact: true }),
    ).toBeVisible({ timeout: 20_000 })
    await expect(remoteSessionBtn).toHaveAttribute('aria-current', 'page')
    await expect(remotePeerRow).toHaveAttribute('data-remote-connection-state', 'connected')
    await page.screenshot({ path: test.info().outputPath('e2e-warm-zh-remote.png') })

    await page.getByRole('button', { name: 'Local Work Session', exact: true }).click()
    await expect(
      page.getByRole('button', { name: 'Local Work Session', exact: true }),
    ).toHaveAttribute('aria-current', 'page')
    await expect(remotePeerRow).toHaveAttribute('data-remote-connection-state', 'connected')
    await page.screenshot({ path: test.info().outputPath('e2e-warm-zh-local.png') })

    const { emptyStateFlashes, appearanceMutations } = await page.evaluate(() => {
      const observer = Reflect.get(globalThis, 'pactEmptyObserver')
      if (observer instanceof MutationObserver) observer.disconnect()
      const rootObserver = Reflect.get(globalThis, 'pactRootAppearanceObserver')
      if (rootObserver instanceof MutationObserver) rootObserver.disconnect()
      const rawMutations = Reflect.get(globalThis, 'pactAppearanceMutations')
      return {
        emptyStateFlashes: Number(Reflect.get(globalThis, 'pactEmptyStateFlashes') ?? 0),
        appearanceMutations: Array.isArray(rawMutations) ? rawMutations.map(String) : [],
      }
    })
    expect(emptyStateFlashes).toBe(0)
    expect(appearanceMutations).toEqual([])

    // Verify localized zh-Hans hover card on connected Remote session before restoring en locale.
    await remoteSessionBtn.hover()
    await expect(hoverCard).toBeVisible({ timeout: 5_000 })
    await expect(hoverCard).toContainText('Codex · 默认模型')
    await expect(hoverCard.locator('[data-pact-session-hover-prompt]')).toContainText(
      'Audit remote workspace state.',
    )
    await page.keyboard.press('Escape')
    await expect(hoverCard).toHaveCount(0)

    // Restore en locale before step 5 assertions.
    await page.evaluate(async () => {
      const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
      await bridge.updateLocaleSettings({ preference: 'en' })
    })
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')

    // 5. Disconnecting remote peer updates status cleanly without crashing.
    peerHost.setHostEnabled(false)
    await expect(
      page.getByRole('button', { name: /Workstation-Win.*(?:Disconnected|Offline|Reconnecting)/u }),
    ).toBeVisible({
      timeout: 20_000,
    })
  } finally {
    peerHost.dispose()
    peerDb.close()
    await relay.close()
    await rm(peerDataDir, { recursive: true, force: true })
    if (app) await quitPact(app)
    await fixture.dispose()
  }
})
