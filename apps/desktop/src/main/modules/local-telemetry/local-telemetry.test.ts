import { EventEmitter } from 'node:events'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  LOCAL_TELEMETRY_CONFIG_FILENAME,
  LOCAL_TELEMETRY_CONFIG_MAX_BYTES,
  LOCAL_TELEMETRY_DEFAULT_MODEL,
  LOCAL_TELEMETRY_DEFAULT_SHORTCUT,
  localTelemetryAnalysisEventSchema,
  localTelemetryCapturePromptSchema,
  type LocalTelemetryAnalysisEvent,
  type LocalTelemetryCapturePrompt,
} from '@pact/contracts'

import { buildAgyAnalysisArgs, parseAgyAnalysisOutput, READ_ONLY_AGY_SETTINGS_JSON } from './agy'
import {
  buildAnalyzerSpawnEnv,
  LocalTelemetryAnalyzer,
  resolveAnalysisSpawnSpec,
  type AnalyzerSpawnFn,
  type AnalysisExecutableResolution,
} from './analyzer'
import { loadLocalTelemetryConfig, toLocalTelemetryStatus } from './config'
import {
  LocalTelemetryController,
  pruneOwnedSnapshotDirectories,
  type CaptureTargetWindow,
} from './controller'

const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])

const tempRoots: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`))
  tempRoots.push(dir)
  return dir
}

function makeFakeWinStat(existingFiles: ReadonlySet<string>, existingDirs: ReadonlySet<string>) {
  return (target: string) => {
    if (existingFiles.has(target)) {
      return { isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false }
    }
    if (existingDirs.has(target)) {
      return { isFile: () => false, isDirectory: () => true, isSymbolicLink: () => false }
    }
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
  }
}

function makeFakeProcessFactory(pid = 4242) {
  let latest:
    | {
        readonly pid: number
        readonly emitter: EventEmitter
        readonly stdin: PassThrough
        readonly stdout: PassThrough
        readonly stderr: PassThrough
        readonly stdinText: () => string
        readonly kill: ReturnType<typeof vi.fn<(signal?: NodeJS.Signals | number) => boolean>>
        killed: boolean
      }
    | undefined
  const instances: NonNullable<typeof latest>[] = []
  const spawnMock = vi.fn<AnalyzerSpawnFn>((_cmd, _args, _opts) => {
    const emitter = new EventEmitter()
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const stdinChunks: Buffer[] = []
    stdin.on('data', (chunk: Buffer) => {
      stdinChunks.push(Buffer.from(chunk))
    })
    const kill = vi.fn<(signal?: NodeJS.Signals | number) => boolean>(() => true)
    const state = {
      pid: pid + instances.length,
      emitter,
      stdin,
      stdout,
      stderr,
      stdinText: () => Buffer.concat(stdinChunks).toString('utf8'),
      kill,
      killed: false,
    }
    latest = state
    instances.push(state)
    return {
      pid: state.pid,
      stdin,
      stdout,
      stderr,
      get killed() {
        return state.killed
      },
      kill,
      once(
        event: 'error' | 'close',
        listener:
          | ((error: Error) => void)
          | ((code: number | null, signal: NodeJS.Signals | null) => void),
      ) {
        emitter.once(event, listener)
        return this
      },
    }
  })
  return { spawnMock, getLatest: () => latest, getInstances: () => instances }
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('loadLocalTelemetryConfig (fail-closed gate)', () => {
  it('returns undefined when local-telemetry.json is absent', () => {
    const dataDir = makeTempDir('lt-missing')
    expect(loadLocalTelemetryConfig(dataDir)).toBeUndefined()
    expect(toLocalTelemetryStatus(undefined)).toEqual({
      enabled: false,
      analysisEnabled: false,
    })
  })

  it('returns undefined when enabled is false, JSON is invalid, file is oversized, or file is a symlink', () => {
    const dataDir = makeTempDir('lt-invalid')
    const configPath = join(dataDir, LOCAL_TELEMETRY_CONFIG_FILENAME)

    writeFileSync(configPath, JSON.stringify({ enabled: false }))
    expect(loadLocalTelemetryConfig(dataDir)).toBeUndefined()

    writeFileSync(configPath, '{not-json')
    expect(loadLocalTelemetryConfig(dataDir)).toBeUndefined()

    writeFileSync(configPath, ' '.repeat(LOCAL_TELEMETRY_CONFIG_MAX_BYTES + 10))
    expect(loadLocalTelemetryConfig(dataDir)).toBeUndefined()

    const realTarget = join(dataDir, 'other.json')
    writeFileSync(realTarget, JSON.stringify({ enabled: true }))
    rmSync(configPath)
    symlinkSync(realTarget, configPath)
    expect(loadLocalTelemetryConfig(dataDir)).toBeUndefined()
  })

  it('loads valid config with defaults without blocking on external dir sync stats', () => {
    const dataDir = makeTempDir('lt-valid')
    const repoDir = makeTempDir('lt-repo')
    const outputDir = join(dataDir, 'custom-reports')
    writeFileSync(
      join(dataDir, LOCAL_TELEMETRY_CONFIG_FILENAME),
      JSON.stringify({
        enabled: true,
        outputDir,
        analysis: { enabled: true, repoDir },
      }),
    )

    const loaded = loadLocalTelemetryConfig(dataDir)
    expect(loaded).toBeDefined()
    expect(loaded?.shortcut).toBe(LOCAL_TELEMETRY_DEFAULT_SHORTCUT)
    expect(loaded?.analysis.enabled).toBe(true)
    expect(loaded?.analysis.model).toBe(LOCAL_TELEMETRY_DEFAULT_MODEL)
    expect(loaded?.analysis.effort).toBeNull()
  })
})

describe('Codex snapshot analysis', () => {
  it('selects independent CLI options, preserves legacy AGY and rejects invalid configuration', () => {
    const repoDir = makeTempDir('lt-config')
    const load = (options: object) => {
      writeFileSync(
        join(repoDir, LOCAL_TELEMETRY_CONFIG_FILENAME),
        JSON.stringify({ enabled: true, analysis: { enabled: true, repoDir, ...options } }),
      )
      return loadLocalTelemetryConfig(repoDir)
    }
    const profiles = {
      agy: { model: 'gemini-test', effort: 'none' },
      codex: { model: 'gpt-test', effort: 'max' },
    }
    expect(load(profiles)?.analysis).toMatchObject({ agent: 'agy', ...profiles.agy })
    const selected = load({ ...profiles, agent: 'codex' })
    expect(selected?.analysis).toMatchObject({ agent: 'codex', ...profiles.codex })
    expect(toLocalTelemetryStatus(selected)).toMatchObject({
      analysisAgent: 'codex',
      analysisModel: 'gpt-test',
    })
    expect(load(profiles.agy)?.analysis).toMatchObject({ agent: 'agy', ...profiles.agy })
    expect(load({ ...profiles.agy, agent: 'codex' })?.analysis).toMatchObject({
      model: 'gpt-6.2-sol',
      effort: 'xhigh',
    })
    expect(load({ agent: 'codex' })?.analysis).toMatchObject({
      model: 'gpt-6.2-sol',
      effort: 'xhigh',
    })
    expect(load({ agent: 'unknown' })).toBeUndefined()
    expect(load({ codex: { model: '--other-option' } })).toBeUndefined()
    expect(load({ codex: { effort: 'none' } })).toBeUndefined()
    expect(load({ agy: { effort: 'ultra' } })).toBeUndefined()
  })

  it('keeps the Codex executor local and stops admission after unconfirmed macOS cleanup', async () => {
    const repoDir = makeTempDir('lt-codex-timeout')
    const events: LocalTelemetryAnalysisEvent[] = []
    const { spawnMock, getLatest } = makeFakeProcessFactory()
    const analyzer = new LocalTelemetryAnalyzer({
      platform: 'darwin',
      timeoutGraceMs: 0,
      killGraceMs: 10,
      env: { CODEX_EXEC_SERVER_URL: 'remote', codex_exec_server_noise_key: 'remote', PATH: 'keep' },
      resolveAnalysisExecutable: async () => ({ ok: true, executablePath: '/verified/codex' }),
      onEvent: (event) => events.push(event),
      spawnProcess: spawnMock,
      isProcessGroupAlive: () => false,
      signalProcessGroup: (_pid, signal) => {
        if (signal === 'SIGKILL') getLatest()?.emitter.emit('close', null, signal)
        return true
      },
    })
    const input = {
      snapshotId: 'active',
      snapshotDir: repoDir,
      repoDir,
      logsDir: repoDir,
      capturedAt: new Date().toISOString(),
      appVersion: '1',
      platform: 'darwin',
      arch: 'arm64',
      sessionId: null,
      category: null,
      note: '',
      screenshotFiles: [],
      sessionStateIncluded: false,
      analysis: {
        enabled: true,
        repoDir,
        agent: 'codex' as const,
        model: 'gpt-test',
        effort: null,
        timeoutSec: 0.2,
      },
    }
    analyzer.start(input)
    analyzer.start({ ...input, snapshotId: 'queued' })
    await vi.waitFor(() => expect(events.some((event) => event.status === 'timeout')).toBe(true))
    expect(events).toContainEqual(
      expect.objectContaining({ snapshotId: 'queued', errorCode: 'cancelled' }),
    )
    expect(spawnMock).toHaveBeenCalledTimes(1)
    expect(spawnMock.mock.calls[0]![2].env).toEqual({
      PATH: '/verified:keep:/opt/homebrew/bin:/usr/local/bin',
    })
    expect(analyzer.protectedSnapshotIds()).toEqual(new Set(['active']))
    expect(analyzer.start(input)).toEqual({ started: false, reason: 'busy' })
    analyzer.dispose()
  })

  it('passes only verified Windows CLI arguments and handles screenshot paths with spaces', () => {
    const input = {
      agent: 'codex' as const,
      model: 'gpt-test',
      effort: 'high' as const,
      snapshotDir: 'C:/My Data/snap',
      logsDir: 'C:/logs',
      screenshotFiles: ['01-window.png'],
    }
    const options = {
      platform: 'win32' as const,
      env: { SystemRoot: 'C:/Windows' },
      lstat: makeFakeWinStat(
        new Set(['C:\\Windows\\System32\\cmd.exe']),
        new Set(['C:\\Windows', 'C:\\Windows\\System32']),
      ),
      realpath: (path: string) => path,
    }
    const result = resolveAnalysisSpawnSpec('C:/Tools/codex.cmd', input, options)
    expect(result.ok && result.spec.args[3]).toContain('--image "C:\\My Data\\snap\\01-window.png"')
    const darwinResult = resolveAnalysisSpawnSpec(
      '/usr/local/bin/codex',
      { ...input, snapshotDir: '/tmp/My Data/snap', logsDir: '/tmp/logs' },
      { platform: 'darwin' },
    )
    expect(darwinResult.ok).toBe(true)
    if (!darwinResult.ok) throw new Error('Expected darwin Codex spawn spec to succeed')
    expect(darwinResult.spec.command).toBe('/usr/local/bin/codex')
    expect(darwinResult.spec.windowsVerbatimArguments).toBe(false)
    expect(darwinResult.spec.args).toContain('/tmp/My Data/snap/01-window.png')
    expect(
      resolveAnalysisSpawnSpec(
        'C:/Tools/codex.cmd',
        { ...input, snapshotDir: 'C:/foo&bar' },
        options,
      ).ok,
    ).toBe(false)
  })

  const start = { type: 'turn.started' }
  const message = { type: 'item.completed', item: { type: 'agent_message', text: '中文诊断报告' } }
  const warning = { type: 'item.completed', item: { type: 'error', message: 'config warning' } }
  const done = { type: 'turn.completed' }
  const tool = {
    type: 'item.completed',
    item: { type: 'command_execution', aggregated_output: 'tool output' },
  }
  it.each([
    {
      name: 'complete',
      lines: [{ type: 'thread.started', thread_id: 'temporary' }, start, tool, message, done],
      code: 0,
      error: null,
    },
    {
      name: 'startup and closing warnings',
      lines: [warning, start, message, warning, done],
      code: 0,
      error: null,
    },
    {
      name: 'fatal error',
      lines: [start, message, { type: 'error', message: 'failed' }, done],
      code: 0,
      error: 'cli_execution_failed',
    },
    {
      name: 'completed plan',
      lines: [
        start,
        { ...message, item: { ...message.item, phase: 'final_answer' } },
        { type: 'item.completed', item: { type: 'todo_list', items: [] } },
        done,
      ],
      code: 0,
      error: null,
    },
    {
      name: 'commentary only',
      lines: [start, { ...message, item: { ...message.item, phase: 'commentary' } }, done],
      code: 0,
      error: 'invalid_output',
    },
    {
      name: 'partial answer',
      lines: [start, { ...message, item: { ...message.item, phase: 'partial_answer' } }, done],
      code: 0,
      error: 'invalid_output',
    },
    {
      name: 'unknown phase',
      lines: [start, { ...message, item: { ...message.item, phase: 'unknown' } }, done],
      code: 0,
      error: 'invalid_output',
    },
    {
      name: 'unexpected MCP tool',
      lines: [start, { type: 'item.started', item: { type: 'mcp_tool_call' } }, message, done],
      code: 0,
      error: 'cli_execution_failed',
    },
    { name: 'missing completion', lines: [start, message], code: 0, error: 'invalid_output' },
    { name: 'tool only', lines: [start, tool, done], code: 0, error: 'invalid_output' },
    {
      name: 'draft followed by tool',
      lines: [start, message, tool, done],
      code: 0,
      error: 'invalid_output',
    },
    {
      name: 'malformed',
      lines: [start, message, done, 'broken'],
      code: 0,
      error: 'invalid_output',
    },
    {
      name: 'failed',
      lines: [start, message, { type: 'turn.failed', error: { message: 'failed' } }],
      code: 0,
      error: 'cli_execution_failed',
    },
    { name: 'exit failure', lines: [start, message, done], code: 1, error: 'cli_execution_failed' },
    {
      name: 'oversized',
      lines: [start, 'x'.repeat(512 * 1024 + 1), message, done],
      code: 0,
      error: 'output_too_large',
    },
  ])(
    'uses ephemeral Codex stdin and validates $name before committing',
    async ({ lines, code, error }) => {
      const repoDir = makeTempDir('lt-codex-repo')
      const snapshotDir = makeTempDir('lt-codex-snap')
      const events: LocalTelemetryAnalysisEvent[] = []
      const { spawnMock, getLatest } = makeFakeProcessFactory()
      const resolveCli = vi.fn<(agent: string) => Promise<AnalysisExecutableResolution>>(
        async () => ({
          ok: true as const,
          executablePath: '/verified/codex',
        }),
      )
      const analyzer = new LocalTelemetryAnalyzer({
        resolveAnalysisExecutable: resolveCli,
        onEvent: (event) => events.push(event),
        spawnProcess: spawnMock,
        isProcessGroupAlive: () => false,
        signalProcessGroup: () => true,
      })
      analyzer.start({
        snapshotId: 'snapshot-1',
        snapshotDir,
        repoDir,
        logsDir: repoDir,
        capturedAt: new Date().toISOString(),
        appVersion: '1',
        platform: 'darwin',
        arch: 'arm64',
        sessionId: null,
        category: null,
        note: 'test incident',
        screenshotFiles: ['01-window.png', '02-extra-1.png'],
        sessionStateIncluded: true,
        analysis: {
          enabled: true,
          repoDir,
          agent: 'codex',
          model: 'gpt-test',
          effort: 'xhigh',
          timeoutSec: 60,
        },
      })
      await vi.waitFor(() => expect(getLatest()).toBeDefined())
      expect(resolveCli).toHaveBeenCalledWith('codex')
      const [command, args, options] = spawnMock.mock.calls[0]!
      expect(command).toBe('/verified/codex')
      expect(options.shell).toBe(false)
      expect(options.cwd).toBe(realpathSync(repoDir))
      expect(args).toEqual(
        expect.arrayContaining([
          'exec',
          '--json',
          '--ephemeral',
          '--sandbox',
          'read-only',
          '--ignore-user-config',
          '--ignore-rules',
          'agents.enabled=false',
          'approval_policy=never',
          'web_search=disabled',
          'gpt-test',
          'model_reasoning_effort=xhigh',
        ]),
      )
      expect(args.slice(-5)).toEqual([
        '--image',
        join(snapshotDir, '01-window.png'),
        '--image',
        join(snapshotDir, '02-extra-1.png'),
        '-',
      ])
      expect(args).not.toContain('--add-dir')
      expect(args).not.toContain('--settings')
      expect(readdirSync(snapshotDir)).toEqual([])
      const proc = getLatest()!
      expect(proc.stdinText()).toContain('test incident')
      expect(proc.stdinText()).not.toContain('read_file')
      const bytes = Buffer.from(
        lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n'),
      )
      const split = Math.max(1, bytes.indexOf('中文') + 1)
      proc.stdout.write(bytes.subarray(0, split))
      proc.stdout.end(bytes.subarray(split))
      proc.stderr.end()
      proc.emitter.emit('close', code, null)
      await vi.waitFor(() => expect(events.at(-1)?.status).toBe(error ? 'failed' : 'completed'))
      expect(spawnMock).toHaveBeenCalledTimes(1)
      expect(events.at(-1)?.conversationId).toBeUndefined()
      expect(events.at(-1)?.errorCode ?? null).toBe(error)
      expect(readdirSync(snapshotDir)).toEqual(error ? [] : ['analysis.md'])
      const report = error ? '' : readFileSync(join(snapshotDir, 'analysis.md'), 'utf8')
      expect(report.includes('中文诊断报告')).toBe(!error)
      expect(report).not.toMatch(/tool output|temporary|agy -r/u)
      analyzer.dispose()
    },
  )
})

describe('LocalTelemetryAnalyzer', () => {
  it('builds stream-json sandboxed read-only agy args and hardened allow/deny permissions & Git env', () => {
    const args = buildAgyAnalysisArgs(
      {
        model: LOCAL_TELEMETRY_DEFAULT_MODEL,
        effort: null,
        timeoutSec: 600,
        snapshotDir: '/tmp/snap',
        logsDir: '/tmp/logs',
        conversationId: 'cid-resume-1',
      },
      'darwin',
    )
    expect(args).toEqual([
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--conversation',
      'cid-resume-1',
      '--model',
      'gemini-4-neon-high',
      '--add-dir',
      '/tmp/snap',
      '--add-dir',
      '/tmp/logs',
      '--settings',
      '/tmp/snap/analysis-settings.json',
      '--sandbox',
      '--disable-slash-commands',
    ])
    expect(args).not.toContain('--mode')
    expect(args).not.toContain('--print-timeout')

    const winArgs = buildAgyAnalysisArgs(
      {
        model: LOCAL_TELEMETRY_DEFAULT_MODEL,
        effort: null,
        timeoutSec: 600,
        snapshotDir: 'C:/Users/alice/snap',
        logsDir: 'C:/Users/alice/logs',
      },
      'win32',
    )
    const winSettingsIdx = winArgs.indexOf('--settings')
    expect(winSettingsIdx).toBeGreaterThan(-1)
    expect(winArgs[winSettingsIdx + 1]).toBe('C:\\Users\\alice\\snap\\analysis-settings.json')

    // Verify locked settings JSON enforces default non-turbo mode + pure built-in read-only deny rules (zero command allowlist).
    const parsedSettings: unknown = JSON.parse(READ_ONLY_AGY_SETTINGS_JSON)
    expect(parsedSettings).toMatchObject({
      agentMode: '',
      toolPermission: 'request-review',
    })
    const permissionsObj: unknown =
      parsedSettings && typeof parsedSettings === 'object'
        ? Reflect.get(parsedSettings, 'permissions')
        : undefined
    const rawAllow: unknown =
      permissionsObj && typeof permissionsObj === 'object'
        ? Reflect.get(permissionsObj, 'allow')
        : undefined
    const rawDeny: unknown =
      permissionsObj && typeof permissionsObj === 'object'
        ? Reflect.get(permissionsObj, 'deny')
        : undefined
    expect(rawAllow).toBeUndefined()
    expect(rawDeny).toEqual([
      'write_file(*)',
      'command(*)',
      'unsandboxed(*)',
      'mcp(*)',
      'read_url(*)',
      'execute_url(*)',
    ])

    const env = buildAnalyzerSpawnEnv({
      ELECTRON_RUN_AS_NODE: '1',
      CUSTOM_TELEMETRY_FLAG: 'keep-me',
    })
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined()
    expect(env.CUSTOM_TELEMETRY_FLAG).toBe('keep-me')
    expect(env.GIT_CONFIG_COUNT).toBeUndefined()
    expect(env.GIT_CONFIG_KEY_0).toBeUndefined()
  })

  it('executes exact validated Windows .exe or .cmd without silently swapping to unverified siblings', () => {
    const baseInput = {
      agent: 'agy' as const,
      screenshotFiles: [],
      model: LOCAL_TELEMETRY_DEFAULT_MODEL,
      effort: null,
      timeoutSec: 600,
      snapshotDir: 'C:\\Users\\alice\\reports\\snap1',
      logsDir: 'C:\\Users\\alice\\AppData\\Roaming\\Pact\\logs\\production',
    }

    const exeWin = resolveAnalysisSpawnSpec(
      'C:\\Users\\alice\\AppData\\Local\\agy\\bin\\agy.exe',
      baseInput,
      {
        platform: 'win32',
        env: { SystemRoot: 'C:\\Windows' },
      },
    )
    expect(exeWin.ok).toBe(true)
    if (!exeWin.ok) throw new Error('Expected validated Windows .exe spawn spec to succeed')
    expect(exeWin.spec.command).toBe('C:\\Users\\alice\\AppData\\Local\\agy\\bin\\agy.exe')
    expect(exeWin.spec.windowsVerbatimArguments).toBe(false)

    // Even when a sibling agy.exe exists next to a validated agy.cmd, MUST execute the validated agy.cmd.
    const cmdWin = resolveAnalysisSpawnSpec('C:\\Tools\\agy\\agy.cmd', baseInput, {
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows' },
      lstat: makeFakeWinStat(
        new Set(['C:\\Tools\\agy\\agy.exe', 'C:\\Windows\\System32\\cmd.exe']),
        new Set(['C:\\Windows', 'C:\\Windows\\System32']),
      ),
      realpath: (p: string) => p,
    })
    expect(cmdWin.ok).toBe(true)
    if (!cmdWin.ok) throw new Error('Expected Windows cmd wrapper resolution to succeed')
    expect(cmdWin.spec.command).toBe('C:\\Windows\\System32\\cmd.exe')
    expect(cmdWin.spec.windowsVerbatimArguments).toBe(true)
    expect(cmdWin.spec.args.slice(0, 3)).toEqual(['/d', '/s', '/c'])
    expect(cmdWin.spec.args[3]).toContain('C:\\Tools\\agy\\agy.cmd')
    expect(cmdWin.spec.args[3]).toContain('--output-format stream-json')
    expect(cmdWin.spec.args[3]).toContain('--sandbox')

    const unsafeWin = resolveAnalysisSpawnSpec('C:\\Tools\\bad&dir\\agy.cmd', baseInput, {
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows' },
      lstat: makeFakeWinStat(new Set(), new Set()),
    })
    expect(unsafeWin.ok).toBe(false)
  })

  it('prepends executable directory to PATH while preserving Windows Path casing and env sanitization', () => {
    const macEnv = buildAnalyzerSpawnEnv(
      {
        PATH: '/usr/bin:/bin:/usr/local/bin:/Users/alice/.nvm/versions/node/v24.18.1/bin/',
        ELECTRON_RUN_AS_NODE: '1',
        CODEX_EXEC_SERVER_URL: 'http://127.0.0.1:9999',
        KEEP_ME: 'ok',
      },
      'codex',
      {
        executablePath: '/Users/alice/.nvm/versions/node/v24.18.1/bin/codex',
        platform: 'darwin',
      },
    )
    expect(macEnv.ELECTRON_RUN_AS_NODE).toBeUndefined()
    expect(macEnv.CODEX_EXEC_SERVER_URL).toBeUndefined()
    expect(macEnv.KEEP_ME).toBe('ok')
    expect(macEnv.PATH?.split(':')).toEqual([
      '/Users/alice/.nvm/versions/node/v24.18.1/bin',
      '/usr/bin',
      '/bin',
      '/usr/local/bin',
      '/opt/homebrew/bin',
    ])

    const winEnv = buildAnalyzerSpawnEnv(
      {
        Path: 'C:\\Windows\\System32;C:\\Users\\alice\\AppData\\Roaming\\npm\\',
        PATH: 'C:\\Stale\\Duplicate',
        ELECTRON_RUN_AS_NODE: '1',
      },
      'codex',
      {
        executablePath: 'C:\\Users\\alice\\AppData\\Roaming\\npm\\codex.cmd',
        platform: 'win32',
      },
    )
    expect(winEnv.ELECTRON_RUN_AS_NODE).toBeUndefined()
    expect(winEnv.PATH).toBeUndefined()
    expect(winEnv.Path?.split(';')).toEqual([
      'C:\\Users\\alice\\AppData\\Roaming\\npm',
      'C:\\Windows\\System32',
    ])

    const ignoredRelative = buildAnalyzerSpawnEnv({ PATH: '/usr/bin:/bin' }, 'codex', {
      executablePath: 'relative/codex',
      platform: 'darwin',
    })
    expect(ignoredRelative.PATH).toBe('/usr/bin:/bin')
  })

  it.skipIf(process.platform === 'win32')(
    'runs a #!/usr/bin/env shebang CLI co-located with its interpreter under minimal GUI PATH',
    async () => {
      const root = makeTempDir('pact-telemetry-shebang')
      const binDir = join(root, 'nvm-bin')
      const repoDir = join(root, 'repo')
      const snapshotDir = join(root, 'snapshot')
      const logsDir = join(root, 'logs')
      mkdirSync(binDir, { recursive: true })
      mkdirSync(repoDir, { recursive: true })
      mkdirSync(snapshotDir, { recursive: true })
      mkdirSync(logsDir, { recursive: true })

      // Use a unique interpreter name that cannot exist in /usr/bin:/bin on macOS or Linux CI,
      // proving env resolves it solely via the prepended executable directory.
      const interpName = 'pact-test-node-interp'
      symlinkSync(process.execPath, join(binDir, interpName))
      const fakeCodexPath = join(binDir, 'codex')
      writeFileSync(
        fakeCodexPath,
        [
          `#!/usr/bin/env ${interpName}`,
          'process.stdin.resume();',
          'process.stdin.on("end", () => {',
          '  console.log(JSON.stringify({ type: "thread.started", thread_id: "t1" }));',
          '  console.log(JSON.stringify({ type: "turn.started" }));',
          '  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: "Root cause verified via co-located interpreter." } }));',
          '  console.log(JSON.stringify({ type: "turn.completed" }));',
          '});',
          '',
        ].join('\n'),
        { mode: 0o755 },
      )
      chmodSync(fakeCodexPath, 0o755)

      const events: LocalTelemetryAnalysisEvent[] = []
      const analyzer = new LocalTelemetryAnalyzer({
        resolveAnalysisExecutable: async () => ({ ok: true, executablePath: fakeCodexPath }),
        onEvent: (event) => {
          events.push(localTelemetryAnalysisEventSchema.parse(event))
        },
        env: { PATH: '/usr/bin:/bin' },
      })

      try {
        const result = analyzer.start({
          snapshotId: 'snap-shebang-path',
          snapshotDir,
          repoDir,
          logsDir,
          capturedAt: new Date().toISOString(),
          appVersion: '0.4.0',
          platform: process.platform,
          arch: process.arch,
          sessionId: null,
          category: 'stability',
          note: 'Verify minimal macOS GUI PATH resolves co-located node',
          screenshotFiles: [],
          sessionStateIncluded: false,
          analysis: {
            enabled: true,
            repoDir,
            agent: 'codex',
            model: 'gpt-6.2-sol',
            effort: 'high',
            timeoutSec: 30,
          },
        })
        expect(result).toEqual({ started: true, queued: false })
        await vi.waitFor(
          () => {
            expect(
              events.some(
                (event) =>
                  event.status === 'completed' ||
                  event.status === 'failed' ||
                  event.status === 'timeout',
              ),
            ).toBe(true)
          },
          { timeout: 10_000 },
        )
      } finally {
        analyzer.dispose()
      }

      const terminal = events.at(-1)
      expect(terminal?.status).toBe('completed')
      expect(existsSync(join(snapshotDir, 'analysis.md'))).toBe(true)
      expect(readFileSync(join(snapshotDir, 'analysis.md'), 'utf8')).toContain(
        'Root cause verified via co-located interpreter.',
      )
    },
  )

  it('strictly parses stream-json/NDJSON outputs, preserves conversationId, and separates external vs local errors', () => {
    expect(
      parseAgyAnalysisOutput(
        JSON.stringify({ conversation_id: 'cid-1', response: '### 1. Summary\nDone.' }),
      ),
    ).toEqual({
      ok: true,
      conversationId: 'cid-1',
      reportText: '### 1. Summary\nDone.',
    })

    // Strict JSON mode rejects plain non-JSON text instead of treating error banners as valid reports.
    expect(parseAgyAnalysisOutput('Plain markdown report')).toEqual({
      ok: false,
      error: 'Antigravity CLI emitted malformed or non-JSON output.',
      isExternalError: false,
    })

    // Terminal ERROR in NDJSON preserves conversationId.
    const ndjsonWithTerminalError = [
      JSON.stringify({ conversation_id: 'cid-2', response: 'Partial draft text' }),
      JSON.stringify({
        status: 'ERROR',
        error: 'model stream aborted',
        response: 'Partial draft text longer',
      }),
    ].join('\n')
    expect(parseAgyAnalysisOutput(ndjsonWithTerminalError)).toEqual({
      ok: false,
      conversationId: 'cid-2',
      error: 'model stream aborted',
      isExternalError: true,
    })

    // Complete result followed by trailing malformed non-JSON line MUST reject cleanly while keeping conversationId.
    const completeThenMalformed = [
      JSON.stringify({
        event: 'step_update',
        conversation_id: 'cid-trail',
        step_update: { step_type: 'agent_response', text_delta: 'short delta' },
      }),
      JSON.stringify({
        status: 'SUCCESS',
        response: '# Complete Full Diagnosis\nAll 6 sections intact.',
      }),
      'warning: transport closed after flush',
    ].join('\n')
    expect(parseAgyAnalysisOutput(completeThenMalformed)).toEqual({
      ok: false,
      conversationId: 'cid-trail',
      error: 'Antigravity CLI emitted malformed or non-JSON output.',
      isExternalError: false,
    })

    // Unsupported JSON root types (arrays / primitives) MUST be rejected.
    expect(parseAgyAnalysisOutput('["unexpected","array"]').ok).toBe(false)
    expect(parseAgyAnalysisOutput('[{"response":"nested"}]').ok).toBe(false)
    expect(parseAgyAnalysisOutput('null').ok).toBe(false)

    expect(parseAgyAnalysisOutput('{"conversation_id":"cid-1","response":"truncated').ok).toBe(
      false,
    )
    expect(parseAgyAnalysisOutput(JSON.stringify({ status: 'ERROR', error: 'quota' })).ok).toBe(
      false,
    )
    expect(parseAgyAnalysisOutput(JSON.stringify({ unknownField: 123 })).ok).toBe(false)

    // Headless denied_actions with empty response MUST surface conversationId and denied tool name explicitly.
    expect(
      parseAgyAnalysisOutput(
        JSON.stringify({
          conversation_id: 'cid-denied',
          status: 'SUCCESS',
          response: '',
          denied_actions: [{ action: 'command', display_name: 'Bash' }],
        }),
      ),
    ).toEqual({
      ok: false,
      conversationId: 'cid-denied',
      error: 'Antigravity CLI denied headless action(s): Bash.',
      isExternalError: true,
      softDenied: true,
    })

    // CLI print_timeout MUST preserve conversationId and timeout classification.
    expect(
      parseAgyAnalysisOutput(
        JSON.stringify({
          conversation_id: 'cid-timeout',
          status: 'ERROR',
          response: '',
          error: 'print timeout after 2m0s',
          finished_reason: 'print_timeout',
        }),
      ),
    ).toEqual({
      ok: false,
      conversationId: 'cid-timeout',
      error: 'print timeout after 2m0s',
      isTimeout: true,
      isExternalError: true,
    })
  })

  it('streams stdin prompt without writing analysis-prompt.md, decodes split UTF-8 chunks, recovers once via conversationId, and queues FIFO', async () => {
    const repoDir = makeTempDir('lt-analyzer-repo')
    const snapshotDir = makeTempDir('lt-analyzer-snap')
    const logsDir = makeTempDir('lt-analyzer-logs')
    const events: LocalTelemetryAnalysisEvent[] = []
    const { spawnMock, getLatest, getInstances } = makeFakeProcessFactory()

    // 1. Disabled agy in Settings refuses to spawn any CLI process.
    const disabledAnalyzer = new LocalTelemetryAnalyzer({
      resolveAnalysisExecutable: () =>
        Promise.resolve({ ok: false, reason: 'disabled', detail: 'Antigravity CLI is disabled.' }),
      onEvent: (event) => events.push(event),
      spawnProcess: spawnMock,
    })
    const baseStart = {
      snapshotId: '2026-12-14_01-02-03_abcd1234',
      snapshotDir,
      logsDir,
      repoDir,
      capturedAt: '2026-12-14T01:02:03.000Z',
      appVersion: '0.1.0',
      platform: 'darwin',
      arch: 'arm64',
      sessionId: null,
      category: 'multi_agent' as const,
      note: 'Fanout stalled',
      screenshotFiles: ['01-window.png'],
      sessionStateIncluded: true,
      analysis: {
        enabled: true,
        repoDir,
        agent: 'agy' as const,
        model: LOCAL_TELEMETRY_DEFAULT_MODEL,
        effort: null,
        timeoutSec: 120,
      },
    }
    disabledAnalyzer.start(baseStart)
    await vi.waitFor(() => expect(events.some((e) => e.status === 'failed')).toBe(true))
    expect(spawnMock).not.toHaveBeenCalled()
    disabledAnalyzer.dispose()
    events.length = 0

    // 2. Ready agy delivers prompt via stdin, queues FIFO second task, and decodes split 3-byte Chinese UTF-8 cleanly.
    const analyzer = new LocalTelemetryAnalyzer({
      resolveAnalysisExecutable: () =>
        Promise.resolve({ ok: true, executablePath: '/usr/local/bin/agy' }),
      onEvent: (event) => events.push(event),
      spawnProcess: spawnMock,
    })

    expect(analyzer.start(baseStart)).toEqual({ started: true, queued: false })
    const secondSnapDir = makeTempDir('lt-analyzer-snap2')
    expect(
      analyzer.start({
        ...baseStart,
        snapshotId: '2026-12-14_01-02-04_bbbb2222',
        snapshotDir: secondSnapDir,
      }),
    ).toEqual({ started: true, queued: true })

    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
    const [cmd, args, opts] = spawnMock.mock.calls[0]!
    expect(cmd).toBe('/usr/local/bin/agy')
    expect(args).toContain('--input-format')
    expect(args).toContain('stream-json')
    expect(args).toContain('--settings')
    expect(args).toContain('--sandbox')
    expect(args).toContain('gemini-4-neon-high')
    expect(opts.shell).toBe(false)
    const canonicalRepoDir = realpathSync(repoDir)
    expect(opts.cwd).toBe(canonicalRepoDir)

    const fakeProc = getLatest()!
    await vi.waitFor(() => expect(fakeProc.stdinText()).toContain('Fanout stalled'))
    // Send NDJSON result split byte-by-byte across multi-byte Chinese characters.
    const fullLine = `${JSON.stringify({
      event: 'result',
      result: {
        conversation_id: 'conv-abc-999',
        response: '### 1. 一句话结论\n中文多字节根因已确认。',
      },
    })}\n`
    const utf8Buf = Buffer.from(fullLine, 'utf8')
    for (let i = 0; i < utf8Buf.length; i += 2) {
      fakeProc.stdout.write(utf8Buf.subarray(i, Math.min(i + 2, utf8Buf.length)))
    }
    fakeProc.stdout.end()
    fakeProc.stderr.end()
    fakeProc.emitter.emit('close', 0, null)

    await vi.waitFor(() =>
      expect(
        events.some((e) => e.snapshotId === baseStart.snapshotId && e.status === 'completed'),
      ).toBe(true),
    )
    const completed = events.find((e) => e.status === 'completed')!
    expect(completed.conversationId).toBe('conv-abc-999')
    expect(completed.analysisFile).toBe(join(snapshotDir, 'analysis.md'))

    const markdown = readFileSync(join(snapshotDir, 'analysis.md'), 'utf8')
    expect(markdown).toContain(`cd "${canonicalRepoDir}" && agy -r conv-abc-999`)
    expect(markdown).toContain('中文多字节根因已确认')
    expect(markdown).not.toContain('\uFFFD')
    const stdinEnvelope: unknown = JSON.parse(fakeProc.stdinText().trim())
    expect(stdinEnvelope).toMatchObject({
      event: 'user',
      message: { content: expect.stringContaining(logsDir) },
    })
    expect(existsSync(join(snapshotDir, 'analysis-prompt.md'))).toBe(false)

    // Queued second task launches automatically after first completes; drain it cleanly.
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2))
    const queuedProc = getLatest()!
    queuedProc.stdout.end(
      JSON.stringify({ conversationId: 'conv-2', result: 'Queued analysis done.' }),
    )
    queuedProc.stderr.end()
    queuedProc.emitter.emit('close', 0, null)
    await vi.waitFor(() =>
      expect(
        events.some(
          (e) => e.snapshotId === '2026-12-14_01-02-04_bbbb2222' && e.status === 'completed',
        ),
      ).toBe(true),
    )

    // 3. Stdout overflow (> 512 KiB) fails explicitly with local error (no English errorMessage override).
    events.length = 0
    expect(analyzer.start(baseStart)).toEqual({ started: true, queued: false })
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(3))
    const overflowProc = getLatest()!
    overflowProc.stdout.end(Buffer.alloc(513 * 1024, 0x61))
    overflowProc.stderr.end()
    overflowProc.emitter.emit('close', 0, null)
    await vi.waitFor(() => expect(events.some((e) => e.status === 'failed')).toBe(true))
    const overflowEvt = events.find((e) => e.status === 'failed')!
    expect(overflowEvt.errorCode).toBe('output_too_large')
    expect(overflowEvt.errorMessage).toBeUndefined()

    // 4. Auto-continuation on stream stall with conversationId succeeds on attempt 2!
    events.length = 0
    expect(analyzer.start(baseStart)).toEqual({ started: true, queued: false })
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(4))
    const attempt1 = getInstances()[3]!
    attempt1.stdout.end(
      `${JSON.stringify({ event: 'init', conversation_id: 'cid-cont' })}\n${JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: '### Partial sec 1' } })}\n`,
    )
    attempt1.stderr.end('transient stream interrupt')
    attempt1.emitter.emit('close', 3, null)
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(5))
    expect(spawnMock.mock.calls[4]![1]).toEqual(
      expect.arrayContaining(['--conversation', 'cid-cont']),
    )
    const attempt2 = getInstances()[4]!
    attempt2.stdout.end(
      `${JSON.stringify({ event: 'result', result: { conversation_id: 'cid-cont', status: 'SUCCESS', response: 'Continued final report.' } })}\n`,
    )
    attempt2.stderr.end()
    attempt2.emitter.emit('close', 0, null)
    await vi.waitFor(() => expect(events.some((e) => e.status === 'completed')).toBe(true))
    expect(readFileSync(join(snapshotDir, 'analysis.md'), 'utf8')).toContain(
      'Continued final report.',
    )

    // 5. Permanent stderr error (e.g. authentication required) does NOT retry and surfaces external detail.
    events.length = 0
    expect(analyzer.start(baseStart)).toEqual({ started: true, queued: false })
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(6))
    const permProc = getLatest()!
    permProc.stdout.end(`${JSON.stringify({ event: 'init', conversation_id: 'cid-auth' })}\n`)
    permProc.stderr.end('Fatal: authentication required for agy')
    permProc.emitter.emit('close', 1, null)
    await vi.waitFor(() => expect(events.some((e) => e.status === 'failed')).toBe(true))
    expect(spawnMock).toHaveBeenCalledTimes(6)
    expect(events.find((e) => e.status === 'failed')?.errorMessage).toContain(
      'authentication required',
    )

    // 6. Denied actions with empty response triggers 1 bounded `--conversation cid-deny` wrap-up continuation;
    //    succeeding if wrap-up returns a final report, or failing immediately if wrap-up also returns empty/denied.
    expect(
      parseAgyAnalysisOutput(
        JSON.stringify({
          conversation_id: 'cid-1',
          status: 'SUCCESS',
          response: '# Valid Report',
          denied_actions: [{ action: 'run_command', display_name: 'Run command' }],
        }),
      ),
    ).toEqual({
      ok: true,
      reportText: '# Valid Report',
      conversationId: 'cid-1',
    })
    const deniedNoSuccess = parseAgyAnalysisOutput(
      JSON.stringify({
        conversation_id: 'cid-2',
        response: 'Error text without SUCCESS status',
        denied_actions: [{ action: 'run_command', display_name: 'Run command' }],
      }),
    )
    expect(deniedNoSuccess.ok).toBe(false)
    const deniedNoSuccessError = !deniedNoSuccess.ok ? deniedNoSuccess.error : ''
    expect(deniedNoSuccessError).toContain('Run command')

    events.length = 0
    expect(analyzer.start(baseStart)).toEqual({ started: true, queued: false })
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(7))
    const deniedFirst = getLatest()!
    deniedFirst.stdout.end(
      JSON.stringify({
        conversation_id: 'cid-deny',
        status: 'SUCCESS',
        response: '',
        denied_actions: [{ action: 'command', display_name: 'Bash' }],
      }),
    )
    deniedFirst.stderr.end()
    deniedFirst.emitter.emit('close', 0, null)

    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(8))
    const wrapUpSuccess = getLatest()!
    expect(spawnMock.mock.calls[7]?.[1]).toContain('cid-deny')
    wrapUpSuccess.stdout.end(
      JSON.stringify({
        conversation_id: 'cid-deny',
        status: 'SUCCESS',
        response: '# Final Report\nCompleted via read_file.',
      }),
    )
    wrapUpSuccess.stderr.end()
    wrapUpSuccess.emitter.emit('close', 0, null)
    await vi.waitFor(() => expect(events.some((e) => e.status === 'completed')).toBe(true))
    expect(readFileSync(join(snapshotDir, 'analysis.md'), 'utf8')).toContain(
      'Completed via read_file.',
    )

    // When the wrap-up continuation ALSO returns empty response + denied_actions, fail once the single wrap-up completes.
    const denyEvents: LocalTelemetryAnalysisEvent[] = []
    const denyFailDir = makeTempDir('lt-deny-fail')
    const denyFailFactory = makeFakeProcessFactory(8799)
    const denyFailAnalyzer = new LocalTelemetryAnalyzer({
      resolveAnalysisExecutable: () =>
        Promise.resolve({ ok: true, executablePath: '/usr/local/bin/agy' }),
      onEvent: (event) => denyEvents.push(event),
      spawnProcess: denyFailFactory.spawnMock,
    })
    expect(denyFailAnalyzer.start({ ...baseStart, snapshotDir: denyFailDir })).toEqual({
      started: true,
      queued: false,
    })
    await vi.waitFor(() => expect(denyFailFactory.spawnMock).toHaveBeenCalledTimes(1))
    const deniedAgain1 = denyFailFactory.getLatest()!
    deniedAgain1.stdout.end(
      JSON.stringify({
        conversation_id: 'cid-deny-2',
        status: 'SUCCESS',
        response: '',
        denied_actions: [{ action: 'command', display_name: 'Bash' }],
      }),
    )
    deniedAgain1.stderr.end()
    deniedAgain1.emitter.emit('close', 0, null)

    await vi.waitFor(() => expect(denyFailFactory.spawnMock).toHaveBeenCalledTimes(2))
    const deniedAgain2 = denyFailFactory.getLatest()!
    deniedAgain2.stdout.end(
      JSON.stringify({
        conversation_id: 'cid-deny-2',
        status: 'SUCCESS',
        response: '',
        denied_actions: [{ action: 'command', display_name: 'Bash' }],
      }),
    )
    deniedAgain2.stderr.end()
    deniedAgain2.emitter.emit('close', 0, null)
    await vi.waitFor(() => expect(denyEvents.some((e) => e.status === 'failed')).toBe(true))
    expect(denyFailFactory.spawnMock).toHaveBeenCalledTimes(2)
    const deniedEvent = denyEvents.find((e) => e.status === 'failed')!
    expect(deniedEvent.errorCode).toBe('invalid_output')
    expect(deniedEvent.errorMessage).toContain('Bash')
    denyFailAnalyzer.dispose()

    // 7. Exit 0 with only init + stderr auth failure does not retry and surfaces stderr without writing analysis-partial.md.
    events.length = 0
    const exitZeroFactory = makeFakeProcessFactory(8805)
    const exitZeroAnalyzer = new LocalTelemetryAnalyzer({
      resolveAnalysisExecutable: () =>
        Promise.resolve({ ok: true, executablePath: '/usr/local/bin/agy' }),
      onEvent: (event) => events.push(event),
      spawnProcess: exitZeroFactory.spawnMock,
    })
    const exitZeroDir = makeTempDir('lt-exit0-auth')
    exitZeroAnalyzer.start({ ...baseStart, snapshotDir: exitZeroDir })
    await vi.waitFor(() => expect(exitZeroFactory.spawnMock).toHaveBeenCalledTimes(1))
    const ezAuth = exitZeroFactory.getInstances()[0]!
    ezAuth.stdout.end(`${JSON.stringify({ event: 'init', conversation_id: 'cid-auth0' })}\n`)
    ezAuth.stderr.end('Fatal: authentication required on exit 0')
    ezAuth.emitter.emit('close', 0, null)
    await vi.waitFor(() => expect(events.some((e) => e.status === 'failed')).toBe(true))
    expect(exitZeroFactory.spawnMock).toHaveBeenCalledTimes(1)
    expect(events.find((e) => e.status === 'failed')?.errorMessage).toContain(
      'authentication required',
    )
    expect(existsSync(join(exitZeroDir, 'analysis-partial.md'))).toBe(false)
    exitZeroAnalyzer.dispose()

    analyzer.dispose()
  })

  it('keeps progressing past timeoutSec on valid stream-json, stalls on stderr-only noise, preserves cid on timeout without partial dump, and enforces ESRCH + queue limit', async () => {
    const repoDir = makeTempDir('lt-phys-repo')
    const snapshotDir = makeTempDir('lt-phys-snap')
    const logsDir = makeTempDir('lt-phys-logs')

    const baseStart = {
      snapshotId: '2026-12-14_01-02-03_deadbeef',
      snapshotDir,
      logsDir,
      repoDir,
      capturedAt: '2026-12-14T01:02:03.000Z',
      appVersion: '0.1.0',
      platform: 'darwin',
      arch: 'arm64',
      sessionId: null,
      category: null,
      note: '',
      screenshotFiles: [],
      sessionStateIncluded: false,
      analysis: {
        enabled: true,
        repoDir,
        agent: 'agy' as const,
        model: LOCAL_TELEMETRY_DEFAULT_MODEL,
        effort: null,
        timeoutSec: 0.05,
      },
    }

    // 1. Valid stream-json heartbeats extend lifetime past timeoutSec, while stderr noise alone still stalls!
    const signals: string[] = []
    let groupAlive = true
    let settledCount = 0
    const events: LocalTelemetryAnalysisEvent[] = []
    const { spawnMock, getLatest } = makeFakeProcessFactory(8811)

    const posixAnalyzer = new LocalTelemetryAnalyzer({
      platform: 'darwin',
      killGraceMs: 500,
      timeoutGraceMs: 0,
      resolveAnalysisExecutable: () =>
        Promise.resolve({ ok: true, executablePath: '/usr/local/bin/agy' }),
      onEvent: (event) => events.push(event),
      onSettled: () => {
        settledCount += 1
      },
      spawnProcess: spawnMock,
      isProcessGroupAlive: () => groupAlive,
      signalProcessGroup: (_pid, sig) => {
        signals.push(sig)
        return true
      },
    })

    expect(posixAnalyzer.start(baseStart)).toEqual({ started: true, queued: false })
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
    const p1 = getLatest()!
    p1.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: 'cid-stall' })}\n`)
    // Push valid progress heartbeats across 90ms (> 50ms timeoutSec) -> must NOT abort while progress streams!
    const sendProgressTick = async (tick: number): Promise<void> => {
      await new Promise((resolve) => setTimeout(resolve, 25))
      p1.stdout.write(
        `${JSON.stringify({
          event: 'step_update',
          step_update: { step_type: 'agent_response', text_delta: `节${tick}进展 ` },
        })}\n`,
      )
    }
    await sendProgressTick(1)
    await sendProgressTick(2)
    await sendProgressTick(3)
    expect(events.some((e) => e.status === 'timeout')).toBe(false)

    // Now continuously emit bare metadata / empty step_update AND stderr noise (< 50ms timeoutSec) -> MUST NOT reset watchdog!
    const noiseTimer = setInterval(() => {
      p1.stdout.write(`${JSON.stringify({ conversation_id: 'cid-stall' })}\n`)
      p1.stdout.write(`${JSON.stringify({ event: 'step_update' })}\n`)
      p1.stderr.write('noisy stderr heartbeat')
    }, 15)
    try {
      await vi.waitFor(() => expect(signals).toEqual(['SIGTERM']))
    } finally {
      clearInterval(noiseTimer)
    }

    // Child closes while descendant keeps process group alive -> slot stays busy until ESRCH!
    p1.emitter.emit('close', null, 'SIGTERM')
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(posixAnalyzer.isBusy()).toBe(true)
    expect(settledCount).toBe(0)

    // Verify FIFO capacity limit: 8 queued allowed, 9th blocked with queue_full.
    for (let i = 0; i < 8; i += 1) {
      expect(
        posixAnalyzer.start({ ...baseStart, snapshotId: `2026-12-14_01-02-0${i + 4}_1111111${i}` }),
      ).toEqual({ started: true, queued: true })
    }
    expect(posixAnalyzer.start(baseStart)).toEqual({ started: false, reason: 'queue_full' })
    posixAnalyzer.beginShutdown()
    groupAlive = false
    await posixAnalyzer.waitForShutdown(500)
    posixAnalyzer.dispose()

    // Separate run confirming local timeout emits without English errorMessage, preserves cid, and writes no analysis-partial.md.
    events.length = 0
    signals.length = 0
    groupAlive = false
    const partialSnapDir = makeTempDir('lt-partial-snap')
    const partialFactory = makeFakeProcessFactory(8822)
    const partialAnalyzer = new LocalTelemetryAnalyzer({
      platform: 'darwin',
      killGraceMs: 30,
      timeoutGraceMs: 0,
      resolveAnalysisExecutable: () =>
        Promise.resolve({ ok: true, executablePath: '/usr/local/bin/agy' }),
      onEvent: (event) => events.push(event),
      spawnProcess: partialFactory.spawnMock,
      isProcessGroupAlive: () => groupAlive,
      signalProcessGroup: (_pid, sig) => {
        signals.push(sig)
        if (sig === 'SIGTERM') {
          partialFactory.getLatest()?.emitter.emit('close', null, 'SIGTERM')
        }
        return true
      },
    })
    partialAnalyzer.start({ ...baseStart, snapshotDir: partialSnapDir })
    await vi.waitFor(() => expect(partialFactory.spawnMock).toHaveBeenCalledTimes(1))
    partialFactory
      .getLatest()!
      .stdout.write(
        `${JSON.stringify({ event: 'init', conversation_id: 'cid-part' })}\n${JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: '### 5.1 未完成结论' } })}\n`,
      )
    await vi.waitFor(() => expect(events.some((e) => e.status === 'timeout')).toBe(true))
    const timeoutEvent = events.find((e) => e.status === 'timeout')!
    expect(timeoutEvent.errorCode).toBe('timeout')
    expect(timeoutEvent.errorMessage).toBeUndefined()
    expect(timeoutEvent.conversationId).toBe('cid-part')
    expect(existsSync(join(partialSnapDir, 'analysis.md'))).toBe(false)
    expect(existsSync(join(partialSnapDir, 'analysis-partial.md'))).toBe(false)
    partialAnalyzer.dispose()

    // 2. Early child exit after SIGTERM clears forceTimer so SIGKILL NEVER fires on recycled PID!
    const earlyFactory = makeFakeProcessFactory(8833)
    const earlySignals: string[] = []
    const earlyAnalyzer = new LocalTelemetryAnalyzer({
      platform: 'darwin',
      killGraceMs: 40,
      timeoutGraceMs: 0,
      resolveAnalysisExecutable: () =>
        Promise.resolve({ ok: true, executablePath: '/usr/local/bin/agy' }),
      onEvent: () => undefined,
      spawnProcess: earlyFactory.spawnMock,
      isProcessGroupAlive: () => false,
      signalProcessGroup: (_pid, sig) => {
        earlySignals.push(sig)
        return true
      },
    })
    expect(earlyAnalyzer.start(baseStart)).toEqual({ started: true, queued: false })
    await vi.waitFor(() => expect(earlyFactory.spawnMock).toHaveBeenCalledTimes(1))
    earlyAnalyzer.beginShutdown()
    expect(earlySignals).toEqual(['SIGTERM'])
    earlyFactory.getLatest()!.emitter.emit('close', null, 'SIGTERM')
    await earlyAnalyzer.waitForShutdown(500)
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(earlySignals).toEqual(['SIGTERM'])
    earlyAnalyzer.dispose()

    // 3. Windows taskkill async 'error' event never crashes and falls back to direct child.kill('SIGKILL').
    const winChildFactory = makeFakeProcessFactory(9922)
    const taskkillFactory = makeFakeProcessFactory(9923)
    const winAnalyzer = new LocalTelemetryAnalyzer({
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows' },
      killGraceMs: 40,
      timeoutGraceMs: 0,
      resolveAnalysisExecutable: () =>
        Promise.resolve({ ok: true, executablePath: 'C:\\Tools\\agy\\agy.exe' }),
      onEvent: () => undefined,
      spawnProcess: winChildFactory.spawnMock,
      spawnCleanupProcess: taskkillFactory.spawnMock,
    })

    expect(winAnalyzer.start(baseStart)).toEqual({ started: true, queued: false })
    await vi.waitFor(() => expect(winChildFactory.spawnMock).toHaveBeenCalledTimes(1))
    const shutdownPromise = winAnalyzer.waitForShutdown(500)
    await vi.waitFor(() => expect(taskkillFactory.spawnMock).toHaveBeenCalledTimes(1))
    taskkillFactory.getLatest()!.emitter.emit('error', new Error('taskkill ENOENT'))
    await vi.waitFor(() =>
      expect(winChildFactory.getLatest()!.kill).toHaveBeenCalledWith('SIGKILL'),
    )
    winChildFactory.getLatest()!.emitter.emit('close', 1, null)
    await shutdownPromise
    expect(winAnalyzer.isBusy()).toBe(false)
    winAnalyzer.dispose()
  })
})

describe('LocalTelemetryController & retention', () => {
  it('preserves pendingCapture on validation retry, supports excluding window screenshot, and guards revealPath', async () => {
    const dataDir = makeTempDir('lt-ctrl')
    const outputDir = join(dataDir, 'reports')
    const logsDir = join(dataDir, 'logs')
    mkdirSync(logsDir, { recursive: true })

    let sentPrompt: LocalTelemetryCapturePrompt | undefined
    const openedPaths: string[] = []
    const fakeWindow: CaptureTargetWindow = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        capturePage: () =>
          Promise.resolve({
            getSize: () => ({ width: 1280, height: 800 }),
            toPNG: () => VALID_PNG_BYTES,
          }),
      },
    }

    const controller = new LocalTelemetryController({
      config: {
        configPath: join(dataDir, LOCAL_TELEMETRY_CONFIG_FILENAME),
        outputDir,
        shortcut: LOCAL_TELEMETRY_DEFAULT_SHORTCUT,
        maxReports: 5,
        maxTotalMb: 50,
        analysis: {
          enabled: false,
          agent: 'agy',
          model: LOCAL_TELEMETRY_DEFAULT_MODEL,
          effort: null,
          timeoutSec: 120,
        },
      },
      logsDir,
      databaseFile: join(dataDir, 'pact.sqlite'),
      appVersion: '0.1.0',
      getSessionState: () =>
        Promise.resolve({
          ok: false,
          error: { code: 'TIMEOUT', message: 'Utility busy' },
        }),
      getTargetWindow: () => fakeWindow,
      sendToWindow: (_win, _channel, payload) => {
        sentPrompt = localTelemetryCapturePromptSchema.parse(payload)
      },
      broadcastToWindows: () => undefined,
      openPath: (target) => {
        openedPaths.push(target)
        return Promise.resolve('')
      },
      showItemInFolder: () => undefined,
    })

    expect(await controller.triggerCapture(fakeWindow)).toBe(true)
    expect(sentPrompt).toBeDefined()
    const originalCaptureId = sentPrompt!.captureId

    // Invalid magic bytes reject cleanly AND preserve pendingCapture for immediate retry with SAME captureId!
    const badResult = await controller.saveSnapshot({
      captureId: originalCaptureId,
      sessionId: null,
      includeWindowScreenshot: true,
      category: 'stability',
      note: 'bad png',
      extraImages: [
        {
          name: 'spoof.png',
          mimeType: 'image/png',
          dataBase64: Buffer.from('not-a-real-png-header').toString('base64'),
        },
      ],
      runAnalysis: false,
    })
    expect(badResult).toMatchObject({ ok: false, error: { code: 'VALIDATION' } })

    // Retry with same captureId after omitting window screenshot and supplying valid extra PNG succeeds!
    const saved = await controller.saveSnapshot({
      captureId: originalCaptureId,
      sessionId: null,
      includeWindowScreenshot: false,
      category: 'multi_agent',
      note: 'Captured without window screenshot.',
      extraImages: [
        {
          name: 'extra.png',
          mimeType: 'image/png',
          dataBase64: VALID_PNG_BYTES.toString('base64'),
        },
      ],
      runAnalysis: false,
    })
    expect(saved.ok).toBe(true)
    if (!saved.ok) throw new Error('Expected retry snapshot save to succeed')
    expect(saved.value.screenshotCount).toBe(1)
    expect(saved.value.sessionStateIncluded).toBe(false)

    const files = readdirSync(saved.value.snapshotDir).toSorted()
    expect(files).toEqual([
      '01-extra-1.png',
      'context.md',
      'recent-logs.jsonl',
      'session-state.json',
    ])

    // Duplicate save with consumed captureId fails with CONFLICT
    const duplicate = await controller.saveSnapshot({
      captureId: originalCaptureId,
      sessionId: null,
      includeWindowScreenshot: true,
      category: null,
      note: '',
      extraImages: [],
      runAnalysis: false,
    })
    expect(duplicate).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })

    // revealPath allows inside outputDir and blocks traversal outside outputDir
    expect(
      await controller.revealPath({ path: saved.value.snapshotDir, mode: 'folder' }),
    ).toMatchObject({ ok: true })
    expect(openedPaths).toHaveLength(1)
    expect(
      await controller.revealPath({ path: join(outputDir, '..'), mode: 'folder' }),
    ).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

    controller.dispose()
  })

  it('protects active analysis snapshot when maxReports=1 and prunes only after analysis settles', async () => {
    const dataDir = makeTempDir('lt-protect')
    const repoDir = makeTempDir('lt-protect-repo')
    const outputDir = join(dataDir, 'reports')
    const logsDir = join(dataDir, 'logs')
    mkdirSync(logsDir, { recursive: true })

    const { spawnMock, getLatest } = makeFakeProcessFactory()
    let sentPrompt: LocalTelemetryCapturePrompt | undefined
    const fakeWindow: CaptureTargetWindow = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        capturePage: () =>
          Promise.resolve({
            getSize: () => ({ width: 800, height: 600 }),
            toPNG: () => VALID_PNG_BYTES,
          }),
      },
    }

    const events: LocalTelemetryAnalysisEvent[] = []
    let settleHook: (() => void) | undefined
    const analyzer = new LocalTelemetryAnalyzer({
      resolveAnalysisExecutable: () =>
        Promise.resolve({ ok: true, executablePath: '/usr/local/bin/agy' }),
      onEvent: (event) => events.push(event),
      onSettled: () => settleHook?.(),
      spawnProcess: spawnMock,
    })

    const controller = new LocalTelemetryController({
      config: {
        configPath: join(dataDir, LOCAL_TELEMETRY_CONFIG_FILENAME),
        outputDir,
        shortcut: LOCAL_TELEMETRY_DEFAULT_SHORTCUT,
        maxReports: 1,
        maxTotalMb: 50,
        analysis: {
          enabled: true,
          repoDir,
          agent: 'agy',
          model: LOCAL_TELEMETRY_DEFAULT_MODEL,
          effort: null,
          timeoutSec: 120,
        },
      },
      logsDir,
      databaseFile: join(dataDir, 'pact.sqlite'),
      appVersion: '0.1.0',
      getSessionState: () =>
        Promise.resolve({ ok: false, error: { code: 'TIMEOUT', message: 'timeout' } }),
      getTargetWindow: () => fakeWindow,
      sendToWindow: (_win, _channel, payload) => {
        sentPrompt = localTelemetryCapturePromptSchema.parse(payload)
      },
      broadcastToWindows: () => undefined,
      analyzer,
    })
    settleHook = () => {
      void pruneOwnedSnapshotDirectories(outputDir, 1, 50)
    }

    // Save snapshot A with analysis started
    await controller.triggerCapture(fakeWindow)
    const saveA = await controller.saveSnapshot({
      captureId: sentPrompt!.captureId,
      sessionId: null,
      includeWindowScreenshot: true,
      category: null,
      note: 'Snapshot A',
      extraImages: [],
      runAnalysis: true,
    })
    expect(saveA.ok).toBe(true)
    if (!saveA.ok) throw new Error('Expected A to save')
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))

    // Same-second save B while A is still analyzing under maxReports=1 (NO sleep!) ->
    // BOTH A (protected) and B (newer window by ms/seq) MUST survive!
    await controller.triggerCapture(fakeWindow)
    const saveB = await controller.saveSnapshot({
      captureId: sentPrompt!.captureId,
      sessionId: null,
      includeWindowScreenshot: true,
      category: null,
      note: 'Snapshot B',
      extraImages: [],
      runAnalysis: false,
    })
    expect(saveB.ok).toBe(true)
    if (!saveB.ok) throw new Error('Expected B to save')
    expect(existsSync(saveA.value.snapshotDir)).toBe(true)
    expect(existsSync(saveB.value.snapshotDir)).toBe(true)

    // Complete A's analysis cleanly (writes analysis.md into A's surviving dir without deleting newer B!)
    const procA = getLatest()!
    procA.stdout.end(JSON.stringify({ conversationId: 'cid-a', result: 'Analysis A complete.' }))
    procA.stderr.end()
    procA.emitter.emit('close', 0, null)
    await vi.waitFor(() => expect(events.some((e) => e.status === 'completed')).toBe(true))
    expect(existsSync(saveB.value.snapshotDir)).toBe(true)
    // Wait briefly so A's analysis.md has later mtime if anything had touched A, then call getState() (serialized behind storageQueue!)
    settleHook = undefined
    const controllerBuiltIn = await controller.getState()
    expect(controllerBuiltIn.activeCount).toBe(0)
    // Verify built-in reconcileRetention on settle prunes older A and keeps newer same-second B (ignoring A's newer mtime).
    await vi.waitFor(() => expect(existsSync(saveA.value.snapshotDir)).toBe(false))
    expect(existsSync(saveB.value.snapshotDir)).toBe(true)
    const stateAfterPrune = await controller.getState()
    expect(stateAfterPrune.entries.map((entry) => entry.snapshotId)).toEqual([
      saveB.value.snapshotId,
    ])

    controller.dispose()
  })

  it('prunes only Pact-owned snapshot directories and preserves foreign user directories', async () => {
    const outputDir = makeTempDir('lt-prune')
    const foreignDir = join(outputDir, 'my-personal-notes')
    mkdirSync(foreignDir)
    writeFileSync(join(foreignDir, 'keep.txt'), 'keep me')

    const ownedNames = [
      '2026-12-10_00-00-01_aaaaaaaa',
      '2026-12-11_00-00-01_bbbbbbbb',
      '2026-12-12_00-00-01_cccccccc',
    ]
    for (const name of ownedNames) {
      const dir = join(outputDir, name)
      mkdirSync(dir)
      writeFileSync(join(dir, 'context.md'), 'snap')
    }

    await pruneOwnedSnapshotDirectories(outputDir, 1, 50, new Set([ownedNames[2]!]))
    const remaining = readdirSync(outputDir).toSorted()
    expect(remaining).toEqual(['2026-12-12_00-00-01_cccccccc', 'my-personal-notes'])
  })

  it('preserves confirmed 9.75 MiB base snapshot under maxTotalMb=10 when 300 KiB report exceeds budget, and converges concurrent saves to maxReports=1', async () => {
    const dataDir = makeTempDir('lt-budget')
    const repoDir = makeTempDir('lt-budget-repo')
    const outputDir = join(dataDir, 'reports')
    const logsDir = join(dataDir, 'logs')
    mkdirSync(logsDir, { recursive: true })

    // Build a valid ~9.75 MiB PNG buffer (PNG magic header + padded bytes).
    const largePng = Buffer.alloc(Math.floor(9.75 * 1024 * 1024), 0x42)
    VALID_PNG_BYTES.copy(largePng, 0)

    const broadcastEvents: LocalTelemetryAnalysisEvent[] = []
    let latestPrompt: LocalTelemetryCapturePrompt | undefined
    const fakeWindow: CaptureTargetWindow = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        capturePage: () =>
          Promise.resolve({
            getSize: () => ({ width: 1280, height: 800 }),
            toPNG: () => largePng,
          }),
      },
    }

    // Pre-seed a 100 KiB older owned snapshot that fits alongside the 9.75 MiB snapshot (total 9.85 MiB <= 10 MiB).
    // When the 300 KiB report cannot fit even alone with the 9.75 MiB snapshot, the older 100 KiB snapshot MUST NOT be deleted!
    const existingOldSnapshot = join(outputDir, '2026-12-01_00-00-01_11112222')
    mkdirSync(existingOldSnapshot, { recursive: true })
    writeFileSync(join(existingOldSnapshot, 'old.bin'), Buffer.alloc(100 * 1024, 0x55))

    // Spawn a tiny cross-platform Node mock returning a valid ~300 KiB JSON report to exercise the controller's built-in budget wiring.
    const mockReportScript = join(dataDir, 'mock-agy-big.mjs')
    writeFileSync(
      mockReportScript,
      `process.stdout.write(JSON.stringify({ conversation_id: 'cid-big', response: 'R'.repeat(300 * 1024) }))\n`,
      { mode: 0o755 },
    )
    const mockAgyBin =
      process.platform === 'win32'
        ? join(dataDir, 'mock-agy-big.cmd')
        : join(dataDir, 'mock-agy-big.sh')
    writeFileSync(
      mockAgyBin,
      process.platform === 'win32'
        ? `@echo off\r\n"${process.execPath}" "${mockReportScript}"\r\n`
        : `#!/bin/sh\nexec "${process.execPath}" "${mockReportScript}"\n`,
      { mode: 0o755 },
    )

    const budgetController = new LocalTelemetryController({
      config: {
        configPath: join(dataDir, LOCAL_TELEMETRY_CONFIG_FILENAME),
        outputDir,
        shortcut: LOCAL_TELEMETRY_DEFAULT_SHORTCUT,
        maxReports: 5,
        maxTotalMb: 10,
        analysis: {
          enabled: true,
          repoDir,
          agent: 'agy',
          model: LOCAL_TELEMETRY_DEFAULT_MODEL,
          effort: null,
          timeoutSec: 120,
        },
      },
      logsDir,
      databaseFile: join(dataDir, 'pact.sqlite'),
      appVersion: '0.1.0',
      getSessionState: () =>
        Promise.resolve({ ok: false, error: { code: 'TIMEOUT', message: 'skip' } }),
      resolveAnalysisExecutable: () => Promise.resolve({ ok: true, executablePath: mockAgyBin }),
      getTargetWindow: () => fakeWindow,
      sendToWindow: (_win, _channel, payload) => {
        latestPrompt = localTelemetryCapturePromptSchema.parse(payload)
      },
      broadcastToWindows: (_channel, payload) => {
        broadcastEvents.push(localTelemetryAnalysisEventSchema.parse(payload))
      },
    })

    await budgetController.triggerCapture(fakeWindow)
    const bigSave = await budgetController.saveSnapshot({
      captureId: latestPrompt!.captureId,
      sessionId: null,
      includeWindowScreenshot: true,
      category: null,
      note: 'Near 10 MiB snapshot',
      extraImages: [],
      runAnalysis: true,
    })
    expect(bigSave.ok).toBe(true)
    if (!bigSave.ok) throw new Error('Expected 9.75 MiB base snapshot to save')

    await vi.waitFor(() =>
      expect(
        broadcastEvents.some(
          (e) => e.status === 'failed' && e.errorCode === 'storage_budget_exceeded',
        ),
      ).toBe(true),
    )
    await budgetController.waitForShutdown(2_000)

    // BOTH the 100 KiB historical snapshot AND the confirmed 9.75 MiB base snapshot MUST survive intact;
    // oversized analysis.md MUST NOT be written.
    expect(existsSync(existingOldSnapshot)).toBe(true)
    expect(existsSync(bigSave.value.snapshotDir)).toBe(true)
    expect(existsSync(join(bigSave.value.snapshotDir, '01-window.png'))).toBe(true)
    expect(existsSync(join(bigSave.value.snapshotDir, 'analysis.md'))).toBe(false)
    budgetController.dispose()

    // Concurrent saves without analysis MUST strictly converge to maxReports=1!
    const concOut = makeTempDir('lt-concurrent-out')
    let releaseFirstSessionState!: () => void
    let sessionStateCalls = 0
    const smallWindow: CaptureTargetWindow = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        capturePage: () =>
          Promise.resolve({
            getSize: () => ({ width: 400, height: 300 }),
            toPNG: () => VALID_PNG_BYTES,
          }),
      },
    }
    const concController = new LocalTelemetryController({
      config: {
        configPath: join(dataDir, LOCAL_TELEMETRY_CONFIG_FILENAME),
        outputDir: concOut,
        shortcut: LOCAL_TELEMETRY_DEFAULT_SHORTCUT,
        maxReports: 1,
        maxTotalMb: 50,
        analysis: {
          enabled: false,
          agent: 'agy',
          model: LOCAL_TELEMETRY_DEFAULT_MODEL,
          effort: null,
          timeoutSec: 120,
        },
      },
      logsDir,
      databaseFile: join(dataDir, 'pact.sqlite'),
      appVersion: '0.1.0',
      getSessionState: async () => {
        sessionStateCalls += 1
        if (sessionStateCalls === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstSessionState = resolve
          })
        }
        return { ok: false, error: { code: 'TIMEOUT', message: 'skip' } }
      },
      getTargetWindow: () => smallWindow,
      sendToWindow: (_win, _channel, payload) => {
        latestPrompt = localTelemetryCapturePromptSchema.parse(payload)
      },
      broadcastToWindows: () => undefined,
    })

    await concController.triggerCapture(smallWindow)
    const captureId1 = latestPrompt!.captureId
    const save1Promise = concController.saveSnapshot({
      captureId: captureId1,
      sessionId: null,
      includeWindowScreenshot: true,
      category: null,
      note: 'first',
      extraImages: [],
      runAnalysis: false,
    })
    await vi.waitFor(() => expect(sessionStateCalls).toBe(1))

    // Duplicate shortcut trigger while save 1 is in flight (modal still visible) MUST be rejected!
    expect(await concController.triggerCapture(smallWindow)).toBe(false)
    releaseFirstSessionState()

    const res1 = await save1Promise
    expect(res1.ok).toBe(true)
    // Next capture + save converges strictly to maxReports=1.
    expect(await concController.triggerCapture(smallWindow)).toBe(true)
    const res2 = await concController.saveSnapshot({
      captureId: latestPrompt!.captureId,
      sessionId: null,
      includeWindowScreenshot: true,
      category: null,
      note: 'second',
      extraImages: [],
      runAnalysis: false,
    })
    expect(res2.ok).toBe(true)
    expect(readdirSync(concOut)).toHaveLength(1)

    // Verify prepareCapture session-state freeze refuses late refetch on failure, and window close clears modal lock.
    let prepareSessionId = '11111111-1111-4111-8111-111111111111'
    let windowListeners = new Map<string, () => void>()
    const lifecycleWindow: CaptureTargetWindow = {
      isDestroyed: () => false,
      webContents: Object.assign(
        {
          isDestroyed: () => false,
          capturePage: () =>
            Promise.resolve({
              getSize: () => ({ width: 400, height: 300 }),
              toPNG: () => VALID_PNG_BYTES,
            }),
          on: (event: string, cb: () => void) => {
            windowListeners.set(event, cb)
          },
          removeListener: (event: string) => {
            windowListeners.delete(event)
          },
        },
        {},
      ),
    }
    const freezeController = new LocalTelemetryController({
      config: {
        configPath: join(dataDir, LOCAL_TELEMETRY_CONFIG_FILENAME),
        outputDir: makeTempDir('lt-freeze-out'),
        shortcut: LOCAL_TELEMETRY_DEFAULT_SHORTCUT,
        maxReports: 5,
        maxTotalMb: 50,
        analysis: {
          enabled: false,
          agent: 'agy',
          model: LOCAL_TELEMETRY_DEFAULT_MODEL,
          effort: null,
          timeoutSec: 120,
        },
      },
      logsDir,
      databaseFile: join(dataDir, 'pact.sqlite'),
      appVersion: '0.1.0',
      getSessionState: () =>
        Promise.resolve({ ok: false, error: { code: 'TIMEOUT', message: 'frozen err' } }),
      getTargetWindow: () => lifecycleWindow,
      sendToWindow: (_win, _channel, payload) => {
        latestPrompt = localTelemetryCapturePromptSchema.parse(payload)
      },
      broadcastToWindows: () => undefined,
    })
    expect(await freezeController.triggerCapture(lifecycleWindow)).toBe(true)
    const cidFreeze = latestPrompt!.captureId
    expect(
      freezeController.prepareCapture({ captureId: cidFreeze, sessionId: prepareSessionId }),
    ).toEqual({ ok: true, value: { prepared: true } })
    const frozenSave = await freezeController.saveSnapshot({
      captureId: cidFreeze,
      sessionId: '22222222-2222-4222-8222-222222222222',
      includeWindowScreenshot: true,
      category: null,
      note: 'mismatch sessionId must not refetch',
      extraImages: [],
      runAnalysis: false,
    })
    expect(frozenSave.ok).toBe(true)
    if (!frozenSave.ok) throw new Error('Expected frozenSave to succeed')
    expect(frozenSave.value.sessionStateIncluded).toBe(false)

    // Window navigation releases orphaned pendingCapture immediately; AND navigation during an in-flight
    // saveSnapshot that fails releases the lock upon failure so the new page can immediately triggerCapture().
    expect(await freezeController.triggerCapture(lifecycleWindow)).toBe(true)
    expect(await freezeController.triggerCapture(lifecycleWindow)).toBe(false)
    windowListeners.get('did-navigate')?.()
    expect(await freezeController.triggerCapture(lifecycleWindow)).toBe(true)

    let releaseNavSave!: (res: { ok: false; error: { code: 'TIMEOUT'; message: string } }) => void
    let navWindowListeners = new Map<string, () => void>()
    const navWindow: CaptureTargetWindow = {
      isDestroyed: () => false,
      webContents: Object.assign(
        {
          isDestroyed: () => false,
          capturePage: () =>
            Promise.resolve({
              getSize: () => ({ width: 400, height: 300 }),
              toPNG: () => VALID_PNG_BYTES,
            }),
          on: (event: string, cb: () => void) => {
            navWindowListeners.set(event, cb)
          },
          removeListener: (event: string) => {
            navWindowListeners.delete(event)
          },
        },
        {},
      ),
    }
    const navOutDir = join(dataDir, 'nav-fail-out-file')
    const navController = new LocalTelemetryController({
      config: {
        configPath: join(dataDir, LOCAL_TELEMETRY_CONFIG_FILENAME),
        outputDir: navOutDir,
        shortcut: LOCAL_TELEMETRY_DEFAULT_SHORTCUT,
        maxReports: 5,
        maxTotalMb: 1,
        analysis: {
          enabled: false,
          agent: 'agy',
          model: LOCAL_TELEMETRY_DEFAULT_MODEL,
          effort: null,
          timeoutSec: 120,
        },
      },
      logsDir,
      databaseFile: join(dataDir, 'pact.sqlite'),
      appVersion: '0.1.0',
      getSessionState: () =>
        new Promise((resolve) => {
          releaseNavSave = resolve
        }),
      getTargetWindow: () => navWindow,
      sendToWindow: (_win, _channel, payload) => {
        latestPrompt = localTelemetryCapturePromptSchema.parse(payload)
      },
      broadcastToWindows: () => undefined,
    })
    expect(await navController.triggerCapture(navWindow)).toBe(true)
    const cidNavSave = latestPrompt!.captureId
    // Start save -> waits on getSessionState -> triggers did-navigate -> save fails PERMISSION_DENIED -> unlocks future captures!
    const navFailPromise = navController.saveSnapshot({
      captureId: cidNavSave,
      sessionId: null,
      includeWindowScreenshot: false,
      category: null,
      note: 'N'.repeat(4000),
      extraImages: [
        { name: 'ok.png', mimeType: 'image/png', dataBase64: VALID_PNG_BYTES.toString('base64') },
      ],
      runAnalysis: false,
    })
    // Trigger did-navigate while saveSnapshot is in flight; triggerCapture remains blocked during saving,
    // and even when the save fails after navigation, the capture lock is released cleanly.
    navWindowListeners.get('did-navigate')?.()
    expect(await navController.triggerCapture(navWindow)).toBe(false)
    writeFileSync(navOutDir, 'blocking-file')
    releaseNavSave({ ok: false, error: { code: 'TIMEOUT', message: 'slow db' } })
    expect(await navFailPromise).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
    expect(await navController.triggerCapture(navWindow)).toBe(true)

    navController.dispose()
    freezeController.dispose()
    concController.dispose()
  })

  it.skipIf(process.platform === 'win32')(
    'stops pruning once a locked removal makes maxTotalMb unreachable, preserving newer snapshots',
    async () => {
      const lockedOutDir = makeTempDir('lt-locked-prune')
      const nameA = '2026-12-14_00-00-01-000_0001_aaaaaaaa'
      const nameB = '2026-12-14_00-00-02-000_0002_bbbbbbbb'
      const nameC = '2026-12-14_00-00-03-000_0003_cccccccc'
      const dirA = join(lockedOutDir, nameA)
      const dirB = join(lockedOutDir, nameB)
      const dirC = join(lockedOutDir, nameC)
      mkdirSync(dirA)
      mkdirSync(dirB)
      mkdirSync(dirC)
      writeFileSync(join(dirA, 'payload.bin'), Buffer.alloc(800 * 1024, 0x41))
      writeFileSync(join(dirB, 'payload.bin'), Buffer.alloc(100 * 1024, 0x42))
      writeFileSync(join(dirC, 'payload.bin'), Buffer.alloc(400 * 1024, 0x43))

      chmodSync(dirA, 0o500)
      try {
        const pruneRes = await pruneOwnedSnapshotDirectories(
          lockedOutDir,
          5,
          1,
          new Set([nameC]),
          0,
        )
        expect(pruneRes.deletedNames).toEqual([])
        expect(existsSync(dirB)).toBe(true)
        expect(existsSync(dirC)).toBe(true)
      } finally {
        chmodSync(dirA, 0o700)
      }
    },
  )

  it('filters recent-logs.jsonl at capture deadline before top-K ranking so post-capture floods cannot evict pre-capture logs, and omits pact.sqlite from context.md', async () => {
    const dataDir = makeTempDir('lt-prefilter')
    const outputDir = join(dataDir, 'reports')
    const logsDir = join(dataDir, 'logs')
    mkdirSync(logsDir, { recursive: true })

    const sessionId = '33333333-3333-4333-8333-333333333333'
    let capturedPrompt: LocalTelemetryCapturePrompt | undefined
    const fakeWindow: CaptureTargetWindow = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        capturePage: () =>
          Promise.resolve({
            getSize: () => ({ width: 400, height: 300 }),
            toPNG: () => VALID_PNG_BYTES,
          }),
      },
    }

    const controller = new LocalTelemetryController({
      config: {
        configPath: join(dataDir, LOCAL_TELEMETRY_CONFIG_FILENAME),
        outputDir,
        shortcut: LOCAL_TELEMETRY_DEFAULT_SHORTCUT,
        maxReports: 5,
        maxTotalMb: 50,
        analysis: {
          enabled: false,
          agent: 'agy',
          model: LOCAL_TELEMETRY_DEFAULT_MODEL,
          effort: null,
          timeoutSec: 120,
        },
      },
      logsDir,
      databaseFile: join(dataDir, 'pact.sqlite'),
      appVersion: '0.1.0',
      getSessionState: () =>
        Promise.resolve({ ok: false, error: { code: 'TIMEOUT', message: 'skip' } }),
      getTargetWindow: () => fakeWindow,
      sendToWindow: (_win, _channel, payload) => {
        capturedPrompt = localTelemetryCapturePromptSchema.parse(payload)
      },
      broadcastToWindows: () => undefined,
    })

    expect(await controller.triggerCapture(fakeWindow)).toBe(true)
    expect(capturedPrompt).toBeDefined()
    const capturedAtMs = Date.parse(capturedPrompt!.capturedAt)
    const launchId = '44444444-4444-4444-8444-444444444444'
    const logLines: string[] = []
    for (let i = 0; i < 5; i += 1) {
      logLines.push(
        JSON.stringify({
          timestamp: new Date(capturedAtMs - (5 - i) * 1_000).toISOString(),
          identity: {
            launchId,
            appVersion: '0.1.0',
            process: 'utility',
            pid: 1234,
          },
          operation: 'loop_breaker',
          phase: 'blocked',
          level: 'warn',
          sessionId,
          count: i + 1,
        }),
      )
    }
    for (let i = 1; i <= 120; i += 1) {
      logLines.push(
        JSON.stringify({
          timestamp: new Date(capturedAtMs + 10_000 + i * 1_000).toISOString(),
          identity: {
            launchId,
            appVersion: '0.1.0',
            process: 'utility',
            pid: 1234,
          },
          operation: 'send',
          phase: 'completed',
          level: 'info',
          sessionId,
          count: 100 + i,
        }),
      )
    }
    writeFileSync(join(logsDir, 'pact-0.jsonl'), `${logLines.join('\n')}\n`, 'utf8')

    const saved = await controller.saveSnapshot({
      captureId: capturedPrompt!.captureId,
      sessionId,
      includeWindowScreenshot: false,
      category: null,
      note: 'User took time typing before hitting save',
      extraImages: [],
      runAnalysis: false,
    })
    expect(saved.ok).toBe(true)
    if (!saved.ok) throw new Error('Expected pre-filtered snapshot save to succeed')

    const contextMd = readFileSync(join(saved.value.snapshotDir, 'context.md'), 'utf8')
    expect(contextMd).not.toContain('pact.sqlite')

    const recentLogsRaw = readFileSync(join(saved.value.snapshotDir, 'recent-logs.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
    expect(recentLogsRaw).toHaveLength(5)
    for (const line of recentLogsRaw) {
      const parsed: unknown = JSON.parse(line)
      expect(parsed).toMatchObject({ operation: 'loop_breaker' })
      const ts = parsed && typeof parsed === 'object' ? Reflect.get(parsed, 'timestamp') : undefined
      expect(typeof ts).toBe('string')
      expect(Date.parse(String(ts))).toBeLessThanOrEqual(capturedAtMs + 5_000)
    }

    controller.dispose()
  })
})
