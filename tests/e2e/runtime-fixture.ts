import {
  _electron as electron,
  test as baseTest,
  type ElectronApplication,
  type TestInfo,
} from '@playwright/test'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import type { RuntimeAgentId } from '../../packages/contracts/src/index.js'

import { codexProcessEnvironment } from '../../apps/desktop/src/utility/conversation/codex-process-environment.js'
import { OwnedProcessGroup } from '../../apps/desktop/src/utility/owned-process-group.js'
import { defaultBuiltInAdvisorRole } from '../../packages/contracts/src/index.js'
import { PactDatabase } from '../../packages/persistence/src/index.js'
import { readCiProviderConfiguration } from '../../scripts/ci.mjs'
import {
  copyIsolatedAgyAuthConfig,
  createWindowsFixtureProcessScope,
  isolatedAgyAllowlistEnv,
  isUnsafeWindowsCmdPath,
  NativeRpc,
  parseSupportedAgySemver,
  redactRealAgyText,
  requireExplicitAgyAuthDir,
  verifyAgyMinimumVersion,
  within,
  type CopiedAgyAuthManifest,
  type VerifyAgyMinimumVersionOptions,
  type WindowsFixtureProcessScope,
} from '../native/native-harness.js'

export {
  copyIsolatedAgyAuthConfig,
  isolatedAgyAllowlistEnv,
  isUnsafeWindowsCmdPath,
  parseSupportedAgySemver,
  redactRealAgyText,
  requireExplicitAgyAuthDir,
  verifyAgyMinimumVersion,
  type CopiedAgyAuthManifest,
  type VerifyAgyMinimumVersionOptions,
}
import { MacCredentialStore } from './mac-credential-store.js'
import {
  writeNativeTransportFault,
  type NativeTransportFault,
  type NativeTransportFaultFiles,
} from './native-transport-fault.js'
import {
  loadProviderConfiguration,
  prepareProviderEnvironment,
  type AnyProviderConfiguration,
  type ProviderConfigurationProfile,
} from './provider-environment.js'
import {
  writeWindowsNodeLauncher,
  writeWindowsObservedLauncher,
  WindowsProcessTreeError,
  type WindowsLaunchOwner,
  type WindowsProcessTree,
} from './windows-cli-launcher.js'
import { windowsFixtureRenameSource } from './windows-fixture-rename.js'

const repositoryRoot = resolve(import.meta.dirname, '../..')
const desktopRoot = resolve(repositoryRoot, 'apps/desktop')
const migrationsFolder = resolve(repositoryRoot, 'packages/persistence/drizzle')
const requireFromDesktop = createRequire(resolve(desktopRoot, 'package.json'))

const ownedFixtures = new Set<() => Promise<void>>()
const creatingFixtures = new Map<
  Promise<void>,
  { dispose?: () => Promise<void>; cancel: () => void }
>()
let fixtureReservations = 0
let fixtureAdmissionClosed = false

/** Every imported journey gets teardown even when launch fails before its own try/finally. */
export const test = baseTest.extend<{ runtimeOwnership: void }>({
  runtimeOwnership: [
    async ({ browserName: _browserName }, use) => {
      fixtureAdmissionClosed = false
      try {
        await use()
      } finally {
        fixtureAdmissionClosed = true
        for (const pending of creatingFixtures.values()) pending.cancel()
        let creationFailed = false
        try {
          await within(
            Promise.all(creatingFixtures.keys()),
            30_000,
            'Fixture construction did not settle before teardown',
          )
        } catch {
          creationFailed = true
        }
        const pending = new Set([...creatingFixtures.values()].map((creation) => creation.dispose))
        const results = await Promise.allSettled(
          [...ownedFixtures].filter((dispose) => !pending.has(dispose)).map((dispose) => dispose()),
        )
        const failure = results.find((result) => result.status === 'rejected')
        if (creationFailed)
          // oxlint-disable-next-line eslint/no-unsafe-finally -- Report pending construction while still releasing independently settled fixtures.
          throw new Error(
            `Fixture construction did not settle before teardown${failure?.status === 'rejected' ? '; completed fixture cleanup also failed' : ''}`,
          )
        // oxlint-disable-next-line eslint/no-unsafe-finally -- Cleanup failure must fail the test rather than silently leak an owned process.
        if (failure?.status === 'rejected') throw failure.reason
      }
    },
    { auto: true },
  ],
})

type ProbeState =
  | 'ready'
  | 'unsupported_version'
  | 'authentication_required'
  | 'cannot_verify'
  | 'startup_failed'

export interface RuntimeFixtureOptions {
  /** Credential-free fixture only; the fixture owns the nonce and canonical isolated root. */
  measureIpcTraffic?: boolean
  /** Real isolated OS store for synthetic credential UI checks. */
  nativeCredentialStore?: boolean
  /** Owned OS store for the private-file Relay bootstrap in real-provider fixtures. */
  realRelayCredentialStore?: true
  /** Enforces real-provider redaction, artifact suppression, and Windows process-scope receipts on hybrid opt-in fixtures. */
  realProviderProtection?: boolean
  redactText?: (text: string) => string
  mode?: 'ui' | 'real' | 'deterministic'
  activePair?: readonly [RuntimeAgentId, RuntimeAgentId]
  providerProfile?: ProviderConfigurationProfile
  configuration?: AnyProviderConfiguration
  transportFault?: NativeTransportFault
  /** Skip opening/migrating SQLite during fixture setup so historical upgrade tests can seed an older DB first. */
  skipDatabaseOpen?: boolean
  firstUse?: boolean
  sessionTitles?: boolean
  claude?: ProbeState
  codex?: ProbeState
  agy?: ProbeState
  agyConversation?: 'complete' | 'readonly_auto_commands'
  claudeConversation?:
    | 'complete'
    | 'failure_once'
    | 'fork_complete'
    | 'fork_settings_once'
    | 'collaboration'
    | 'delegation'
    | 'scheduling'
    | 'background_task'
  claudeResolvedModel?: string
  codexSkills?: Array<{
    name: string
    description: string
    path: string
    scope: string
    enabled: boolean
  }>
  codexModels?: Array<{ id: string; displayName: string }>
  codexAppServer?:
    | 'complete'
    | 'complete_title_silent'
    | 'lost_ack_recovered'
    | 'lost_ack_absent_then_retry'
    | 'retry_progress'
    | 'retry_inspection_silent'
    | 'shutdown_pending_delta'
    | 'background_stream'
    | 'controlled_stop'
    | 'handoff_echo'
    | 'context_limit'
    | 'native_context_recovery'
    | 'session_permission_scope'
    | 'native_question'
    | 'fork_complete'
    | 'writer_rejected_once'
    | 'native_title'
    | 'collaboration'
    | 'delegation'
    | 'scheduling'
    | 'loop_breaker'
}

export interface RuntimeFixture {
  mode: 'ui' | 'real' | 'deterministic'
  directory: string
  configurationFingerprint: string | null
  redactDiagnostic(text: string): string
  controlTransportFault(action: 'arm' | 'release' | 'cancel'): Promise<void>
  readTransportFacts(): Promise<TransportFacts[]>
  openCodexClient(originator?: 'pact' | 'Codex Desktop'): Promise<NativeRpc>
  runNativeCommand(
    agentId: 'claude' | 'codex' | 'agy',
    args: string[],
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>
  readConfigurationModels(): { claude: string | null; codex: string | null; agy?: string | null }
  appJobDiagnostic(this: void): ReturnType<WindowsLaunchOwner['diagnostic']> | undefined
  observeWindowsProcessTree(
    this: void,
    rootPid: number,
    deadlineAt: number,
  ): Promise<WindowsProcessTree>
  databaseFile: string
  claudeHome: string
  codexHome: string
  geminiHome: string
  cliPaths: { claude?: string; codex: string; agy?: string }
  createProjectDirectory(name: string, git?: boolean): Promise<string>
  launch(extraEnvironment?: Record<string, string>): Promise<ElectronApplication>
  captureUiFailure(info: TestInfo): Promise<void>
  dispose(): Promise<void>
  readCodexFacts(): Promise<{
    fixtureError?: string
    methods: string[]
    modelStarts: string[]
    threadStarts: number
    permissionDecisions?: string[]
    skillInputs?: Array<Array<{ name: string; path: string }>>
    threads?: Record<string, { name?: string }>
  }>
  readClaudeFacts(): Promise<{
    fixtureError?: string
    count: number
    settingsReads?: number
    resumes?: string[]
    metadataReads?: number
    stoppedTasks?: string[]
  }>
  readAgyFacts(): Promise<{
    setModes: string[]
    permissionReplies: Array<{
      id: number
      toolCallId: string
      optionId: string | null
      outcome: string | null
    }>
  }>
}

export interface TransportFacts {
  relayPid: number
  actualChildPid: number | null
  actualExecutable: string
  actualVersion?: string
  appServer: boolean
  closed: boolean
  exitCode: number | null
  faultPhase: string
  forwardedTurns: number
  droppedAcks: number
  candidateNativeSessionId?: string
  evictedEntries: number
  entries: Array<{
    at: number
    kind: string
    method?: string
    event?: string
    nativeSessionId?: string
    successful?: boolean
  }>
}

async function readTransportFacts(files: NativeTransportFaultFiles): Promise<TransportFacts[]> {
  const names = (await readdir(files.factsPath)).filter((name) => /^\d+\.json$/u.test(name))
  if (names.length > 64) throw new Error('Transport fact invocation capacity exceeded')
  let bytes = 0
  const facts = await Promise.all(
    names.map(async (name) => {
      const path = join(files.factsPath, name)
      const stat = await lstat(path)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 64 * 1024)
        throw new Error('Unsafe transport fact file')
      bytes += stat.size
      if (bytes > 1024 * 1024) throw new Error('Transport fact byte capacity exceeded')
      const value: TransportFacts = JSON.parse(await readFile(path, 'utf8'))
      if (
        !Number.isSafeInteger(value.relayPid) ||
        typeof value.closed !== 'boolean' ||
        !Array.isArray(value.entries) ||
        value.entries.length > 512 ||
        !Number.isSafeInteger(value.forwardedTurns)
      )
        throw new Error(
          `Invalid transport fact record: ${JSON.stringify({ pidType: typeof value.relayPid, pidInteger: Number.isSafeInteger(value.relayPid), closedType: typeof value.closed, entriesArray: Array.isArray(value.entries), entriesCount: Array.isArray(value.entries) ? value.entries.length : null, turnsType: typeof value.forwardedTurns, turnsInteger: Number.isSafeInteger(value.forwardedTurns) })}`,
        )
      return value
    }),
  )
  return facts
}

/** Unpublished candidates are diagnostic evidence, never closure or protocol receipts. */
async function readUnpublishedTransportFacts(
  files: NativeTransportFaultFiles,
): Promise<Array<{ source: string; state: 'unpublished'; fact: unknown }>> {
  const names = (await readdir(files.factsPath)).filter((name) =>
    /^\d+\.json(?:\.tmp)?$/u.test(name),
  )
  if (new Set(names.map((name) => name.split('.')[0])).size > 64)
    throw new Error('Transport observation invocation capacity exceeded')
  let bytes = 0
  const unpublished: Array<{ source: string; state: 'unpublished'; fact: unknown }> = []
  for (const name of names) {
    const path = join(files.factsPath, name)
    // oxlint-disable-next-line no-await-in-loop -- Count the complete published/unpublished byte budget before cleanup.
    const info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink() || info.size > 64 * 1024)
      throw new Error('Unsafe transport observation file')
    bytes += info.size
    if (bytes > 1024 * 1024) throw new Error('Transport observation byte capacity exceeded')
    if (name.endsWith('.tmp')) {
      // oxlint-disable-next-line no-await-in-loop -- Processes are confirmed released; read each bounded candidate once.
      const raw = await readFile(path, 'utf8')
      if (Buffer.byteLength(raw) > 64 * 1024)
        throw new Error('Unpublished transport observation grew beyond its bound')
      const fact: unknown = JSON.parse(raw)
      unpublished.push({ source: name, state: 'unpublished', fact })
    }
  }
  return unpublished
}

function probeExitCode(state: ProbeState): number {
  if (state === 'ready' || state === 'unsupported_version') return 0
  if (state === 'authentication_required') return 1
  return 2
}

async function writeCli(
  directory: string,
  agentId: 'claude' | 'codex',
  state: ProbeState,
  appServerPath?: string,
  sdkPath?: string,
): Promise<string> {
  const version =
    agentId === 'claude'
      ? `${state === 'unsupported_version' ? '2.1.357' : '2.1.358'} (Claude Code)`
      : `codex-cli ${state === 'unsupported_version' ? '0.179.9' : '0.180.0'}`
  if (agentId === 'claude' && sdkPath && process.platform === 'win32') {
    const entry = join(directory, 'claude-fixture-entry.mjs')
    await writeFile(
      entry,
      `const args=process.argv.slice(2);if(args[0]==='--version'){console.log(${JSON.stringify(version)});process.exit(${state === 'startup_failed' ? 2 : 0})}else if(args[0]==='auth'&&args[1]==='status')process.exit(${probeExitCode(state)});else await import(${JSON.stringify(pathToFileURL(sdkPath).href)});\n`,
      { flag: 'wx', mode: 0o600 },
    )
    return writeWindowsNodeLauncher(directory, 'claude-fixture', [entry])
  }
  const extension =
    sdkPath && agentId === 'claude' && process.platform !== 'win32'
      ? '.mjs'
      : process.platform === 'win32'
        ? '.cmd'
        : ''
  const executablePath = join(directory, `${agentId}-fixture${extension}`)
  const authCommand = agentId === 'claude' ? 'auth' : 'login'
  const versionExit = state === 'startup_failed' ? 2 : 0
  const authExit = probeExitCode(state)
  // UI/protocol fixtures model an older shell-only runtime. Real mode always
  // uses the configured executable and its actual capability inventory.
  const windowsFeatures =
    agentId === 'codex'
      ? 'if "%1"=="features" if "%2"=="list" (\r\n  echo shell_tool stable true\r\n  exit /b 0\r\n)\r\n'
      : ''
  const posixFeatures =
    agentId === 'codex'
      ? 'if [ "$1" = "features" ] && [ "$2" = "list" ]; then\n  echo shell_tool stable true\n  exit 0\nfi\n'
      : ''
  if (agentId === 'claude' && sdkPath && process.platform !== 'win32') {
    // SDK runs non-native executables through Node; use executable JavaScript,
    // not the shell shim used for readiness-only fixtures.
    await writeFile(
      executablePath,
      `#!${process.execPath}\nconst args = process.argv.slice(2)\nif (args[0] === '--version') { console.log(${JSON.stringify(version)}); process.exit(${versionExit}) }\nelse if (args[0] === '${authCommand}' && args[1] === 'status') process.exit(${authExit})\nelse import(${JSON.stringify(sdkPath)}).catch((error) => { console.error(error); process.exit(1) })\n`,
      { mode: 0o755 },
    )
    await chmod(executablePath, 0o755)
    return executablePath
  }
  const source =
    process.platform === 'win32'
      ? `@echo off\r\nif "%1"=="--version" (\r\n  echo ${version.replace(/[()]/gu, '^$&')}\r\n  exit /b ${versionExit}\r\n)\r\nif "%1"=="${authCommand}" if "%2"=="status" exit /b ${authExit}\r\n${windowsFeatures}${appServerPath ? `if "%1"=="app-server" goto app_server\r\n` : ''}${sdkPath ? `"${process.execPath}" "${sdkPath}" %*\r\nexit /b %errorlevel%\r\n` : 'exit /b 2\r\n'}${appServerPath ? `:app_server\r\n"${process.execPath}" "${appServerPath}"\r\nexit /b %errorlevel%\r\n` : ''}`
      : `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  echo '${version}'\n  exit ${versionExit}\nfi\nif [ "$1" = "${authCommand}" ] && [ "$2" = "status" ]; then\n  exit ${authExit}\nfi\n${posixFeatures}${appServerPath ? `if [ "$1" = "app-server" ]; then\n  exec '${process.execPath}' '${appServerPath}'\nfi\n` : ''}${sdkPath ? `exec '${process.execPath}' '${sdkPath}' "$@"\n` : 'exit 2\n'}`
  await writeFile(executablePath, source, { mode: 0o755 })
  if (process.platform !== 'win32') await chmod(executablePath, 0o755)
  return executablePath
}

async function writeAgyCli(
  directory: string,
  state: ProbeState,
  conversation?: RuntimeFixtureOptions['agyConversation'],
): Promise<string> {
  const scriptPath = join(directory, 'agy-fixture-script.mjs')
  const versionText = state === 'unsupported_version' ? '1.6.3' : '1.6.4'
  const versionExit = state === 'startup_failed' ? 2 : 0
  const scriptSource = `import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'

const state = ${JSON.stringify(state)}
const conversation = ${JSON.stringify(conversation ?? null)}
const agyStatePath = ${JSON.stringify(join(directory, 'agy-acp-state.json'))}
const isConversation = conversation === 'complete' || conversation === 'readonly_auto_commands'
const args = process.argv.slice(2)

if (args[0] === '--version') {
  if (${versionExit} !== 0) process.exit(${versionExit})
  process.stdout.write('agy version ${versionText}\\n')
  process.exit(0)
}

if (args[0] === '-p' && args[1] === '/usage') {
  if (state === 'ready') {
    process.stdout.write(JSON.stringify({ groups: [{ name: 'Gemini Models', buckets: [] }] }) + '\\n')
    process.exit(0)
  }
  process.stderr.write('Authentication required. Run agy to sign in.\\n')
  process.exit(1)
}

if (args[0] === '-p' && args[1] === '/skills') {
  process.stdout.write('{"skills":[]}\\n')
  process.exit(0)
}

if (args[0] === 'acp') {
  if (state === 'cannot_verify') {
    process.stdout.write('x'.repeat(300_000) + '\\n')
    process.exit(1)
  }
  const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n')
  const agyFacts = { setModes: [], permissionReplies: [] }
  const flushAgyFacts = () => {
    if (conversation === 'readonly_auto_commands') {
      writeFileSync(agyStatePath, JSON.stringify(agyFacts, null, 2))
    }
  }
  const seedTrajectoryDb = (sid, stepCount) => {
    if (!isConversation) return
    const roots = [
      process.env.HOME ? join(process.env.HOME, '.gemini', 'antigravity-cli') : null,
      process.env.ANTIGRAVITY_GEMINI_DIR
        ? join(process.env.ANTIGRAVITY_GEMINI_DIR, 'antigravity-cli')
        : null,
    ].filter(Boolean)
    for (const root of new Set(roots)) {
      const convDir = join(root, 'conversations')
      mkdirSync(convDir, { recursive: true })
      const db = new DatabaseSync(join(convDir, sid + '.db'))
      try {
        db.exec(
          'CREATE TABLE IF NOT EXISTS "trajectory_meta" ("trajectory_id" TEXT PRIMARY KEY, "cascade_id" TEXT NOT NULL);' +
            'CREATE TABLE IF NOT EXISTS "steps" ("idx" INTEGER PRIMARY KEY);',
        )
        db.prepare(
          'INSERT OR IGNORE INTO "trajectory_meta" ("trajectory_id", "cascade_id") VALUES (?, ?)',
        ).run('traj-' + sid, sid)
        for (let i = 0; i < stepCount; i += 1) {
          db.prepare('INSERT OR IGNORE INTO "steps" ("idx") VALUES (?)').run(i)
        }
      } finally {
        db.close()
      }
    }
  }
  const sessionConfigOptions = [
    {
      id: 'model',
      currentValue: 'gemini-4-carbon',
      options: [{ value: 'gemini-4-carbon' }],
    },
    {
      id: 'thought_level',
      currentValue: 'high',
      options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
    },
  ]
  const sessionResult = (sid) => ({
    sessionId: sid,
    modes: {
      currentModeId: 'default',
      availableModes: ['default', 'accept-edits', 'auto', 'plan'],
    },
    models: {
      currentModelId: 'gemini-4-carbon-high',
      availableModels: [{ modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' }],
    },
    configOptions: isConversation ? sessionConfigOptions : [],
  })
  let turnCount = 0
  let activeSessionId = 'agy-fixture-probe-session'
  let activeCwd = process.cwd()
  const pendingPermissionReplies = new Map()
  const rl = createInterface({ input: process.stdin })
  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let req
    try {
      req = JSON.parse(trimmed)
    } catch {
      return
    }
    if (req.method === undefined && req.id !== undefined && pendingPermissionReplies.has(req.id)) {
      const resolveWaiter = pendingPermissionReplies.get(req.id)
      pendingPermissionReplies.delete(req.id)
      resolveWaiter(req.result)
      return
    }
    if (req.method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: { protocolVersion: 1, agentInfo: { name: 'agy', version: '1.6.4' } },
      })
      return
    }
    if (req.method === 'session/new') {
      if (state === 'authentication_required') {
        send({
          jsonrpc: '2.0',
          id: req.id,
          error: { code: -32000, message: 'Authentication required. Run agy to sign in.' },
        })
        return
      }
      const sid = isConversation ? 'agy-fixture-session-' + randomUUID() : 'agy-fixture-probe-session'
      activeSessionId = sid
      if (typeof req.params?.cwd === 'string' && req.params.cwd.length > 0) {
        activeCwd = req.params.cwd
      }
      seedTrajectoryDb(sid, 1)
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: sessionResult(sid),
      })
      return
    }
    if (req.method === 'session/load' && isConversation) {
      const sid = req.params?.sessionId || activeSessionId
      activeSessionId = sid
      if (typeof req.params?.cwd === 'string' && req.params.cwd.length > 0) {
        activeCwd = req.params.cwd
      }
      seedTrajectoryDb(sid, 2)
      setTimeout(() => {
        send({
          jsonrpc: '2.0',
          id: req.id,
          result: sessionResult(sid),
        })
      }, 500)
      return
    }
    if (
      isConversation &&
      (req.method === 'session/set_mode' ||
        req.method === 'session/set_model' ||
        req.method === 'session/set_config_option')
    ) {
      if (req.method === 'session/set_mode' && typeof req.params?.modeId === 'string') {
        agyFacts.setModes.push(req.params.modeId)
        flushAgyFacts()
      }
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: { configOptions: sessionConfigOptions },
      })
      return
    }
    if (req.method === 'session/prompt' && conversation === 'readonly_auto_commands') {
      turnCount += 1
      const sid = req.params?.sessionId || activeSessionId
      void (async () => {
        const askPermission = async (id, toolCall) => {
          const reply = await new Promise((resolveReply) => {
            pendingPermissionReplies.set(id, resolveReply)
            send({
              jsonrpc: '2.0',
              id,
              method: 'session/request_permission',
              params: {
                sessionId: sid,
                toolCall,
                options: [
                  { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
                  { optionId: 'reject_once', name: 'Decline', kind: 'reject_once' },
                ],
              },
            })
          })
          const out = reply?.outcome ?? {}
          agyFacts.permissionReplies.push({
            id,
            toolCallId: toolCall.toolCallId,
            optionId: typeof out.optionId === 'string' ? out.optionId : null,
            outcome: typeof out.outcome === 'string' ? out.outcome : null,
          })
          flushAgyFacts()
        }
        await askPermission(1, {
          toolCallId: 'tc-e2e-ro-verified',
          name: 'run_command',
          kind: 'execute',
          status: 'pending',
          args: {
            CommandLine: 'git status --short && grep -rn "alpha\\\\|beta" README.md',
            WaitMsBeforeAsync: 5000,
            toolSummary: 'Inspect workspace',
          },
          rawInput: {
            CommandLine: 'git status --short && grep -rn "alpha\\\\|beta" README.md',
            WaitMsBeforeAsync: 5000,
            toolSummary: 'Inspect workspace',
          },
        })
        await askPermission(2, {
          toolCallId: 'tc-e2e-ro-unverified',
          name: 'run_command',
          kind: 'execute',
          status: 'pending',
          args: { CommandLine: 'pnpm test', WaitMsBeforeAsync: 5000 },
          rawInput: { CommandLine: 'pnpm test', WaitMsBeforeAsync: 5000 },
        })
        await askPermission(3, {
          toolCallId: 'tc-e2e-ro-write',
          name: 'write_to_file',
          kind: 'edit',
          status: 'pending',
          args: { TargetFile: join(activeCwd, 'README.md'), CodeContent: 'blocked' },
          rawInput: { TargetFile: join(activeCwd, 'README.md'), CodeContent: 'blocked' },
        })
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Read-only auto command sequence finished.' },
            },
          },
        })
        send({
          jsonrpc: '2.0',
          id: req.id,
          result: { stopReason: 'end_turn' },
        })
      })()
      return
    }
    if (req.method === 'session/prompt' && conversation === 'complete') {
      turnCount += 1
      const currentTurn = turnCount
      const sid = req.params?.sessionId || activeSessionId
      setTimeout(() => {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'agent_thought_chunk',
              content: { type: 'text', text: 'Thinking on turn ' + currentTurn },
            },
          },
        })
        setTimeout(() => {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Antigravity fixture reply turn ' + currentTurn + '.' },
              },
            },
          })
          send({
            jsonrpc: '2.0',
            id: req.id,
            result: { stopReason: 'end_turn' },
          })
        }, 200)
      }, 200)
      return
    }
    if (req.method === 'session/close') {
      send({ jsonrpc: '2.0', id: req.id, result: {} })
    }
  })
  rl.on('close', () => process.exit(0))
} else {
  process.exit(2)
}
`
  await writeFile(scriptPath, scriptSource, { mode: 0o600 })
  if (process.platform === 'win32') {
    return writeWindowsNodeLauncher(directory, 'agy-fixture', [scriptPath])
  }
  const executablePath = join(directory, 'agy-fixture')
  const quotedExec = process.execPath.replace(/'/gu, "'\\''")
  const quotedScript = scriptPath.replace(/'/gu, "'\\''")
  await writeFile(executablePath, `#!/bin/sh\nexec '${quotedExec}' '${quotedScript}' "$@"\n`, {
    mode: 0o755,
  })
  await chmod(executablePath, 0o755)
  return executablePath
}

function remainingStartupTime(deadline: number): number {
  const remaining = Math.ceil(deadline - performance.now())
  if (remaining <= 0) throw new Error('Windows launch exceeded its caller startup deadline')
  return remaining
}

function boundedCommand(
  executable: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
  redact: (text: string) => string,
  deadline?: number,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const isWindowsCommand = process.platform === 'win32' && /\.cmd$/iu.test(executable)
    if (isWindowsCommand && [executable, ...args].some((value) => /[&|<>^%!"\r\n]/u.test(value)))
      throw new Error('Unsafe Windows native probe arguments')
    execFile(
      isWindowsCommand ? (env['COMSPEC'] ?? process.env.ComSpec ?? 'cmd.exe') : executable,
      isWindowsCommand
        ? ['/d', '/s', '/c', `""${executable}" ${args.map((arg) => `"${arg}"`).join(' ')}"`]
        : args,
      {
        cwd,
        env,
        timeout: deadline === undefined ? 15_000 : remainingStartupTime(deadline),
        maxBuffer: 64 * 1024,
        windowsHide: true,
        shell: false,
        windowsVerbatimArguments: isWindowsCommand,
      },
      (error, stdout, stderr) =>
        done({
          exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
          stdout: redact(stdout),
          stderr: redact(stderr),
        }),
    )
  })
}

export async function createRuntimeFixture(
  options: RuntimeFixtureOptions = {},
): Promise<RuntimeFixture> {
  if (fixtureAdmissionClosed) throw new Error('Fixture admission is closed during teardown')
  if (options.mode === 'real' && options.nativeCredentialStore)
    throw new Error('Native credential stores are limited to synthetic fixture credentials')
  if (options.realRelayCredentialStore && options.mode !== 'real')
    throw new Error('Real Relay credential stores require a real-provider fixture')
  if (fixtureReservations >= 8) throw new Error('A test owns at most eight fixtures')
  fixtureReservations++
  let reserved = true,
    registered = false,
    creationCancelled = false
  const releaseFixtureSlot = (): void => {
    if (reserved) {
      reserved = false
      fixtureReservations--
    }
  }
  let finishCreation!: () => void
  const creation = new Promise<void>((done) => {
    finishCreation = done
  })
  const construction: { dispose?: () => Promise<void>; cancel: () => void } = {
    cancel: () => {
      creationCancelled = true
    },
  }
  creatingFixtures.set(creation, construction)
  try {
    const mode =
      options.mode ??
      (options.codexAppServer || options.claudeConversation || options.agyConversation
        ? 'deterministic'
        : 'ui')
    if (options.transportFault && mode !== 'real')
      throw new Error('A native traffic fault requires a real CLI fixture')
    if (
      mode === 'real' &&
      (options.codexAppServer ||
        options.codexModels ||
        options.codexSkills ||
        options.claudeConversation ||
        options.agyConversation ||
        options.claude ||
        options.codex ||
        options.agy)
    ) {
      throw new Error('A real E2E fixture cannot select synthetic CLI or protocol behavior.')
    }
    if (
      options.codexSkills &&
      (!options.codexAppServer ||
        options.codexSkills.length > 8 ||
        Buffer.byteLength(JSON.stringify(options.codexSkills)) > 32 * 1024)
    )
      throw new Error('Synthetic Skills require one bounded protocol fixture catalog.')
    if (
      options.codexModels &&
      (!options.codexAppServer ||
        options.codexModels.length > 8 ||
        Buffer.byteLength(JSON.stringify(options.codexModels)) > 16 * 1024)
    )
      throw new Error('Synthetic models require one bounded protocol fixture catalog.')
    if (options.activePair) {
      const validAgents = new Set<RuntimeAgentId>(['claude', 'codex', 'agy'])
      if (
        options.activePair.length !== 2 ||
        options.activePair[0] === options.activePair[1] ||
        !validAgents.has(options.activePair[0]) ||
        !validAgents.has(options.activePair[1])
      )
        throw new Error('A fixture activePair requires two distinct valid Agents')
    }
    const effectiveRealProfile: ProviderConfigurationProfile =
      options.providerProfile ??
      (options.activePair?.includes('agy')
        ? options.activePair.includes('claude')
          ? 'all'
          : 'codex-agy'
        : 'default')
    // Missing credentials fail before creating an app, a CLI process or a Native Session.
    const configuration =
      mode === 'real'
        ? (options.configuration ??
          (effectiveRealProfile === 'all'
            ? await loadProviderConfiguration(undefined, process.env, {}, { profile: 'all' })
            : effectiveRealProfile === 'codex-agy'
              ? await loadProviderConfiguration(
                  undefined,
                  process.env,
                  {},
                  { profile: 'codex-agy' },
                )
              : process.env['PACT_E2E_PROVIDER_ENV_FILE']
                ? await readCiProviderConfiguration()
                : await loadProviderConfiguration()))
        : undefined
    if (creationCancelled) throw new Error('E2E fixture construction was cancelled')
    const directory = await mkdtemp(join(tmpdir(), 'pact-runtime-e2e-'))
    const databaseFile = join(directory, 'pact.sqlite')
    const apps = new Set<ElectronApplication>()
    const failedAppClosures = new Set<ElectronApplication>()
    const nativeClients = new Set<NativeRpc>()
    let windowsProcessScope: WindowsFixtureProcessScope | undefined
    const launchOwners = new Set<WindowsLaunchOwner>()
    const unlaunchedOwners = new Set<WindowsLaunchOwner>()
    const commandLaunchOwners = new Set<WindowsLaunchOwner>()
    const releasingOwners = new Map<WindowsLaunchOwner, Promise<void>>()
    const preparingOwners = new Set<Promise<WindowsLaunchOwner>>()
    const pendingOperations = new Set<Promise<unknown>>()
    let launchingApp = false
    let lateAppCloseFailed = false
    let appOwner: WindowsLaunchOwner | undefined
    let releasedLaunches = 0
    let commandOwners = 0
    let launchCount = 0
    let disposed = false
    let timeout: ReturnType<typeof setTimeout> | undefined
    let environment: Awaited<ReturnType<typeof prepareProviderEnvironment>>
    let claudePath: string | null
    let codexPath: string
    let transport: NativeTransportFaultFiles | undefined
    let credentialStore: MacCredentialStore | undefined
    let controlGeneration = 0
    const realProtected = mode === 'real' || options.realProviderProtection === true
    const redact = (text: string): string => {
      const base = configuration
        ? configuration.redact(text)
        : realProtected
          ? redactRealAgyText(text)
          : text
      return options.redactText ? options.redactText(base) : base
    }
    const releaseLaunch = (owner: WindowsLaunchOwner): Promise<void> => {
      if (!launchOwners.has(owner)) return Promise.resolve()
      const existing = releasingOwners.get(owner)
      if (existing) return existing
      const releasing = (async () => {
        let deadline: ReturnType<typeof setTimeout> | undefined
        try {
          if (!unlaunchedOwners.has(owner)) {
            const receipt = await Promise.race([
              owner.empty,
              new Promise<never>((_done, reject) => {
                deadline = setTimeout(
                  () => reject(new Error('Windows fixture Job release exceeded five seconds')),
                  5000,
                )
              }),
            ])
            if (receipt.generation !== owner.generation || receipt.active !== 0)
              throw new Error('Windows fixture Job release identity changed')
          }
          await owner.disposeControl()
          await rm(owner.directory, {
            recursive: true,
            force: true,
            maxRetries: 3,
            retryDelay: 250,
          })
          launchOwners.delete(owner)
          if (!unlaunchedOwners.delete(owner)) releasedLaunches++
          if (commandLaunchOwners.delete(owner)) commandOwners--
        } catch (error) {
          owner.cancel()
          await owner.disposeControl()
          throw error
        } finally {
          clearTimeout(deadline)
        }
      })()
      releasingOwners.set(owner, releasing)
      void releasing.then(
        () => releasingOwners.delete(owner),
        () => undefined,
      )
      return releasing
    }
    const prepareLaunch = async (
      executable: string,
      lifetime: number,
      command = false,
    ): Promise<WindowsLaunchOwner> => {
      const preparation = writeWindowsObservedLauncher(directory, executable, lifetime).then(
        (owner) => {
          launchOwners.add(owner)
          unlaunchedOwners.add(owner)
          if (command) commandLaunchOwners.add(owner)
          return owner
        },
      )
      preparingOwners.add(preparation)
      try {
        return await preparation
      } finally {
        preparingOwners.delete(preparation)
      }
    }
    const trackOperation = <T>(start: () => Promise<T>): Promise<T> => {
      if (disposed) return Promise.reject(new Error('E2E fixture is disposed'))
      if (pendingOperations.size >= 3)
        return Promise.reject(new Error('Fixture operation capacity exceeded'))
      const operation = start()
      pendingOperations.add(operation)
      const settled = (): void => {
        pendingOperations.delete(operation)
      }
      void operation.then(settled, settled)
      return operation
    }
    let disposal: Promise<void> | undefined
    const dispose = (): Promise<void> => {
      disposal ??= (async () => {
        disposed = true
        const windowsJobProof = process.platform === 'win32'
        clearTimeout(timeout)
        const failures: string[] = []
        if (windowsJobProof) {
          try {
            await within(
              Promise.allSettled(preparingOwners),
              15_000,
              'Windows launcher preparation did not settle',
            )
          } catch {
            failures.push('Windows launcher preparation did not settle')
          }
        }
        for (const client of nativeClients) {
          try {
            // oxlint-disable-next-line eslint/no-await-in-loop -- Release owned Native writers before disposing the next owner.
            await client.close()
            nativeClients.delete(client)
          } catch {
            failures.push(
              `Owned Native client did not close; lifecycle=${JSON.stringify(client.cleanupFacts())}`,
            )
          }
        }
        const attemptedApps = new Set<ElectronApplication>()
        for (const app of apps) {
          attemptedApps.add(app)
          if (failedAppClosures.has(app)) {
            failures.push('Electron did not acknowledge shutdown')
            appOwner?.cancel()
            continue
          }
          try {
            // oxlint-disable-next-line eslint/no-await-in-loop -- Each app shutdown must settle its Utility and native children first.
            await within(app.close(), 30_000, 'Electron shutdown did not settle')
            apps.delete(app)
          } catch {
            failedAppClosures.add(app)
            failures.push('Electron did not acknowledge shutdown')
            appOwner?.cancel()
          }
        }
        if (windowsJobProof) {
          for (const owner of launchOwners) owner.cancel()
        }
        try {
          await within(
            Promise.allSettled(pendingOperations),
            30_000,
            'Fixture operations did not settle',
          )
        } catch {
          failures.push('Fixture operations did not settle')
        }
        if (lateAppCloseFailed) failures.push('Late Electron launch did not acknowledge shutdown')
        for (const app of apps) {
          if (attemptedApps.has(app) || failedAppClosures.has(app)) continue
          try {
            // oxlint-disable-next-line no-await-in-loop -- A late launch is a new owner, never a retry of failed shutdown.
            await within(app.close(), 30_000, 'Late Electron shutdown did not settle')
            apps.delete(app)
          } catch {
            failedAppClosures.add(app)
            failures.push('Late Electron launch did not acknowledge shutdown')
          }
        }
        for (const owner of launchOwners) {
          try {
            // oxlint-disable-next-line no-await-in-loop -- Each generation needs its own authenticated empty receipt.
            await releaseLaunch(owner)
          } catch (error) {
            failures.push(
              `Windows fixture Job did not confirm complete process release: ${redact(error instanceof Error ? error.message : 'unknown control failure').slice(0, 1000)}; control=${JSON.stringify(owner.diagnostic())}`,
            )
          }
        }
        let transportUnconfirmed = false
        if (transport) {
          if (windowsJobProof) {
            try {
              const facts = await readTransportFacts(transport)
              const incomplete = facts.filter((fact) => !fact.closed)
              const unpublished = await readUnpublishedTransportFacts(transport)
              if (!facts.length || incomplete.length || unpublished.length) {
                if (!releasedLaunches || launchOwners.size) {
                  transportUnconfirmed = true
                  failures.push('Actual Native transport child did not close before cleanup')
                } else {
                  const info = baseTest.info()
                  const path = info.outputPath(`incomplete-transport-${basename(directory)}.json`)
                  const evidence = redact(
                    JSON.stringify({
                      physicalRelease: 'authenticated-fixture-jobs-empty',
                      facts: incomplete,
                      unpublished,
                    }),
                  )
                  if (Buffer.byteLength(evidence) > 1024 * 1024)
                    throw new Error('Retained transport evidence exceeds one MiB')
                  await writeFile(path, evidence)
                  await info.attach('incomplete-transport-observations', {
                    path,
                    contentType: 'application/json',
                  })
                }
              }
            } catch {
              transportUnconfirmed = true
              failures.push('Actual Native transport closure facts could not be read or retained')
            }
          } else {
            const deadline = Date.now() + 5_000
            let closed = false
            try {
              do {
                // oxlint-disable-next-line no-await-in-loop -- Verify actual child closure before deleting its credential/storage directory.
                const facts = await readTransportFacts(transport)
                // oxlint-disable-next-line no-await-in-loop -- A partial publication is never a terminal receipt.
                const unpublished = await readUnpublishedTransportFacts(transport)
                closed =
                  facts.length > 0 && facts.every((fact) => fact.closed) && unpublished.length === 0
                if (!closed) {
                  // oxlint-disable-next-line no-await-in-loop -- The bounded relay owns TERM/KILL settlement; allow its next close event.
                  await new Promise<void>((done) => setTimeout(done, 100))
                }
              } while (!closed && Date.now() < deadline)
            } catch {
              failures.push('Actual Native transport closure facts could not be read')
            }
            if (!closed) {
              transportUnconfirmed = true
              failures.push('Actual Native transport child did not close before cleanup')
            }
          }
        }
        const releaseUnconfirmed =
          nativeClients.size > 0 ||
          apps.size > 0 ||
          launchOwners.size > 0 ||
          preparingOwners.size > 0 ||
          pendingOperations.size > 0 ||
          transportUnconfirmed
        try {
          await configuration?.assertSourceIntegrity()
        } catch {
          failures.push('An original provider configuration changed during the test')
        }
        if (releaseUnconfirmed)
          throw new Error(`${failures.join('; ')}; owned fixture retained at ${directory}`)
        if (credentialStore) await credentialStore.dispose()
        // Auxiliary product groups have already joined above. Residual durable
        // receipts or a replaced directory retain the fixture instead of being erased.
        await windowsProcessScope?.assertReceiptsRetired()
        await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 250 })
        ownedFixtures.delete(dispose)
        releaseFixtureSlot()
        if (failures.length) throw new Error(failures.join('; '))
      })()
      return disposal
    }
    ownedFixtures.add(dispose)
    construction.dispose = dispose
    registered = true
    try {
      if (creationCancelled) throw new Error('E2E fixture construction was cancelled')
      environment = await prepareProviderEnvironment(directory, configuration, undefined, {
        disableCodexPlugins: realProtected,
      })
      if (realProtected && process.platform === 'win32')
        windowsProcessScope = await createWindowsFixtureProcessScope(directory)
      if (creationCancelled) throw new Error('E2E fixture construction was cancelled')
      if (options.nativeCredentialStore || options.realRelayCredentialStore) {
        if (process.platform === 'darwin') {
          credentialStore = new MacCredentialStore({
            directory,
            environment: environment.env,
            isCurrent: () => !disposed && !creationCancelled,
            run: (executable, args, deadline) =>
              boundedCommand(executable, args, directory, environment.env, redact, deadline),
          })
          const preparation = credentialStore.prepare()
          pendingOperations.add(preparation)
          const settled = (): void => {
            pendingOperations.delete(preparation)
          }
          void preparation.then(settled, settled)
          await preparation
          if (creationCancelled) throw new Error('E2E fixture construction was cancelled')
          if (disposed) throw new Error('E2E fixture is disposed')
        }
        // Windows keeps the genuine DPAPI store; other platforms have no native
        // credential helper and the store stays unset rather than faked.
      }
      environment.env.NODE_ENV = 'test'
      environment.env.PACT_TEST_DB_FILE = databaseFile
      environment.env.PACT_E2E_ROOT = directory
      environment.env.PACT_TEST_SYSTEM_LOCALE = 'en'
      if (options.measureIpcTraffic) {
        if (realProtected)
          throw new Error('IPC performance fixtures cannot authorize real provider generation')
        environment.env.PACT_E2E_IPC_NONCE = randomBytes(32).toString('hex')
      }
      const codexAppServerPath = options.codexAppServer
        ? await writeCodexAppServer(
            directory,
            options.codexAppServer,
            options.codexSkills ?? [],
            options.sessionTitles,
            options.codexModels,
          )
        : undefined
      const claudeSdkPath = options.claudeConversation
        ? await writeClaudeSdkFixture(
            directory,
            options.claudeConversation,
            options.claudeResolvedModel,
            options.sessionTitles,
          )
        : undefined
      let agyPath: string | undefined
      const effectivePair: readonly [RuntimeAgentId, RuntimeAgentId] = options.activePair ?? [
        'codex',
        'claude',
      ]
      if (mode === 'real') {
        claudePath = configuration!.claudePath
        codexPath = configuration!.codexPath
        agyPath = environment.agyPath ?? configuration!.agyPath
        if (effectivePair.includes('claude') && !claudePath) {
          throw new Error('A Claude executable is required for the selected activePair')
        }
        if (effectivePair.includes('agy') && !agyPath) {
          throw new Error('An Antigravity executable is required for the selected activePair')
        }
        if (options.transportFault) {
          transport = await writeNativeTransportFault(directory, codexPath, options.transportFault)
          codexPath = transport.executablePath
        }
      } else {
        ;[claudePath, codexPath, agyPath] = await Promise.all([
          writeCli(directory, 'claude', options.claude ?? 'ready', undefined, claudeSdkPath),
          writeCli(directory, 'codex', options.codex ?? 'ready', codexAppServerPath),
          writeAgyCli(
            directory,
            options.agy ?? (options.agyConversation ? 'ready' : 'authentication_required'),
            options.agyConversation,
          ),
        ])
      }
      if (options.skipDatabaseOpen !== true) {
        const database = await PactDatabase.open({ filePath: databaseFile, migrationsFolder })
        try {
          if (claudePath) {
            database.runtimePreparationRepository.saveSelectedExecutablePath('claude', claudePath)
          }
          database.runtimePreparationRepository.saveSelectedExecutablePath('codex', codexPath)
          if (agyPath) {
            database.runtimePreparationRepository.saveSelectedExecutablePath('agy', agyPath)
          }
          if (options.firstUse !== true) {
            database.defaultSessionSettingsRepository.save({
              lead: { agentId: effectivePair[0], model: null, effort: null },
              roles: [defaultBuiltInAdvisorRole(effectivePair[1])],
            })
          }
        } finally {
          database.close()
        }
      }
      // An owner deadline limits leaked fixtures even if a caller never reaches its finally.
      timeout = setTimeout(() => {
        void dispose().catch(() => undefined)
      }, 15 * 60_000)
      timeout.unref()
      if (creationCancelled) throw new Error('E2E fixture construction was cancelled')
      return {
        mode,
        directory,
        databaseFile,
        claudeHome: environment.claudeHome,
        codexHome: environment.codexHome,
        geminiHome: environment.geminiHome,
        cliPaths: {
          ...(claudePath ? { claude: claudePath } : {}),
          codex: codexPath,
          ...(agyPath ? { agy: agyPath } : {}),
        },
        configurationFingerprint: configuration?.configurationFingerprint ?? null,
        redactDiagnostic: redact,
        readTransportFacts: () => {
          if (!transport || disposed)
            throw new Error('No live transport instrumentation belongs to this fixture')
          return readTransportFacts(transport)
        },
        controlTransportFault: async (action) => {
          if (!transport || disposed)
            throw new Error('No live transport instrumentation belongs to this fixture')
          const path = transport.controlPath + '.next'
          await writeFile(
            path,
            JSON.stringify({
              armed: action === 'arm',
              action: action === 'arm' ? 'hold' : action,
              generation: ++controlGeneration,
            }),
            { mode: 0o600 },
          )
          await rename(path, transport.controlPath)
        },
        openCodexClient: (originator = 'pact') =>
          trackOperation(async () => {
            if (mode !== 'real' || disposed)
              throw new Error('Owned native clients require a live real fixture')
            if (nativeClients.size >= 2)
              throw new Error('A real fixture owns at most two auxiliary Native clients')
            const client = await NativeRpc.create(
              configuration!.codexPath,
              directory,
              {
                ...codexProcessEnvironment(undefined, environment.env),
                CODEX_INTERNAL_ORIGINATOR_OVERRIDE: originator,
              },
              {
                group: new OwnedProcessGroup({
                  startupObservationMs: 2_000,
                  ...(windowsProcessScope ? { windows: windowsProcessScope.configuration } : {}),
                }),
                onReleased: () => nativeClients.delete(client),
              },
            )
            nativeClients.add(client)
            await client.initialize()
            if (disposed) throw new Error('E2E fixture is disposed')
            return client
          }),
        readConfigurationModels: () => configuration?.models ?? { claude: null, codex: null },
        runNativeCommand: (agentId, args) =>
          trackOperation(async () => {
            if (disposed) throw new Error('E2E fixture is disposed')
            if (args.length > 16 || args.some((arg) => arg.length > 4096))
              throw new Error('Native probe arguments exceed their bound')
            const executable =
              agentId === 'claude' ? claudePath : agentId === 'agy' ? agyPath : codexPath
            if (!executable) {
              throw new Error(`No executable configured for ${agentId}`)
            }
            if (process.platform === 'win32') {
              if (commandOwners >= 2 || launchCount >= 64)
                throw new Error('Windows command ownership capacity exceeded')
              commandOwners++
              launchCount++
              let owner: WindowsLaunchOwner | undefined
              try {
                owner = await prepareLaunch(executable, 15_000, true)
                if (disposed) {
                  await releaseLaunch(owner)
                  throw new Error('E2E fixture is disposed')
                }
                const deadline = performance.now() + 15_000
                owner.armStartup(deadline)
                unlaunchedOwners.delete(owner)
                const result = await boundedCommand(
                  owner.executablePath,
                  args,
                  directory,
                  environment.env,
                  redact,
                  deadline,
                )
                await releaseLaunch(owner)
                return result
              } finally {
                if (!owner) commandOwners--
              }
            }
            return boundedCommand(executable, args, directory, environment.env, redact)
          }),
        createProjectDirectory: (name, git = true) =>
          trackOperation(async () => {
            if (disposed) throw new Error('E2E fixture is disposed')
            const projectDirectory = resolve(directory, name)
            const local = relative(directory, projectDirectory)
            if (!local || local.startsWith('..') || isAbsolute(local))
              throw new Error('Project must belong to the fixture')
            await mkdir(projectDirectory, { recursive: true, mode: 0o700 })
            if (git) {
              const result = await boundedCommand(
                'git',
                ['init', '--quiet', projectDirectory],
                directory,
                environment.env,
                redact,
              )
              if (result.exitCode !== 0)
                throw new Error(`Owned Git initialization failed: ${result.stderr}`)
            }
            return await realpath(projectDirectory)
          }),
        launch: (extraEnvironment = {}) =>
          trackOperation(async () => {
            if (disposed) throw new Error('E2E fixture is disposed')
            if (apps.size > 0 || launchingApp)
              throw new Error('One fixture owns at most one live Electron app')
            launchingApp = true
            try {
              if (appOwner) {
                await releaseLaunch(appOwner)
                appOwner = undefined
              }
              const permitted = new Set([
                'PACT_TEST_APPEARANCE_WRITE_FAILURE',
                'PACT_TEST_DIRECTORY_READ_DELAY',
                'PACT_TEST_DIRECTORY_FAIL_ONCE',
                ...(realProtected ? [] : ['PACT_TEST_RECOVERY_RUN_ID', 'PACT_TEST_SYSTEM_LOCALE']),
              ])
              for (const key of Object.keys(extraEnvironment)) {
                if (permitted.has(key)) continue
                if (!['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'ANTIGRAVITY_GEMINI_DIR'].includes(key))
                  throw new Error('Test environment cannot override provider or isolation state')
                if (extraEnvironment[key] === environment.env[key]) continue
                // oxlint-disable-next-line eslint/no-await-in-loop -- Validate each alias before any app launches; both path reads run together.
                const aliases = await Promise.all([
                  realpath(extraEnvironment[key]!),
                  realpath(environment.env[key]!),
                ])
                if (aliases[0] !== aliases[1])
                  throw new Error('Test environment cannot change native storage roots')
              }
              // Test discovery imports this fixture without needing an Electron installation.
              const electronModule: unknown = requireFromDesktop('electron')
              if (typeof electronModule !== 'string')
                throw new TypeError('The Electron package did not return an executable path')
              const electronExecutable = electronModule
              if (process.platform === 'win32') {
                if (launchCount >= 64) throw new Error('Windows fixture launch capacity exceeded')
                launchCount++
                appOwner = await prepareLaunch(electronExecutable, 15 * 60_000)
              }
              const currentOwner = appOwner
              if (disposed) {
                if (currentOwner) await releaseLaunch(currentOwner)
                throw new Error('E2E fixture is disposed')
              }
              const startupDeadline = performance.now() + 30_000
              currentOwner?.armStartup(startupDeadline)
              if (currentOwner) unlaunchedOwners.delete(currentOwner)
              const app = await electron
                .launch({
                  executablePath: currentOwner?.executablePath ?? electronExecutable,
                  args: [resolve(desktopRoot, 'out/main/index.js')],
                  cwd: desktopRoot,
                  env: { ...environment.env, ...extraEnvironment },
                  timeout: currentOwner ? remainingStartupTime(startupDeadline) : 30_000,
                })
                .catch((error: unknown) => {
                  // Preserve sanitized launch and bounded control facts without a raw cause.
                  throw new Error(
                    redact(
                      `${error instanceof Error ? error.message : 'Electron launch failed'}${currentOwner ? `; job control=${JSON.stringify(currentOwner.diagnostic())}` : ''}`,
                    ),
                  )
                })
              apps.add(app)
              app.once('close', () => {
                apps.delete(app)
                failedAppClosures.delete(app)
              })
              try {
                if (disposed) throw new Error('E2E fixture is disposed')
                if (currentOwner) {
                  const receipt = await within(
                    currentOwner.started,
                    remainingStartupTime(startupDeadline),
                    'Windows Job start receipt exceeded caller deadline',
                  )
                  const identityRequest = app.evaluate(() => process.pid)
                  // Dispatch can itself cross the deadline; closing the app must still settle this request.
                  void identityRequest.catch(() => undefined)
                  const mainPid = await within(
                    identityRequest,
                    remainingStartupTime(startupDeadline),
                    'Electron Main identity exceeded caller deadline',
                  )
                  if (receipt.generation !== currentOwner.generation || receipt.pid !== mainPid)
                    throw new Error('Electron Main does not match its authenticated Job generation')
                }
                await app.firstWindow({ timeout: 15_000 })
                const paths = await app.evaluate(({ app: runningApp }) => ({
                  userData: runningApp.getPath('userData'),
                  sessionData: runningApp.getPath('sessionData'),
                  temp: runningApp.getPath('temp'),
                }))
                for (const [actual, expected] of [
                  [paths.userData, environment.userDataDirectory],
                  [paths.sessionData, environment.sessionDataDirectory],
                  [paths.temp, environment.temporaryDirectory],
                ]) {
                  // macOS canonicalizes /var to /private/var; compare real paths below.
                  // oxlint-disable-next-line eslint/no-await-in-loop -- Each actual process path is validated before returning the app.
                  if ((await realpath(actual!)) !== (await realpath(expected!)))
                    throw new Error('Electron escaped its owned data profile')
                }
                if (credentialStore) {
                  const guardBudget = Math.min(5_000, remainingStartupTime(startupDeadline))
                  await within(
                    credentialStore.install(app),
                    guardBudget,
                    'Owned credential guard did not settle',
                  )
                }
                await app.evaluate(({ BrowserWindow, screen }) => {
                  const secondary = screen
                    .getAllDisplays()
                    .find((display) => display.id !== screen.getPrimaryDisplay().id)
                  const window = BrowserWindow.getAllWindows()[0]
                  if (!secondary || !window) return
                  const bounds = window.getBounds(),
                    area = secondary.workArea
                  const width = Math.min(bounds.width, area.width),
                    height = Math.min(bounds.height, area.height)
                  window.setBounds({
                    width,
                    height,
                    x: area.x + Math.max(0, Math.floor((area.width - width) / 2)),
                    y: area.y + Math.max(0, Math.floor((area.height - height) / 2)),
                  })
                })
                return app
              } catch (error) {
                await app.close().catch(() => {
                  failedAppClosures.add(app)
                  if (disposed) lateAppCloseFailed = true
                })
                // oxlint-disable-next-line eslint/preserve-caught-error -- A raw nested launch error may contain credentials; expose only the sanitized message.
                throw new Error(
                  redact(error instanceof Error ? error.message : 'Isolated app launch failed'),
                )
              }
            } finally {
              launchingApp = false
            }
          }),
        async captureUiFailure(info) {
          if (realProtected) throw new Error('Real Provider fixtures cannot export Renderer state')
          const current = [...apps]
          if (current.length !== 1)
            throw new Error('No unique owned Electron window for diagnostics')
          const page = await current[0]!.firstWindow({ timeout: 2000 })
          const facts = await page.evaluate(() => {
            return {
              schemaVersion: 1,
              readyState: document.readyState,
              visibility: document.visibilityState,
              width: Math.min(innerWidth, 1600),
              height: Math.min(innerHeight, 1000),
              focusedTag: document.activeElement?.tagName ?? null,
              dialogs: document.querySelectorAll('[role="dialog"]').length,
              alerts: document.querySelectorAll('[role="alert"]').length,
              composers: document.querySelectorAll('[role="combobox"][aria-label="Message"]')
                .length,
              busy: document.querySelectorAll('[aria-busy="true"]').length,
              createButtons: [...document.querySelectorAll('button')]
                .filter((button) => button.textContent?.trim() === 'Create Session')
                .map((button) => ({ disabled: button.disabled })),
            }
          })
          const bytes = Buffer.from(JSON.stringify(facts))
          if (bytes.length > 4096 || facts.width < 1 || facts.height < 1)
            throw new Error('Electron failure state exceeded its bound')
          const state = info.outputPath('electron-state.json')
          await writeFile(state, bytes, { flag: 'wx', mode: 0o600 })
          await info.attach('electron-failure-state', {
            path: state,
            contentType: 'application/json',
          })
          const screenshot = info.outputPath('electron-failure.png')
          await page.screenshot({
            path: screenshot,
            scale: 'css',
            clip: { x: 0, y: 0, width: facts.width, height: facts.height },
            timeout: 2000,
          })
          await info.attach('electron-failure-screen', {
            path: screenshot,
            contentType: 'image/png',
          })
        },
        appJobDiagnostic: () => appOwner?.diagnostic(),
        observeWindowsProcessTree: (rootPid: number, deadlineAt: number) =>
          appOwner
            ? appOwner.observeProcessTree(rootPid, deadlineAt)
            : Promise.reject(new WindowsProcessTreeError('query')),
        dispose,
        readCodexFacts: async () => {
          if (mode === 'real')
            throw new Error('Synthetic protocol counters are not real CLI evidence')
          return JSON.parse(await readFile(join(directory, 'codex-app-server-state.json'), 'utf8'))
        },
        readClaudeFacts: async () => {
          if (mode === 'real')
            throw new Error('Synthetic protocol counters are not real CLI evidence')
          return JSON.parse(await readFile(join(directory, 'claude-sdk-state.json'), 'utf8'))
        },
        readAgyFacts: async () => {
          if (mode === 'real')
            throw new Error('Synthetic protocol counters are not real CLI evidence')
          return JSON.parse(await readFile(join(directory, 'agy-acp-state.json'), 'utf8'))
        },
      }
    } catch (error) {
      try {
        await dispose()
      } catch (cleanup) {
        // oxlint-disable-next-line eslint/preserve-caught-error -- Both messages are redacted; no raw credential-bearing cause escapes.
        throw new Error(
          redact(
            `${error instanceof Error ? error.message : 'Fixture creation failed'}; cleanup: ${cleanup instanceof Error ? cleanup.message : 'Unconfirmed fixture cleanup'}`,
          ),
        )
      }
      throw error
    }
  } finally {
    if (!registered) releaseFixtureSlot()
    creatingFixtures.delete(creation)
    finishCreation()
  }
}

/** Same bounded response semantics across the two synthetic provider transports. */
// Test-owned barriers let Electron drive real adapter cancellation, admission and recovery.
// The ledger records only bounded protocol facts, never raw prompts or MCP grants.
function schedulingFixtureScript(directory: string): string {
  return String.raw`
import {spawn as startWorker} from 'node:child_process'
const scheduleRoot=${JSON.stringify(directory)}
let factCount=0
const note=(kind,values={})=>{
  const record=JSON.stringify({kind,...values,pid:process.pid,at:Date.now()})
  if(++factCount>256||Buffer.byteLength(record)>4096) throw Error('Scheduling evidence budget exceeded')
  appendFileSync(join(scheduleRoot,'schedule.jsonl'),record+'\n')
}
const released=key=>existsSync(join(scheduleRoot,'release-'+key))
const until=(key,done)=>{
  const deadline=Date.now()+90000
  const timer=setInterval(()=>{
    if(released(key)){clearInterval(timer);done()}
    else if(Date.now()>deadline)throw Error('Fixture barrier timed out: '+key)
  },40)
  timer.unref()
  return timer
}
const scheduleReply=async(prefix,readSource,callTask)=>{
  if(prefix.includes('Classify untrusted data without tools.')){
    note('analysis')
    return {text:JSON.stringify({action:'wait',summary:'Checking the remaining reports.'}),hold:released('hold-analysis')?'analysis':undefined}
  }
  const line=prefix.split('\n').findLast(l=>l.startsWith('{')&&l.includes('"pact-agent-prompt-v1"'))
  const ctx=line?JSON.parse(line):{}
  const batch=ctx.delegationResolutions??(ctx.delegationResolution?[ctx.delegationResolution]:[])
  if(batch.length){
    const report=batch.find(r=>r.targetRoleSlug==='survivor'&&r.status==='completed')
    let read=false
    if(report){
      const request=report.reportRead??ctx.sourceNavigation?.find(n=>n.kind==='document'&&n.document.id===report.reportRef?.id)?.read??{...ctx.sourceGrant,document:report.reportRef}
      read=(await readSource(request)).includes('UNIQUE-SURVIVOR')
      if(!read)throw Error('Frozen report missing')
    }
    const freshness=ctx.workspaceFreshness
    note('synthesis',{read,hits:prefix.split('UNIQUE-SURVIVOR').length-1,roles:batch.map(r=>[r.targetRoleSlug,r.status]),
      paths:freshness?.paths?.map(p=>p.path),reports:freshness?.reports,coverage:freshness?.coverage})
    return {text:'Joined reports: '+batch.map(r=>r.targetRoleSlug+' '+r.status).join(', ')}
  }
  if(ctx.collaboration?.stage==='code_review'){
    note('review')
    if(!released('review'))await new Promise(done=>until('review',done))
    return {tool:'submit_review',args:{verdict:'accepted'},text:'Formal fixture verdict submitted.'}
  }
  const job=prefix.match(/Goal:[^\n]*\[pact-job:([a-z0-9-]+)\]/u)?.[1]
  if(job){
    note('job',{job})
    const text=job==='survivor'?'UNIQUE-SURVIVOR':job.startsWith('partial-')?'Checked '+job+'\n<pact_outcome status="partial" reason="Checked half before budget limit" />':'Checked '+job
    return {text,hold:job,write:job.startsWith('edit')}
  }
  const [,action,arg]=prefix.match(/\[pact-test:([a-z-]+)(?::([a-z0-9,-]+))?\]/u)??[]
  note('instruction',{action,arg})
  if(action==='pong')return {text:'Cross-session target replied.'}
  if(action==='send-parent'){
    return {tool:'send_parent_message',args:{message:'Keep the IPC boundary strict.'+(arg?' ['+arg+']':'')},text:'Sent takeaway to main chat.'}
  }
  if(action==='send-session'){
    return {tool:'send_session_message',args:{targetSessionId:arg,message:'Cross-session ping [pact-test:pong]'},text:'Dispatched cross-session ping.'}
  }
  if(action==='modify-hold'){
    const fileName=arg&&arg!=='s1'?'edit-'+arg+'.txt':'session-a.txt'
    return {fileChange:{name:fileName,content:'from-'+(arg||'session-a')+'\n'},hold:arg,text:'Held edit settled '+arg}
  }
  if(action==='probe-cli'){
    return {probeCli:true,text:'CLI probe pending'}
  }
  if(action==='hold'){
    return {text:'Held turn settled '+arg,hold:arg}
  }
  if(action==='fan'||action==='fan-gate'||action==='fan-bg'||action==='edit'||action==='background'){
    const jobs=arg.split(',')
    return {tools:jobs.map((job,index)=>({tool:'delegate_role',args:{roleSlug:action==='fan'||action==='fan-gate'||action==='fan-bg'?job:'writer',goal:'Check [pact-job:'+job+']',doneCriteria:'Report '+job,...(action==='fan-gate'&&index===0?{deliveryMode:'on_result'}:{})}})),
      background:action==='background'?arg:action==='fan-bg'?jobs[0]:undefined,text:'Dispatched '+arg}
  }
  if(action==='cancel'){
    const list=await callTask('list_active_tasks',{})
    const target=list.tasks.find(t=>t.targetRoleSlug===arg)
    if(!target)throw Error('Expected active task')
    const result=await callTask('cancel_task',{taskId:target.taskId,executionVersion:target.executionVersion,reason:'Scope narrowed'})
    note('cancel',{id:target.taskId,count:list.tasks.length,status:result.status})
    return {text:'Cancellation requested for '+arg}
  }
  if(action==='modify')return {fileChange:{name:process.platform==='win32'?'file-notes.ts':'file:notes.ts',content:'export const changed = true\n'},text:'Updated colon file.'}
  if(action==='html'){
    const content='<!doctype html><html><body><div id="payload">'+'x'.repeat(65536-7)+'<b>FLUSHED</b></div></body></html>'
    return {fileChange:{name:'preview.html',content},text:'\x60\x60\x60html preview\n'+content+'\n\x60\x60\x60'}
  }
  return {text:'Foreground reply '+(arg??'ready')}
}
note('actor')
`
}

const collaborationFixtureScript = `
const fixturePrompt = prefix => {
  const line=prefix.split('\\n').findLast(line=>line.startsWith('{')&&line.includes('"sourceGrant"'))
  if(!line)throw Error('Missing frozen fixture prompt')
  return JSON.parse(line)
}
const collaborationReport = async (prefix, facts, transport) => {
  const context=fixturePrompt(prefix),reference=context.collaboration,auth=context.collaborationAuthorization
  if(!reference||!auth||!context.sourceGrant)throw Error('Missing frozen collaboration authorization')
  const read=request=>transport({...context.sourceGrant,...request})
  const task=typeof reference.task==='string'?reference.task:await read({document:reference.task})
  if(reference.plan?.document)await read({document:reference.plan.document})
  if(auth.reviewScopeRef)await read({document:auth.reviewScopeRef})
  const plan='1. Keep cancellation with its owner. 2. Verify Stop and restart. 3. Review the resulting code.'
  const questions=[{prompt:'Which cancellation scope should change?',selection:'single',options:[{label:'Current request'},{label:'All pending requests'}]}]
  const firstQuestion=reference.stage==='plan'&&!reference.plan&&!reference.openMode&&(task.includes('unclear')||task.trim()==='/plan')
  if((reference.stage==='plan'||reference.stage==='reply')&&reference.kind==='plan'&&auth.actor===reference.owner) {
    if(task.includes('missing native plan'))return {text:'The native plan was not published.'}
    if(firstQuestion)return {tool:'submit_input_result',args:{outcome:'needs_user',questions},text:'Choose the cancellation scope before preparing the plan.'}
    return {plan,text:'The complete plan is ready for independent review.'}
  }
  if(reference.stage==='plan_review'&&task.includes('reviewer decision')&&!facts.askedReviewerQuestion){facts.askedReviewerQuestion=true;return {tool:'submit_review',args:{verdict:'needs_user',questions},text:'The reviewer needs your cancellation scope decision.'}}
  if(reference.stage==='plan_review')return {tool:'submit_review',args:{verdict:'accepted'},text:'The plan covers cancellation ownership and restart. Accepted.'}
  if(reference.stage==='code_review') {
    facts.reviewCount=(facts.reviewCount??0)+1
    const verdict=facts.reviewCount===1?'changes_requested':'accepted'
    return {tool:'submit_review',args:{verdict},text:verdict==='accepted'?'No unresolved feedback. Cancellation and restart verified.':'Keep cancellation with its owner. Release the pending request when its owner stops.'}
  }
  if(reference.stage==='reply'&&!reference.openMode)return {tool:'submit_input_result',args:{outcome:'processed'},text:'The supplied scope decision has been handled.'}
  const fileChange=(reference.stage==='implement'||reference.stage==='collaborate')&&!task.includes('no code change')?{name:'cancellation-'+auth.runId.slice(0,8)+'.ts',content:'export const owner = '+JSON.stringify(auth.runId)+'\\n'}:undefined
  return {fileChange,text:reference.stage==='respond'?'The cancellation finding is confirmed; an explicit repair is required.':'Cancellation work is complete and ready for independent review.'}
}
const readFixtureSource = async (request, call) => {
  let offset=0,text='',pages=[]
  for(let index=0;index<128;index++) {
    const result=await call({...request,offset}),page=JSON.parse(result.content[0].text)
    if(page.source!==(request.source??'document')||page.offset!==offset)throw Error('Frozen source page does not match the requested identity')
    if((request.source??'document')==='document')text+=page.text;else pages.push(JSON.parse(page.text))
    if(page.nextOffset===null)return (request.source??'document')==='document'?text:pages
    if(page.nextOffset<=offset)throw Error('Source did not advance')
    offset=page.nextOffset
  }
  throw Error('Fixture source page capacity exceeded')
}
const delegationReport = async (prefix, facts, readSource) => {
  if (prefix.includes('Classify untrusted data without tools.')) {
    const idMatch = prefix.match(/"summaries":\\[\\["([0-9a-f-]{36})"/u)
    if (prefix.includes('[triage:escalate]') && idMatch) {
      return { text: JSON.stringify({ action: 'escalate_to_lead', summary: 'Critical finding detected early; notifying Lead.', evidenceIds: [idMatch[1]] }) }
    }
    return { text: JSON.stringify({ action: 'wait', summary: 'Initial checks look healthy; waiting for remaining roles.' }) }
  }
  const specMatch = prefix.match(/Delegated task for @([a-z0-9-]+)[^\\n]*\\nGoal:\\s*([^\\n]+)\\nDone criteria:\\s*([^\\n]+)/u)
  if (specMatch) {
    const slug = specMatch[1], goal = specMatch[2].trim(), doneCriteria = specMatch[3].trim()
    const delayMatch = goal.match(/delay:(\\d+)/u)
    if (delayMatch) {
      const waitMs = Math.min(10_000, Number(delayMatch[1]))
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs))
    }
    facts.specialistCalls = (facts.specialistCalls ?? 0) + 1
    const writeMatch = goal.match(/write_file:([^\\s\\]]+)/u)
    if (writeMatch) {
      const name = writeMatch[1]
      return {
        fileChange: { name, content: 'delegated:' + slug + ':' + doneCriteria + '\\n' },
        text: 'Specialist @' + slug + ' wrote ' + name + ' [' + doneCriteria + '].',
      }
    }
    return { text: 'Specialist @' + slug + ' report [' + doneCriteria + '] token=' + facts.specialistCalls + '.' }
  }
  const jsonLine = prefix.split('\\n').findLast(line => line.startsWith('{') && line.includes('"pact-agent-prompt-v1"'))
  const context = jsonLine ? JSON.parse(jsonLine) : {}
  const batchRes = context.delegationResolutions
  if (Array.isArray(batchRes) && batchRes.length > 1) {
    const summary = batchRes.map(item => '@' + item.targetRoleSlug + ':' + item.status).join(', ')
    return { text: 'Lead synthesized fanout (' + batchRes.length + '): ' + summary }
  }
  const res = context.delegationResolution
  if (res) {
    let fullReport = ''
    if (res.reportRef && context.sourceGrant) {
      fullReport = await readSource({ ...context.sourceGrant, document: res.reportRef })
    }
    const chainMatch = String(res.doneCriteria ?? '').match(/^chain:(\\d+)\\|step:(\\d+)\\|(.+)$/u)
    if (res.status === 'completed' && chainMatch && Number(chainMatch[2]) < Number(chainMatch[1])) {
      const total = Number(chainMatch[1]), nextStep = Number(chainMatch[2]) + 1, task = chainMatch[3]
      return {
        tool: 'delegate_role',
        args: {
          roleSlug: res.targetRoleSlug,
          goal: task + ' [step ' + nextStep + '/' + total + ']',
          doneCriteria: 'chain:' + total + '|step:' + nextStep + '|' + task,
        },
        text: 'Delegating step ' + nextStep + '/' + total + ' to @' + res.targetRoleSlug + '.',
      }
    }
    const stepLabel = chainMatch ? chainMatch[2] + '/' + chainMatch[1] : '1/1'
    if (res.status !== 'completed') {
      return { text: 'Lead finished directly after @' + res.targetRoleSlug + ' was ' + res.status + ' (' + stepLabel + ').' }
    }
    const changed = (res.workspaceChanges?.files ?? []).map(file => file.path).join(',')
    return {
      text: 'Lead synthesized @' + res.targetRoleSlug + ' (' + stepLabel + '): ' + (fullReport || res.summary || 'ok') + (changed ? ' [files:' + changed + ']' : ''),
    }
  }
  const fanoutMatch = prefix.match(/\\[fanout:([a-z0-9,-]+)\\|([^\\]]+)\\]/u)
  if (fanoutMatch) {
    const slugs = fanoutMatch[1].split(',').map(s => s.trim()).filter(Boolean)
    const task = fanoutMatch[2].trim()
    return {
      tools: slugs.map((slug, index) => ({
        tool: 'delegate_role',
        args: {
          roleSlug: slug,
          goal: task + ' [branch ' + (index + 1) + '/' + slugs.length + ']',
          doneCriteria: 'fanout:' + slugs.length + '|branch:' + (index + 1) + '|' + slug,
        },
      })),
      text: 'Dispatched parallel read-only fan-out to ' + slugs.length + ' roles.',
    }
  }
  const initMatch = prefix.match(/\\[delegate:([a-z0-9-]+)\\|chain:(\\d+)\\|([^\\]]+)\\]/u)
  if (initMatch) {
    const slug = initMatch[1], total = initMatch[2], task = initMatch[3]
    return {
      tool: 'delegate_role',
      args: {
        roleSlug: slug,
        goal: task + ' [step 1/' + total + ']',
        doneCriteria: 'chain:' + total + '|step:1|' + task,
      },
      text: 'Delegating step 1/' + total + ' to @' + slug + '.',
    }
  }
  return { text: 'Direct Lead reply.' }
}
`

/** Synthetic stream-json transport only; never loads real native settings, Hooks or a model. */
async function writeClaudeSdkFixture(
  directory: string,
  scenario: NonNullable<RuntimeFixtureOptions['claudeConversation']>,
  resolvedModel = 'custom-fixture-one[1m]',
  sessionTitles = false,
): Promise<string> {
  const path = join(directory, 'claude-sdk-fixture.mjs')
  const source = `import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync, appendFileSync, mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
${scenario === 'scheduling' ? schedulingFixtureScript(directory) : ''}
${collaborationFixtureScript}
const scenario = ${JSON.stringify(scenario)}
const sessionTitles = ${JSON.stringify(sessionTitles)}
const resolvedModel = ${JSON.stringify(resolvedModel)}
const forkScenario = scenario.startsWith('fork_')
const statePath = ${JSON.stringify(join(directory, 'claude-sdk-state.json'))} + (scenario==='scheduling'?'.'+process.pid:'')
const arg = (name) => { const equal = process.argv.find((value) => value.startsWith(name + '=')); if (equal) return equal.slice(name.length + 1); const index = process.argv.indexOf(name); return index >= 0 ? process.argv[index + 1] : undefined }
const fallbackSessionId = arg('--session-id') ?? arg('--resume') ?? randomUUID()
const permissionMode = arg('--permission-mode') ?? 'default'
let model = arg('--model') ?? 'opus'
let effort = arg('--effort') ?? 'high'
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
const lines = createInterface({ input: process.stdin })
const inputIterator = lines[Symbol.asyncIterator]()
const facts = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : { count: 0, reviewCount: 0 }
const persist = () => writeFileSync(statePath, JSON.stringify(facts))
process.once('uncaughtException',error=>{facts.fixtureError=String(error.message).slice(0,512);persist();process.stderr.write(facts.fixtureError+'\\n');process.exit(1)})
let collaborationPrefix = '', sdkServers = [], sdkHooks = {}
if (forkScenario && arg('--resume')) { (facts.resumes ??= []).push(fallbackSessionId); persist() }
const sdkControl = async request => {
  const requestId=randomUUID();send({type:'control_request',request_id:requestId,request})
  for(;;){const line=await inputIterator.next();if(line.done)throw Error('SDK transport ended');const reply=JSON.parse(line.value)
    if(reply.type==='control_response'&&reply.response.request_id===requestId){if(reply.response.subtype==='error')throw Error(reply.response.error);return reply.response.response}
    if(reply.type==='control_request')send({type:'control_response',response:{subtype:'success',request_id:reply.request_id,response:{}}})
  }
}
const pactServer = () => sdkServers.find(name=>/^pact_(?:lead|specialist_|peer)/u.test(name))
const sdkCall = async (name,args,meta) => {
  const own=pactServer()
  if(!own)throw Error('Missing Pact MCP server in Claude fixture')
  const call=async message=>(await sdkControl({subtype:'mcp_message',server_name:own,message})).mcp_response
  sdkCall.ready ??= new Set()
  if(!sdkCall.ready.has(own)){await call({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'pact-fixture',version:'1'}}});await call({jsonrpc:'2.0',method:'notifications/initialized'});sdkCall.ready.add(own)}
  const response=await call({jsonrpc:'2.0',id:randomUUID(),method:'tools/call',params:{name,arguments:args,...(meta?{_meta:meta}:{})}})
  if(!response?.result)throw Error('Source MCP call failed')
  return response.result
}
const sdkSource = request => readFixtureSource(request,args=>sdkCall('read_collaboration_source',args))
const nativePlan = async (sessionId, promptId, plan) => {
  const cwd=realpathSync(process.cwd()), project=join(process.env.CLAUDE_CONFIG_DIR,'projects',cwd.replace(/[^a-z0-9]/giu,'-'))
  mkdirSync(project,{recursive:true})
  const transcript=join(project,sessionId+'.jsonl'),path=join(process.env.CLAUDE_CONFIG_DIR,'plans','fixture-'+sessionId+'.md')
  // Continued native planning roots retain the real Session ancestry.
  let parent=existsSync(transcript)?readFileSync(transcript,'utf8').trim().split('\\n').filter(Boolean).map(line=>JSON.parse(line)).at(-1)?.uuid??null:null
  const append=record=>{const entry={...record,sessionId,cwd,timestamp:new Date().toISOString(),parentUuid:parent};appendFileSync(transcript,JSON.stringify(entry)+'\\n');parent=entry.uuid}
  append({type:'user',uuid:promptId,promptId,message:{role:'user',content:'Native planning request'}})
  append({type:'attachment',uuid:randomUUID(),attachment:{type:'plan_mode',isSubAgent:false,planFilePath:path}})
  const id=randomUUID(),args={file_path:path,content:plan}
  append({type:'assistant',uuid:randomUUID(),message:{id:randomUUID(),role:'assistant',content:[{type:'tool_use',id,name:'Write',input:args}]}})
  const hook=async(event,toolId,name,input,response)=>{for(const group of sdkHooks[event]??[])for(const callback of group.hookCallbackIds??[])await sdkControl({subtype:'hook_callback',callback_id:callback,tool_use_id:toolId,input:{hook_event_name:event,session_id:sessionId,prompt_id:promptId,cwd,transcript_path:transcript,tool_name:name,tool_use_id:toolId,tool_input:input,...(response?{tool_response:response}:{})}})}
  await hook('PreToolUse',id,'Write',args)
  mkdirSync(join(process.env.CLAUDE_CONFIG_DIR,'plans'),{recursive:true});writeFileSync(path,plan)
  const receipt={filePath:path,content:plan,userModified:false}
  append({type:'user',uuid:randomUUID(),toolUseResult:receipt,message:{role:'user',content:[{type:'tool_result',tool_use_id:id,content:'Plan written',is_error:false}]}})
  await hook('PostToolUse',id,'Write',args,receipt)
  const exitId=randomUUID()
  append({type:'assistant',uuid:randomUUID(),message:{id:randomUUID(),role:'assistant',content:[{type:'tool_use',id:exitId,name:'ExitPlanMode',input:{}}]}})
  await hook('PreToolUse',exitId,'ExitPlanMode',{})
  await sdkControl({subtype:'can_use_tool',tool_name:'ExitPlanMode',tool_use_id:exitId,input:{}})
}
const nativeWrite = async (sessionId, promptId, fileChange) => {
  const cwd=realpathSync(process.cwd()), filePath=join(cwd,fileChange.name), id=randomUUID(), args={file_path:filePath,content:fileChange.content}
  const hook=async(event,toolId,name,input,response)=>{for(const group of sdkHooks[event]??[])for(const callback of group.hookCallbackIds??[])await sdkControl({subtype:'hook_callback',callback_id:callback,tool_use_id:toolId,input:{hook_event_name:event,session_id:sessionId,prompt_id:promptId,cwd,transcript_path:'',tool_name:name,tool_use_id:toolId,tool_input:input,...(response?{tool_response:response}:{})}})}
  await hook('PreToolUse',id,'Write',args)
  writeFileSync(filePath,fileChange.content)
  const receipt={type:'create',filePath,content:fileChange.content,originalFile:null,userModified:false}
  await hook('PostToolUse',id,'Write',args,receipt)
}
for (;;) {
  const line=await inputIterator.next();if(line.done)break
  const message = JSON.parse(line.value)
  if (message.type === 'control_request') {
    if (message.request.subtype === 'initialize') { collaborationPrefix = message.request.appendSystemPrompt ?? ''; sdkServers = message.request.sdkMcpServers ?? []; sdkHooks=message.request.hooks??{} }
    if ((scenario === 'background_task' || scenario === 'scheduling') && message.request.subtype === 'stop_task') {
      const stoppedTaskId = message.request.task_id ?? 'bg-work-1'
      facts.stoppedTasks = [...(facts.stoppedTasks ?? []), stoppedTaskId]; persist()
      send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: {} } })
      send({ type: 'system', subtype: 'task_notification', session_id: fallbackSessionId, task_id: stoppedTaskId, status: 'stopped', summary: 'Background task stopped.' })
      continue
    }
    let response = { commands: [], agents: [], output_style: 'default', available_output_styles: ['default'], models: forkScenario ? [{ value: 'opus', displayName: resolvedModel, description: 'Synthetic alias', resolvedModel }] : [], account: {}, hooks_applied: true, current_permission_mode: permissionMode }
    if (scenario === 'scheduling' || scenario === 'background_task') response.hook_on_failure_supported = true
    if (forkScenario) {
      if (message.request.subtype === 'set_model') model = message.request.model
      if (message.request.subtype === 'apply_flag_settings') effort = message.request.settings.effortLevel ?? effort
      if (message.request.subtype === 'get_settings') {
        facts.settingsReads = (facts.settingsReads ?? 0) + 1; persist()
        response = { applied: { model: model === 'opus' ? resolvedModel : model, effort: scenario === 'fork_settings_once' && facts.settingsReads === 1 ? 'max' : effort } }
      }
    }
    send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response, pending_permission_requests: [], pending_user_dialog_requests: [] } })
  } else if (message.type === 'user') {
    const sessionId = message.session_id || fallbackSessionId
    send({ type: 'system', subtype: 'init', session_id: sessionId, uuid: randomUUID(), cwd: process.cwd(), tools: [], mcp_servers: [], model: 'claude-fixture', permissionMode, slash_commands: [], output_style: 'default', apiKeySource: 'none', claude_code_version: '2.1.358', skills: [], plugins: [] })
    // Native Skill metadata is a zero-query operation, not a Model Turn.
    if ((scenario === 'collaboration' || scenario === 'delegation' || scenario === 'scheduling' || sessionTitles) && message.message?.content === 'Pact native Skill metadata.') {
      facts.metadataReads = (facts.metadataReads ?? 0) + 1; persist()
      send({ type: 'result', subtype: 'success', session_id: sessionId, uuid: randomUUID(), user_message_uuid: message.uuid, user_message_uuids: [message.uuid], result: '', is_error: false, duration_ms: 0, duration_api_ms: 0, num_turns: 0, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, permission_denials: [], stop_reason: 'end_turn' })
      continue
    }
    const count = facts.count + 1
    facts.count = count; writeFileSync(statePath, JSON.stringify(facts))
    if (scenario !== 'delegation' && scenario !== 'background_task' && scenario !== 'scheduling') await new Promise((resolve) => setTimeout(resolve, 1800))
    if (scenario === 'background_task' && count === 1) {
      send({ type: 'system', subtype: 'task_started', session_id: sessionId, task_id: 'bg-work-1', description: 'Background audit job' })
    }
    if (sessionTitles) {
      const own = pactServer()
      const args = {title:'Title from the authorized Turn'}
      const metadataTool = 'mcp__'+own+'__publish_session_title'
      send({type:'assistant',session_id:sessionId,uuid:randomUUID(),parent_tool_use_id:'child',user_message_uuid:message.uuid,message:{id:randomUUID(),role:'assistant',type:'message',model:'claude-fixture',content:[{type:'tool_use',id:'child-title',name:metadataTool,input:{title:'Untrusted child title'}}],stop_reason:'tool_use',stop_sequence:null,usage:{input_tokens:0,output_tokens:0}}})
      send({type:'user',session_id:sessionId,uuid:randomUUID(),parent_tool_use_id:'child',message:{role:'user',content:[{type:'tool_result',tool_use_id:'child-title',content:'Child result',is_error:false}]}})
      const callId = 'title-'+count
      send({type:'assistant',session_id:sessionId,uuid:randomUUID(),parent_tool_use_id:null,user_message_uuid:message.uuid,message:{id:randomUUID(),role:'assistant',type:'message',model:'claude-fixture',content:[{type:'tool_use',id:callId,name:metadataTool,input:args}],stop_reason:'tool_use',stop_sequence:null,usage:{input_tokens:0,output_tokens:0}}})
      send({type:'user',session_id:sessionId,uuid:randomUUID(),parent_tool_use_id:null,message:{role:'user',content:[{type:'tool_result',tool_use_id:callId,content:'Title validated',is_error:false}]}})
    }
    let answer='Claude fixture response.'
    if (scenario === 'collaboration' || scenario === 'delegation' || scenario === 'scheduling') {
      const content=typeof message.message.content==='string'?message.message.content:message.message.content.filter(item=>item.type==='text').map(item=>item.text).join('\\n')
      const report = scenario === 'scheduling' ? await scheduleReply(collaborationPrefix+'\\n'+content,sdkSource) : scenario === 'delegation'
        ? await delegationReport(collaborationPrefix+'\\n'+content, facts, sdkSource)
        : await collaborationReport(collaborationPrefix+'\\n'+content, facts, sdkSource)
      if(report.plan)await nativePlan(sessionId,message.uuid,report.plan)
      if(report.fileChange)await nativeWrite(sessionId,message.uuid,report.fileChange)
      if(report.probeCli){
        const cwd=realpathSync(process.cwd())
        const rawDisallowed=arg('--disallowedTools')??arg('--disallowed-tools')??''
        const disallowedSet=new Set(rawDisallowed.split(/[,\\s]+/u).filter(Boolean))
        const runPreHook=async(toolName,toolInput)=>{
          const toolId=randomUUID()
          for(const group of sdkHooks.PreToolUse??[]){
            if(group.matcher&&!(new RegExp(group.matcher,'u').test(toolName)))continue
            for(const callback of group.hookCallbackIds??[]){
              const res=await sdkControl({subtype:'hook_callback',callback_id:callback,tool_use_id:toolId,input:{hook_event_name:'PreToolUse',session_id:sessionId,prompt_id:message.uuid,cwd,transcript_path:'',tool_name:toolName,tool_use_id:toolId,tool_input:toolInput}})
              if(res?.hookSpecificOutput?.permissionDecision==='deny')return true
            }
          }
          return false
        }
        const bashHookDenied=await runPreHook('Bash',{command:'echo ok'})
        const writeHookDenied=await runPreHook('Write',{file_path:join(cwd,'probe.txt'),content:'x'})
        let bashAllowed=!disallowedSet.has('Bash')&&!bashHookDenied
        if(bashAllowed&&permissionMode!=='bypassPermissions'){
          const reply=await sdkControl({subtype:'can_use_tool',tool_name:'Bash',tool_use_id:randomUUID(),input:{command:'echo ok'}})
          bashAllowed=reply?.behavior==='allow'
        }
        let writeBlocked=disallowedSet.has('Write')||writeHookDenied
        if(!writeBlocked&&permissionMode!=='bypassPermissions'){
          const reply=await sdkControl({subtype:'can_use_tool',tool_name:'Write',tool_use_id:randomUUID(),input:{file_path:join(cwd,'probe.txt'),content:'x'}})
          writeBlocked=reply?.behavior!=='allow'
        }
        const hasTempLockNotice=(collaborationPrefix+'\\n'+content).includes('Temporary checkout file-edit lock')
        note('cli-probe',{permissionMode,bashAllowed,writeBlocked,hasTempLockNotice})
        report.text='CLI probe: bash='+(bashAllowed?'allowed':'denied')+', write='+(writeBlocked?'blocked':'allowed')
      }
      const toolCalls = report.tools ?? (report.tool ? [{ tool: report.tool, args: report.args }] : [])
      for (const entry of toolCalls) {
        const own=pactServer(),id=randomUUID(),name='mcp__'+own+'__'+entry.tool
        send({type:'assistant',session_id:sessionId,uuid:randomUUID(),parent_tool_use_id:null,user_message_uuid:message.uuid,message:{id:randomUUID(),role:'assistant',type:'message',model:'claude-fixture',content:[{type:'tool_use',id,name,input:entry.args}],stop_reason:'tool_use',stop_sequence:null,usage:{input_tokens:0,output_tokens:0}}})
        const isHookAdmitted = entry.tool==='send_session_message'||entry.tool==='send_parent_message'||entry.tool==='create_session'||entry.tool==='organize_session'
        if(isHookAdmitted){
          const cwd=realpathSync(process.cwd())
          for(const group of sdkHooks.PreToolUse??[]){
            if(group.matcher&&!(new RegExp(group.matcher,'u').test(name)))continue
            for(const callback of group.hookCallbackIds??[])await sdkControl({subtype:'hook_callback',callback_id:callback,tool_use_id:id,input:{hook_event_name:'PreToolUse',session_id:sessionId,prompt_id:message.uuid,cwd,transcript_path:'',tool_name:name,tool_use_id:id,tool_input:entry.args}})
          }
        }
        const result=await sdkCall(entry.tool,entry.args,entry.tool==='delegate_role'||isHookAdmitted?{'claudecode/toolUseId':id}:undefined)
        send({type:'user',session_id:sessionId,uuid:randomUUID(),parent_tool_use_id:null,message:{role:'user',content:[{type:'tool_result',tool_use_id:id,content:result.content,is_error:result.isError??false}]}})
      }
      if(report.background){
        const task_id='task-'+report.background
        send({type:'system',subtype:'task_started',session_id:sessionId,task_id,description:'Scheduled check'})
        note('background',{job:report.background})
        until('bg-'+report.background,()=>{
          send({type:'system',subtype:'task_notification',session_id:sessionId,user_message_uuid:message.uuid,task_id,status:'completed',summary:'Check complete.'})
          const text='Background settled.'
          send({type:'assistant',session_id:sessionId,uuid:randomUUID(),parent_tool_use_id:null,message:{id:randomUUID(),role:'assistant',type:'message',model:'claude-fixture',content:[{type:'text',text}],stop_reason:'end_turn',stop_sequence:null,usage:{input_tokens:0,output_tokens:0}}})
          send({type:'result',subtype:'success',session_id:sessionId,uuid:randomUUID(),result:text,is_error:false,duration_ms:1,duration_api_ms:1,num_turns:1,total_cost_usd:0,usage:{input_tokens:0,output_tokens:0},modelUsage:{},permission_denials:[],stop_reason:'end_turn'})
        })
      }
      if(report.hold)await new Promise(done=>until(report.hold,done))
      answer=report.text;persist()
    }
    if (scenario === 'background_task') {
      answer = count === 1 ? 'Started background audit job.' : 'Follow-up answered while background active (#' + count + ').'
    }
    const failed = scenario === 'failure_once' && count === 1
    if (!failed) send({ type: 'assistant', session_id: sessionId, uuid: randomUUID(), parent_tool_use_id: null, user_message_uuid: message.uuid, message: { id: randomUUID(), role: 'assistant', type: 'message', model: 'claude-fixture', content: [{ type: 'text', text: answer }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } })
    send({ type: 'result', subtype: failed ? 'error_during_execution' : 'success', session_id: sessionId, uuid: randomUUID(), user_message_uuid: message.uuid, user_message_uuids: [message.uuid], result: failed ? '' : answer, errors: failed ? ['Fixture context window exceeded'] : [], is_error: failed, duration_ms: 1, duration_api_ms: 0, num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, permission_denials: [], stop_reason: 'end_turn' })
  }
}
`
  await writeFile(path, source)
  return path
}

async function writeCodexAppServer(
  directory: string,
  scenario: NonNullable<RuntimeFixtureOptions['codexAppServer']>,
  skills: NonNullable<RuntimeFixtureOptions['codexSkills']>,
  sessionTitles = false,
  models: NonNullable<RuntimeFixtureOptions['codexModels']> = [],
): Promise<string> {
  const path = join(directory, 'codex-app-server-fixture.mjs')
  const statePath = join(directory, 'codex-app-server-state.json')
  const persistSource =
    process.platform === 'win32'
      ? `${windowsFixtureRenameSource}\nconst persist = () => { const temporary = statePath + '.' + process.pid + '.tmp'; writeFileSync(temporary, JSON.stringify(state)); windowsFixtureRename(temporary, statePath) }`
      : "const persist = () => { const temporary = statePath + '.' + process.pid + '.tmp'; writeFileSync(temporary, JSON.stringify(state)); renameSync(temporary, statePath) }"
  const source = `import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

${scenario === 'scheduling' ? schedulingFixtureScript(directory) : ''}
${collaborationFixtureScript}
const scenario = ${JSON.stringify(scenario)}
const sessionTitles = ${JSON.stringify(sessionTitles)}
const skills = ${JSON.stringify(skills)}
const statePath = ${JSON.stringify(statePath)} + (scenario==='scheduling'?'.'+process.pid:'')
const lines = createInterface({ input: process.stdin })
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
let state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {}
state.reviewCount ??= 0; state.methods ??= []; state.modelStarts ??= []; state.threadStarts ??= 0; state.threads ??= {}; state.permissionDecisions ??= []; state.skillInputs ??= []
let approvalComplete
let pendingStop
${persistSource}
process.once('uncaughtException',error=>{state.fixtureError=String(error.message).slice(0,512);persist();process.stderr.write(state.fixtureError+'\\n');process.exit(1)})
const native = (id) => {
  if (state.threads[id]) return state.threads[id]
  const path = join(process.env.CODEX_HOME, 'sessions', createHash('sha256').update(id).digest('hex') + '.jsonl')
  if(scenario==='scheduling'&&existsSync(path+'.facts'))return state.threads[id]=JSON.parse(readFileSync(path+'.facts','utf8'))
  const thread = { items: [], turns: [], config: {}, status: 'idle', path, model: 'gpt-fixture', reasoningEffort: 'medium' }
  state.threads[id] = thread
  writeFileSync(path, [
    { type: 'session_meta', payload: { id } },
    { type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Synthetic native base instructions.' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions\\nSynthetic fixture only.' }, { type: 'input_text', text: '<environment_context>Fixture directory</environment_context>' }] } },
  ].map((record) => JSON.stringify(record) + '\\n').join(''))
  return thread
}
const recovered = (threadId) => {
  const clientId = state.clientId ?? process.env.PACT_TEST_RECOVERY_RUN_ID
  if (scenario !== 'lost_ack_recovered' || !clientId || threadId !== 'fixture-thread') return undefined
  return { id: 'fixture-recovered-turn', status: 'completed', startedAt: 1, completedAt: 2, durationMs: 1, error: null, items: [{ type: 'userMessage', id: 'fixture-recovered-user', clientId, content: [] }, { type: 'agentMessage', id: 'fixture-recovered-message', text: 'Recovered after lost ACK.' }] }
}
const page = (data, params) => {
  const ordered = params.sortDirection === 'desc' ? data.toReversed() : data
  const offset = Number(params.cursor ?? 0), count = params.limit ?? 25
  return { data: ordered.slice(offset, offset + count), nextCursor: offset + count < data.length ? String(offset + count) : null }
}
const threadView = (id) => { const row = native(id); return { id, name: row.name ?? null, path: row.path, status: { type: row.status }, model: row.model, reasoningEffort: row.reasoningEffort, ...(row.forkedFromId ? { forkedFromId: row.forkedFromId } : {}) } }

for await (const line of lines) {
  const request = JSON.parse(line)
  if (request.method) {
    if (state.methods.length >= 4096) throw new Error('Fixture request history budget exceeded.')
    state.methods.push(request.method); persist()
  }
  if (request.id === 'native-question' && !request.method) {
    if(request.result?.answers?.scope?.answers?.[0]!=='Current request')throw Error('Native answer was not delivered to its root')
    const finish=approvalComplete;approvalComplete=undefined;finish?.()
  }
  else if (request.id === 'session-scope-approval' && !request.method) {
    if (state.permissionDecisions.length >= 8) throw new Error('Fixture permission response budget exceeded.')
    state.permissionDecisions.push(request.result?.decision ?? 'error'); persist()
    const finish = approvalComplete; approvalComplete = undefined
    finish?.()
  }
  else if (request.method === 'initialize') send({ id: request.id, result: ['scheduling','delegation','background_stream'].includes(scenario) ? { userAgent: 'pact/0.180.0' } : {} })
  else if(request.method==='turn/interrupt' && scenario==='scheduling' && pendingStop){
    const stopped=pendingStop
    if(stopped.threadId!==request.params.threadId||stopped.turnId!==request.params.turnId)throw Error('Wrong stop target')
    clearInterval(stopped.timer);pendingStop=undefined
    note('interrupt',{job:stopped.job})
    // Hold the interrupt receipt too. An early ACK lets the cold adapter retire
    // the process before Fork preparation observes the pending interruption.
    if(stopped.job==='analysis'||stopped.job==='redundant')
      await new Promise(done=>until(stopped.job==='analysis'?'analysis':'exit-redundant',done).ref())
    send({id:request.id,result:{}})
    const end=()=>{
      native(stopped.threadId).status='idle'
      send({method:'turn/completed',params:{threadId:stopped.threadId,turn:{id:stopped.turnId,status:'interrupted'}}})
    }
    if(stopped.worker){
      stopped.worker.once('exit',end)
      until('exit-'+stopped.job,()=>stopped.worker.stdin.end())
    }else end()
  }
  else if (request.method === 'turn/interrupt' && (scenario === 'controlled_stop' || scenario === 'loop_breaker')) {
    if (!pendingStop || pendingStop.threadId !== request.params.threadId || pendingStop.turnId !== request.params.turnId) throw new Error('Stop targeted a different fixture task')
    const stop = pendingStop; pendingStop = undefined
    clearTimeout(stop.timer)
    clearInterval(stop.stream)
    const thread = native(stop.threadId)
    thread.status = 'idle'
    thread.turns.push({id:stop.turnId,status:'interrupted',startedAt:1,completedAt:2,durationMs:1,error:null})
    thread.items.push({turnId:stop.turnId,item:{type:'agentMessage',id:'fixture-message',text:stop.text}})
    persist()
    send({id:request.id,result:{}})
    send({method:'turn/completed',params:{threadId:stop.threadId,turn:{id:stop.turnId,status:'interrupted'}}})
  }
  else if (request.method === 'model/list') send({ id: request.id, result: { data: ${JSON.stringify(models)} } })
  else if (request.method === 'skills/list') send({ id: request.id, result: { data: [{ cwd: request.params.cwds?.[0] ?? process.cwd(), skills, errors: [] }] } })
  else if (request.method === 'config/read') send({ id: request.id, result: { config: { model: 'gpt-fixture', model_reasoning_effort: 'medium', approval_policy: 'on-request', approvals_reviewer: 'user', sandbox_mode: 'danger-full-access' } } })
  else if (request.method === 'thread/settings/update') {
    const params = request.params
    if ((scenario === 'collaboration' || scenario === 'delegation' || scenario === 'scheduling') && params.sandboxPolicy) native(params.threadId).policy = {approvalPolicy:params.approvalPolicy,approvalsReviewer:params.approvalsReviewer,sandbox:params.sandboxPolicy}
    if (params.model) native(params.threadId).model = params.model
    if (params.effort) native(params.threadId).reasoningEffort = params.effort
    persist()
    send({ id: request.id, result: {} })
    send({ method: 'thread/settings/updated', params: { threadId: params.threadId, threadSettings: { ...(params.model ? { model: params.model, effort: params.effort } : {}), approvalPolicy: params.approvalPolicy, approvalsReviewer: params.approvalsReviewer, sandboxPolicy: params.sandboxPolicy ?? (params.permissions === ':workspace' ? { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false } : params.permissions === ':read-only' ? { type: 'readOnly', networkAccess: false } : { type: 'dangerFullAccess' }), ...(params.permissions ? { activePermissionProfile: { id: params.permissions } } : {}) } } })
  }
  else if(scenario==='scheduling' && request.params?.threadId==='silent-cold' && ['thread/read','thread/turns/list','thread/items/list'].includes(request.method)){
    note('probe')
  }
  else if (request.method === 'thread/read' && scenario === 'native_context_recovery') {
    if (state.threads[request.params.threadId]) send({ id: request.id, result: { thread: threadView(request.params.threadId) } })
    else send({ id: request.id, error: { code: -32001, message: 'Unknown thread: native session not found' } })
  } else if (request.method === 'thread/read' && scenario !== 'retry_inspection_silent' && scenario !== 'complete_title_silent') {
    send({ id: request.id, result: { thread: threadView(request.params.threadId) } })
  } else if (request.method === 'thread/name/set') {
    native(request.params.threadId).name = request.params.name; persist()
    send({ id: request.id, result: {} })
    send({ method: 'thread/name/updated', params: { threadId: request.params.threadId, threadName: request.params.name } })
  } else if (request.method === 'thread/fork' && ['scheduling','fork_complete'].includes(scenario)) {
    const sourceId = request.params.threadId, parent = native(sourceId)
    if (request.params.excludeTurns !== true || request.params.deferGoalContinuation !== true || !parent.turns.some((turn) => turn.id === request.params.lastTurnId && turn.status === 'completed')) throw new Error('Fork fixture requires an exact completed cutoff and a bounded, deferred native response.')
    const childId = 'fixture-fork-' + ((state.forks ??= 0) + 1); state.forks += 1
    const child = native(childId)
    child.forkedFromId = sourceId; child.model = request.params.model; child.reasoningEffort = request.params.config?.model_reasoning_effort ?? 'medium'
    child.items = structuredClone(parent.items); child.turns = structuredClone(parent.turns)
    let rows = readFileSync(parent.path, 'utf8').trim().split('\\n').map((line) => JSON.parse(line))
    const cutoff = rows.findIndex((record) => record.type === 'event_msg' && record.payload.type === 'task_complete' && record.payload.turn_id === request.params.lastTurnId)
    if (cutoff < 0) throw new Error('Fork fixture cutoff is absent from its owned rollout.')
    rows = rows.slice(0, cutoff + 1)
    rows[0] = { type: 'session_meta', payload: { id: childId, history_mode: 'legacy', forked_from_id: sourceId } }
    writeFileSync(child.path, rows.map((record) => JSON.stringify(record) + '\\n').join('')); persist()
    if(scenario==='scheduling'){writeFileSync(child.path+'.facts',JSON.stringify({...child,config:{}}));note('fork',{cut:request.params.lastTurnId})}
    const forkSandbox = request.params.permissions === ':workspace' ? { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false } : request.params.sandbox === 'read-only' || request.params.permissions === ':read-only' ? { type: 'readOnly', networkAccess: false } : { type: 'dangerFullAccess' }
    send({ id: request.id, result: { thread: threadView(childId), model: child.model, reasoningEffort: child.reasoningEffort, approvalPolicy: request.params.approvalPolicy ?? 'on-request', approvalsReviewer: request.params.approvalsReviewer ?? 'user', sandbox: forkSandbox, ...(request.params.permissions ? { activePermissionProfile: { id: request.params.permissions } } : {}) } })
  } else if (request.method === 'thread/start' || request.method === 'thread/resume') {
    if (request.method === 'thread/resume' && request.params.excludeTurns !== true) throw new Error('Unbounded native resume fixture request.')
    if(scenario==='scheduling'&&request.method==='thread/resume'&&request.params.threadId==='occupied-reader'){
      note('occupied')
      send({id:request.id,error:{code:-32600,message:'thread occupied-reader already has an active writer'}})
      continue
    }
    if (scenario === 'writer_rejected_once' && request.method === 'thread/resume' && state.modelStarts.length === 1 && !state.writerRejected) {
      state.writerRejected = true; persist()
      await new Promise((resolve) => setTimeout(resolve, 1500))
      send({ id: request.id, error: { code: -32600, message: 'thread ' + request.params.threadId + ' already has an active writer' } })
      continue
    }
    const threadId = request.method === 'thread/resume' ? request.params.threadId : scenario==='scheduling' ? randomUUID() : scenario === 'native_context_recovery' ? 'rebuilt-thread' + (state.threadStarts ? '-' + state.threadStarts : '') : state.threadStarts || state.threads['fixture-thread'] ? 'fixture-thread-new-' + (state.threadStarts + 1) : 'fixture-thread'
    if (request.method === 'thread/start') state.threadStarts += 1
    native(threadId); persist()
    if (request.params.config) native(threadId).config = request.params.config
    const threadSandbox = request.params.permissions === ':workspace' ? { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false } : request.params.sandbox === 'read-only' || request.params.permissions === ':read-only' ? { type: 'readOnly', networkAccess: false } : { type: 'dangerFullAccess' }
    send({ id: request.id, result: { thread: threadView(threadId), model: native(threadId).model, reasoningEffort: native(threadId).reasoningEffort, approvalPolicy: request.params.approvalPolicy ?? 'on-request', approvalsReviewer: request.params.approvalsReviewer ?? 'user', sandbox: threadSandbox, ...(request.params.permissions ? { activePermissionProfile: { id: request.params.permissions } } : {}) } })
  } else if (request.method === 'thread/inject_items') {
    appendFileSync(native(request.params.threadId).path, request.params.items.map((payload) => JSON.stringify({ type: 'response_item', payload }) + '\\n').join('')); persist()
    send({ id: request.id, result: {} })
  } else if (request.method === 'thread/delete' && scenario === 'native_context_recovery') {
    send({ id: request.id, result: {} })
  } else if (request.method === 'turn/start') {
    const selectedSkills = request.params.input.filter((item) => item.type === 'skill').map(({name,path}) => ({name,path}))
    if (selectedSkills.length) {
      if (selectedSkills.length > 8 || state.skillInputs.length >= 8 || Buffer.byteLength(JSON.stringify(selectedSkills)) > 32 * 1024) throw new Error('Fixture Skill input capacity exceeded.')
      state.skillInputs.push(selectedSkills)
    }
    const threadId = request.params.threadId
    state.modelStarts.push(request.params.clientUserMessageId)
    const turnId = scenario==='scheduling'?randomUUID():state.modelStarts.length === 1 ? 'fixture-turn' : 'fixture-turn-' + state.modelStarts.length
    if(scenario==='scheduling')note('turn',{threadId,turnId,id:request.params.clientUserMessageId})
    native(threadId).status = 'active'; persist()
    if (scenario === 'lost_ack_recovered') {
      state.clientId = request.params.clientUserMessageId; native(threadId).status = 'idle'; persist()
      process.exit(1)
    } else if (scenario === 'lost_ack_absent_then_retry' && !state.attempts) {
      state.attempts = 1; native(threadId).status = 'notLoaded'; persist()
      process.exit(1)
    } else {
      send({ id: request.id, result: { turn: { id: turnId } } })
      // A cached app-server may deliver old notifications after the new ACK.
      send({ method: 'item/agentMessage/delta', params: { threadId, turnId: 'retired-turn', itemId: 'retired-output', delta: 'Retired output must never appear.' } })
      send({ method: 'turn/completed', params: { threadId, turn: { id: 'retired-turn', status: 'failed', error: 'temporary failure' } } })
      send({ method: 'error', params: { threadId, turnId: 'retired-turn', message: 'Retired failure' } })
      let text = scenario === 'lost_ack_absent_then_retry' ? 'New task after recovery.' : 'Bounded lifecycle response.'
      if (scenario === 'handoff_echo') {
        const prefix=request.params.input.filter(item=>item.type==='text').map(item=>item.text).join('\\n')
        const context=fixturePrompt(prefix)
        const own=Object.entries(native(threadId).config).find(([name,value])=>/^mcp_servers\\.pact_(?:lead|specialist_|peer)/u.test(name)&&value&&typeof value==='object'&&value.enabled!==false&&typeof value.url==='string')?.[1]
        const readSource=document=>readFixtureSource({...context.sourceGrant,document},async args=>{
          if(!own||!context.sourceGrant)throw Error('Missing frozen handoff source reader')
          const meta={threadId,'x-codex-turn-metadata':{thread_id:threadId,turn_id:turnId}}
          const callSource=async()=>await fetch(own.url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'read_collaboration_source',arguments:args,_meta:meta}}),signal:AbortSignal.timeout(5000)}).then(response=>response.json())
          let rpc=await callSource()
          for(let attempt=0;attempt<12&&rpc?.result?.isError;attempt++){
            await new Promise(resolve=>setTimeout(resolve,25))
            rpc=await callSource()
          }
          if(!rpc.result)throw Error('Handoff source MCP failed')
          return rpc.result
        })
        let received=''
        for(const entry of context.handoffContext??[]) {
          const content=entry.document?await readSource(entry.document):entry.content
          received+=(received?' | ':'')+entry.speaker+':'+content
          if(Buffer.byteLength(received)>512*1024)throw Error('Synthetic handoff echo exceeds its output budget')
        }
        text='Handoff received: '+received
      }
      const complete = () => {
        native(threadId).status = 'idle'
        if (scenario === 'native_title' && !native(threadId).name) native(threadId).name = 'Native auto title'
        if (['scheduling','fork_complete'].includes(scenario)) {
          const userInputText = request.params.input.filter((item) => item.type === 'text').map((item) => item.text).join('\\n')
          appendFileSync(native(threadId).path, [
            { type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } },
            { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: userInputText }] } },
            { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }, metadata: { client_authored: false } },
            { type: 'event_msg', payload: { type: 'task_complete', turn_id: turnId } },
          ].map((record) => JSON.stringify(record) + '\\n').join(''))
        }
        native(threadId).turns.push({ id: turnId, status: 'completed', startedAt: 1, completedAt: 2, durationMs: 1, error: null })
        native(threadId).items.push({ turnId, item: { type: 'userMessage', id: 'fixture-user', clientId: request.params.clientUserMessageId, content: [] } }, { turnId, item: { type: 'agentMessage', id: 'fixture-message', text } }); persist()
        if(scenario==='scheduling')writeFileSync(native(threadId).path+'.facts',JSON.stringify({...native(threadId),config:{}}))
        send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', id: 'fixture-message', text } } })
        send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
      }
      const turnInputText = request.params.input.filter((item) => item.type === 'text').map((item) => item.text).join('\\n')
      if (sessionTitles && !turnInputText.includes('[pact-test:no-title]')) {
        const entry = Object.entries(native(threadId).config).find(([name,value])=>/^mcp_servers\\.pact_(?:lead|specialist_|peer)/u.test(name)&&value&&typeof value==='object'&&value.enabled!==false&&typeof value.url==='string')
        const key = entry?.[0]
        const args = {title:'Title from the authorized Turn'}
        const rpc = await fetch(entry[1].url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:99,method:'tools/call',params:{name:'publish_session_title',arguments:args}}),signal:AbortSignal.timeout(5000)}).then(response=>response.json())
        send({method:'item/completed',params:{threadId,turnId,item:{id:'title-'+turnId,type:'mcpToolCall',server:key.slice('mcp_servers.'.length),tool:'publish_session_title',arguments:args,result:rpc.result,error:null,status:'completed'}}})
      }
      if (scenario === 'collaboration' || scenario === 'delegation' || scenario === 'scheduling') {
        const prefix = request.params.input.filter(item=>item.type==='text').map(item=>item.text).join('\\n')
        const own=Object.entries(native(threadId).config).find(([name,value])=>/^mcp_servers\\.pact_(?:lead|specialist_|peer)/u.test(name)&&value&&typeof value==='object'&&value.enabled!==false&&typeof value.url==='string')
        const call=async(name,args,meta)=>{const rpc=await fetch(own[1].url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:randomUUID(),method:'tools/call',params:{name,arguments:args,...(meta?{_meta:meta}:{})}}),signal:AbortSignal.timeout(5000)}).then(response=>response.json());if(!rpc.result)throw Error('Source MCP failed');return rpc.result}
        const turnMeta={threadId,'x-codex-turn-metadata':{thread_id:threadId,turn_id:turnId}}
        const readSource = request=>readFixtureSource(request,async args=>{
          let result=await call('read_collaboration_source',args,turnMeta)
          for(let attempt=0;attempt<12&&result.isError;attempt++){
            await new Promise(resolve=>setTimeout(resolve,25))
            result=await call('read_collaboration_source',args,turnMeta)
          }
          return result
        })
        const task=async(name,args)=>{
          const meta={...turnMeta,toolCallId:randomUUID()}
          let result=await call(name,args,meta)
          for(let i=0;name==='list_active_tasks'&&result.isError&&i<20;i++){
            await new Promise(done=>setTimeout(done,25));result=await call(name,args,meta)
          }
          if(result.isError)throw Error('Task control refused: '+name)
          send({method:'item/completed',params:{threadId,turnId,item:{id:meta.toolCallId,type:'mcpToolCall',server:own[0].slice('mcp_servers.'.length),tool:name,arguments:args,result,error:null,status:'completed'}}})
          return JSON.parse(result.content[0].text)
        }
        const report = scenario==='scheduling' ? await scheduleReply(prefix,readSource,task) : scenario === 'delegation'
          ? await delegationReport(prefix, state, readSource)
          : await collaborationReport(prefix, state, readSource)
        if(report.plan)send({method:'item/completed',params:{threadId,turnId,item:{id:'plan-'+turnId,type:'plan',text:report.plan}}})
        if(report.fileChange){const filePath=join(request.params.cwd??process.cwd(),report.fileChange.name);writeFileSync(filePath,report.fileChange.content);send({method:'item/completed',params:{threadId,turnId,item:{id:'fc-'+turnId,type:'fileChange',status:'completed',changes:[{path:filePath,kind:{type:'add'},diff:'@@ -0,0 +1,1 @@\\n+'+report.fileChange.content.trim()}]}}})}
        const toolCalls = report.tools ?? (report.tool ? [{ tool: report.tool, args: report.args }] : [])
        for (const [toolIndex, entry] of toolCalls.entries()) {
          const meta=entry.tool==='delegate_role'||entry.tool==='send_session_message'||entry.tool==='send_parent_message'||entry.tool==='create_session'?{threadId,toolCallId:randomUUID(),'x-codex-turn-metadata':{thread_id:threadId,turn_id:turnId}}:undefined
          let result=await call(entry.tool,entry.args,meta)
          if(entry.tool==='delegate_role'&&result.isError){
            for(let attempt=0;attempt<12&&result.isError;attempt++){
              await new Promise(resolve=>setTimeout(resolve,25))
              result=await call(entry.tool,entry.args,meta)
            }
          }
          if(entry.tool==='delegate_role'&&result.isError){
            throw Error('Fixture delegate_role failed: '+JSON.stringify(result.content))
          }
          send({method:'item/completed',params:{threadId,turnId,item:{id:'workflow-'+turnId+'-'+toolIndex,type:'mcpToolCall',server:own[0].slice('mcp_servers.'.length),tool:entry.tool,arguments:entry.args,result,error:null,status:'completed'}}})
        }
        text=report.text
        persist()
        if(report.hold){
          const job=report.hold
          let worker
          if(report.write){
            worker=startWorker(process.execPath,['-e', "require('node:fs').writeFileSync('writer.txt','partial edit\\\\n');process.stdin.resume();setTimeout(()=>process.exit(2),90000).unref()"],
              {cwd:request.params.cwd??process.cwd(),stdio:['pipe','ignore','ignore'],shell:false})
            note('worker',{job,child:worker.pid})
          }
          const finish=()=>{
            pendingStop=undefined
            if(!worker)return complete()
            worker.once('exit',()=>complete());worker.stdin.end()
          }
          const timer=until(job,finish)
          pendingStop={threadId,turnId,timer,job,worker,text}
        }else complete()
      } else if (scenario === 'native_question') {
        approvalComplete = complete
        setTimeout(()=>send({id:'native-question',method:'item/tool/requestUserInput',params:{threadId,turnId,itemId:'question-tool',questions:[{id:'scope',header:'Cancellation scope',question:'Which cancellation scope?',options:[{label:'Current request',description:'Stop this request only.'},{label:'All requests',description:'Stop every request.'}]}]}}),1000)
      } else if (scenario === 'session_permission_scope') {
        approvalComplete = complete
        send({ id: 'session-scope-approval', method: 'item/commandExecution/requestApproval', params: {
          threadId, turnId, itemId: 'scope-command', command: ['pnpm', 'test'], cwd: process.cwd(),
          availableDecisions: ['accept', { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['pnpm', 'test'] } }, { applyNetworkPolicyAmendment: { network_policy_amendment: { host: 'example.test', action: 'allow' } } }, 'acceptForSession', 'decline', 'cancel'],
        } })
      } else if (scenario === 'controlled_stop' && state.modelStarts.length === 1) {
        // One partial answer stays active until the actual Adapter's interrupt
        // request; model speed cannot close the UI's preparation window.
        const text = 'Controlled partial response remains visible.'
        const timer = setTimeout(()=>{state.fixtureError='Controlled Stop was not requested within 60 seconds';persist();process.exit(1)},60000)
        let chunks=0
        const stream=setInterval(()=>{
          const delta=' Stream '+(++chunks)+'.'
          pendingStop.text+=delta
          send({method:'item/agentMessage/delta',params:{threadId,turnId,itemId:'fixture-message',delta}})
          if(chunks===120)clearInterval(stream)
        },100)
        pendingStop = {threadId,turnId,text,timer,stream}
        send({method:'item/agentMessage/delta',params:{threadId,turnId,itemId:'fixture-message',delta:text}})
      } else if (scenario === 'background_stream') {
        if (turnInputText.includes('[pact-test:send-parent]') && !turnInputText.includes('Initial takeaway before title update')) {
          const own = Object.entries(native(threadId).config).find(([name,value])=>/^mcp_servers\\.pact_(?:lead|specialist_|peer)/u.test(name)&&value&&typeof value==='object'&&value.enabled!==false&&typeof value.url==='string')
          const args = {message:'Initial takeaway before title update'}
          const meta = {threadId,toolCallId:randomUUID(),'x-codex-turn-metadata':{thread_id:threadId,turn_id:turnId}}
          const rpc = await fetch(own[1].url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:randomUUID(),method:'tools/call',params:{name:'send_parent_message',arguments:args,_meta:meta}}),signal:AbortSignal.timeout(5000)}).then(response=>response.json())
          send({method:'item/completed',params:{threadId,turnId,item:{id:'parent-'+turnId,type:'mcpToolCall',server:own[0].slice('mcp_servers.'.length),tool:'send_parent_message',arguments:args,result:rpc.result,error:null,status:'completed'}}})
          text = 'Sent initial takeaway to main chat.'
          complete()
        } else {
          send({ method: 'item/reasoning/summaryTextDelta', params: { threadId, turnId, itemId: 'fixture-reasoning', delta: 'Reviewing current request.' } })
          let part=0,body=''
          const timer=setInterval(()=>{
            const delta='Part '+(++part)+' saved. '
            body+=delta
            send({method:'item/agentMessage/delta',params:{threadId,turnId,itemId:'fixture-message',delta}})
            if(part===60){
              clearInterval(timer)
              native(threadId).status='idle'
              native(threadId).turns.push({id:turnId,status:'completed',startedAt:1,completedAt:2,durationMs:1,error:null})
              const text=body+'\\n\\nBackground result complete.'
              native(threadId).items.push({turnId,item:{type:'userMessage',id:'fixture-user-'+turnId,clientId:request.params.clientUserMessageId,content:[]}},{turnId,item:{type:'agentMessage',id:'fixture-message',text}})
              persist()
              send({method:'item/completed',params:{threadId,turnId,item:{type:'agentMessage',id:'fixture-message',text}}})
              send({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed'}}})
            }
          },80)
        }
      } else if (scenario === 'shutdown_pending_delta') {
        send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'fixture-message', delta: 'Saved by the graceful shutdown flush.' } })
      } else if (scenario === 'retry_progress') {
        setTimeout(() => send({ method: 'item/reasoning/summaryTextDelta', params: { threadId, turnId, itemId: 'fixture-reasoning', delta: 'Reviewing the original request.' } }), 1_000)
        setTimeout(complete, 2_000)
      } else if (scenario === 'loop_breaker') {
        const promptText = request.params.input.filter((item) => item.type === 'text').map((item) => item.text).join('\\n')
        const cwd = request.params.cwd ?? process.cwd()
        const emitCommand = (index, command, exitCode) => {
          const itemId = 'cmd-' + turnId + '-' + index
          send({ method: 'item/started', params: { threadId, turnId, item: { id: itemId, type: 'commandExecution', command, cwd, status: 'inProgress' } } })
          send({ method: 'item/completed', params: { threadId, turnId, item: { id: itemId, type: 'commandExecution', command, cwd, status: exitCode === 0 ? 'completed' : 'failed', exitCode } } })
        }
        const waitGate = (fileName, onReady) => {
          const gatePath = join(cwd, fileName)
          const timer = setTimeout(() => {
            if (!pendingStop || pendingStop.turnId !== turnId) return
            clearInterval(stream); pendingStop = undefined; complete()
          }, 30_000)
          const stream = setInterval(() => {
            if (!existsSync(gatePath)) return
            clearTimeout(timer); clearInterval(stream)
            if (!pendingStop || pendingStop.turnId !== turnId) return
            pendingStop = undefined
            onReady()
          }, 40)
          pendingStop = { threadId, turnId, text, timer, stream }
        }
        if (promptText.includes('[loop:escalate5-autopause]')) {
          text = 'Escalated loop check.'
          for (let i = 1; i <= 5; i += 1) emitCommand(i, 'pnpm test auth', 1)
          waitGate('.loop-escalate-step6', () => {
            emitCommand(6, 'pnpm test auth', 1)
            waitGate('.loop-escalate-finish', () => complete())
          })
        } else if (promptText.includes('[loop:mild3-recover]')) {
          text = 'Recovered after mild command retry.'
          for (let i = 1; i <= 3; i += 1) emitCommand(i, 'pnpm test auth', 1)
          waitGate('.loop-mild3-release', () => {
            emitCommand(4, 'pnpm test auth', 0)
            complete()
          })
        } else if (promptText.includes('[loop:distinct4]')) {
          text = 'Exploratory checks completed.'
          for (let i = 1; i <= 4; i += 1) emitCommand(i, 'rg missing_symbol_' + i + ' src/', 1)
          waitGate('.loop-distinct4-release', () => complete())
        } else {
          text = 'Clean loop-breaker reply.'
          complete()
        }
      } else if (scenario === 'context_limit') {
        setTimeout(() => send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'failed', error: 'context window exceeded' } } }), 1_000)
      } else complete()
    }
  } else if (request.method === 'turn/steer') {
    const steerTurnId = request.params.expectedTurnId ?? pendingStop?.turnId ?? 'turn-1'
    note('steered', { threadId: request.params.threadId, turnId: steerTurnId })
    send({ id: request.id, result: { turnId: steerTurnId } })
  } else if (request.method === 'thread/turns/list' && scenario !== 'retry_inspection_silent') {
    if (request.params.itemsView !== 'notLoaded') throw new Error('Native metadata fixture requested hydrated Turns.')
    const recoveredTurn = recovered(request.params.threadId)
    send({ id: request.id, result: page(recoveredTurn ? [recoveredTurn] : native(request.params.threadId).turns, request.params) })
  } else if (request.method === 'thread/items/list' && scenario !== 'retry_inspection_silent') {
    const recoveredTurn = recovered(request.params.threadId)
    const items = recoveredTurn ? recoveredTurn.items.map((item) => ({ turnId: recoveredTurn.id, item })) : native(request.params.threadId).items
    send({ id: request.id, result: page(items.filter((entry) => !request.params.turnId || entry.turnId === request.params.turnId), request.params) })
  }
  // thread/read intentionally remains unanswered only in the title- and Retry-inspection-silence fixtures.
}
clearTimeout(pendingStop?.timer)
clearInterval(pendingStop?.stream)
`
  await writeFile(path, source)
  return path
}
