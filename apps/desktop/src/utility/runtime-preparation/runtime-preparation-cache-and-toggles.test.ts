import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { defaultBuiltInAdvisorRole, type RuntimeAgentId } from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import {
  sanitizeModelCatalogsForRemote,
  sanitizeRuntimePreparationForRemote,
} from '../../main/modules/remote-host/remote-rpc-executor'
import { DefaultSessionSettings } from '../default-session-settings/default-session-settings'
import { BackgroundReadinessVerifier } from './readiness-cache-store'
import { RuntimePreparation } from './runtime-preparation'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const tempDirs: string[] = []
const databases: PactDatabase[] = []
const preparations: RuntimePreparation[] = []

afterEach(async () => {
  await Promise.all(preparations.splice(0).map((prep) => prep.dispose().catch(() => undefined)))
  for (const db of databases.splice(0)) db.close()
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function trackPrep(prep: RuntimePreparation): RuntimePreparation {
  preparations.push(prep)
  return prep
}

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function createCountingCli(
  dir: string,
  name: RuntimeAgentId,
  options: {
    readonly versionText: string
    readonly authExitCode?: number
    readonly delayMs?: number
    readonly counterFile: string
    readonly extraPadding?: string
  },
): Promise<string> {
  const isWindows = process.platform === 'win32'
  const filePath = join(dir, isWindows ? `${name}.cmd` : name)
  if (name === 'agy') {
    const script = [
      `#!${process.execPath}`,
      `const fs = require('node:fs');`,
      `fs.appendFileSync(${JSON.stringify(options.counterFile)}, '1\\n');`,
      `const args = process.argv.slice(2);`,
      `const finish = () => {`,
      `  if (args[0] === '--version') { console.log(${JSON.stringify(options.versionText)}); process.exit(0); }`,
      `  if (args[0] === 'acp') {`,
      `    const readline = require('node:readline');`,
      `    const rl = readline.createInterface({ input: process.stdin });`,
      `    rl.on('line', (line) => {`,
      `      const msg = JSON.parse(line);`,
      `      if (msg.method === 'initialize') {`,
      `        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.14' } } }) + '\\n');`,
      `      } else if (msg.method === 'session/new') {`,
      `        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: '550e8400-e29b-41d4-a716-446655440000' } }) + '\\n');`,
      `      }`,
      `    });`,
      `  }`,
      `};`,
      options.delayMs ? `setTimeout(finish, ${String(options.delayMs)});` : `finish();`,
      options.extraPadding ? `// ${options.extraPadding}` : '',
    ].join('\n')
    await writeFile(filePath, script, 'utf8')
    if (!isWindows) await chmod(filePath, 0o755)
    return filePath
  }
  const script = [
    `#!${process.execPath}`,
    `const fs = require('node:fs');`,
    `fs.appendFileSync(${JSON.stringify(options.counterFile)}, '1\\n');`,
    `const args = process.argv.slice(2);`,
    `const run = () => {`,
    `  if (args[0] === '--version') { console.log(${JSON.stringify(options.versionText)}); process.exit(0); }`,
    `  process.exit(${String(options.authExitCode ?? 0)});`,
    `};`,
    options.delayMs ? `setTimeout(run, ${String(options.delayMs)});` : `run();`,
    options.extraPadding ? `// ${options.extraPadding}` : '',
  ].join('\n')
  await writeFile(filePath, script, 'utf8')
  if (!isWindows) await chmod(filePath, 0o755)
  return filePath
}

async function readSpawnCount(counterFile: string): Promise<number> {
  try {
    const content = await readFile(counterFile, 'utf8')
    return content.split('\n').filter(Boolean).length
  } catch {
    return 0
  }
}

async function openCompletedDb(
  dir: string,
  lead: RuntimeAgentId = 'claude',
): Promise<PactDatabase> {
  const db = await PactDatabase.open({ filePath: join(dir, 'pact.sqlite'), migrationsFolder })
  databases.push(db)
  db.defaultSessionSettingsRepository.save({
    lead: { agentId: lead, model: null, effort: null, speed: 'native', capability: 'write' },
    roles: [defaultBuiltInAdvisorRole('codex')],
  })
  return db
}

const describeUnix = process.platform === 'win32' ? describe.skip : describe

describeUnix('RuntimePreparation cached cold-start, toggles, path reset & streaming', () => {
  it('hydrates 0ms cached snapshot on cold start with zero subprocesses, verifies via O(1) fs.stat, and re-probes only changed binaries', async () => {
    const dir = await createTempDir('pact-fast-coldstart-')
    const binDir = join(dir, 'bin')
    await mkdtemp(join(dir, 'seed-'))
    const { mkdir } = await import('node:fs/promises')
    await mkdir(binDir, { recursive: true })

    const claudeCounter = join(dir, 'claude.count')
    const codexCounter = join(dir, 'codex.count')
    const agyCounter = join(dir, 'agy.count')

    await createCountingCli(binDir, 'claude', {
      versionText: '2.1.272 (Claude Code)',
      counterFile: claudeCounter,
    })
    await createCountingCli(binDir, 'codex', {
      versionText: 'codex-cli 0.159.2',
      counterFile: codexCounter,
    })
    await createCountingCli(binDir, 'agy', {
      versionText: '1.5.14',
      counterFile: agyCounter,
    })

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ANTIGRAVITY_GEMINI_DIR: join(dir, '.gemini'),
      PATH: `${binDir}${delimiter}/usr/bin${delimiter}/bin`,
    }
    const db = await openCompletedDb(dir, 'claude')

    // Warm run populates SQLite readiness cache with executable fingerprints.
    const warmPrep = trackPrep(new RuntimePreparation(db.runtimePreparationRepository, { env }))
    const warmRes = await warmPrep.inspectReadiness()
    expect(warmRes.ok).toBe(true)
    if (!warmRes.ok) throw new Error(warmRes.error.message)
    expect(warmRes.value.agents.map((a) => [a.agentId, a.state, a.enabled, a.pathSource])).toEqual([
      ['claude', 'ready', true, 'auto'],
      ['codex', 'ready', true, 'auto'],
      ['agy', 'ready', true, 'auto'],
    ])
    await warmPrep.dispose()

    // Reset spawn counters to simulate cold app restart with unchanged binaries.
    await Promise.all([
      rm(claudeCounter, { force: true }),
      rm(codexCounter, { force: true }),
      rm(agyCounter, { force: true }),
    ])

    const coldPrep = trackPrep(new RuntimePreparation(db.runtimePreparationRepository, { env }))
    const invalidations: Array<RuntimeAgentId | undefined> = []
    coldPrep.subscribeInvalidated((event) => invalidations.push(event.agentId))

    const cachedStart = Date.now()
    const cachedRes = await coldPrep.inspectReadiness(undefined, undefined, undefined, {
      cachedOnly: true,
    })
    expect(Date.now() - cachedStart).toBeLessThan(1_000)
    expect(cachedRes.ok).toBe(true)
    if (!cachedRes.ok) throw new Error(cachedRes.error.message)
    expect(cachedRes.value.firstUse).toBe(false)
    expect(cachedRes.value.agents.map((a) => [a.agentId, a.state, a.stale])).toEqual([
      ['claude', 'ready', true],
      ['codex', 'ready', true],
      ['agy', 'ready', true],
    ])

    // Subsequent live inspectReadiness also hits persisted fingerprint with ZERO subprocesses.
    const verifiedRes = await coldPrep.inspectReadiness()
    expect(verifiedRes.ok).toBe(true)
    expect(await readSpawnCount(claudeCounter)).toBe(0)
    expect(await readSpawnCount(codexCounter)).toBe(0)
    expect(await readSpawnCount(agyCounter)).toBe(0)
    await coldPrep.dispose()
    expect(invalidations).toEqual([])

    // Now modify claude binary on disk (changing size & version) and restart again!
    await createCountingCli(binDir, 'claude', {
      versionText: '2.1.300 (Claude Code)',
      counterFile: claudeCounter,
      extraPadding: 'binary-upgraded-padding',
    })

    const upgradedPrep = trackPrep(new RuntimePreparation(db.runtimePreparationRepository, { env }))
    const upgradeNotified = new Promise<RuntimeAgentId | undefined>((resolveNotify) => {
      const unsub = upgradedPrep.subscribeInvalidated((event) => {
        if (event.agentId === 'claude') {
          unsub()
          resolveNotify(event.agentId)
        }
      })
    })
    const fastSnap = await upgradedPrep.inspectReadiness(undefined, undefined, undefined, {
      cachedOnly: true,
    })
    expect(fastSnap.ok).toBe(true)
    expect(await upgradeNotified).toBe('claude')

    const afterUpgrade = await upgradedPrep.inspectReadiness(undefined, undefined, undefined, {
      cachedOnly: true,
    })
    expect(afterUpgrade.ok).toBe(true)
    if (!afterUpgrade.ok) throw new Error(afterUpgrade.error.message)
    expect(afterUpgrade.value.agents.find((a) => a.agentId === 'claude')?.version).toBe(
      '2.1.300 (Claude Code)',
    )
    expect(await readSpawnCount(claudeCounter)).toBeGreaterThan(0)
    expect(await readSpawnCount(codexCounter)).toBe(0)
    expect(await readSpawnCount(agyCounter)).toBe(0)
  }, 20_000)

  it('skips disabled CLIs with zero subprocesses, enforces guardrails, and resets custom paths back to auto-discovery', async () => {
    const dir = await createTempDir('pact-toggles-reset-')
    const { mkdir } = await import('node:fs/promises')
    const binDir = join(dir, 'bin')
    const customDir = join(dir, 'custom')
    await mkdir(binDir, { recursive: true })
    await mkdir(customDir, { recursive: true })

    const claudeCounter = join(dir, 'claude.count')
    const codexCounter = join(dir, 'codex.count')
    const agyCounter = join(dir, 'agy.count')

    await createCountingCli(binDir, 'claude', {
      versionText: '2.1.272 (Claude Code)',
      counterFile: claudeCounter,
    })
    const autoCodex = await createCountingCli(binDir, 'codex', {
      versionText: 'codex-cli 0.159.2',
      counterFile: codexCounter,
    })
    const customCodex = await createCountingCli(customDir, 'codex', {
      versionText: 'codex-cli 0.160.0',
      counterFile: codexCounter,
    })
    await createCountingCli(binDir, 'agy', {
      versionText: '1.5.14',
      counterFile: agyCounter,
    })

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ANTIGRAVITY_GEMINI_DIR: join(dir, '.gemini'),
      PATH: `${binDir}${delimiter}/usr/bin${delimiter}/bin`,
    }
    const db = await openCompletedDb(dir, 'claude')
    const prep = trackPrep(new RuntimePreparation(db.runtimePreparationRepository, { env }))

    // Guardrail 1: cannot disable current Default Session Lead CLI.
    const blockLead = await prep.setAgentEnabled({ agentId: 'claude', enabled: false })
    expect(blockLead).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION', messageKey: 'runtime.cli.error.cannot_disable_default_lead' },
    })

    // Disabling codex succeeds with zero spawns.
    const disableCodex = await prep.setAgentEnabled({ agentId: 'codex', enabled: false })
    expect(disableCodex.ok).toBe(true)
    if (!disableCodex.ok) throw new Error(disableCodex.error.message)
    expect(disableCodex.value.agents.find((a) => a.agentId === 'codex')).toMatchObject({
      agentId: 'codex',
      enabled: false,
      state: 'cannot_verify',
      detailCode: 'runtime.cli.detail.disabled',
    })
    expect(await readSpawnCount(codexCounter)).toBe(0)

    // Forced full refresh and single-provider readiness both skip disabled codex with 0 spawns!
    const fullForce = await prep.inspectReadiness(undefined, undefined, undefined, {
      forceRefresh: true,
    })
    expect(fullForce.ok).toBe(true)
    expect(await readSpawnCount(codexCounter)).toBe(0)
    const providerCheck = await prep.inspectProviderReadiness('codex', undefined, {
      forceRefresh: true,
    })
    expect(providerCheck).toMatchObject({
      ok: true,
      value: { agentId: 'codex', enabled: false, detailCode: 'runtime.cli.detail.disabled' },
    })
    expect(await readSpawnCount(codexCounter)).toBe(0)

    // Re-enable codex, select a custom path, then reset back to auto-detected PATH binary.
    const reEnable = await prep.setAgentEnabled({ agentId: 'codex', enabled: true })
    expect(reEnable.ok).toBe(true)
    const selected = await prep.selectExecutable({ agentId: 'codex', executablePath: customCodex })
    expect(selected.ok).toBe(true)
    if (!selected.ok) throw new Error(selected.error.message)
    expect(selected.value.agents.find((a) => a.agentId === 'codex')).toMatchObject({
      state: 'ready',
      pathSource: 'custom',
      executablePath: customCodex,
      version: 'codex-cli 0.160.0',
    })

    // Single-CLI recheck (`agentIds: ['codex']` + `returnAllAgents: true`) only spawns codex.
    await Promise.all([
      rm(claudeCounter, { force: true }),
      rm(codexCounter, { force: true }),
      rm(agyCounter, { force: true }),
    ])
    const singleRecheck = await prep.inspectReadiness(undefined, ['codex'], undefined, {
      forceRefresh: true,
      returnAllAgents: true,
    })
    expect(singleRecheck.ok).toBe(true)
    if (!singleRecheck.ok) throw new Error(singleRecheck.error.message)
    expect(singleRecheck.value.agents).toHaveLength(3)
    expect(await readSpawnCount(codexCounter)).toBeGreaterThan(0)
    expect(await readSpawnCount(claudeCounter)).toBe(0)
    expect(await readSpawnCount(agyCounter)).toBe(0)

    const reset = await prep.resetExecutablePath({ agentId: 'codex' })
    expect(reset.ok).toBe(true)
    if (!reset.ok) throw new Error(reset.error.message)
    expect(db.runtimePreparationRepository.readSelectedExecutablePath('codex')).toBeUndefined()
    expect(reset.value.agents.find((a) => a.agentId === 'codex')).toMatchObject({
      state: 'ready',
      pathSource: 'auto',
      executablePath: autoCodex,
      version: 'codex-cli 0.159.2',
    })

    // Guardrail 2: cannot disable the last enabled CLI (fresh DB without default lead saved yet).
    const freshDir = await createTempDir('pact-last-enabled-')
    const freshDb = await PactDatabase.open({
      filePath: join(freshDir, 'fresh.sqlite'),
      migrationsFolder,
    })
    databases.push(freshDb)
    const freshPrep = trackPrep(
      new RuntimePreparation(freshDb.runtimePreparationRepository, { env }),
    )
    expect((await freshPrep.setAgentEnabled({ agentId: 'codex', enabled: false })).ok).toBe(true)
    expect((await freshPrep.setAgentEnabled({ agentId: 'agy', enabled: false })).ok).toBe(true)
    expect(await freshPrep.setAgentEnabled({ agentId: 'claude', enabled: false })).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION', messageKey: 'runtime.cli.error.cannot_disable_last' },
    })
  }, 20_000)

  it('streams per-CLI first-use readiness before slow agy completes and preserves new fields in remote sanitization', async () => {
    const dir = await createTempDir('pact-first-use-stream-')
    const { mkdir } = await import('node:fs/promises')
    const binDir = join(dir, 'bin')
    await mkdir(binDir, { recursive: true })

    await createCountingCli(binDir, 'claude', {
      versionText: '2.1.272 (Claude Code)',
      delayMs: 10,
      counterFile: join(dir, 'claude.count'),
    })
    await createCountingCli(binDir, 'codex', {
      versionText: 'codex-cli 0.159.2',
      delayMs: 20,
      counterFile: join(dir, 'codex.count'),
    })
    await createCountingCli(binDir, 'agy', {
      versionText: '1.5.14',
      delayMs: 900,
      counterFile: join(dir, 'agy.count'),
    })

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ANTIGRAVITY_GEMINI_DIR: join(dir, '.gemini'),
      PATH: `${binDir}${delimiter}/usr/bin${delimiter}/bin`,
    }
    const db = await PactDatabase.open({
      filePath: join(dir, 'first-use.sqlite'),
      migrationsFolder,
    })
    databases.push(db)
    const prep = trackPrep(new RuntimePreparation(db.runtimePreparationRepository, { env }))

    let agyFinished = false
    let agyFinishedAtClaudeNotify = true
    const claudeStreamingCheck = new Promise<void>((resolveReady) => {
      const unsub = prep.subscribeInvalidated((event) => {
        if (event.agentId === 'claude') {
          unsub()
          agyFinishedAtClaudeNotify = agyFinished
          resolveReady()
        }
      })
    })

    const fullProbePromise = prep.inspectReadiness().then((res) => {
      agyFinished = true
      return res
    })

    await claudeStreamingCheck
    expect(agyFinishedAtClaudeNotify).toBe(false)
    // While agy is still running, cachedOnly immediately exposes claude=ready and agy=checking!
    const partial = await prep.inspectReadiness(undefined, undefined, undefined, {
      cachedOnly: true,
    })
    expect(partial.ok).toBe(true)
    if (!partial.ok) throw new Error(partial.error.message)
    expect(partial.value.firstUse).toBe(true)
    expect(RuntimePreparation.canCompleteOnboarding(partial.value)).toBe(true)
    expect(partial.value.agents.find((a) => a.agentId === 'claude')).toMatchObject({
      state: 'ready',
      enabled: true,
    })
    expect(partial.value.agents.find((a) => a.agentId === 'agy')).toMatchObject({
      checking: true,
    })

    const finalRes = await fullProbePromise
    expect(finalRes.ok).toBe(true)
    if (!finalRes.ok) throw new Error(finalRes.error.message)
    expect(finalRes.value.agents.every((a) => a.state === 'ready')).toBe(true)

    // Verify remote sanitization preserves enabled/pathSource/stale/checking/detailCode while stripping executablePath.
    const sanitized = sanitizeRuntimePreparationForRemote({
      firstUse: false,
      agents: [
        {
          agentId: 'claude',
          state: 'ready',
          enabled: true,
          pathSource: 'custom',
          stale: false,
          checking: false,
          executablePath: '/Users/alice/secret/bin/claude',
          version: '2.1.272 (Claude Code)',
          checkedAt: '2026-12-13T05:00:00.000Z',
        },
        {
          agentId: 'codex',
          state: 'cannot_verify',
          enabled: false,
          pathSource: 'auto',
          detailCode: 'runtime.cli.detail.disabled',
          checkedAt: '2026-12-13T05:00:00.000Z',
        },
      ],
    })
    expect(sanitized.agents[0]).toMatchObject({
      agentId: 'claude',
      state: 'ready',
      enabled: true,
      pathSource: 'custom',
      stale: false,
      checking: false,
      version: '2.1.272',
    })
    expect(sanitized.agents[0]?.executablePath).toBeUndefined()
    expect(sanitized.agents[1]).toMatchObject({
      agentId: 'codex',
      enabled: false,
      pathSource: 'auto',
      detailCode: 'runtime.cli.detail.disabled',
    })
  }, 20_000)

  it('F1/F3/F4 regressions: blocks disabled recovery/usage, aborts in-flight probe cleanly, clears checking state on same-verdict re-enable, and prevents evicted ready resurrection', async () => {
    const dir = await createTempDir('pact-m1-regressions-')
    const { mkdir } = await import('node:fs/promises')
    const binDir = join(dir, 'bin')
    await mkdir(binDir, { recursive: true })

    const claudeCounter = join(dir, 'claude.count')
    const codexCounter = join(dir, 'codex.count')
    const agyCounter = join(dir, 'agy.count')

    await createCountingCli(binDir, 'claude', {
      versionText: '2.1.272 (Claude Code)',
      counterFile: claudeCounter,
    })
    await createCountingCli(binDir, 'codex', {
      versionText: 'codex-cli 0.159.2',
      authExitCode: 1,
      delayMs: 380,
      counterFile: codexCounter,
    })
    await createCountingCli(binDir, 'agy', {
      versionText: '1.5.14',
      counterFile: agyCounter,
    })

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ANTIGRAVITY_GEMINI_DIR: join(dir, '.gemini'),
      PATH: `${binDir}${delimiter}/usr/bin${delimiter}/bin`,
    }
    const db = await openCompletedDb(dir, 'claude')
    const prep = trackPrep(new RuntimePreparation(db.runtimePreparationRepository, { env }))

    // Initial warm pass caches claude=ready, codex=authentication_required, agy=ready.
    const initRes = await prep.inspectReadiness()
    expect(initRes.ok).toBe(true)

    // F1a: disabling codex blocks findRecoveryExecutable and resolveExecutableForUsage with 0 spawns.
    await rm(codexCounter, { force: true })
    expect((await prep.setAgentEnabled({ agentId: 'codex', enabled: false })).ok).toBe(true)
    const ac = new AbortController()
    expect(await prep.findRecoveryExecutable('codex', ac.signal)).toBeUndefined()
    const usageRes = await prep.resolveExecutableForUsage('codex', ac.signal)
    expect(usageRes).toMatchObject({ ok: true })
    expect(usageRes.ok ? usageRes.executablePath : 'unexpected').toBeUndefined()
    expect(await readSpawnCount(codexCounter)).toBe(0)

    // F3: re-enabling codex (cached auth_required, probe > 350ms, same final verdict) MUST still emit
    // invalidated once settled and clear `checking: true` / `stale: true`!
    const reEnableRes = await prep.setAgentEnabled({ agentId: 'codex', enabled: true })
    expect(reEnableRes.ok).toBe(true)
    if (!reEnableRes.ok) throw new Error(reEnableRes.error.message)
    expect(reEnableRes.value.agents.find((a) => a.agentId === 'codex')?.checking).toBe(true)

    const settledInvalidation = new Promise<void>((resolveDone) => {
      const unsub = prep.subscribeInvalidated((event) => {
        if (event.agentId !== 'codex') return
        void (async () => {
          const snap = await prep.inspectReadiness(undefined, undefined, undefined, {
            cachedOnly: true,
          })
          if (!snap.ok) return
          const codexEntry = snap.value.agents.find((a) => a.agentId === 'codex')
          if (codexEntry && !codexEntry.checking && codexEntry.stale === false) {
            unsub()
            resolveDone()
          }
        })()
      })
    })
    await settledInvalidation

    // F1b: disabling codex while a live inspectReadiness subscriber is actively probing it aborts
    // the in-flight probe cleanly with zero secondary retries and returns ok: true + enabled: false!
    await rm(codexCounter, { force: true })
    const inFlightRead = prep.inspectReadiness(undefined, ['codex'], undefined, {
      forceRefresh: true,
    })
    await new Promise((r) => setTimeout(r, 80))
    const midDisable = await prep.setAgentEnabled({ agentId: 'codex', enabled: false })
    expect(midDisable.ok).toBe(true)
    const concurrentResult = await inFlightRead
    expect(concurrentResult.ok).toBe(true)
    if (!concurrentResult.ok) throw new Error(concurrentResult.error.message)
    expect(concurrentResult.value.agents[0]).toMatchObject({
      agentId: 'codex',
      enabled: false,
      state: 'cannot_verify',
      detailCode: 'runtime.cli.detail.disabled',
    })
    // Wait briefly to confirm no secondary retry probe spawned after disable.
    await new Promise((r) => setTimeout(r, 120))
    const spawnsAfterAbort = await readSpawnCount(codexCounter)
    expect(spawnsAfterAbort).toBeLessThanOrEqual(2)

    // F4: when a persisted `ready` CLI is evicted to `cannot_verify` (e.g. non-ready unrecognized auth),
    // SQLite ready cache is cleared and next non-forced inspectReadiness MUST NOT resurrect `ready`.
    await createCountingCli(binDir, 'claude', {
      versionText: '2.1.272 (Claude Code)',
      authExitCode: 2, // unrecognized auth -> cannot_verify
      counterFile: claudeCounter,
    })
    const evictedRes = await prep.inspectProviderReadiness('claude', undefined, {
      forceRefresh: true,
    })
    expect(evictedRes).toMatchObject({ ok: true, value: { state: 'cannot_verify' } })
    expect(db.runtimePreparationRepository.readCachedReadiness?.()?.claude).toBeUndefined()
    await rm(claudeCounter, { force: true })
    const followUp = await prep.inspectProviderReadiness('claude')
    expect(followUp).toMatchObject({ ok: true, value: { state: 'cannot_verify' } })
    expect(await readSpawnCount(claudeCounter)).toBeGreaterThan(0)
  }, 15_000)

  it('F2 regression: concurrent refreshShellPath calls serialize cleanly without leaking OwnedProcessGroup', async () => {
    const dir = await createTempDir('pact-shell-refresh-')
    const db = await openCompletedDb(dir, 'claude')
    const prep = trackPrep(
      new RuntimePreparation(db.runtimePreparationRepository, {
        discoverShellPath: process.platform === 'darwin',
        env: { ...process.env, PATH: join(dir, 'empty-bin') },
      }),
    )
    const [r1, r2] = await Promise.all([
      prep.prepareEnvironment(undefined, Date.now() + 8_000, { refreshShellPath: true }),
      prep.prepareEnvironment(undefined, Date.now() + 8_000, { refreshShellPath: true }),
    ])
    expect(r1).toBeUndefined()
    expect(r2).toBeUndefined()
    await expect(prep.dispose()).resolves.toBeUndefined()
  }, 12_000)

  it('Astra regressions: blocks disabled non-Lead defaults, syncs SQLite cache revocation, sanitizes remote catalog versions, and collects active background tasks on dispose', async () => {
    const dir = await createTempDir('pact-astra-regressions-')
    const { mkdir } = await import('node:fs/promises')
    const binDir = join(dir, 'bin')
    await mkdir(binDir, { recursive: true })

    const claudeCounter = join(dir, 'claude.count')
    const codexCounter = join(dir, 'codex.count')
    const agyCounter = join(dir, 'agy.count')

    await createCountingCli(binDir, 'claude', {
      versionText: '2.1.272 (Claude Code)',
      counterFile: claudeCounter,
    })
    await createCountingCli(binDir, 'codex', {
      versionText: 'codex-cli 0.159.2',
      counterFile: codexCounter,
    })
    await createCountingCli(binDir, 'agy', {
      versionText: '1.5.14',
      counterFile: agyCounter,
    })

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ANTIGRAVITY_GEMINI_DIR: join(dir, '.gemini'),
      PATH: `${binDir}${delimiter}/usr/bin${delimiter}/bin`,
    }
    const db = await openCompletedDb(dir, 'claude')
    const prep = trackPrep(new RuntimePreparation(db.runtimePreparationRepository, { env }))
    const defaultSettings = new DefaultSessionSettings(prep, db.defaultSessionSettingsRepository)

    // 1. Disable codex, then verify saveDefaults & validateSettings reject disabled @advisor role,
    //    while preserving an existing historical disabled role on session edit.
    expect((await prep.inspectReadiness()).ok).toBe(true)
    expect((await prep.setAgentEnabled({ agentId: 'codex', enabled: false })).ok).toBe(true)
    const disabledAdvisor = defaultBuiltInAdvisorRole('codex')
    const saveRes = await defaultSettings.saveDefaults({
      settings: {
        lead: {
          agentId: 'claude',
          model: null,
          effort: null,
          speed: 'native',
          capability: 'write',
        },
        roles: [disabledAdvisor],
      },
    })
    expect(saveRes).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION', messageKey: 'runtime.cli.error.agent_disabled' },
    })
    const createValidation = await defaultSettings.validateSettings(
      {
        lead: {
          agentId: 'claude',
          model: null,
          effort: null,
          speed: 'native',
          capability: 'write',
        },
        roles: [disabledAdvisor],
      },
      dir,
    )
    expect(createValidation).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION', messageKey: 'runtime.cli.error.agent_disabled' },
    })
    const historicalEditValidation = await defaultSettings.validateSettings(
      {
        lead: {
          agentId: 'claude',
          model: null,
          effort: null,
          speed: 'native',
          capability: 'write',
        },
        roles: [disabledAdvisor],
      },
      dir,
      { existingRoles: [{ id: disabledAdvisor.id, agentId: 'codex' }] },
    )
    expect(historicalEditValidation.ok).toBe(true)
    await defaultSettings.dispose()

    // 2. Revoking an in-memory Ready entry (e.g. executable deleted) also clears SQLite so
    //    an immediate cachedOnly read does NOT resurrect Ready.
    await rm(join(binDir, 'claude'), { force: true })
    const usageAfterDelete = await prep.resolveExecutableForUsage('claude', undefined)
    expect(usageAfterDelete).toMatchObject({ ok: true })
    expect(usageAfterDelete.ok ? usageAfterDelete.executablePath : 'unexpected').toBeUndefined()
    expect(db.runtimePreparationRepository.readCachedReadiness?.()?.claude).toBeUndefined()
    const cachedAfterDelete = await prep.inspectReadiness(undefined, undefined, undefined, {
      cachedOnly: true,
    })
    expect(cachedAfterDelete.ok).toBe(true)
    if (!cachedAfterDelete.ok) throw new Error(cachedAfterDelete.error.message)
    expect(cachedAfterDelete.value.agents.find((a) => a.agentId === 'claude')?.state).not.toBe(
      'ready',
    )

    // 3. Remote modelCatalogs sanitization strips local executable paths from cliVersion & detail.
    const sanitizedCatalogs = sanitizeModelCatalogsForRemote({
      modelCatalogs: {
        codex: {
          agentId: 'codex',
          status: 'unavailable',
          cliVersion: '/Users/secret/bin/codex codex-cli 0.159.2',
          models: [],
          detail: 'Failed to launch /Users/secret/bin/codex',
          checkedAt: '2026-12-13T08:00:00.000Z',
        },
        claude: {
          agentId: 'claude',
          status: 'unavailable',
          cliVersion: '/Users/secret/bin/custom-without-semver',
          models: [],
          detail: 'Disabled in Agent CLIs settings.',
          checkedAt: '2026-12-13T08:00:00.000Z',
        },
      },
    })
    expect(sanitizedCatalogs.modelCatalogs.codex?.cliVersion).toBe('0.159.2')
    expect(sanitizedCatalogs.modelCatalogs.codex?.detail).not.toContain('/Users/secret')
    expect(sanitizedCatalogs.modelCatalogs.claude?.cliVersion).toBeUndefined()
    expect(sanitizedCatalogs.modelCatalogs.claude?.detail).toBe('Disabled in Agent CLIs settings.')

    // 4. BackgroundReadinessVerifier.abortAllAndCollectTasks collects active promises before clear.
    let releaseLookup!: () => void
    const verifier = new BackgroundReadinessVerifier({
      isDisposed: () => false,
      isEnabled: () => true,
      readSelectedPath: () => undefined,
      readLiveObserved: () => undefined,
      generationKey: (id) => `1:${id}@1`,
      lookupReadyCache: () =>
        new Promise<undefined>((resolveLookup) => {
          releaseLookup = () => resolveLookup(undefined)
        }),
      prepareEnvironment: async () => undefined,
      probeAgent: async () => undefined,
      emitInvalidated: () => undefined,
      budgetMs: 5_000,
    })
    verifier.schedule(['claude'])
    const tasks = verifier.abortAllAndCollectTasks()
    expect(tasks).toHaveLength(1)
    releaseLookup()
    await Promise.all(tasks)
  }, 20_000)
})

describe('MacOsShellPathGate recovery', () => {
  it('self-heals after an unconfirmed close timeout once the retained owner releases', async () => {
    const { MacOsShellPathGate } = await import('./cli-probe-engine.js')
    const { OwnedProcessGroup } = await import('../owned-process-group.js')

    let released = false
    const releaseGate = Promise.withResolvers<void>()
    let closeCalls = 0
    const spawnSpy = vi.spyOn(OwnedProcessGroup.prototype, 'spawn').mockImplementation(() => {
      throw new Error('stubbed shell spawn')
    })
    const closeSpy = vi.spyOn(OwnedProcessGroup.prototype, 'close').mockImplementation(async () => {
      closeCalls += 1
      if (closeCalls === 1) {
        throw Object.assign(
          new Error('The owned process scope did not release before its deadline.'),
          {
            code: 'unconfirmed_process',
            retryable: true,
          },
        )
      }
    })
    const releasedGetter = vi
      .spyOn(OwnedProcessGroup.prototype, 'released', 'get')
      .mockImplementation(() => released)
    const settledSpy = vi
      .spyOn(OwnedProcessGroup.prototype, 'settledAfterCloseTimeout')
      .mockImplementation(() => released)
    const whenReleasedSpy = vi
      .spyOn(OwnedProcessGroup.prototype, 'whenReleased')
      .mockImplementation(() => releaseGate.promise)

    try {
      const gate = new MacOsShellPathGate({
        readInheritedPath: () => '/usr/bin:/bin',
        environmentSignal: new AbortController().signal,
        isDisposed: () => false,
        onRefreshStarted: () => undefined,
      })
      await expect(gate.prepare()).rejects.toThrow('did not release before its deadline')
      expect(gate.unconfirmedOwnerError()?.message).toContain('did not release before its deadline')
      // Still blocked while unreleased.
      await expect(gate.prepare()).rejects.toThrow('did not release before its deadline')
      expect(closeCalls).toBe(1)

      // Once the retained owner actually releases, the gate self-heals and allows recovery.
      released = true
      releaseGate.resolve()
      await Promise.resolve()
      await Promise.resolve()
      expect(gate.unconfirmedOwnerError()).toBeUndefined()
      expect(gate.isSettled()).toBe(false)
      await expect(gate.prepare()).resolves.toBeUndefined()
      expect(gate.isSettled()).toBe(true)
      expect(closeCalls).toBe(2)
    } finally {
      spawnSpy.mockRestore()
      closeSpy.mockRestore()
      releasedGetter.mockRestore()
      settledSpy.mockRestore()
      whenReleasedSpy.mockRestore()
    }
  })

  it('R02: BackgroundReadinessVerifier runs prepareEnvironment before lookupReadyCache when needsEnvironmentPreparation is true and skips probe on cache hit', async () => {
    const order: string[] = []
    let settled = false
    const lookupFinished = Promise.withResolvers<void>()
    const verifier = new BackgroundReadinessVerifier({
      isDisposed: () => false,
      isEnabled: () => true,
      readSelectedPath: () => undefined,
      readLiveObserved: () => undefined,
      generationKey: (id) => `1:${id}@1`,
      needsEnvironmentPreparation: () => !settled,
      prepareEnvironment: async () => {
        order.push('prepare')
        settled = true
      },
      lookupReadyCache: async () => {
        order.push('lookup')
        lookupFinished.resolve()
        return { state: 'ready' }
      },
      probeAgent: async () => {
        order.push('probe')
      },
      emitInvalidated: () => undefined,
      budgetMs: 5_000,
    })
    verifier.schedule(['claude'])
    await lookupFinished.promise
    await Promise.all(verifier.abortAllAndCollectTasks())
    expect(order).toEqual(['prepare', 'lookup'])
  })
})
