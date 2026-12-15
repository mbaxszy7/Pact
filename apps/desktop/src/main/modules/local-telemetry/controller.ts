import { BrowserWindow, MenuItem, shell } from 'electron'
import { randomBytes, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, win32 as win32Path } from 'node:path'

import {
  IPC_CHANNELS,
  LOCAL_TELEMETRY_MAX_ANALYSIS_ITEMS,
  LOCAL_TELEMETRY_MAX_IMAGE_BYTES,
  LOCAL_TELEMETRY_MAX_WINDOW_CAPTURE_BYTES,
  LOCAL_TELEMETRY_SESSION_STATE_TIMEOUT_MS,
  SESSION_CONTROL_LOGS_MAX_BYTES,
  SESSION_CONTROL_LOGS_MAX_ROWS,
  localTelemetryCapturePromptSchema,
  localTelemetrySaveResultSchema,
  localTelemetryStateSnapshotSchema,
  type DiagnosticEvent,
  type DiagnosticRecord,
  type LocalTelemetryAnalysisEntry,
  type LocalTelemetryAnalysisEvent,
  type LocalTelemetryExtraImageInput,
  type LocalTelemetryPrepareCaptureInput,
  type LocalTelemetryRemoteViewInput,
  type LocalTelemetryRevealInput,
  type LocalTelemetrySaveInput,
  type LocalTelemetrySaveResult,
  type LocalTelemetrySessionState,
  type LocalTelemetryStateSnapshot,
  type LocalTelemetryStatus,
  type RpcResult,
  type SupportedUiLocale,
} from '@pact/contracts'
import { createNativeTranslator } from '@pact/i18n/native'

import { readRecentDiagnosticLogs } from '../diagnostic-log-reader'
import { LocalTelemetryAnalyzer, type AgyExecutableResolution } from './analyzer'
import {
  resolveSafeOutputDirectoryAsync,
  toLocalTelemetryStatus,
  type ResolvedLocalTelemetryConfig,
} from './config'

const PENDING_CAPTURE_TTL_MS = 10 * 60 * 1000
const OWNED_SNAPSHOT_DIR_PATTERN =
  /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:-\d{3}_[a-f0-9]{4})?_[a-f0-9]{8}$/u
const PRUNE_CONCURRENCY = 4
const RECENT_LOGS_WINDOW_BEFORE_MS = 15 * 60_000
const RECENT_LOGS_WINDOW_AFTER_MS = 5_000
const RECENT_LOGS_MAX_BYTES = 64 * 1024
const RECENT_LOGS_READ_TIMEOUT_MS = 1_500
let snapshotOrderCounter = 0

interface PendingCapture {
  readonly captureId: string
  readonly capturedAt: string
  readonly pngBuffer: Buffer | null
  readonly width: number
  readonly height: number
  readonly timer: ReturnType<typeof setTimeout>
  readonly targetWindow: CaptureTargetWindow
  readonly cleanupWindowListeners?: (() => void) | undefined
  windowInvalidated: boolean
  preparedRequested: boolean
  sessionStateCapture?:
    | {
        readonly sessionId: string | null
        readonly promise: Promise<RpcResult<LocalTelemetrySessionState>>
      }
    | undefined
}

export interface CaptureTargetWindow {
  isDestroyed(): boolean
  readonly webContents: {
    isDestroyed(): boolean
    capturePage(): Promise<{
      getSize(): { width: number; height: number }
      toPNG(): Buffer
    }>
  }
}

export interface LocalTelemetryControllerOptions {
  readonly config: ResolvedLocalTelemetryConfig
  readonly logsDir: string
  readonly databaseFile: string
  readonly appVersion: string
  readonly getSessionState: (
    sessionId: string | null,
  ) => Promise<RpcResult<LocalTelemetrySessionState>>
  readonly resolveAgyExecutable?: (() => Promise<AgyExecutableResolution>) | undefined
  readonly getTargetWindow: () => CaptureTargetWindow | undefined
  readonly sendToWindow: (window: CaptureTargetWindow, channel: string, payload: unknown) => void
  readonly broadcastToWindows: (channel: string, payload: unknown) => void
  readonly recordDiagnostic?: ((event: DiagnosticEvent) => void) | undefined
  readonly openPath?: ((targetPath: string) => Promise<string>) | undefined
  readonly showItemInFolder?: ((targetPath: string) => void) | undefined
  readonly analyzer?: LocalTelemetryAnalyzer | undefined
}

function padTwoDigits(value: number): string {
  return String(value).padStart(2, '0')
}

export function isPathInsideSnapshotRoot(
  candidate: string,
  root: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === 'win32') {
    const rel = win32Path.relative(root.toLowerCase(), candidate.toLowerCase())
    return (
      rel === '' ||
      (rel !== '..' &&
        !rel.startsWith('..\\') &&
        !rel.startsWith('../') &&
        !win32Path.isAbsolute(rel))
    )
  }
  const rel = relative(root, candidate)
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel))
  )
}

function parseSnapshotCapturedAtFromName(name: string): string {
  const match =
    /^(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})(?:-(\d{3})_[a-f0-9]{4})?_[a-f0-9]{8}$/u.exec(name)
  if (!match) return ''
  return `${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5] ?? '000'}Z`
}

function parseSnapshotSortKey(name: string): {
  readonly sec: string
  readonly ms: number
  readonly seq: number
} {
  const match =
    /^(\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2})(?:-(\d{3})_([a-f0-9]{4}))?_[a-f0-9]{8}$/u.exec(name)
  return {
    sec: match?.[1] ?? name.slice(0, 19),
    ms: match?.[2] ? Number.parseInt(match[2], 10) : -1,
    seq: match?.[3] ? Number.parseInt(match[3], 16) : -1,
  }
}

export function compareSnapshotIdsChronological(a: string, b: string): number {
  const ka = parseSnapshotSortKey(a)
  const kb = parseSnapshotSortKey(b)
  return ka.sec.localeCompare(kb.sec) || ka.ms - kb.ms || ka.seq - kb.seq || a.localeCompare(b)
}

const COMPACT_SESSION_ARRAY_KEYS = new Set([
  'recentRuns',
  'unsettledRuns',
  'nativeBindings',
  'recentDelegations',
  'recentFailedActivities',
])

/**
 * Formats `session-state.json` as valid JSON with each run/binding/delegation/activity item on a single
 * line so bounded state arrays stay readable in one `read_file` call.
 */
export function formatCompactSessionStateJson(payload: unknown): string {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return `${JSON.stringify(payload, null, 2)}\n`
  }
  if (![...COMPACT_SESSION_ARRAY_KEYS].some((k) => Array.isArray(Reflect.get(payload, k)))) {
    return `${JSON.stringify(payload, null, 2)}\n`
  }
  const lines: string[] = ['{']
  const entries = Object.entries(payload)
  for (let i = 0; i < entries.length; i += 1) {
    const [key, value] = entries[i]!
    const trailingComma = i < entries.length - 1 ? ',' : ''
    if (COMPACT_SESSION_ARRAY_KEYS.has(key) && Array.isArray(value)) {
      if (value.length === 0) {
        lines.push(`  ${JSON.stringify(key)}: []${trailingComma}`)
      } else {
        lines.push(`  ${JSON.stringify(key)}: [`)
        for (let j = 0; j < value.length; j += 1) {
          const itemComma = j < value.length - 1 ? ',' : ''
          lines.push(`    ${JSON.stringify(value[j])}${itemComma}`)
        }
        lines.push(`  ]${trailingComma}`)
      }
    } else {
      lines.push(`  ${JSON.stringify(key)}: ${JSON.stringify(value)}${trailingComma}`)
    }
  }
  lines.push('}')
  return `${lines.join('\n')}\n`
}

function buildSessionStateDigest(state: LocalTelemetrySessionState): string {
  const lines = [`- Active runs across Pact: ${state.activeRunsCount}`]
  if (state.session) {
    lines.push(
      `- Session: status=${state.session.status}, needsAttention=${state.session.needsAttention}, queueEnabled=${state.session.queueEnabled}${state.session.queuePauseReason ? `, queuePauseReason=${state.session.queuePauseReason}` : ''}`,
    )
  }
  if (state.loopBreaker) {
    const lb = state.loopBreaker
    lines.push(
      `- LoopBreaker: status=${lb.status}, autoPause=${lb.autoPauseEnabled}${lb.reason ? `, reason=${lb.reason}` : ''}${lb.roleSlug ? `, role=@${lb.roleSlug}` : ''}${lb.toolName ? `, tool=${lb.toolName}` : ''}${lb.repeatCount != null ? `, count=${lb.repeatCount}` : ''}${lb.lastAlert ? `, lastAlert=${lb.lastAlert.status}/${lb.lastAlert.reason ?? 'none'}@${lb.lastAlert.updatedAt}${lb.lastAlert.clearedAt ? `->cleared@${lb.lastAlert.clearedAt}` : ''}` : ''}`,
    )
  }
  lines.push(
    `- Recent runs: ${state.recentRuns.length}, Recent delegations: ${state.recentDelegations.length}, Failed activities: ${state.recentFailedActivities.length}`,
  )
  for (const run of state.recentRuns.slice(0, 3)) {
    lines.push(
      `  - Run ${run.id.slice(0, 8)}: agent=${run.agentId}, role=${run.roleSlug ?? run.roleId}, status=${run.status}${run.failureKind ? `, failure=${run.failureKind}` : ''}${run.durationMs != null ? `, durationMs=${run.durationMs}` : ''}`,
    )
  }
  for (const del of state.recentDelegations.slice(0, 3)) {
    lines.push(
      `  - Delegation ${del.id.slice(0, 8)}: @${del.targetRoleSlug} (${del.targetAgentId}), status=${del.status}${del.declineReason ? `, decline=${del.declineReason}` : ''}`,
    )
  }
  for (const act of state.recentFailedActivities.slice(0, 4)) {
    lines.push(
      `  - Failed activity ${act.id.slice(0, 8)} (run ${act.runId.slice(0, 8)}): agent=${act.agentId}, kind=${act.kind}, tool=${act.toolName ?? 'unknown'}, status=${act.status}, seq=${act.sequence}, at=${act.createdAt}`,
    )
  }
  return lines.join('\n')
}

function formatSnapshotDirName(date: Date, seq?: number): string {
  const stamp = `${date.getUTCFullYear()}-${padTwoDigits(date.getUTCMonth() + 1)}-${padTwoDigits(date.getUTCDate())}_${padTwoDigits(date.getUTCHours())}-${padTwoDigits(date.getUTCMinutes())}-${padTwoDigits(date.getUTCSeconds())}-${String(date.getUTCMilliseconds()).padStart(3, '0')}`
  const orderHex = ((seq ?? snapshotOrderCounter++) & 0xffff).toString(16).padStart(4, '0')
  return `${stamp}_${orderHex}_${randomBytes(4).toString('hex')}`
}

function matchesImageMagicBytes(
  buffer: Buffer,
  mimeType: LocalTelemetryExtraImageInput['mimeType'],
): boolean {
  if (buffer.length < 12) return false
  if (mimeType === 'image/png') {
    return (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    )
  }
  if (mimeType === 'image/jpeg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff
  }
  return (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  )
}

const MIME_EXTENSIONS: Record<LocalTelemetryExtraImageInput['mimeType'], string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
}

function extensionForMime(mimeType: LocalTelemetryExtraImageInput['mimeType']): string {
  return MIME_EXTENSIONS[mimeType]
}

/** Shared bounded concurrency gate so nested directory & file inspections never multiply concurrency. */
function createConcurrencyLimiter(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0
  const queue: (() => void)[] = []
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= limit) {
      await new Promise<void>((resolve) => {
        queue.push(resolve)
      })
    }
    active += 1
    try {
      return await task()
    } finally {
      active -= 1
      queue.shift()?.()
    }
  }
}

interface OwnedSnapshotDirInfo {
  readonly name: string
  readonly fullPath: string
  readonly bytes: number
}

async function inspectOwnedSnapshotDirectories(outputDir: string): Promise<OwnedSnapshotDirInfo[]> {
  let names: string[]
  try {
    names = await readdir(outputDir)
  } catch {
    return []
  }

  const limit = createConcurrencyLimiter(PRUNE_CONCURRENCY)
  const candidates = names.filter((name) => OWNED_SNAPSHOT_DIR_PATTERN.test(name))
  const inspected = await Promise.all(
    candidates.map(async (name): Promise<OwnedSnapshotDirInfo | undefined> => {
      const fullPath = join(outputDir, name)
      const dirStats = await limit(async () => {
        try {
          return await lstat(fullPath)
        } catch {
          return undefined
        }
      })
      if (!dirStats || dirStats.isSymbolicLink() || !dirStats.isDirectory()) return undefined

      let entries: string[]
      try {
        entries = await limit(() => readdir(fullPath))
      } catch {
        entries = []
      }
      const sizes = await Promise.all(
        entries.map((entry) =>
          limit(async () => {
            if (entry.startsWith('.')) return 0
            try {
              const stats = await lstat(join(fullPath, entry))
              return stats.isFile() ? stats.size : 0
            } catch {
              return 0
            }
          }),
        ),
      )
      const bytes = sizes.reduce((sum, size) => sum + size, 0)
      return { name, fullPath, bytes }
    }),
  )

  const owned = inspected.filter((item): item is OwnedSnapshotDirInfo => item !== undefined)
  // Sort strictly by immutable UTC timestamp (second + ms + monotonic capture sequence) in directory name
  // so delayed analysis writes or cleanups never invert capture chronological order.
  owned.sort((a, b) => compareSnapshotIdsChronological(a.name, b.name))
  return owned
}

/**
 * Prunes ONLY Pact-owned timestamped snapshot subdirectories under `outputDir` to enforce
 * bounded report count (`maxReports`) and total disk footprint (`maxTotalMb`), while strictly
 * protecting all in-flight writes, active/queued analyses (`protectedDirNames`), and the newest
 * `maxReports` capture window.
 * Only decrements remaining count/bytes after a removal actually succeeds.
 */
export async function pruneOwnedSnapshotDirectories(
  outputDir: string,
  maxReports: number,
  maxTotalMb: number,
  protectedDirNames: ReadonlySet<string> = new Set(),
  extraReservedBytes = 0,
): Promise<{
  readonly remainingCount: number
  readonly totalBytes: number
  readonly deletedNames: readonly string[]
}> {
  const owned = await inspectOwnedSnapshotDirectories(outputDir)
  const maxBytes = maxTotalMb * 1024 * 1024
  let totalBytes = owned.reduce((sum, item) => sum + item.bytes, 0)
  let remainingCount = owned.length
  const deletedNames: string[] = []
  const countKeepNames = new Set(
    owned.slice(Math.max(0, owned.length - maxReports)).map((item) => item.name),
  )

  // Feasibility pre-check & dynamic lower-bound guard: once protected dirs + confirmed unreclaimable
  // dirs (e.g. locked deletions) + extraReservedBytes exceed maxTotalMb, stop pruning immediately
  // so subsequent deletions do not needlessly destroy newer snapshots before save rollback.
  let unreclaimableBytes = owned
    .filter((item) => protectedDirNames.has(item.name))
    .reduce((sum, item) => sum + item.bytes, 0)
  if (unreclaimableBytes + extraReservedBytes > maxBytes) {
    return { remainingCount, totalBytes, deletedNames }
  }

  for (const item of owned) {
    const exceedsCount = remainingCount > maxReports && !countKeepNames.has(item.name)
    const exceedsBytes = totalBytes + extraReservedBytes > maxBytes
    if (!exceedsCount && !exceedsBytes) break
    if (protectedDirNames.has(item.name)) continue
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Confirm removal before crediting freed budget.
      await rm(item.fullPath, { recursive: true, force: true })
      remainingCount -= 1
      totalBytes -= item.bytes
      deletedNames.push(item.name)
    } catch {
      /* Removal failed (e.g. locked file); mark bytes unreclaimable and stop if budget can no longer be met. */
      unreclaimableBytes += item.bytes
      if (unreclaimableBytes + extraReservedBytes > maxBytes) break
    }
  }

  return { remainingCount, totalBytes, deletedNames }
}

async function extractBoundedRecentLogsJsonl(
  logsDir: string,
  capturedAt: string,
  sessionId: string | null,
  signal?: AbortSignal,
): Promise<{ readonly included: boolean; readonly count: number; readonly content: string }> {
  const parsedCapturedMs = Date.parse(capturedAt)
  const anchorMs = Number.isFinite(parsedCapturedMs) ? parsedCapturedMs : Date.now()
  const since = new Date(anchorMs - RECENT_LOGS_WINDOW_BEFORE_MS).toISOString()
  const upperMs = anchorMs + RECENT_LOGS_WINDOW_AFTER_MS
  const deadlineAt = Date.now() + RECENT_LOGS_READ_TIMEOUT_MS
  const baseQuery = {
    since,
    limit: SESSION_CONTROL_LOGS_MAX_ROWS,
    maxBytes: SESSION_CONTROL_LOGS_MAX_BYTES,
    deadlineAt,
  }
  const [generalResult, sessionResult] = await Promise.all([
    readRecentDiagnosticLogs(logsDir, baseQuery, signal, { untilMs: upperMs }).catch(() => ({
      ok: false as const,
      code: 'IO' as const,
      message: 'Failed to read logs.',
    })),
    sessionId
      ? readRecentDiagnosticLogs(logsDir, { ...baseQuery, sessionId }, signal, {
          untilMs: upperMs,
        }).catch(() => ({
          ok: false as const,
          code: 'IO' as const,
          message: 'Failed to read session logs.',
        }))
      : Promise.resolve(undefined),
  ])
  if (!generalResult.ok && (!sessionResult || !sessionResult.ok)) {
    return { included: false, count: 0, content: '' }
  }
  const mergedEntries: DiagnosticRecord[] = [
    ...(generalResult.ok ? generalResult.entries : []),
    ...(sessionResult?.ok ? sessionResult.entries : []),
  ]
  const seen = new Set<string>()
  const dated: Array<{ readonly tsMs: number; readonly line: string }> = []
  for (const entry of mergedEntries) {
    const tsMs = Date.parse(entry.timestamp)
    if (!Number.isFinite(tsMs) || tsMs > upperMs) continue
    const line = JSON.stringify(entry)
    if (seen.has(line)) continue
    seen.add(line)
    dated.push({ tsMs, line })
  }
  dated.sort((left, right) => left.tsMs - right.tsMs || left.line.localeCompare(right.line))
  const selectedReversed: string[] = []
  let totalBytes = 0
  for (let idx = dated.length - 1; idx >= 0; idx -= 1) {
    const row = `${dated[idx]!.line}\n`
    const rowBytes = Buffer.byteLength(row, 'utf8')
    if (totalBytes + rowBytes > RECENT_LOGS_MAX_BYTES) break
    selectedReversed.push(row)
    totalBytes += rowBytes
  }
  selectedReversed.reverse()
  return {
    included: true,
    count: selectedReversed.length,
    content: selectedReversed.join(''),
  }
}

function formatRemoteViewSummary(remoteView: LocalTelemetryRemoteViewInput): string {
  const host = remoteView.hostLabel ?? remoteView.hostKey
  const remoteSession = remoteView.remoteSessionId ?? 'none'
  return `Remote host \`${host}\` (remote session ID: \`${remoteSession}\`; local \`session-state.json\` reflects host-local runtime only)`
}

function buildContextMarkdown(input: {
  readonly snapshotId: string
  readonly capturedAt: string
  readonly appVersion: string
  readonly platform: string
  readonly arch: string
  readonly sessionId: string | null
  readonly remoteView?: LocalTelemetryRemoteViewInput | undefined
  readonly category: LocalTelemetrySaveInput['category']
  readonly note: string
  readonly screenshotFiles: readonly string[]
  readonly logsDir: string
  readonly sessionStateIncluded: boolean
  readonly sessionStateCapturedAt?: string | undefined
  readonly recentLogsIncluded: boolean
  readonly recentLogsCount: number
}): string {
  const remoteViewSummary = input.remoteView ? formatRemoteViewSummary(input.remoteView) : undefined
  return [
    `# Pact Incident Snapshot (${input.snapshotId})`,
    '',
    `- **Captured At (UTC)**: ${input.capturedAt}`,
    `- **App Version**: ${input.appVersion}`,
    `- **Platform**: ${input.platform} (${input.arch})`,
    ...(remoteViewSummary
      ? [
          `- **Active View**: ${remoteViewSummary}`,
          `- **Active Local Session ID**: ${input.sessionId ?? 'none'}`,
        ]
      : [`- **Active Session ID**: ${input.sessionId ?? 'none'}`]),
    `- **Category**: ${input.category ?? 'unspecified'}`,
    `- **Live Logs Directory**: \`${input.logsDir}\` (read via built-in \`read_file\` only if wider history beyond \`recent-logs.jsonl\` is required)`,
    `- **Recent Logs Extracted**: ${input.recentLogsIncluded ? `yes (\`recent-logs.jsonl\`, ${input.recentLogsCount} entries in capture window)` : 'no (unavailable)'}`,
    `- **Session State Included**: ${input.sessionStateIncluded ? (input.sessionStateCapturedAt ? `yes (\`session-state.json\`, captured ${input.sessionStateCapturedAt}; curated SQLite metadata export, direct database access disabled)` : 'yes (`session-state.json`; curated SQLite metadata export, direct database access disabled)') : 'no (unavailable or timed out)'}`,
    '',
    '## Screenshots',
    ...(input.screenshotFiles.length > 0
      ? input.screenshotFiles.map((name) => `- \`${name}\``)
      : ['- (none)']),
    '',
    '## User Note',
    input.note.trim().length > 0 ? input.note.trim() : '(empty)',
    '',
  ].join('\n')
}

export class LocalTelemetryController {
  private readonly analyzer: LocalTelemetryAnalyzer
  private readonly inFlightSnapshotDirs = new Set<string>()
  private readonly savingCaptureIds = new Set<string>()
  private readonly recentEntries = new Map<string, LocalTelemetryAnalysisEntry>()
  private storageQueue: Promise<void> = Promise.resolve()
  private reservedAnalysisBytes = 0
  private inFlightCapture: Promise<boolean> | undefined
  private pendingCapture: PendingCapture | undefined
  private captureSeq = 0
  private shuttingDown = false
  private disposed = false
  private readonly lifecycleAbortController = new AbortController()

  constructor(private readonly options: LocalTelemetryControllerOptions) {
    this.analyzer =
      options.analyzer ??
      new LocalTelemetryAnalyzer({
        resolveAgyExecutable: options.resolveAgyExecutable,
        reserveCommitBytes: (snapshotId, additionalBytes) =>
          this.reserveAnalysisBytes(snapshotId, additionalBytes),
        onEvent: (event: LocalTelemetryAnalysisEvent) => {
          this.recordAnalysisEntryFromEvent(event)
          this.recordAnalysisDiagnostic(event)
          this.options.broadcastToWindows(IPC_CHANNELS.localTelemetryAnalysisEvent, event)
        },
        onSettled: () => {
          void this.reconcileRetention()
        },
      })
  }

  getStatus(): LocalTelemetryStatus {
    return toLocalTelemetryStatus(this.options.config)
  }

  getState(): Promise<LocalTelemetryStateSnapshot> {
    return this.enqueueStorageOp(async () => {
      const merged = new Map<string, LocalTelemetryAnalysisEntry>()
      let diskNames: Set<string> | undefined

      const safeOutputDir = await resolveSafeOutputDirectoryAsync(this.options.config.outputDir)
      if (safeOutputDir) {
        try {
          const names = await readdir(safeOutputDir)
          const allOwnedNames = names.filter((name) => OWNED_SNAPSHOT_DIR_PATTERN.test(name))
          diskNames = new Set(allOwnedNames)
          const ownedNames = allOwnedNames
            .toSorted((a, b) => compareSnapshotIdsChronological(b, a))
            .slice(0, 20)
          await Promise.all(
            ownedNames.map(async (name) => {
              const snapshotDir = join(safeOutputDir, name)
              const analysisFile = join(snapshotDir, 'analysis.md')
              let hasAnalysis = false
              try {
                const stats = await lstat(analysisFile)
                hasAnalysis = stats.isFile() && !stats.isSymbolicLink() && stats.size > 0
              } catch {
                hasAnalysis = false
              }
              merged.set(name, {
                snapshotId: name,
                snapshotDir,
                capturedAt: parseSnapshotCapturedAtFromName(name) || new Date().toISOString(),
                status: hasAnalysis ? 'completed' : 'saved',
                ...(hasAnalysis ? { analysisFile } : {}),
              })
            }),
          )
        } catch {
          /* Best-effort snapshot directory listing for Settings view. */
        }
      }

      const protectedIds = new Set<string>([
        ...this.inFlightSnapshotDirs,
        ...this.analyzer.protectedSnapshotIds(),
      ])
      for (const [id, entry] of this.recentEntries) {
        const isActiveEntry = entry.status === 'running' || entry.status === 'queued'
        if (isActiveEntry || protectedIds.has(id) || diskNames === undefined || diskNames.has(id)) {
          merged.set(id, entry)
        }
      }

      const statusOrder: Record<LocalTelemetryAnalysisEntry['status'], number> = {
        running: 0,
        queued: 1,
        completed: 2,
        failed: 3,
        timeout: 4,
        saved: 5,
      }
      const entries = [...merged.values()]
        .toSorted((a, b) => {
          const activeA =
            a.status === 'running' || a.status === 'queued' ? statusOrder[a.status] : 2
          const activeB =
            b.status === 'running' || b.status === 'queued' ? statusOrder[b.status] : 2
          if (activeA !== activeB) return activeA - activeB
          return compareSnapshotIdsChronological(b.snapshotId, a.snapshotId)
        })
        .slice(0, LOCAL_TELEMETRY_MAX_ANALYSIS_ITEMS)

      const { activeCount, queuedCount } = this.analyzer.getCounts()

      return localTelemetryStateSnapshotSchema.parse({
        enabled: true,
        analysisEnabled: this.options.config.analysis.enabled,
        shortcut: this.options.config.shortcut,
        outputDir: this.options.config.outputDir,
        ...(this.options.config.analysis.enabled
          ? {
              analysisModel: this.options.config.analysis.model,
              analysisRepoDir: this.options.config.analysis.repoDir,
            }
          : {}),
        activeCount,
        queuedCount,
        entries,
      })
    })
  }

  createMenuItems(locale: SupportedUiLocale): MenuItem[] {
    const { t } = createNativeTranslator(locale)
    const captureClick = (_item: MenuItem, browserWindow?: Electron.BaseWindow): void => {
      const target =
        browserWindow instanceof BrowserWindow ? browserWindow : this.options.getTargetWindow()
      void this.triggerCapture(target)
    }
    let captureItem: MenuItem
    try {
      captureItem = new MenuItem({
        label: t('native.menu.capture_snapshot'),
        accelerator: this.options.config.shortcut,
        click: captureClick,
      })
    } catch {
      this.options.recordDiagnostic?.({
        operation: 'debug',
        phase: 'failed',
        level: 'warn',
        code: 'VALIDATION',
      })
      captureItem = new MenuItem({
        label: t('native.menu.capture_snapshot'),
        click: captureClick,
      })
    }
    return [
      new MenuItem({ type: 'separator' }),
      captureItem,
      new MenuItem({
        label: t('native.menu.open_snapshots_folder'),
        click: () => {
          void this.openSnapshotsFolder()
        },
      }),
    ]
  }

  triggerCapture(windowOverride?: CaptureTargetWindow): Promise<boolean> {
    if (this.disposed || this.shuttingDown || this.savingCaptureIds.size > 0) {
      return Promise.resolve(false)
    }
    if (this.pendingCapture) {
      const ownerWindow = this.pendingCapture.targetWindow
      const ownerGone =
        this.pendingCapture.windowInvalidated ||
        ownerWindow.isDestroyed() ||
        ownerWindow.webContents.isDestroyed()
      if (ownerGone) {
        this.clearPendingCapture()
      } else {
        // Ignore duplicate trigger while modal is open so we never screenshot the modal itself.
        return Promise.resolve(false)
      }
    }
    // Coalesce rapid duplicate capture triggers instead of running redundant capturePage() encodes.
    if (this.inFlightCapture) return this.inFlightCapture
    const run = this.performCapture(windowOverride).finally(() => {
      if (this.inFlightCapture === run) {
        this.inFlightCapture = undefined
      }
    })
    this.inFlightCapture = run
    return run
  }

  prepareCapture(input: LocalTelemetryPrepareCaptureInput): RpcResult<{ prepared: boolean }> {
    if (this.disposed || this.shuttingDown) {
      return { ok: true, value: { prepared: false } }
    }
    const pending =
      this.pendingCapture?.captureId === input.captureId ? this.pendingCapture : undefined
    if (!pending) {
      return { ok: true, value: { prepared: false } }
    }
    pending.preparedRequested = true
    if (!pending.sessionStateCapture) {
      pending.sessionStateCapture = {
        sessionId: input.sessionId,
        promise: this.fetchSessionStateBounded(input.sessionId),
      }
    }
    return { ok: true, value: { prepared: true } }
  }

  cancelCapture(captureId: string): RpcResult<{ cancelled: true }> {
    if (this.pendingCapture?.captureId === captureId && !this.savingCaptureIds.has(captureId)) {
      this.clearPendingCapture()
    }
    return { ok: true, value: { cancelled: true } }
  }

  async saveSnapshot(input: LocalTelemetrySaveInput): Promise<RpcResult<LocalTelemetrySaveResult>> {
    if (this.disposed || this.shuttingDown) {
      return {
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'Local telemetry controller is shutting down.',
        },
      }
    }

    if (this.savingCaptureIds.has(input.captureId)) {
      return {
        ok: false,
        error: { code: 'CONFLICT', message: 'This capture is already being saved.' },
      }
    }

    const pending =
      this.pendingCapture?.captureId === input.captureId ? this.pendingCapture : undefined
    if (!pending) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'This capture session expired or was already saved.',
        },
      }
    }

    // Validate extra images & initial budget BEFORE consuming pendingCapture so user can fix & retry.
    const includeWindowPng = input.includeWindowScreenshot && pending.pngBuffer !== null
    const decodedExtras: { filename: string; buffer: Buffer }[] = []
    let imageAndNoteBytes =
      (includeWindowPng && pending.pngBuffer ? pending.pngBuffer.length : 0) +
      Buffer.byteLength(input.note, 'utf8')

    for (const [index, extra] of input.extraImages.entries()) {
      const buffer = Buffer.from(extra.dataBase64, 'base64')
      if (buffer.length === 0 || buffer.length > LOCAL_TELEMETRY_MAX_IMAGE_BYTES) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'Attached screenshot exceeds the 10 MB limit.' },
        }
      }
      if (!matchesImageMagicBytes(buffer, extra.mimeType)) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'Attached screenshot format is invalid.' },
        }
      }
      imageAndNoteBytes += buffer.length
      const seq = String(index + (includeWindowPng ? 2 : 1)).padStart(2, '0')
      decodedExtras.push({
        filename: `${seq}-extra-${index + 1}.${extensionForMime(extra.mimeType)}`,
        buffer,
      })
    }

    const maxBudgetBytes = this.options.config.maxTotalMb * 1024 * 1024
    if (imageAndNoteBytes > maxBudgetBytes) {
      return {
        ok: false,
        error: {
          code: 'CONTEXT_TOO_LARGE',
          message: 'Snapshot exceeds the configured maxTotalMb storage budget.',
        },
      }
    }

    this.savingCaptureIds.add(input.captureId)
    try {
      // Reuse session state frozen at capture instant; if prepareCapture ran and failed/mismatched,
      // do not spoof a later DB snapshot. Direct callers without prepareCapture retain bounded fetch.
      const sessionId = input.sessionId ?? null
      const recentLogsPromise = extractBoundedRecentLogsJsonl(
        this.options.logsDir,
        pending.capturedAt,
        sessionId,
        this.lifecycleAbortController.signal,
      )
      let sessionStatePromise: Promise<RpcResult<LocalTelemetrySessionState>>
      if (pending.preparedRequested) {
        sessionStatePromise =
          pending.sessionStateCapture && pending.sessionStateCapture.sessionId === sessionId
            ? pending.sessionStateCapture.promise
            : Promise.resolve({
                ok: false,
                error: {
                  code: 'CONFLICT',
                  message: 'Frozen capture session state is unavailable.',
                },
              })
      } else {
        sessionStatePromise = this.fetchSessionStateBounded(sessionId)
      }
      const [sessionStateResult, recentLogs] = await Promise.all([
        sessionStatePromise,
        recentLogsPromise,
      ])

      return await this.enqueueStorageOp(async (): Promise<RpcResult<LocalTelemetrySaveResult>> => {
        if (this.disposed || this.shuttingDown) {
          return {
            ok: false,
            error: {
              code: 'RUNTIME_UNAVAILABLE',
              message: 'Local telemetry controller is shutting down.',
            },
          }
        }

        const safeOutputDir = await this.ensureSafeOutputDir()
        if (!safeOutputDir) {
          return {
            ok: false,
            error: {
              code: 'PERMISSION_DENIED',
              message: 'Configured local telemetry output directory is unsafe or unavailable.',
            },
          }
        }

        const snapshotId = formatSnapshotDirName(new Date(pending.capturedAt))
        const snapshotDir = join(safeOutputDir, snapshotId)
        let createdSnapshotDir: string | undefined
        let committed = false
        this.inFlightSnapshotDirs.add(snapshotId)

        try {
          const screenshotFiles: string[] = []
          if (includeWindowPng && pending.pngBuffer) screenshotFiles.push('01-window.png')
          for (const extra of decodedExtras) screenshotFiles.push(extra.filename)

          const sessionStateIncluded = sessionStateResult.ok
          const sessionStatePayload = sessionStateResult.ok
            ? sessionStateResult.value
            : {
                available: false,
                capturedAt: pending.capturedAt,
                sessionId,
                reason: sessionStateResult.error.code,
              }
          const sessionStateJson = formatCompactSessionStateJson(sessionStatePayload)
          const sessionStateDigest = sessionStateResult.ok
            ? buildSessionStateDigest(sessionStateResult.value)
            : undefined
          const remoteViewSummary = input.remoteView
            ? formatRemoteViewSummary(input.remoteView)
            : undefined
          const contextMd = buildContextMarkdown({
            snapshotId,
            capturedAt: pending.capturedAt,
            appVersion: this.options.appVersion,
            platform: process.platform,
            arch: process.arch,
            sessionId,
            remoteView: input.remoteView,
            category: input.category ?? null,
            note: input.note,
            screenshotFiles,
            logsDir: this.options.logsDir,
            sessionStateIncluded,
            ...(sessionStateResult.ok
              ? { sessionStateCapturedAt: sessionStateResult.value.capturedAt }
              : {}),
            recentLogsIncluded: recentLogs.included,
            recentLogsCount: recentLogs.count,
          })

          // Verify exact actual base snapshot size + protected dirs fit within maxTotalMb before creating directory.
          const recentLogsBytes = recentLogs.included
            ? Buffer.byteLength(recentLogs.content, 'utf8')
            : 0
          const actualBaseBytes =
            (includeWindowPng && pending.pngBuffer ? pending.pngBuffer.length : 0) +
            decodedExtras.reduce((sum, item) => sum + item.buffer.length, 0) +
            Buffer.byteLength(sessionStateJson, 'utf8') +
            recentLogsBytes +
            Buffer.byteLength(contextMd, 'utf8')
          const existingOwned = await inspectOwnedSnapshotDirectories(safeOutputDir)
          const protectedDirs = this.collectProtectedDirNames()
          const protectedBytes = existingOwned
            .filter((item) => protectedDirs.has(item.name))
            .reduce((sum, item) => sum + item.bytes, 0)
          if (protectedBytes + this.reservedAnalysisBytes + actualBaseBytes > maxBudgetBytes) {
            return {
              ok: false,
              error: {
                code: 'CONTEXT_TOO_LARGE',
                message: 'Snapshot exceeds the configured maxTotalMb storage budget.',
              },
            }
          }

          try {
            await mkdir(snapshotDir, { mode: 0o700 })
            createdSnapshotDir = snapshotDir
          } catch {
            return {
              ok: false,
              error: { code: 'INTERNAL', message: 'Could not create snapshot directory.' },
            }
          }

          const writes: Promise<void>[] = []
          if (includeWindowPng && pending.pngBuffer) {
            writes.push(
              writeFile(join(snapshotDir, '01-window.png'), pending.pngBuffer, { mode: 0o600 }),
            )
          }
          for (const extra of decodedExtras) {
            writes.push(writeFile(join(snapshotDir, extra.filename), extra.buffer, { mode: 0o600 }))
          }
          writes.push(
            writeFile(join(snapshotDir, 'session-state.json'), sessionStateJson, {
              encoding: 'utf8',
              mode: 0o600,
            }),
            ...(recentLogs.included
              ? [
                  writeFile(join(snapshotDir, 'recent-logs.jsonl'), recentLogs.content, {
                    encoding: 'utf8',
                    mode: 0o600,
                  }),
                ]
              : []),
            writeFile(join(snapshotDir, 'context.md'), contextMd, {
              encoding: 'utf8',
              mode: 0o600,
            }),
          )

          const settledWrites = await Promise.allSettled(writes)
          if (settledWrites.some((outcome) => outcome.status === 'rejected')) {
            return {
              ok: false,
              error: { code: 'INTERNAL', message: 'Could not save snapshot files.' },
            }
          }

          // Reconcile retention BEFORE committing pendingCapture so locked-delete over-budget rejections
          // cleanly roll back the directory and keep pendingCapture available for user retry.
          const pruneResult = await pruneOwnedSnapshotDirectories(
            safeOutputDir,
            this.options.config.maxReports,
            this.options.config.maxTotalMb,
            this.collectProtectedDirNames(snapshotId),
            this.reservedAnalysisBytes,
          )
          for (const deletedName of pruneResult.deletedNames) {
            this.recentEntries.delete(deletedName)
          }
          if (pruneResult.totalBytes + this.reservedAnalysisBytes > maxBudgetBytes) {
            return {
              ok: false,
              error: {
                code: 'CONTEXT_TOO_LARGE',
                message: 'Snapshot exceeds the configured maxTotalMb storage budget.',
              },
            }
          }

          committed = true
          if (this.pendingCapture?.captureId === input.captureId) {
            this.clearPendingCapture()
          }

          let analysisStarted = false
          let analysisQueued = false
          let analysisSkippedReason: LocalTelemetrySaveResult['analysisSkippedReason']
          if (input.runAnalysis) {
            const started = this.analyzer.start({
              snapshotId,
              snapshotDir,
              logsDir: this.options.logsDir,
              repoDir: this.options.config.analysis.repoDir ?? '',
              capturedAt: pending.capturedAt,
              appVersion: this.options.appVersion,
              platform: process.platform,
              arch: process.arch,
              sessionId,
              category: input.category ?? null,
              note: input.note,
              screenshotFiles,
              sessionStateIncluded,
              recentLogsIncluded: recentLogs.included,
              recentLogsCount: recentLogs.count,
              ...(remoteViewSummary ? { remoteViewSummary } : {}),
              ...(sessionStateDigest ? { sessionStateDigest } : {}),
              analysis: this.options.config.analysis,
            })
            if (started.started) {
              analysisStarted = true
              analysisQueued = Boolean(started.queued)
            } else {
              analysisSkippedReason = started.reason
            }
          }

          if (!analysisStarted) {
            this.recordRecentEntry({
              snapshotId,
              snapshotDir,
              capturedAt: pending.capturedAt,
              status: 'saved',
              category: input.category ?? null,
            })
          }

          this.options.recordDiagnostic?.({
            operation: 'debug',
            phase: 'completed',
            count: screenshotFiles.length,
            ...(sessionId ? { sessionId } : {}),
          })

          return {
            ok: true,
            value: localTelemetrySaveResultSchema.parse({
              snapshotId,
              snapshotDir,
              screenshotCount: screenshotFiles.length,
              sessionStateIncluded,
              analysisStarted,
              ...(analysisQueued ? { analysisQueued: true } : {}),
              ...(analysisSkippedReason ? { analysisSkippedReason } : {}),
            }),
          }
        } finally {
          this.inFlightSnapshotDirs.delete(snapshotId)
          if (!committed && createdSnapshotDir) {
            await rm(createdSnapshotDir, { recursive: true, force: true }).catch(() => undefined)
          }
        }
      })
    } finally {
      this.savingCaptureIds.delete(input.captureId)
      if (this.pendingCapture?.captureId === input.captureId) {
        const ownerWindow = this.pendingCapture.targetWindow
        const ownerGone =
          this.pendingCapture.windowInvalidated ||
          ownerWindow.isDestroyed() ||
          ownerWindow.webContents.isDestroyed()
        if (ownerGone) {
          this.clearPendingCapture()
        }
      }
    }
  }

  async revealPath(input: LocalTelemetryRevealInput): Promise<RpcResult<{ revealed: true }>> {
    const safeOutputDir = await this.ensureSafeOutputDir()
    if (!safeOutputDir) {
      return {
        ok: false,
        error: { code: 'PERMISSION_DENIED', message: 'Snapshots directory is unavailable.' },
      }
    }

    let realOutputDir: string
    let realTarget: string
    try {
      realOutputDir = await realpath(safeOutputDir)
      realTarget = await realpath(input.path)
    } catch {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Target path does not exist.' },
      }
    }

    const inside = isPathInsideSnapshotRoot(realTarget, realOutputDir)
    if (!inside) {
      return {
        ok: false,
        error: {
          code: 'PERMISSION_DENIED',
          message: 'Target path is outside the local snapshots directory.',
        },
      }
    }

    const openPath = this.options.openPath ?? ((target: string) => shell.openPath(target))
    const showInFolder =
      this.options.showItemInFolder ?? ((target: string) => shell.showItemInFolder(target))

    if (input.mode === 'folder') {
      const error = await openPath(realTarget)
      if (error) {
        return {
          ok: false,
          error: { code: 'INTERNAL', message: 'Could not open snapshots folder.' },
        }
      }
    } else if (realTarget.endsWith('.md')) {
      const error = await openPath(realTarget)
      if (error) {
        showInFolder(realTarget)
      }
    } else {
      showInFolder(realTarget)
    }

    return { ok: true, value: { revealed: true } }
  }

  async openSnapshotsFolder(): Promise<boolean> {
    const safeOutputDir = await this.ensureSafeOutputDir()
    if (!safeOutputDir) return false
    const openPath = this.options.openPath ?? ((target: string) => shell.openPath(target))
    const error = await openPath(safeOutputDir).catch(() => 'failed')
    return error === ''
  }

  beginShutdown(): void {
    this.shuttingDown = true
    if (!this.lifecycleAbortController.signal.aborted) {
      this.lifecycleAbortController.abort()
    }
    this.clearPendingCapture()
    this.analyzer.beginShutdown()
  }

  async waitForShutdown(timeoutMs: number): Promise<void> {
    this.beginShutdown()
    const storageSettled = this.storageQueue.catch(() => undefined)
    const analyzerSettled = this.analyzer.waitForShutdown(timeoutMs)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.all([storageSettled, analyzerSettled]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, timeoutMs))
          timer.unref()
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  dispose(): void {
    this.disposed = true
    if (!this.lifecycleAbortController.signal.aborted) {
      this.lifecycleAbortController.abort()
    }
    this.clearPendingCapture()
    this.analyzer.dispose()
  }

  private enqueueStorageOp<T>(work: () => Promise<T>): Promise<T> {
    const next = this.storageQueue.then(work, work)
    this.storageQueue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  /**
   * Serialized byte reservation gate for analysis outputs (`analysis-settings.json` and `analysis.md`).
   * Prunes older unprotected snapshots first to make room, accounts for in-flight reservations
   * across queued writes, and returns an idempotent release callback once committed.
   */
  private reserveAnalysisBytes(
    snapshotId: string,
    additionalBytes: number,
  ): Promise<(() => void) | null> {
    return this.enqueueStorageOp(async () => {
      if (this.disposed || this.shuttingDown) return null
      const safeOutputDir = await this.ensureSafeOutputDir()
      if (!safeOutputDir) return null
      const protectedDirs = this.collectProtectedDirNames(snapshotId)
      const preOwned = await inspectOwnedSnapshotDirectories(safeOutputDir)
      for (const item of preOwned) {
        if (compareSnapshotIdsChronological(item.name, snapshotId) > 0) {
          protectedDirs.add(item.name)
        }
      }
      const totalNeed = this.reservedAnalysisBytes + additionalBytes
      const { totalBytes, deletedNames } = await pruneOwnedSnapshotDirectories(
        safeOutputDir,
        this.options.config.maxReports,
        this.options.config.maxTotalMb,
        protectedDirs,
        totalNeed,
      )
      for (const deletedName of deletedNames) {
        this.recentEntries.delete(deletedName)
      }
      const maxBytes = this.options.config.maxTotalMb * 1024 * 1024
      if (totalBytes + totalNeed > maxBytes) {
        return null
      }
      this.reservedAnalysisBytes += additionalBytes
      let released = false
      return () => {
        if (released) return
        released = true
        this.reservedAnalysisBytes = Math.max(0, this.reservedAnalysisBytes - additionalBytes)
      }
    })
  }

  private async performCapture(windowOverride?: CaptureTargetWindow): Promise<boolean> {
    if (this.disposed || this.shuttingDown) return false
    const targetWindow = windowOverride ?? this.options.getTargetWindow()
    if (!targetWindow || targetWindow.isDestroyed()) return false

    const seq = ++this.captureSeq
    const capturedAt = new Date().toISOString()

    let pngBuffer: Buffer | null = null
    let width = 0
    let height = 0
    try {
      const image = await targetWindow.webContents.capturePage()
      const size = image.getSize()
      const encoded = image.toPNG()
      if (encoded.length > 0 && encoded.length <= LOCAL_TELEMETRY_MAX_WINDOW_CAPTURE_BYTES) {
        pngBuffer = encoded
        width = size.width
        height = size.height
      }
    } catch {
      /* Proceed even if screenshot capture fails (e.g. headless window); user can still attach images/notes. */
    }

    if (
      this.disposed ||
      this.shuttingDown ||
      seq !== this.captureSeq ||
      targetWindow.isDestroyed() ||
      targetWindow.webContents.isDestroyed()
    ) {
      return false
    }

    this.clearPendingCapture()
    const captureId = randomUUID()
    const timer = setTimeout(() => {
      if (this.pendingCapture?.captureId === captureId) {
        this.clearPendingCapture()
      }
    }, PENDING_CAPTURE_TTL_MS)
    timer.unref()

    let cleanupWindowListeners: (() => void) | undefined
    const onFn: unknown = Reflect.get(targetWindow.webContents, 'on')
    const offFn: unknown = Reflect.get(targetWindow.webContents, 'removeListener')
    if (typeof onFn === 'function' && typeof offFn === 'function') {
      const onInvalidate = (): void => {
        if (this.pendingCapture?.captureId !== captureId) return
        if (this.savingCaptureIds.has(captureId)) {
          this.pendingCapture.windowInvalidated = true
          this.pendingCapture.cleanupWindowListeners?.()
          return
        }
        this.clearPendingCapture()
      }
      Reflect.apply(onFn, targetWindow.webContents, ['destroyed', onInvalidate])
      Reflect.apply(onFn, targetWindow.webContents, ['did-navigate', onInvalidate])
      cleanupWindowListeners = () => {
        Reflect.apply(offFn, targetWindow.webContents, ['destroyed', onInvalidate])
        Reflect.apply(offFn, targetWindow.webContents, ['did-navigate', onInvalidate])
      }
    }

    this.pendingCapture = {
      captureId,
      capturedAt,
      pngBuffer,
      width,
      height,
      timer,
      targetWindow,
      cleanupWindowListeners,
      windowInvalidated: false,
      preparedRequested: false,
    }

    const prompt = localTelemetryCapturePromptSchema.parse({
      captureId,
      capturedAt,
      previewDataUrl: pngBuffer ? `data:image/png;base64,${pngBuffer.toString('base64')}` : null,
      windowWidth: width,
      windowHeight: height,
      analysisEnabled: this.options.config.analysis.enabled,
      ...(this.options.config.analysis.enabled
        ? { analysisModel: this.options.config.analysis.model }
        : {}),
    })

    this.options.sendToWindow(targetWindow, IPC_CHANNELS.localTelemetryCapturePrompt, prompt)
    return true
  }

  private collectProtectedDirNames(extraName?: string): Set<string> {
    const protectedDirs = new Set<string>(this.inFlightSnapshotDirs)
    for (const activeOrQueued of this.analyzer.protectedSnapshotIds()) {
      protectedDirs.add(activeOrQueued)
    }
    if (extraName) protectedDirs.add(extraName)
    return protectedDirs
  }

  private recordRecentEntry(entry: LocalTelemetryAnalysisEntry): void {
    if (
      this.recentEntries.size >= LOCAL_TELEMETRY_MAX_ANALYSIS_ITEMS &&
      !this.recentEntries.has(entry.snapshotId)
    ) {
      let evictKey: string | undefined
      for (const [key, existing] of this.recentEntries) {
        if (existing.status !== 'running' && existing.status !== 'queued') {
          evictKey = key
          break
        }
      }
      if (evictKey === undefined) {
        evictKey = this.recentEntries.keys().next().value
      }
      if (evictKey !== undefined) this.recentEntries.delete(evictKey)
    }
    this.recentEntries.set(entry.snapshotId, entry)
  }

  private recordAnalysisEntryFromEvent(event: LocalTelemetryAnalysisEvent): void {
    const existing = this.recentEntries.get(event.snapshotId)
    const statusMap: Record<
      LocalTelemetryAnalysisEvent['status'],
      LocalTelemetryAnalysisEntry['status']
    > = {
      queued: 'queued',
      started: 'running',
      completed: 'completed',
      failed: 'failed',
      timeout: 'timeout',
    }
    this.recordRecentEntry({
      snapshotId: event.snapshotId,
      snapshotDir: event.snapshotDir,
      capturedAt:
        event.capturedAt ??
        existing?.capturedAt ??
        (parseSnapshotCapturedAtFromName(event.snapshotId) || new Date().toISOString()),
      status: statusMap[event.status],
      category: event.category !== undefined ? event.category : (existing?.category ?? null),
      ...((event.model ?? existing?.model) ? { model: event.model ?? existing?.model } : {}),
      ...((event.startedAt ?? existing?.startedAt)
        ? { startedAt: event.startedAt ?? existing?.startedAt }
        : {}),
      ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
      ...(event.analysisFile ? { analysisFile: event.analysisFile } : {}),
      ...((event.conversationId ?? existing?.conversationId)
        ? { conversationId: event.conversationId ?? existing?.conversationId }
        : {}),
      ...(event.errorCode ? { errorCode: event.errorCode } : {}),
      ...(event.errorMessage ? { errorMessage: event.errorMessage } : {}),
    })
  }

  private recordAnalysisDiagnostic(event: LocalTelemetryAnalysisEvent): void {
    if (event.status === 'queued') return
    const phase =
      event.status === 'started'
        ? 'started'
        : event.status === 'completed'
          ? 'completed'
          : event.status === 'timeout'
            ? 'timeout'
            : 'failed'
    this.options.recordDiagnostic?.({
      operation: 'debug',
      phase,
      level: phase === 'failed' || phase === 'timeout' ? 'warn' : 'info',
      ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
    })
  }

  private reconcileRetention(): Promise<void> {
    return this.enqueueStorageOp(async () => {
      if (this.disposed || this.shuttingDown) return
      const safeOutputDir = await this.ensureSafeOutputDir()
      if (!safeOutputDir) return
      const pruneResult = await pruneOwnedSnapshotDirectories(
        safeOutputDir,
        this.options.config.maxReports,
        this.options.config.maxTotalMb,
        this.collectProtectedDirNames(),
        this.reservedAnalysisBytes,
      )
      for (const deletedName of pruneResult.deletedNames) {
        this.recentEntries.delete(deletedName)
      }
    })
  }

  private clearPendingCapture(): void {
    if (this.pendingCapture) {
      clearTimeout(this.pendingCapture.timer)
      this.pendingCapture.cleanupWindowListeners?.()
      this.pendingCapture = undefined
    }
  }

  private async ensureSafeOutputDir(): Promise<string | undefined> {
    const candidate = await resolveSafeOutputDirectoryAsync(this.options.config.outputDir)
    if (!candidate) return undefined
    try {
      await mkdir(candidate, { recursive: true, mode: 0o700 })
      const stats = await lstat(candidate)
      if (stats.isSymbolicLink() || !stats.isDirectory()) return undefined
      return await realpath(candidate)
    } catch {
      return undefined
    }
  }

  private async fetchSessionStateBounded(
    sessionId: string | null,
  ): Promise<RpcResult<LocalTelemetrySessionState>> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        this.options.getSessionState(sessionId),
        new Promise<RpcResult<LocalTelemetrySessionState>>((resolveTimeout) => {
          timer = setTimeout(() => {
            resolveTimeout({
              ok: false,
              error: { code: 'TIMEOUT', message: 'Session state snapshot timed out.' },
            })
          }, LOCAL_TELEMETRY_SESSION_STATE_TIMEOUT_MS)
          timer.unref()
        }),
      ])
    } catch {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Session state snapshot failed.' },
      }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}
