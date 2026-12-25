import { app, ipcMain, Menu, MenuItem, shell, type UtilityProcess } from 'electron'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'

import {
  diagnosticPacketSchema,
  diagnosticStatusSchema,
  rendererFaultSchema,
  transcriptScrollDiagnosticInputSchema,
  IPC_CHANNELS,
  LOG_CLOSE_MS,
  LOG_DEBUG_MS,
  LOG_IO_MS,
  LOG_WORKER_ITEMS,
  type DiagnosticEvent,
  type DiagnosticIdentity,
  type DiagnosticPacket,
  type DiagnosticStatus,
  type SupportedUiLocale,
} from '@pact/contracts'
import { createNativeTranslator } from '@pact/i18n/native'

import type { RendererTrust } from '../renderer-trust'

import { DiagnosticProducer } from '../../diagnostics/producer'
import { LogicalIpcTrafficCollector, observeWorkerTraffic } from '../../shared/logical-ipc-traffic'

const SCROLL_DIAG_MAX_RENDERERS = 8
const SCROLL_DIAG_MIN_INTERVAL_MS = 1000
const SCROLL_DIAG_WINDOW_MS = 60_000
const SCROLL_DIAG_MAX_PER_WINDOW = 12

/** One owner for admission, filesystem isolation, status, Debug and native menu cleanup. */
export class DiagnosticLogs {
  readonly identity: DiagnosticIdentity
  private readonly producer: DiagnosticProducer
  private readonly worker: Worker | undefined
  private readonly pending = new Map<
    string,
    { settle: (written: boolean) => void; startedAt: number }
  >()
  private state: DiagnosticStatus['state'] = 'starting'
  private lost = 0
  private reportedLost = 0
  private busySince = 0
  private debugUntil = 0
  private debugTimer: ReturnType<typeof setTimeout> | undefined
  private readonly watchdog: ReturnType<typeof setInterval>
  private closed: (() => void) | undefined
  private closing = false
  private dead = false
  private readonly debugItems = new Set<MenuItem>()
  private lastFaultAt = 0
  private readonly rendererScrollProducers = new Map<
    number,
    {
      pid: number
      producer: DiagnosticProducer
      detach: () => void
      lastAcceptedAt: number
      windowStartedAt: number
      acceptedInWindow: number
    }
  >()
  private readonly utilityTargets = new Set<UtilityProcess>()
  private readonly monitor = (_error: unknown, origin: string): void =>
    this.record({
      operation: 'process',
      phase: 'failed',
      level: 'error',
      code: origin === 'unhandledRejection' ? 'UNHANDLED_REJECTION' : 'UNHANDLED_ERROR',
    })

  constructor(
    readonly directory: string,
    private readonly trust: RendererTrust,
    private readonly utilityTraffic?: LogicalIpcTrafficCollector,
    workerTraffic?: LogicalIpcTrafficCollector,
    options?: { exclusiveDirectory?: boolean },
  ) {
    const version = app.getVersion().match(/^\d+\.\d+\.\d+/u)?.[0] ?? '0.0.0'
    this.identity = {
      launchId: randomUUID(),
      appVersion: version,
      process: 'main',
      pid: process.pid,
    }
    try {
      const workerData = options?.exclusiveDirectory
        ? { directory, pid: process.pid, exclusiveDirectory: true }
        : { directory, pid: process.pid }
      this.worker = new Worker(join(__dirname, 'diagnostics/log-worker.js'), {
        workerData,
        resourceLimits: { maxOldGenerationSizeMb: 16, maxYoungGenerationSizeMb: 4 },
      })
      workerTraffic?.record('main-diagnostic-log.init', 'control', workerData)
      observeWorkerTraffic(
        this.worker,
        workerTraffic,
        'main-diagnostic-log.request',
        'diagnostic-log-main.reply',
        'control',
      )
    } catch {
      this.dead = true
      this.state = 'unavailable'
    }
    this.producer = new DiagnosticProducer(this.identity, (packet) => {
      if (packet.type === 'diagnostic.record')
        this.submit(packet, (written) => this.producer.settle(packet.id, written))
    })
    this.worker?.on('message', (input: unknown) => this.receive(input))
    this.worker?.on('error', () => this.fail())
    this.worker?.on('exit', () => {
      if (!this.closing) this.fail()
    })
    this.watchdog = setInterval(() => {
      const oldest = this.pending.values().next().value
      if (
        (oldest && Date.now() - oldest.startedAt > LOG_IO_MS) ||
        (this.busySince && Date.now() - this.busySince > LOG_IO_MS)
      )
        this.fail()
    }, 1000)
    this.watchdog.unref()
    process.on('uncaughtExceptionMonitor', this.monitor)
    ipcMain.handle(IPC_CHANNELS.diagnosticStatus, (event) => {
      trust.assertTrustedMainFrame(event)
      return this.status()
    })
    ipcMain.on(IPC_CHANNELS.rendererFault, this.rendererFault)
    ipcMain.on(IPC_CHANNELS.transcriptScrollDiagnostic, this.transcriptScrollDiagnostic)
    this.record({ operation: 'app', phase: 'started' })
  }

  createMenuItem(
    locale: SupportedUiLocale = 'en',
    extraItems?: readonly MenuItem[],
  ): { item: MenuItem; release: () => void } {
    if (this.debugItems.size >= 2) throw new Error('Diagnostics menu capacity exceeded.')
    const { t } = createNativeTranslator(locale)
    const debugItem = new MenuItem({
      label: t('native.menu.debug_logging_30m'),
      type: 'checkbox',
      checked: Boolean(this.debugUntil),
      click: (item) => this.setDebug(item.checked),
    })
    const submenu = new Menu()
    submenu.append(
      new MenuItem({
        label: t('native.menu.open_logs_folder'),
        click: () => {
          void shell
            .openPath(this.directory)
            .then((error) => {
              if (error) this.unavailable()
              return undefined
            })
            .catch(() => this.unavailable())
        },
      }),
    )
    submenu.append(debugItem)
    if (extraItems) {
      for (const extraItem of extraItems) {
        submenu.append(extraItem)
      }
    }
    this.debugItems.add(debugItem)
    return {
      item: new MenuItem({ label: t('native.menu.diagnostics'), submenu }),
      release: () => {
        this.debugItems.delete(debugItem)
      },
    }
  }

  record(event: DiagnosticEvent): void {
    this.producer.record(event)
  }

  attachUtility(child: UtilityProcess): void {
    // Existing UtilityClient owns one child; no supervision or business lifecycle here.
    if (this.utilityTargets.size >= 1) return
    this.utilityTargets.add(child)
    child.once('exit', () => this.utilityTargets.delete(child))
    if (this.debugUntil) {
      const packet = {
        type: 'diagnostic.debug',
        until: this.debugUntil,
      } satisfies DiagnosticPacket
      child.postMessage(packet)
      this.utilityTraffic?.record('main-utility.control', 'control', packet)
    }
  }

  acceptUtility(child: UtilityProcess, input: unknown): boolean {
    const parsed = diagnosticPacketSchema.safeParse(input)
    if (!parsed.success) return false
    const packet = parsed.data
    if (packet.type !== 'diagnostic.record') return true
    if (
      !this.utilityTargets.has(child) ||
      packet.record.identity.launchId !== this.identity.launchId ||
      packet.record.identity.process !== 'utility' ||
      packet.record.identity.pid !== child.pid
    )
      return true
    this.submit(packet, (written) => {
      try {
        const acknowledgement = {
          type: 'diagnostic.ack',
          id: packet.id,
          written,
        } satisfies DiagnosticPacket
        child.postMessage(acknowledgement)
        this.utilityTraffic?.record('main-utility.control', 'control', acknowledgement)
      } catch {
        this.utilityTraffic?.invalidate('transport_error')
        /* Departed producer. */
      }
    })
    return true
  }

  status(): DiagnosticStatus {
    let rendererDropped = 0
    for (const entry of this.rendererScrollProducers.values()) {
      rendererDropped += entry.producer.diagnostics().dropped
    }
    return diagnosticStatusSchema.parse({
      state: this.state,
      dropped: Math.min(
        Number.MAX_SAFE_INTEGER,
        this.lost + this.producer.diagnostics().dropped + rendererDropped,
      ),
      debugUntil: this.debugUntil,
    })
  }

  async close(): Promise<void> {
    if (this.closing) return
    this.record({ operation: 'shutdown', phase: 'closed' })
    this.closing = true
    clearInterval(this.watchdog)
    clearTimeout(this.debugTimer)
    process.removeListener('uncaughtExceptionMonitor', this.monitor)
    ipcMain.removeHandler(IPC_CHANNELS.diagnosticStatus)
    ipcMain.removeListener(IPC_CHANNELS.rendererFault, this.rendererFault)
    ipcMain.removeListener(IPC_CHANNELS.transcriptScrollDiagnostic, this.transcriptScrollDiagnostic)
    for (const entry of this.rendererScrollProducers.values()) {
      entry.detach()
      this.lost = Math.min(
        Number.MAX_SAFE_INTEGER,
        this.lost + entry.producer.diagnostics().dropped,
      )
      entry.producer.dispose()
    }
    this.rendererScrollProducers.clear()
    this.debugItems.clear()
    this.utilityTargets.clear()
    let timeout: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      (async () => {
        await this.producer.close()
        if (this.dead) return
        await new Promise<void>((resolve) => {
          this.closed = resolve
          this.worker?.postMessage({ type: 'diagnostic.close' } satisfies DiagnosticPacket)
        })
      })(),
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, LOG_CLOSE_MS)
      }),
    ])
    clearTimeout(timeout)
    this.producer.dispose()
    for (const item of this.pending.values()) item.settle(false)
    this.pending.clear()
    this.closed?.()
    void this.worker?.terminate()
    this.state = 'closed'
  }

  private submit(
    packet: Extract<DiagnosticPacket, { type: 'diagnostic.record' }>,
    settle: (written: boolean) => void,
  ): void {
    if (this.dead || this.pending.size >= LOG_WORKER_ITEMS || this.pending.has(packet.id)) {
      this.lost = Math.min(Number.MAX_SAFE_INTEGER, this.lost + 1)
      settle(false)
      return
    }
    this.pending.set(packet.id, { settle, startedAt: Date.now() })
    try {
      this.worker?.postMessage(packet)
    } catch {
      this.fail()
    }
  }

  private receive(input: unknown): void {
    const parsed = diagnosticPacketSchema.safeParse(input)
    if (!parsed.success) return
    const packet = parsed.data
    if (packet.type === 'diagnostic.ack') {
      const item = this.pending.get(packet.id)
      if (!item) return
      this.pending.delete(packet.id)
      if (!packet.written) this.lost = Math.min(Number.MAX_SAFE_INTEGER, this.lost + 1)
      item.settle(packet.written)
    } else if (packet.type === 'diagnostic.state') {
      this.state = packet.state
      if (packet.state === 'ready' && this.lost > this.reportedLost) {
        this.record({
          operation: 'queue',
          phase: 'dropped',
          level: 'warn',
          count: this.lost - this.reportedLost,
        })
        this.reportedLost = this.lost
      }
      this.publish()
    } else if (packet.type === 'diagnostic.busy') {
      this.busySince = packet.busy ? Date.now() : 0
    } else if (packet.type === 'diagnostic.closed') this.closed?.()
  }

  private fail(): void {
    if (this.dead) return
    this.dead = true
    for (const item of this.pending.values()) item.settle(false)
    this.lost = Math.min(Number.MAX_SAFE_INTEGER, this.lost + this.pending.size)
    this.pending.clear()
    this.closed?.()
    void this.worker?.terminate()
    this.unavailable()
  }

  private unavailable(): void {
    this.state = 'unavailable'
    this.publish()
  }

  private publish(): void {
    for (const window of this.trust.trustedWindows())
      window.webContents.send(IPC_CHANNELS.diagnosticChanged, this.status())
  }

  private setDebug(enabled: boolean): void {
    clearTimeout(this.debugTimer)
    this.debugUntil = enabled ? Date.now() + LOG_DEBUG_MS : 0
    for (const item of this.debugItems) item.checked = enabled
    this.producer.setDebug(this.debugUntil)
    for (const child of this.utilityTargets) {
      try {
        const packet = {
          type: 'diagnostic.debug',
          until: this.debugUntil,
        } satisfies DiagnosticPacket
        child.postMessage(packet)
        this.utilityTraffic?.record('main-utility.control', 'control', packet)
      } catch {
        this.utilityTraffic?.invalidate('transport_error')
        /* Child exit owns cleanup. */
      }
    }
    this.record({ operation: 'debug', phase: enabled ? 'started' : 'closed' })
    this.publish()
    if (enabled) this.debugTimer = setTimeout(() => this.setDebug(false), LOG_DEBUG_MS)
  }

  private readonly rendererFault = (event: Electron.IpcMainEvent, input: unknown): void => {
    try {
      this.trust.assertTrustedMainFrame(event)
    } catch {
      return
    }
    const fault = rendererFaultSchema.safeParse(input)
    if (!fault.success || Date.now() - this.lastFaultAt < 1000) return
    this.lastFaultAt = Date.now()
    const renderer = {
      ...this.identity,
      process: 'renderer' as const,
      pid: event.sender.getOSProcessId(),
    }
    const producer = new DiagnosticProducer(renderer, (packet) => {
      if (packet.type === 'diagnostic.record') this.submit(packet, () => producer.dispose())
    })
    producer.record({
      operation: 'renderer',
      phase: 'failed',
      level: 'error',
      code:
        fault.data === 'view'
          ? 'RENDERER_VIEW'
          : fault.data === 'rejection'
            ? 'UNHANDLED_REJECTION'
            : 'UNHANDLED_ERROR',
    })
  }

  private readonly transcriptScrollDiagnostic = (
    event: Electron.IpcMainEvent,
    input: unknown,
  ): void => {
    if (this.closing || this.dead) return
    try {
      this.trust.assertTrustedMainFrame(event)
    } catch {
      return
    }
    const parsed = transcriptScrollDiagnosticInputSchema.safeParse(input)
    if (!parsed.success) return
    const sender = event.sender
    if (sender.isDestroyed()) return
    const pid = sender.getOSProcessId()
    if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return
    const senderId = sender.id
    const createRendererProducer = (osPid: number): DiagnosticProducer => {
      const producer = new DiagnosticProducer(
        {
          ...this.identity,
          process: 'renderer',
          pid: osPid,
        },
        (packet) => {
          if (packet.type === 'diagnostic.record')
            this.submit(packet, (written) => producer.settle(packet.id, written))
        },
      )
      return producer
    }
    let entry = this.rendererScrollProducers.get(senderId)
    if (!entry) {
      if (this.rendererScrollProducers.size >= SCROLL_DIAG_MAX_RENDERERS) return
      const created: {
        pid: number
        producer: DiagnosticProducer
        detach: () => void
        lastAcceptedAt: number
        windowStartedAt: number
        acceptedInWindow: number
      } = {
        pid,
        producer: createRendererProducer(pid),
        detach: () => undefined,
        lastAcceptedAt: 0,
        windowStartedAt: 0,
        acceptedInWindow: 0,
      }
      const onDestroyed = (): void => {
        const active = this.rendererScrollProducers.get(senderId)
        if (active === created) {
          this.lost = Math.min(
            Number.MAX_SAFE_INTEGER,
            this.lost + active.producer.diagnostics().dropped,
          )
          active.producer.dispose()
          this.rendererScrollProducers.delete(senderId)
        }
      }
      created.detach = () => {
        sender.removeListener('destroyed', onDestroyed)
      }
      this.rendererScrollProducers.set(senderId, created)
      sender.once('destroyed', onDestroyed)
      entry = created
    } else if (entry.pid !== pid) {
      this.lost = Math.min(
        Number.MAX_SAFE_INTEGER,
        this.lost + entry.producer.diagnostics().dropped,
      )
      entry.producer.dispose()
      entry.pid = pid
      entry.producer = createRendererProducer(pid)
    }
    const now = Date.now()
    if (entry.lastAcceptedAt > 0 && now - entry.lastAcceptedAt < SCROLL_DIAG_MIN_INTERVAL_MS) return
    if (entry.windowStartedAt === 0 || now - entry.windowStartedAt >= SCROLL_DIAG_WINDOW_MS) {
      entry.windowStartedAt = now
      entry.acceptedInWindow = 0
    }
    if (entry.acceptedInWindow >= SCROLL_DIAG_MAX_PER_WINDOW) return
    entry.lastAcceptedAt = now
    entry.acceptedInWindow += 1
    const { sessionId, ...scrollJump } = parsed.data
    entry.producer.record({
      operation: 'renderer',
      phase: 'completed',
      level: 'warn',
      ...(sessionId ? { sessionId } : {}),
      scrollJump,
    })
  }
}
