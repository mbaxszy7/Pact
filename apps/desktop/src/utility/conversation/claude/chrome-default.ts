import { open, opendir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

// Chrome Web Store extension ID for Anthropic's official Claude in Chrome extension.
export const CLAUDE_IN_CHROME_EXTENSION_ID = 'fcoeoabgfenejglbffodgkkbkcdhcgfn'
const CLAUDE_IN_CHROME_ENV = 'CLAUDE_CODE_ENABLE_CFC'
const MAX_CLAUDE_CONFIG_BYTES = 256 * 1024
const MAX_BROWSER_DIR_ENTRIES = 128
const EXTENSION_CACHE_TTL_MS = 60_000
const EXTENSION_SCAN_HARD_TIMEOUT_MS = 5_000
const CONFIG_CACHE_TTL_MS = 60_000
const CACHE_MAX_ENTRIES = 8
export const CLAUDE_CHROME_PROBE_TIMEOUT_MS = 500

export type ClaudeChromeLaunchMode = 'isolated' | 'inherit' | 'auto_enable'

export interface ClaudeChromeLaunchResolution {
  readonly enabled: boolean
  readonly mode: ClaudeChromeLaunchMode
  readonly confirmed: boolean
}

interface ExtensionCacheEntry {
  readonly installed: boolean
  readonly expiresAt: number
}

interface ConfigCacheEntry {
  readonly value: boolean | undefined
  readonly seq: number
  readonly expiresAt: number
}

const extensionCache = new Map<string, ExtensionCacheEntry>()
const inFlightExtensionScans = new Map<string, Promise<boolean>>()
const configCache = new Map<string, ConfigCacheEntry>()
let nextConfigReadSeq = 0

export function resetClaudeInChromeExtensionCacheForTests(): void {
  extensionCache.clear()
  inFlightExtensionScans.clear()
  configCache.clear()
  nextConfigReadSeq = 0
}

function readCaseAwareEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform !== 'win32') return env[name]
  const upper = name.toUpperCase()
  const key = Object.keys(env)
    .toSorted()
    .find((candidate) => candidate.toUpperCase() === upper)
  return key === undefined ? undefined : env[key]
}

function hasAnyCaseAwareEnvKey(
  env: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform,
): boolean {
  if (platform !== 'win32') return Object.hasOwn(env, name)
  const upper = name.toUpperCase()
  return Object.keys(env).some((candidate) => candidate.toUpperCase() === upper)
}

function isTruthyEnv(value: string): boolean {
  const normalized = value.trim().toLowerCase()
  return normalized === '1' || normalized === 'true'
}

/**
 * Builds a per-Query process environment for Claude Chrome launch policy without mutating
 * `process.env`. Isolated turns strip any inherited `CLAUDE_CODE_ENABLE_CFC` variants and
 * explicitly pin `CLAUDE_CODE_ENABLE_CFC=0`.
 */
export function buildClaudeChromeProcessEnv(
  baseEnv: NodeJS.ProcessEnv,
  resolution: ClaudeChromeLaunchResolution,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv | undefined {
  if (resolution.mode === 'inherit') return undefined
  if (resolution.mode === 'auto_enable') {
    return { ...baseEnv, [CLAUDE_IN_CHROME_ENV]: '1' }
  }
  if (!hasAnyCaseAwareEnvKey(baseEnv, CLAUDE_IN_CHROME_ENV, platform)) {
    return { ...baseEnv, [CLAUDE_IN_CHROME_ENV]: '0' }
  }
  const upper = CLAUDE_IN_CHROME_ENV.toUpperCase()
  const cleaned: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (platform === 'win32' ? key.toUpperCase() === upper : key === CLAUDE_IN_CHROME_ENV) {
      continue
    }
    cleaned[key] = value
  }
  cleaned[CLAUDE_IN_CHROME_ENV] = '0'
  return cleaned
}

function browserDataRoots(
  platform: NodeJS.Platform,
  home: string,
  env: NodeJS.ProcessEnv,
): string[] {
  if (platform === 'darwin') {
    const support = join(home, 'Library', 'Application Support')
    return [
      'Google/Chrome',
      'Google/Chrome Beta',
      'Google/Chrome Canary',
      'Chromium',
      'Microsoft Edge',
      'BraveSoftware/Brave-Browser',
      'Arc/User Data',
      'Vivaldi',
      'com.operasoftware.Opera',
    ].map((folder) => join(support, folder))
  }
  if (platform === 'win32') {
    const local = readCaseAwareEnv(env, 'LOCALAPPDATA', platform) ?? join(home, 'AppData', 'Local')
    const roaming = readCaseAwareEnv(env, 'APPDATA', platform) ?? join(home, 'AppData', 'Roaming')
    return [
      ...[
        'Google/Chrome/User Data',
        'Google/Chrome Beta/User Data',
        'Google/Chrome SxS/User Data',
        'Chromium/User Data',
        'Microsoft/Edge/User Data',
        'BraveSoftware/Brave-Browser/User Data',
        'Vivaldi/User Data',
      ].map((folder) => join(local, folder)),
      join(roaming, 'Opera Software', 'Opera Stable'),
    ]
  }
  if (platform === 'linux') {
    const xdg = env['XDG_CONFIG_HOME']
    const config = xdg && isAbsolute(xdg) ? xdg : join(home, '.config')
    return [
      'google-chrome',
      'google-chrome-beta',
      'google-chrome-unstable',
      'chromium',
      'microsoft-edge',
      'BraveSoftware/Brave-Browser',
      'vivaldi',
      'opera',
    ].map((folder) => join(config, folder))
  }
  return []
}

function isProfileFolder(name: string): boolean {
  return name === 'Default' || /^Profile \d+$/u.test(name)
}

function putBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key)
  while (map.size >= CACHE_MAX_ENTRIES) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
  map.set(key, value)
}

function resolveConfigPath(
  cwd: string | undefined,
  home: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string {
  const configDir = readCaseAwareEnv(env, 'CLAUDE_CONFIG_DIR', platform)?.trim()
  return configDir ? resolve(cwd ?? '.', configDir, '.claude.json') : join(home, '.claude.json')
}

async function existsPath(target: string): Promise<boolean> {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

function putConfigSnapshot(
  configPath: string,
  value: boolean | undefined,
  readSeq: number,
  expiresAt: number,
  probeSignal: AbortSignal,
): void {
  if (probeSignal.aborted) return
  const existing = configCache.get(configPath)
  if (existing && readSeq < existing.seq) return
  putBounded(configCache, configPath, { value, seq: readSeq, expiresAt })
}

async function scanBrowserRootsForExtension(
  roots: readonly string[],
  probeSignal: AbortSignal,
): Promise<boolean> {
  for (const root of roots) {
    if (probeSignal.aborted) return false
    let dir: Awaited<ReturnType<typeof opendir>> | undefined
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded browser root list with early exit on first match.
      dir = await opendir(root)
    } catch {
      continue
    }
    const profiles: string[] = [root]
    try {
      let seen = 0
      // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded streaming directory iteration capped at MAX_BROWSER_DIR_ENTRIES.
      for await (const entry of dir) {
        if (probeSignal.aborted) break
        seen += 1
        if (entry.isDirectory() && isProfileFolder(entry.name)) {
          profiles.push(join(root, entry.name))
        }
        if (seen >= MAX_BROWSER_DIR_ENTRIES) break
      }
    } catch {
      // Ignore partial read errors on inaccessible browser roots.
    }
    for (const profile of profiles) {
      if (probeSignal.aborted) return false
      // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded profile list with early exit.
      if (await existsPath(join(profile, 'Extensions', CLAUDE_IN_CHROME_EXTENSION_ID))) {
        return true
      }
    }
  }
  return false
}

async function hasClaudeInChromeExtension(
  platform: NodeJS.Platform,
  home: string,
  env: NodeJS.ProcessEnv,
  now: () => number,
  probeSignal: AbortSignal,
): Promise<boolean> {
  if (probeSignal.aborted) return false
  const roots = browserDataRoots(platform, home, env)
  const cacheKey = `${platform}\0${roots.join('\0')}`
  const cached = extensionCache.get(cacheKey)
  if (cached && cached.expiresAt > now()) return cached.installed
  let task = inFlightExtensionScans.get(cacheKey)
  if (!task) {
    if (inFlightExtensionScans.size >= CACHE_MAX_ENTRIES) return false
    const sharedScanAbort = new AbortController()
    const hardTimer = setTimeout(() => sharedScanAbort.abort(), EXTENSION_SCAN_HARD_TIMEOUT_MS)
    hardTimer.unref?.()
    task = scanBrowserRootsForExtension(roots, sharedScanAbort.signal)
      .then((installed) => {
        if (!sharedScanAbort.signal.aborted) {
          putBounded(extensionCache, cacheKey, {
            installed,
            expiresAt: now() + EXTENSION_CACHE_TTL_MS,
          })
        }
        return installed
      })
      .finally(() => {
        clearTimeout(hardTimer)
        if (inFlightExtensionScans.get(cacheKey) === task) {
          inFlightExtensionScans.delete(cacheKey)
        }
      })
    inFlightExtensionScans.set(cacheKey, task)
  }
  return await task
}

/**
 * Reads `claudeInChromeDefaultEnabled` from `~/.claude.json` (or `CLAUDE_CONFIG_DIR/.claude.json`)
 * with an actual byte cap (`MAX_CLAUDE_CONFIG_BYTES`). Always reads fresh explicit preference so
 * user opt-out takes effect immediately; updates the read-through snapshot only if the probe was
 * neither aborted nor superseded by a newer read (`readSeq`).
 */
async function readClaudeInChromeDefaultEnabled(
  configPath: string,
  now: () => number,
  readSeq: number,
  probeSignal: AbortSignal,
): Promise<boolean | undefined> {
  if (probeSignal.aborted) return false
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    const info = await stat(configPath)
    if (probeSignal.aborted) return false
    if (!info.isFile() || info.size > MAX_CLAUDE_CONFIG_BYTES) {
      putConfigSnapshot(configPath, false, readSeq, now() + CONFIG_CACHE_TTL_MS, probeSignal)
      return false
    }
    handle = await open(configPath, 'r')
    if (probeSignal.aborted) return false
    const fdStat = await handle.stat()
    if (probeSignal.aborted) return false
    if (!fdStat.isFile() || fdStat.size > MAX_CLAUDE_CONFIG_BYTES) {
      putConfigSnapshot(configPath, false, readSeq, now() + CONFIG_CACHE_TTL_MS, probeSignal)
      return false
    }
    const buffer = Buffer.allocUnsafe(MAX_CLAUDE_CONFIG_BYTES + 1)
    let total = 0
    while (total < buffer.length) {
      if (probeSignal.aborted) return false
      // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded read capped at MAX_CLAUDE_CONFIG_BYTES + 1.
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total)
      if (bytesRead <= 0) break
      total += bytesRead
    }
    if (probeSignal.aborted) return false
    if (total > MAX_CLAUDE_CONFIG_BYTES) {
      putConfigSnapshot(configPath, false, readSeq, now() + CONFIG_CACHE_TTL_MS, probeSignal)
      return false
    }
    const parsed: unknown = JSON.parse(buffer.subarray(0, total).toString('utf8'))
    const value =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? Reflect.get(parsed, 'claudeInChromeDefaultEnabled')
        : undefined
    const resolved = typeof value === 'boolean' ? value : undefined
    putConfigSnapshot(configPath, resolved, readSeq, now() + CONFIG_CACHE_TTL_MS, probeSignal)
    return resolved
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    ) {
      putConfigSnapshot(configPath, undefined, readSeq, now() + CONFIG_CACHE_TTL_MS, probeSignal)
      return undefined
    }
    putConfigSnapshot(configPath, false, readSeq, now() + CONFIG_CACHE_TTL_MS, probeSignal)
    return false
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

async function withBoundedDeadline<T>(
  workFactory: (probeSignal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  fallback: T,
): Promise<T> {
  if (signal?.aborted) return fallback
  const probeAbort = new AbortController()
  return await new Promise<T>((resolvePromise) => {
    let settled = false
    const done = (value: T, timedOutOrAborted: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (timedOutOrAborted && !probeAbort.signal.aborted) probeAbort.abort()
      resolvePromise(value)
    }
    const onAbort = (): void => done(fallback, true)
    const timer = setTimeout(() => done(fallback, true), timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    void (async () => {
      try {
        done(await workFactory(probeAbort.signal), false)
      } catch {
        done(fallback, true)
      }
    })()
  })
}

/**
 * Non-blocking cache peek used by synchronous live-background handoff checks so admission and
 * `acquireClaudeLiveSession` compare the same Chrome state without blocking the event loop.
 */
export function peekCachedClaudeInChromeEnabled(options: {
  readonly allowChrome: boolean
  readonly cwd?: string | undefined
  readonly env?: NodeJS.ProcessEnv | undefined
  readonly platform?: NodeJS.Platform | undefined
  readonly homeDir?: string | undefined
  readonly now?: (() => number) | undefined
}): boolean | undefined {
  if (!options.allowChrome) return false
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const existingEnv = readCaseAwareEnv(env, CLAUDE_IN_CHROME_ENV, platform)
  if (existingEnv !== undefined) return isTruthyEnv(existingEnv)
  const now = options.now ?? (() => Date.now())
  const home = options.homeDir ?? homedir()
  const configPath = resolveConfigPath(options.cwd, home, env, platform)
  const cachedConfig = configCache.get(configPath)
  if (!cachedConfig || cachedConfig.expiresAt <= now()) return undefined
  if (cachedConfig.value === false) return false
  if (cachedConfig.value === true) return true
  const roots = browserDataRoots(platform, home, env)
  const extKey = `${platform}\0${roots.join('\0')}`
  const cachedExt = extensionCache.get(extKey)
  if (!cachedExt || cachedExt.expiresAt <= now()) return undefined
  return cachedExt.installed
}

/**
 * Claude Code ignores its global "Enabled by default" Chrome setting in non-interactive SDK
 * sessions unless `--chrome` or `CLAUDE_CODE_ENABLE_CFC=1` is present at startup. Passing
 * `CLAUDE_CODE_ENABLE_CFC=1` as a process-env default enables Chrome automatically across both
 * Ask and Full Access while letting user/managed `settings.json` override it, and isolated turns
 * explicitly strip inherited CFC vars and pin `CLAUDE_CODE_ENABLE_CFC=0`.
 */
export async function resolveClaudeInChromeLaunch(options: {
  readonly allowChrome: boolean
  readonly cwd?: string | undefined
  readonly env?: NodeJS.ProcessEnv | undefined
  readonly platform?: NodeJS.Platform | undefined
  readonly homeDir?: string | undefined
  readonly now?: (() => number) | undefined
  readonly signal?: AbortSignal | undefined
  readonly timeoutMs?: number | undefined
}): Promise<ClaudeChromeLaunchResolution> {
  if (!options.allowChrome) return { enabled: false, mode: 'isolated', confirmed: true }
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const existingEnv = readCaseAwareEnv(env, CLAUDE_IN_CHROME_ENV, platform)
  if (existingEnv !== undefined) {
    return { enabled: isTruthyEnv(existingEnv), mode: 'inherit', confirmed: true }
  }
  const now = options.now ?? (() => Date.now())
  const home = options.homeDir ?? homedir()
  const configPath = resolveConfigPath(options.cwd, home, env, platform)
  const readSeq = ++nextConfigReadSeq
  const timeoutMs = Math.max(1, options.timeoutMs ?? CLAUDE_CHROME_PROBE_TIMEOUT_MS)
  const fallback: ClaudeChromeLaunchResolution = {
    enabled: false,
    mode: 'inherit',
    confirmed: false,
  }
  return await withBoundedDeadline(
    async (probeSignal): Promise<ClaudeChromeLaunchResolution> => {
      const explicitDefault = await readClaudeInChromeDefaultEnabled(
        configPath,
        now,
        readSeq,
        probeSignal,
      )
      if (probeSignal.aborted) return fallback
      const latestAfterConfig = configCache.get(configPath)
      const effectiveDefault =
        latestAfterConfig && latestAfterConfig.seq > readSeq
          ? latestAfterConfig.value
          : explicitDefault
      if (effectiveDefault === false) return { enabled: false, mode: 'inherit', confirmed: true }
      if (effectiveDefault === true) return { enabled: true, mode: 'auto_enable', confirmed: true }
      const installed = await hasClaudeInChromeExtension(platform, home, env, now, probeSignal)
      if (probeSignal.aborted) return fallback
      const latestAfterScan = configCache.get(configPath)
      if (latestAfterScan && latestAfterScan.seq > readSeq) {
        if (latestAfterScan.value === false) {
          return { enabled: false, mode: 'inherit', confirmed: true }
        }
        if (latestAfterScan.value === true) {
          return { enabled: true, mode: 'auto_enable', confirmed: true }
        }
      }
      return installed
        ? { enabled: true, mode: 'auto_enable', confirmed: true }
        : { enabled: false, mode: 'inherit', confirmed: true }
    },
    timeoutMs,
    options.signal,
    fallback,
  )
}
