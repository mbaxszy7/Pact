import { BrowserWindow, MenuItem, shell } from 'electron'
import { randomBytes, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'

import {
  IPC_CHANNELS,
  LOCAL_TELEMETRY_MAX_IMAGE_BYTES,
  LOCAL_TELEMETRY_MAX_WINDOW_CAPTURE_BYTES,
  LOCAL_TELEMETRY_SESSION_STATE_TIMEOUT_MS,
  localTelemetryCapturePromptSchema,
  localTelemetrySaveResultSchema,
  type DiagnosticEvent,
  type LocalTelemetryAnalysisEvent,
  type LocalTelemetryExtraImageInput,
  type LocalTelemetryRevealInput,
  type LocalTelemetrySaveInput,
  type LocalTelemetrySaveResult,
  type LocalTelemetrySessionState,
  type LocalTelemetryStatus,
  type RpcResult,
  type SupportedUiLocale,
} from '@pact/contracts'
import { createNativeTranslator } from '@pact/i18n/native'

import { LocalTelemetryAnalyzer, type AgyExecutableResolution } from './analyzer'
import {
  resolveSafeOutputDirectoryAsync,
  toLocalTelemetryStatus,
  type ResolvedLocalTelemetryConfig,
} from './config'

const PENDING_CAPTURE_TTL_MS = 10 * 60 * 1000
const OWNED_SNAPSHOT_DIR_PATTERN = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}_[a-f0-9]{8}$/u
const PRUNE_CONCURRENCY = 4

interface PendingCapture {
  readonly captureId: string
  readonly capturedAt: string
  readonly pngBuffer: Buffer | null
  readonly width: number
  readonly height: number
  readonly timer: ReturnType<typeof setTimeout>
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

function formatSnapshotDirName(date: Date): string {
  const stamp = `${date.getUTCFullYear()}-${padTwoDigits(date.getUTCMonth() + 1)}-${padTwoDigits(date.getUTCDate())}_${padTwoDigits(date.getUTCHours())}-${padTwoDigits(date.getUTCMinutes())}-${padTwoDigits(date.getUTCSeconds())}`
  return `${stamp}_${randomBytes(4).toString('hex')}`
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
  readonly mtimeMs: number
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
      return { name, fullPath, mtimeMs: dirStats.mtimeMs, bytes }
    }),
  )

  const owned = inspected.filter((item): item is OwnedSnapshotDirInfo => item !== undefined)
  owned.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name))
  return owned
}

/**
 * Prunes ONLY Pact-owned timestamped snapshot subdirectories under `outputDir` to enforce
 * bounded report count (`maxReports`) and total disk footprint (`maxTotalMb`), while strictly
 * protecting all in-flight writes and active background analyses (`protectedDirNames`).
 * Only decrements remaining count/bytes after a removal actually succeeds.
 */
export async function pruneOwnedSnapshotDirectories(
  outputDir: string,
  maxReports: number,
  maxTotalMb: number,
  protectedDirNames: ReadonlySet<string> = new Set(),
  extraReservedBytes = 0,
): Promise<{ readonly remainingCount: number; readonly totalBytes: number }> {
  const owned = await inspectOwnedSnapshotDirectories(outputDir)
  const maxBytes = maxTotalMb * 1024 * 1024
  let totalBytes = owned.reduce((sum, item) => sum + item.bytes, 0)
  let remainingCount = owned.length

  // Feasibility pre-check: if protected dirs + new analysis bytes already exceed maxTotalMb,
  // reject without needlessly deleting older snapshots that could otherwise stay intact.
  if (extraReservedBytes > 0) {
    const protectedBytes = owned
      .filter((item) => protectedDirNames.has(item.name))
      .reduce((sum, item) => sum + item.bytes, 0)
    if (protectedBytes + extraReservedBytes > maxBytes) {
      return { remainingCount, totalBytes }
    }
  }

  for (const item of owned) {
    if (remainingCount <= maxReports && totalBytes + extraReservedBytes <= maxBytes) break
    if (protectedDirNames.has(item.name)) continue
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Confirm removal before crediting freed budget.
      await rm(item.fullPath, { recursive: true, force: true })
      remainingCount -= 1
      totalBytes -= item.bytes
    } catch {
      /* Removal failed (e.g. locked file); do not credit freed capacity and continue. */
    }
  }

  return { remainingCount, totalBytes }
}

function buildContextMarkdown(input: {
  readonly snapshotId: string
  readonly capturedAt: string
  readonly appVersion: string
  readonly platform: string
  readonly arch: string
  readonly sessionId: string | null
  readonly category: LocalTelemetrySaveInput['category']
  readonly note: string
  readonly screenshotFiles: readonly string[]
  readonly logsDir: string
  readonly databaseFile: string
  readonly sessionStateIncluded: boolean
}): string {
  return [
    `# Pact Incident Snapshot (${input.snapshotId})`,
    '',
    `- **Captured At (UTC)**: ${input.capturedAt}`,
    `- **App Version**: ${input.appVersion}`,
    `- **Platform**: ${input.platform} (${input.arch})`,
    `- **Active Session ID**: ${input.sessionId ?? 'none'}`,
    `- **Category**: ${input.category ?? 'unspecified'}`,
    `- **Live Logs Directory**: \`${input.logsDir}\``,
    `- **Database File (read-only reference)**: \`${input.databaseFile}\``,
    `- **Session State Included**: ${input.sessionStateIncluded ? 'yes (`session-state.json`)' : 'no (unavailable or timed out)'}`,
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
  private storageQueue: Promise<void> = Promise.resolve()
  private inFlightCapture: Promise<boolean> | undefined
  private pendingCapture: PendingCapture | undefined
  private captureSeq = 0
  private shuttingDown = false
  private disposed = false

  constructor(private readonly options: LocalTelemetryControllerOptions) {
    this.analyzer =
      options.analyzer ??
      new LocalTelemetryAnalyzer({
        resolveAgyExecutable: options.resolveAgyExecutable,
        canCommitBytes: (snapshotId, additionalBytes) =>
          this.canCommitAnalysisBytes(snapshotId, additionalBytes),
        onEvent: (event: LocalTelemetryAnalysisEvent) => {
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

  createMenuItems(locale: SupportedUiLocale): MenuItem[] {
    const { t } = createNativeTranslator(locale)
    return [
      new MenuItem({ type: 'separator' }),
      new MenuItem({
        label: t('native.menu.capture_snapshot'),
        accelerator: this.options.config.shortcut,
        click: (_item, browserWindow) => {
          const target =
            browserWindow instanceof BrowserWindow ? browserWindow : this.options.getTargetWindow()
          void this.triggerCapture(target)
        },
      }),
      new MenuItem({
        label: t('native.menu.open_snapshots_folder'),
        click: () => {
          void this.openSnapshotsFolder()
        },
      }),
    ]
  }

  triggerCapture(windowOverride?: CaptureTargetWindow): Promise<boolean> {
    if (this.disposed || this.shuttingDown) return Promise.resolve(false)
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
      // Fetch session state outside the serialized storage queue so slow DB probes never stall retention.
      const sessionId = input.sessionId ?? null
      const sessionStateResult = await this.fetchSessionStateBounded(sessionId)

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
          const sessionStateJson = JSON.stringify(sessionStatePayload, null, 2)
          const contextMd = buildContextMarkdown({
            snapshotId,
            capturedAt: pending.capturedAt,
            appVersion: this.options.appVersion,
            platform: process.platform,
            arch: process.arch,
            sessionId,
            category: input.category ?? null,
            note: input.note,
            screenshotFiles,
            logsDir: this.options.logsDir,
            databaseFile: this.options.databaseFile,
            sessionStateIncluded,
          })

          // Verify exact actual base snapshot size fits within maxTotalMb before creating directory.
          const actualBaseBytes =
            (includeWindowPng && pending.pngBuffer ? pending.pngBuffer.length : 0) +
            decodedExtras.reduce((sum, item) => sum + item.buffer.length, 0) +
            Buffer.byteLength(sessionStateJson, 'utf8') +
            Buffer.byteLength(contextMd, 'utf8')
          if (actualBaseBytes > maxBudgetBytes) {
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

          // Commit: consume pendingCapture only after every artifact landed cleanly on disk.
          committed = true
          if (this.pendingCapture?.captureId === input.captureId) {
            this.clearPendingCapture()
          }

          // Reconcile retention BEFORE starting background analysis so fast analysis events
          // never race behind prune I/O, and concurrent saves converge strictly to maxReports/maxTotalMb.
          await pruneOwnedSnapshotDirectories(
            safeOutputDir,
            this.options.config.maxReports,
            this.options.config.maxTotalMb,
            this.collectProtectedDirNames(snapshotId),
          )

          let analysisStarted = false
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
              analysis: this.options.config.analysis,
            })
            if (started.started) {
              analysisStarted = true
            } else {
              analysisSkippedReason = started.reason
            }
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

    const inside = realTarget === realOutputDir || realTarget.startsWith(`${realOutputDir}${sep}`)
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
   * Serialized budget gate for analysis outputs (`analysis-prompt.md` and `analysis.md`).
   * Prunes older unprotected snapshots first to make room; returns `false` if committing
   * `additionalBytes` would still exceed `maxTotalMb`, so the confirmed base snapshot is never
   * deleted by post-analysis retention.
   */
  private canCommitAnalysisBytes(snapshotId: string, additionalBytes: number): Promise<boolean> {
    return this.enqueueStorageOp(async () => {
      if (this.disposed || this.shuttingDown) return false
      const safeOutputDir = await this.ensureSafeOutputDir()
      if (!safeOutputDir) return false
      const { totalBytes } = await pruneOwnedSnapshotDirectories(
        safeOutputDir,
        this.options.config.maxReports,
        this.options.config.maxTotalMb,
        this.collectProtectedDirNames(snapshotId),
        additionalBytes,
      )
      return totalBytes + additionalBytes <= this.options.config.maxTotalMb * 1024 * 1024
    })
  }

  private async performCapture(windowOverride?: CaptureTargetWindow): Promise<boolean> {
    if (this.disposed || this.shuttingDown) return false
    const targetWindow = windowOverride ?? this.options.getTargetWindow()
    if (!targetWindow || targetWindow.isDestroyed()) return false

    const seq = ++this.captureSeq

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
      targetWindow.isDestroyed()
    ) {
      return false
    }

    this.clearPendingCapture()
    const captureId = randomUUID()
    const capturedAt = new Date().toISOString()
    const timer = setTimeout(() => {
      if (this.pendingCapture?.captureId === captureId) {
        this.pendingCapture = undefined
      }
    }, PENDING_CAPTURE_TTL_MS)
    timer.unref()

    this.pendingCapture = {
      captureId,
      capturedAt,
      pngBuffer,
      width,
      height,
      timer,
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
    const activeAnalysisDir = this.analyzer.activeSnapshotId()
    if (activeAnalysisDir) protectedDirs.add(activeAnalysisDir)
    if (extraName) protectedDirs.add(extraName)
    return protectedDirs
  }

  private reconcileRetention(): Promise<void> {
    return this.enqueueStorageOp(async () => {
      if (this.disposed || this.shuttingDown) return
      const safeOutputDir = await this.ensureSafeOutputDir()
      if (!safeOutputDir) return
      await pruneOwnedSnapshotDirectories(
        safeOutputDir,
        this.options.config.maxReports,
        this.options.config.maxTotalMb,
        this.collectProtectedDirNames(),
      )
    })
  }

  private clearPendingCapture(): void {
    if (this.pendingCapture) {
      clearTimeout(this.pendingCapture.timer)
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
