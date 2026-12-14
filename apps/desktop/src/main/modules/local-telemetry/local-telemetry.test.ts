import { EventEmitter } from 'node:events'
import {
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

import {
  buildAgyAnalysisArgs,
  LocalTelemetryAnalyzer,
  parseAgyAnalysisOutput,
  READ_ONLY_AGY_SETTINGS_JSON,
  resolveAgySpawnSpec,
  type AnalyzerSpawnFn,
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
        readonly stdout: PassThrough
        readonly stderr: PassThrough
        readonly kill: ReturnType<typeof vi.fn<(signal?: NodeJS.Signals | number) => boolean>>
        killed: boolean
      }
    | undefined
  const spawnMock = vi.fn<AnalyzerSpawnFn>((_cmd, _args, _opts) => {
    const emitter = new EventEmitter()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const kill = vi.fn<(signal?: NodeJS.Signals | number) => boolean>(() => true)
    const state = { pid, emitter, stdout, stderr, kill, killed: false }
    latest = state
    return {
      pid,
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
  return { spawnMock, getLatest: () => latest }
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

describe('LocalTelemetryAnalyzer', () => {
  it('builds headless read-only agy args with session settings allowlist and disabled slash commands', () => {
    const args = buildAgyAnalysisArgs(
      {
        model: LOCAL_TELEMETRY_DEFAULT_MODEL,
        effort: null,
        timeoutSec: 240,
        snapshotDir: '/tmp/snap',
        logsDir: '/tmp/logs',
      },
      'darwin',
    )
    expect(args).toEqual([
      '-p',
      'Read /tmp/snap/analysis-prompt.md with read_file and follow all instructions strictly in read-only mode. Never modify files. For any code or directory search, run only single read-only commands (git grep, git log, ls, grep, head, tail) without shell pipes, redirections, or command chaining. Batch read_file calls in parallel and aim to finish within 4-6 tool turns.',
      '--model',
      'gemini-4-neon-xhigh',
      '--add-dir',
      '/tmp/snap',
      '--add-dir',
      '/tmp/logs',
      '--settings',
      '/tmp/snap/analysis-settings.json',
      '--output-format',
      'json',
      '--print-timeout',
      '240s',
      '--disable-slash-commands',
    ])
    expect(args).not.toContain('--mode')

    // Verify RE2 allowlist permits quoted regex alternations while blocking shell pipes, chaining, redirections, and substitutions.
    const parsedSettings: unknown = JSON.parse(READ_ONLY_AGY_SETTINGS_JSON)
    const permissions: unknown =
      parsedSettings && typeof parsedSettings === 'object'
        ? Reflect.get(parsedSettings, 'permissions')
        : undefined
    const allowList: unknown =
      permissions && typeof permissions === 'object' ? Reflect.get(permissions, 'allow') : undefined
    expect(Array.isArray(allowList)).toBe(true)
    const regexes = (Array.isArray(allowList) ? allowList : [])
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => {
        const match = /^command\(regex:(.*)\)$/u.exec(entry)
        if (!match) throw new Error(`Unexpected rule: ${entry}`)
        return new RegExp(match[1]!)
      })
    const isAllowed = (cmd: string): boolean => regexes.some((re) => re.test(cmd))
    expect(isAllowed('git grep -n -i "role.*mention\\|mention.*role" apps/desktop')).toBe(true)
    expect(isAllowed("git grep -n -E 'foo|bar' apps/desktop")).toBe(true)
    expect(isAllowed('ls -la /tmp/snap')).toBe(true)
    expect(isAllowed('git grep foo | sh')).toBe(false)
    expect(isAllowed('git grep foo && rm -rf /')).toBe(false)
    expect(isAllowed('git grep foo > /tmp/out')).toBe(false)
    expect(isAllowed('git grep "$(whoami)"')).toBe(false)
    expect(isAllowed('rm -rf /tmp/snap')).toBe(false)
  })

  it('executes exact validated Windows .exe or .cmd without silently swapping to unverified siblings', () => {
    const baseInput = {
      model: LOCAL_TELEMETRY_DEFAULT_MODEL,
      effort: null,
      timeoutSec: 240,
      snapshotDir: 'C:\\Users\\frank\\reports\\snap1',
      logsDir: 'C:\\Users\\frank\\AppData\\Roaming\\Pact\\logs\\production',
    }

    const exeWin = resolveAgySpawnSpec(
      'C:\\Users\\frank\\AppData\\Local\\agy\\bin\\agy.exe',
      baseInput,
      {
        platform: 'win32',
        env: { SystemRoot: 'C:\\Windows' },
      },
    )
    expect(exeWin.ok).toBe(true)
    if (!exeWin.ok) throw new Error('Expected validated Windows .exe spawn spec to succeed')
    expect(exeWin.spec.command).toBe('C:\\Users\\frank\\AppData\\Local\\agy\\bin\\agy.exe')
    expect(exeWin.spec.windowsVerbatimArguments).toBe(false)

    // Even when a sibling agy.exe exists next to a validated agy.cmd, MUST execute the validated agy.cmd.
    const cmdWin = resolveAgySpawnSpec('C:\\Tools\\agy\\agy.cmd', baseInput, {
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
    expect(cmdWin.spec.args[3]).toContain('analysis-prompt.md')

    const unsafeWin = resolveAgySpawnSpec('C:\\Tools\\bad&dir\\agy.cmd', baseInput, {
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows' },
      lstat: makeFakeWinStat(new Set(), new Set()),
    })
    expect(unsafeWin.ok).toBe(false)
  })

  it('strictly parses JSON/NDJSON outputs and rejects NDJSON terminal ERROR, JSON arrays, malformed JSON, or unknown objects', () => {
    expect(
      parseAgyAnalysisOutput(
        JSON.stringify({ conversation_id: 'cid-1', response: '### 1. Summary\nDone.' }),
      ),
    ).toEqual({
      ok: true,
      conversationId: 'cid-1',
      reportText: '### 1. Summary\nDone.',
    })

    expect(parseAgyAnalysisOutput('Plain markdown report')).toEqual({
      ok: true,
      reportText: 'Plain markdown report',
    })

    // Terminal ERROR in NDJSON MUST override earlier partial response text.
    const ndjsonWithTerminalError = [
      JSON.stringify({ conversation_id: 'cid-2', response: 'Partial draft text' }),
      JSON.stringify({ status: 'ERROR', error: 'model stream aborted' }),
    ].join('\n')
    expect(parseAgyAnalysisOutput(ndjsonWithTerminalError)).toEqual({
      ok: false,
      error: 'model stream aborted',
    })

    // Unsupported JSON root types (arrays / primitives) MUST be rejected instead of falling back to Markdown.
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

    // Headless denied_actions with empty response MUST surface the denied tool name explicitly.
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
      error: 'Antigravity CLI denied headless action(s): Bash.',
    })

    // CLI print_timeout MUST be recognized as a timeout error rather than generic spawn failure.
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
      error: 'print timeout after 2m0s',
      isTimeout: true,
    })
  })

  it('spawns with shell:false, enforces readiness & single-flight, rejects stdout overflow, and writes analysis.md', async () => {
    const repoDir = makeTempDir('lt-analyzer-repo')
    const snapshotDir = makeTempDir('lt-analyzer-snap')
    const logsDir = makeTempDir('lt-analyzer-logs')
    const events: LocalTelemetryAnalysisEvent[] = []
    const { spawnMock, getLatest } = makeFakeProcessFactory()

    // 1. Disabled agy in Settings refuses to spawn any CLI process.
    const disabledAnalyzer = new LocalTelemetryAnalyzer({
      resolveAgyExecutable: () =>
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

    // 2. Ready agy runs single-flight, writes analysis-prompt.md and analysis.md.
    const analyzer = new LocalTelemetryAnalyzer({
      resolveAgyExecutable: () =>
        Promise.resolve({ ok: true, executablePath: '/usr/local/bin/agy' }),
      onEvent: (event) => events.push(event),
      spawnProcess: spawnMock,
    })

    expect(analyzer.start(baseStart)).toEqual({ started: true })
    expect(analyzer.start(baseStart)).toEqual({ started: false, reason: 'busy' })

    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
    const [cmd, args, opts] = spawnMock.mock.calls[0]!
    expect(cmd).toBe('/usr/local/bin/agy')
    expect(args).toContain('--settings')
    expect(args).toContain('--disable-slash-commands')
    expect(args).toContain('gemini-4-neon-xhigh')
    expect(opts.shell).toBe(false)
    const canonicalRepoDir = realpathSync(repoDir)
    expect(opts.cwd).toBe(canonicalRepoDir)

    const fakeProc = getLatest()!
    fakeProc.stdout.end(
      JSON.stringify({
        conversationId: 'conv-abc-999',
        result: '### 1. 一句话结论与归类\n根因已确认。',
      }),
    )
    fakeProc.stderr.end()
    fakeProc.emitter.emit('close', 0, null)

    await vi.waitFor(() => expect(events.some((e) => e.status === 'completed')).toBe(true))
    const completed = events.find((e) => e.status === 'completed')!
    expect(completed.conversationId).toBe('conv-abc-999')
    expect(completed.analysisFile).toBe(join(snapshotDir, 'analysis.md'))

    const markdown = readFileSync(join(snapshotDir, 'analysis.md'), 'utf8')
    expect(markdown).toContain(`cd "${canonicalRepoDir}" && agy -r conv-abc-999`)
    expect(markdown).toContain('根因已确认')
    const writtenPrompt = readFileSync(join(snapshotDir, 'analysis-prompt.md'), 'utf8')
    expect(writtenPrompt).toContain('Fanout stalled')
    expect(writtenPrompt).toContain(logsDir)

    // 3. Stdout overflow (> 512 KiB) fails explicitly instead of emitting truncated JSON as completed.
    events.length = 0
    expect(analyzer.start(baseStart)).toEqual({ started: true })
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2))
    const overflowProc = getLatest()!
    overflowProc.stdout.end(Buffer.alloc(513 * 1024, 0x61))
    overflowProc.stderr.end()
    overflowProc.emitter.emit('close', 0, null)
    await vi.waitFor(() => expect(events.some((e) => e.status === 'failed')).toBe(true))
    expect(events.some((e) => e.status === 'completed')).toBe(false)

    // 4. Exit code 3 with finished_reason=print_timeout classifies as timeout (not spawn_failed).
    events.length = 0
    expect(analyzer.start(baseStart)).toEqual({ started: true })
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(3))
    const printTimeoutProc = getLatest()!
    printTimeoutProc.stdout.end(
      JSON.stringify({
        conversation_id: 'cid-to',
        status: 'ERROR',
        response: '',
        error: 'print timeout after 2m0s',
        finished_reason: 'print_timeout',
      }),
    )
    printTimeoutProc.stderr.end()
    printTimeoutProc.emitter.emit('close', 3, null)
    await vi.waitFor(() => expect(events.some((e) => e.status === 'timeout')).toBe(true))
    expect(events.find((e) => e.status === 'timeout')?.errorCode).toBe('timeout')

    // 5. Exit code 0 with empty response and denied_actions surfaces actionable errorMessage.
    events.length = 0
    expect(analyzer.start(baseStart)).toEqual({ started: true })
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(4))
    const deniedProc = getLatest()!
    deniedProc.stdout.end(
      JSON.stringify({
        conversation_id: 'cid-deny',
        status: 'SUCCESS',
        response: '',
        denied_actions: [{ action: 'command', display_name: 'Bash' }],
      }),
    )
    deniedProc.stderr.end()
    deniedProc.emitter.emit('close', 0, null)
    await vi.waitFor(() => expect(events.some((e) => e.status === 'failed')).toBe(true))
    const deniedEvent = events.find((e) => e.status === 'failed')!
    expect(deniedEvent.errorCode).toBe('invalid_output')
    expect(deniedEvent.errorMessage).toContain('Bash')

    analyzer.dispose()
  })

  it('holds single-flight slot until physical process-group release, clears forceTimer on early close, and handles Windows taskkill errors', async () => {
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
        timeoutSec: 0.04,
      },
    }

    // 1. POSIX timeout with surviving descendant: emits timeout immediately, stays busy until ESRCH, then releases!
    const signals: string[] = []
    let groupAlive = true
    let settledCount = 0
    const events: LocalTelemetryAnalysisEvent[] = []
    const { spawnMock, getLatest } = makeFakeProcessFactory(8811)

    const posixAnalyzer = new LocalTelemetryAnalyzer({
      platform: 'darwin',
      killGraceMs: 40,
      timeoutGraceMs: 0,
      resolveAgyExecutable: () =>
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

    expect(posixAnalyzer.start(baseStart)).toEqual({ started: true })
    await vi.waitFor(() => expect(events.some((e) => e.status === 'timeout')).toBe(true))
    expect(signals).toEqual(['SIGTERM'])

    // Direct child closes while descendant still keeps process group alive -> slot MUST stay occupied!
    getLatest()!.emitter.emit('close', null, 'SIGTERM')
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(posixAnalyzer.isBusy()).toBe(true)
    expect(posixAnalyzer.start(baseStart)).toEqual({ started: false, reason: 'busy' })
    expect(settledCount).toBe(0)

    // Escalation sends SIGKILL; once ESRCH confirmed, slot frees and onSettled fires!
    await vi.waitFor(() => expect(signals).toEqual(['SIGTERM', 'SIGKILL']))
    groupAlive = false
    await vi.waitFor(() => expect(posixAnalyzer.isBusy()).toBe(false))
    expect(settledCount).toBe(1)

    // 2. Early child exit after SIGTERM clears forceTimer so SIGKILL NEVER fires on recycled PID!
    signals.length = 0
    events.length = 0
    groupAlive = false
    expect(posixAnalyzer.start(baseStart)).toEqual({ started: true })
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2))
    posixAnalyzer.beginShutdown()
    expect(signals).toEqual(['SIGTERM'])
    getLatest()!.emitter.emit('close', null, 'SIGTERM')
    await posixAnalyzer.waitForShutdown(500)
    await new Promise((resolve) => setTimeout(resolve, 70))
    expect(signals).toEqual(['SIGTERM'])
    posixAnalyzer.dispose()

    // 3. Windows taskkill async 'error' event never crashes and falls back to direct child.kill('SIGKILL').
    const winEvents: LocalTelemetryAnalysisEvent[] = []
    const winChildFactory = makeFakeProcessFactory(9922)
    const taskkillFactory = makeFakeProcessFactory(9923)
    const winAnalyzer = new LocalTelemetryAnalyzer({
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows' },
      killGraceMs: 40,
      timeoutGraceMs: 0,
      resolveAgyExecutable: () =>
        Promise.resolve({ ok: true, executablePath: 'C:\\Tools\\agy\\agy.exe' }),
      onEvent: (event) => winEvents.push(event),
      spawnProcess: winChildFactory.spawnMock,
      spawnCleanupProcess: taskkillFactory.spawnMock,
    })

    expect(winAnalyzer.start(baseStart)).toEqual({ started: true })
    await vi.waitFor(() => expect(winChildFactory.spawnMock).toHaveBeenCalledTimes(1))
    const shutdownPromise = winAnalyzer.waitForShutdown(500)
    await vi.waitFor(() => expect(taskkillFactory.spawnMock).toHaveBeenCalledTimes(1))
    // Simulate async ENOENT on taskkill -> must NOT throw unhandled error and must fallback to child.kill!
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
    expect(files).toEqual(['01-extra-1.png', 'context.md', 'session-state.json'])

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
      resolveAgyExecutable: () =>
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

    // Save snapshot B while A is still analyzing under maxReports=1 -> A MUST survive!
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

    // Complete A's analysis cleanly (writes analysis.md into A's surviving dir!)
    const procA = getLatest()!
    procA.stdout.end(JSON.stringify({ conversationId: 'cid-a', result: 'Analysis A complete.' }))
    procA.stderr.end()
    procA.emitter.emit('close', 0, null)
    await vi.waitFor(() => expect(events.some((e) => e.status === 'completed')).toBe(true))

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
      resolveAgyExecutable: () => Promise.resolve({ ok: true, executablePath: mockAgyBin }),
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

    // Trigger and start second save concurrently while save 1 is in flight!
    await concController.triggerCapture(smallWindow)
    const captureId2 = latestPrompt!.captureId
    const save2Promise = concController.saveSnapshot({
      captureId: captureId2,
      sessionId: null,
      includeWindowScreenshot: true,
      category: null,
      note: 'second',
      extraImages: [],
      runAnalysis: false,
    })
    releaseFirstSessionState()

    const [res1, res2] = await Promise.all([save1Promise, save2Promise])
    expect(res1.ok).toBe(true)
    expect(res2.ok).toBe(true)
    expect(readdirSync(concOut)).toHaveLength(1)
    concController.dispose()
  })
})
