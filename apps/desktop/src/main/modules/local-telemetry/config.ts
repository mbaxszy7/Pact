import { lstatSync, readFileSync } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'

import {
  LOCAL_TELEMETRY_CONFIG_FILENAME,
  LOCAL_TELEMETRY_CONFIG_MAX_BYTES,
  LOCAL_TELEMETRY_DEFAULT_CODEX_EFFORT,
  LOCAL_TELEMETRY_DEFAULT_CODEX_MODEL,
  LOCAL_TELEMETRY_DEFAULT_MODEL,
  LOCAL_TELEMETRY_DEFAULT_TIMEOUT_SEC,
  localTelemetryConfigSchema,
  type LocalTelemetryAnalysisAgent,
  type LocalTelemetryAnalysisEffort,
  type LocalTelemetryStatus,
} from '@pact/contracts'

export interface ResolvedLocalTelemetryAnalysisConfig {
  readonly enabled: boolean
  readonly repoDir?: string | undefined
  readonly agent: LocalTelemetryAnalysisAgent
  readonly model: string
  readonly effort: LocalTelemetryAnalysisEffort | null
  readonly timeoutSec: number
}

export interface ResolvedLocalTelemetryConfig {
  readonly configPath: string
  readonly outputDir: string
  readonly shortcut: string
  readonly maxReports: number
  readonly maxTotalMb: number
  readonly analysis: ResolvedLocalTelemetryAnalysisConfig
}

/**
 * Asynchronously verifies that an existing directory path is absolute, is not a symbolic link,
 * and resolves to a real directory. Avoids blocking Main bootstrap on external/network volumes.
 */
export async function resolveExistingSafeDirectoryAsync(
  directoryPath: string,
): Promise<string | undefined> {
  if (!isAbsolute(directoryPath)) return undefined
  const normalized = resolve(directoryPath)
  try {
    const stats = await lstat(normalized)
    if (stats.isSymbolicLink() || !stats.isDirectory()) return undefined
    const canonical = await realpath(normalized)
    const canonicalStats = await lstat(canonical)
    if (!canonicalStats.isDirectory()) return undefined
    return canonical
  } catch {
    return undefined
  }
}

/**
 * Asynchronously validates a configured output directory path (which may not exist yet).
 * Rejects relative paths, symlinks, or existing non-directory targets.
 */
export async function resolveSafeOutputDirectoryAsync(
  directoryPath: string,
): Promise<string | undefined> {
  if (!isAbsolute(directoryPath)) return undefined
  const normalized = resolve(directoryPath)
  try {
    const stats = await lstat(normalized)
    if (stats.isSymbolicLink() || !stats.isDirectory()) return undefined
    return await realpath(normalized)
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return normalized
    }
    return undefined
  }
}

/**
 * Loads `<dataDir>/local-telemetry.json` strictly fail-closed.
 * - Missing file -> single `lstatSync` fast-path returning `undefined` (< 0.5 ms).
 * - Symlink, hardlink (`nlink > 1`), non-regular file, oversized (> 16 KiB), invalid JSON,
 *   schema mismatch, or `enabled !== true` -> returns `undefined`.
 * - External directory `lstat`/`realpath` checks are deferred to async capture/analysis time so
 *   slow or offline mounts never stall application startup.
 */
export function loadLocalTelemetryConfig(
  dataDir: string,
): ResolvedLocalTelemetryConfig | undefined {
  if (!dataDir || !isAbsolute(dataDir)) return undefined
  const configPath = join(dataDir, LOCAL_TELEMETRY_CONFIG_FILENAME)
  let stats: ReturnType<typeof lstatSync>
  try {
    stats = lstatSync(configPath)
  } catch {
    return undefined
  }
  if (
    stats.isSymbolicLink() ||
    !stats.isFile() ||
    stats.nlink > 1 ||
    stats.size === 0 ||
    stats.size > LOCAL_TELEMETRY_CONFIG_MAX_BYTES
  ) {
    return undefined
  }

  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(readFileSync(configPath, 'utf8'))
  } catch {
    return undefined
  }

  const parsed = localTelemetryConfigSchema.safeParse(parsedJson)
  if (!parsed.success || !parsed.data.enabled) return undefined

  const rawOutputDir = parsed.data.outputDir ?? join(dataDir, 'dogfood-reports')
  if (!isAbsolute(rawOutputDir)) return undefined
  const outputDir = resolve(rawOutputDir)

  const rawAnalysis = parsed.data.analysis
  const agent = rawAnalysis?.agent ?? 'agy'
  const options = agent === 'codex' ? rawAnalysis?.codex : (rawAnalysis?.agy ?? rawAnalysis)
  const normalizedRepoDir =
    rawAnalysis?.enabled && rawAnalysis.repoDir && isAbsolute(rawAnalysis.repoDir)
      ? resolve(rawAnalysis.repoDir)
      : undefined
  const analysisEnabled = Boolean(rawAnalysis?.enabled && normalizedRepoDir)

  return {
    configPath,
    outputDir,
    shortcut: parsed.data.shortcut,
    maxReports: parsed.data.maxReports,
    maxTotalMb: parsed.data.maxTotalMb,
    analysis: {
      enabled: analysisEnabled,
      ...(normalizedRepoDir ? { repoDir: normalizedRepoDir } : {}),
      agent,
      model:
        options?.model ??
        (agent === 'codex' ? LOCAL_TELEMETRY_DEFAULT_CODEX_MODEL : LOCAL_TELEMETRY_DEFAULT_MODEL),
      effort: options?.effort ?? (agent === 'codex' ? LOCAL_TELEMETRY_DEFAULT_CODEX_EFFORT : null),
      timeoutSec: rawAnalysis?.timeoutSec ?? LOCAL_TELEMETRY_DEFAULT_TIMEOUT_SEC,
    },
  }
}

export function toLocalTelemetryStatus(
  config: ResolvedLocalTelemetryConfig | undefined,
): LocalTelemetryStatus {
  if (!config) {
    return {
      enabled: false,
      analysisEnabled: false,
    }
  }
  return {
    enabled: true,
    analysisEnabled: config.analysis.enabled,
    shortcut: config.shortcut,
    ...(config.analysis.enabled
      ? {
          analysisAgent: config.analysis.agent,
          analysisModel: config.analysis.model,
          analysisRepoDir: config.analysis.repoDir,
        }
      : {}),
  }
}
