import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { IPC_CHANNELS } from '@pact/contracts/channels'

type IpcHandler = (event: { sender: FakeWebContents }, raw: unknown) => Promise<unknown>

const { handlers, showOpenDialogMock, fromWebContentsMock } = vi.hoisted(() => ({
  handlers: new Map<string, IpcHandler>(),
  showOpenDialogMock: vi.fn<() => Promise<{ canceled: boolean; filePaths: string[] }>>(),
  fromWebContentsMock: vi.fn<() => unknown>(),
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, listener: IpcHandler) => {
      handlers.set(channel, listener)
    },
    removeHandler: (channel: string) => {
      handlers.delete(channel)
    },
  },
  dialog: {
    showOpenDialog: showOpenDialogMock,
  },
  BrowserWindow: {
    fromWebContents: fromWebContentsMock,
  },
}))

import type { RendererTrust } from '../../renderer-trust'
import type { UtilityProcessClient } from '../../utility-process/client'

import { registerCodeIntelligenceIpc } from './ipc'

class FakeWebContents extends EventEmitter {
  readonly id: number
  destroyed = false
  readonly sent: Array<{ channel: string; payload: unknown }> = []

  constructor(id: number) {
    super()
    this.id = id
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  send(channel: string, payload: unknown): void {
    this.sent.push({ channel, payload })
  }
}

describe('registerCodeIntelligenceIpc', () => {
  afterEach(() => {
    handlers.clear()
    showOpenDialogMock.mockReset()
    fromWebContentsMock.mockReset()
  })

  it('enforces trusted frames, denies remote config/picker mutations, isolates remote leases per window, and releases owners on navigation/destroy', async () => {
    const sessionId = randomUUID()
    const projectId = randomUUID()
    const hash = 'a'.repeat(64)
    const wc1 = new FakeWebContents(101)
    const wc2 = new FakeWebContents(102)
    let isRemote = false
    const currentEpoch = 1
    let currentConn: string | undefined = undefined
    let pushListener: ((event: unknown) => void) | undefined

    const assertTrustedMainFrame = vi.fn<() => void>()
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow test stub for RendererTrust.
    const trust = {
      assertTrustedMainFrame,
      trustedWindows: () => [{ webContents: wc1 }, { webContents: wc2 }],
    } as unknown as RendererTrust

    const attachCodeIntelligence = vi.fn<
      NonNullable<UtilityProcessClient['attachCodeIntelligence']>
    >(async () => ({
      ok: true,
      value: {
        sessionId,
        projectId,
        workspaceGeneration: 'wg-1',
        statuses: [],
        leaseId: 'lease-1',
      },
    }))
    const releaseCodeIntelligence = vi.fn<
      NonNullable<UtilityProcessClient['releaseCodeIntelligence']>
    >(async () => ({ ok: true, value: { released: true } }))
    const releaseCodeIntelligenceOwner = vi.fn<
      NonNullable<UtilityProcessClient['releaseCodeIntelligenceOwner']>
    >(async () => ({ ok: true, value: { released: true } }))
    const configureCodeIntelligenceServer = vi.fn<
      NonNullable<UtilityProcessClient['configureCodeIntelligenceServer']>
    >(async () => ({
      ok: true,
      value: { revision: 1, statuses: [], customServers: [] },
    }))
    const readCodeTarget = vi.fn<NonNullable<UtilityProcessClient['readCodeTarget']>>(async () => ({
      ok: true,
      value: {
        targetId: 't1',
        displayName: 'dep.d.ts',
        languageId: 'typescript',
        content: 'export {}\n',
        contentHash: hash,
        lineCount: 1,
        byteLength: 10,
      },
    }))

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow test stub for UtilityProcessClient.
    const client = {
      attachCodeIntelligence,
      releaseCodeIntelligence,
      releaseCodeIntelligenceOwner,
      configureCodeIntelligenceServer,
      readCodeTarget,
      subscribeCodeIntelligenceChanged: (cb: (event: unknown) => void) => {
        pushListener = cb
        return () => {
          pushListener = undefined
        }
      },
    } as unknown as UtilityProcessClient

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow test stub for local UtilityProcessClient.
    const local = {
      releaseCodeIntelligenceOwner,
    } as unknown as UtilityProcessClient

    const reg = registerCodeIntelligenceIpc(
      trust,
      client,
      local,
      () => isRemote,
      () => currentEpoch,
      () => currentConn,
    )

    // 1. Validation rejects malformed payloads.
    const invalidRes = await handlers.get(IPC_CHANNELS.attachCodeIntelligence)!({ sender: wc1 }, {})
    expect(invalidRes).toEqual({
      ok: false,
      error: { code: 'VALIDATION', message: 'Invalid code intelligence input.' },
    })
    expect(assertTrustedMainFrame).toHaveBeenCalledTimes(1)

    // 2. Local file picker invokes dialog.showOpenDialog; remote mode returns PERMISSION_DENIED.
    fromWebContentsMock.mockReturnValue({ id: 1 })
    showOpenDialogMock.mockResolvedValueOnce({
      canceled: false,
      filePaths: ['/usr/local/bin/gopls'],
    })
    const pickLocal = await handlers.get(IPC_CHANNELS.selectCodeIntelligenceExecutable)!(
      { sender: wc1 },
      { titleKind: 'server' },
    )
    expect(pickLocal).toEqual({ ok: true, value: { path: '/usr/local/bin/gopls' } })

    isRemote = true
    currentConn = 'conn-a'
    const pickRemote = await handlers.get(IPC_CHANNELS.selectCodeIntelligenceExecutable)!(
      { sender: wc1 },
      { titleKind: 'server' },
    )
    expect(pickRemote).toEqual({
      ok: false,
      error: { code: 'PERMISSION_DENIED', message: 'Server controls require the local host.' },
    })
    const configRemote = await handlers.get(IPC_CHANNELS.configureCodeIntelligenceServer)!(
      { sender: wc1 },
      { action: 'delete_custom_server', expectedRevision: 0, serverId: 'custom-1' },
    )
    expect(configRemote).toEqual({
      ok: false,
      error: { code: 'PERMISSION_DENIED', message: 'Server controls require the local host.' },
    })
    expect(configureCodeIntelligenceServer).not.toHaveBeenCalled()

    // 3. Remote lease isolation: wc1 attaches lease-1; wc2 cannot use wc1's leaseId.
    const attachRes = await handlers.get(IPC_CHANNELS.attachCodeIntelligence)!(
      { sender: wc1 },
      { sessionId },
    )
    expect(attachRes).toMatchObject({ ok: true, value: { leaseId: 'lease-1' } })

    const stolenLeaseRes = await handlers.get(IPC_CHANNELS.readCodeTarget)!(
      { sender: wc2 },
      { sessionId, leaseId: 'lease-1', targetId: 't1' },
    )
    expect(stolenLeaseRes).toEqual({
      ok: false,
      error: { code: 'CONFLICT', message: 'The workspace or window changed.' },
    })
    expect(readCodeTarget).not.toHaveBeenCalled()

    const ownLeaseRes = await handlers.get(IPC_CHANNELS.readCodeTarget)!(
      { sender: wc1 },
      { sessionId, leaseId: 'lease-1', targetId: 't1' },
    )
    expect(ownLeaseRes).toMatchObject({ ok: true, value: { targetId: 't1' } })

    // 4. Push forwarding reaches all trusted windows.
    pushListener?.({
      type: 'code-intelligence.changed',
      sessionId,
      projectId,
      workspaceGeneration: 'wg-1',
      statuses: [],
    })
    expect(wc1.sent).toHaveLength(1)
    expect(wc2.sent).toHaveLength(1)
    expect(wc1.sent[0]?.channel).toBe(IPC_CHANNELS.codeIntelligenceChanged)

    // 5. Main-frame cross-document navigation releases both local owner and remote window leases.
    wc1.emit(
      'did-start-navigation',
      { isMainFrame: true, isSameDocument: false },
      'about:blank',
      false,
      true,
    )
    expect(releaseCodeIntelligenceOwner).toHaveBeenCalledWith({
      ownerKey: 'local',
      connectionId: '101',
      remoteRestricted: false,
    })
    expect(releaseCodeIntelligence).toHaveBeenCalledWith(
      { leaseId: 'lease-1' },
      { ownerKey: 'local', connectionId: '101', remoteRestricted: false },
    )

    // 6. Dispose cleans up handlers and push subscriptions.
    reg.dispose()
    expect(handlers.size).toBe(0)
    expect(pushListener).toBeUndefined()
  })

  it('F6: recovers cleanly when epoch advances without reset(), releases mid-flight attach on navigation, and denies remote reprobe control flags', async () => {
    const sessionId = randomUUID()
    const projectId = randomUUID()
    const wc = new FakeWebContents(201)
    let isRemote = true
    let currentEpoch = 1
    const currentConn: string | undefined = 'conn-1'
    let attachSeq = 0
    type AttachResult = Awaited<
      ReturnType<NonNullable<UtilityProcessClient['attachCodeIntelligence']>>
    >
    let resolveDelayedAttach: ((value: AttachResult) => void) | undefined

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow test stub for RendererTrust.
    const trust = {
      assertTrustedMainFrame: vi.fn<() => void>(),
      trustedWindows: () => [{ webContents: wc }],
    } as unknown as RendererTrust

    const attachCodeIntelligence = vi.fn<
      NonNullable<UtilityProcessClient['attachCodeIntelligence']>
    >(() => {
      attachSeq += 1
      const seq = attachSeq
      if (seq === 3) {
        return new Promise<AttachResult>((resolve) => {
          resolveDelayedAttach = resolve
        })
      }
      return Promise.resolve({
        ok: true as const,
        value: {
          sessionId,
          projectId,
          workspaceGeneration: `wg-${seq}`,
          statuses: [],
          leaseId: `lease-${seq}`,
        },
      })
    })
    const releaseCodeIntelligence = vi.fn<
      NonNullable<UtilityProcessClient['releaseCodeIntelligence']>
    >(async () => ({ ok: true, value: { released: true } }))
    const releaseCodeIntelligenceOwner = vi.fn<
      NonNullable<UtilityProcessClient['releaseCodeIntelligenceOwner']>
    >(async () => ({ ok: true, value: { released: true } }))
    const reprobeCodeIntelligenceServer = vi.fn<
      NonNullable<UtilityProcessClient['reprobeCodeIntelligenceServer']>
    >(async () => ({ ok: true, value: { statuses: [] } }))

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow test stub for UtilityProcessClient.
    const client = {
      attachCodeIntelligence,
      releaseCodeIntelligence,
      releaseCodeIntelligenceOwner,
      reprobeCodeIntelligenceServer,
      subscribeCodeIntelligenceChanged: () => () => undefined,
    } as unknown as UtilityProcessClient

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow test stub for local UtilityProcessClient.
    const localStub = { releaseCodeIntelligenceOwner } as unknown as UtilityProcessClient
    const reg = registerCodeIntelligenceIpc(
      trust,
      client,
      localStub,
      () => isRemote,
      () => currentEpoch,
      () => currentConn,
    )

    // 1. Remote reprobe with refreshPath / restart / testHandshake is rejected in Main IPC.
    for (const flags of [{ refreshPath: true }, { restart: true }, { testHandshake: true }]) {
      // oxlint-disable-next-line no-await-in-loop -- Assert each control flag deterministically.
      const res = await handlers.get(IPC_CHANNELS.reprobeCodeIntelligenceServer)!(
        { sender: wc },
        { sessionId, ...flags },
      )
      expect(res).toEqual({
        ok: false,
        error: { code: 'PERMISSION_DENIED', message: 'Server controls require the local host.' },
      })
    }
    expect(reprobeCodeIntelligenceServer).not.toHaveBeenCalled()

    // 2. Attach in epoch 1, then advance epoch -> 2 WITHOUT calling reset(); next attach succeeds without wedging.
    const first = await handlers.get(IPC_CHANNELS.attachCodeIntelligence)!(
      { sender: wc },
      { sessionId },
    )
    expect(first).toMatchObject({ ok: true, value: { leaseId: 'lease-1' } })

    currentEpoch = 2
    const second = await handlers.get(IPC_CHANNELS.attachCodeIntelligence)!(
      { sender: wc },
      { sessionId },
    )
    expect(second).toMatchObject({ ok: true, value: { leaseId: 'lease-2' } })
    expect(releaseCodeIntelligence).toHaveBeenCalledWith(
      { leaseId: 'lease-1' },
      expect.objectContaining({ connectionId: '201' }),
    )

    // 3. Mid-flight attach interrupted by main-frame navigation immediately releases late lease.
    const pendingThird = handlers.get(IPC_CHANNELS.attachCodeIntelligence)!(
      { sender: wc },
      { sessionId },
    )
    wc.emit(
      'did-start-navigation',
      { isMainFrame: true, isSameDocument: false },
      'about:blank',
      false,
      true,
    )
    resolveDelayedAttach?.({
      ok: true,
      value: {
        sessionId,
        projectId,
        workspaceGeneration: 'wg-3',
        statuses: [],
        leaseId: 'lease-3',
      },
    })
    const thirdRes = await pendingThird
    expect(thirdRes).toEqual({
      ok: false,
      error: { code: 'CONFLICT', message: 'The workspace or window changed.' },
    })
    expect(releaseCodeIntelligence).toHaveBeenCalledWith(
      { leaseId: 'lease-3' },
      expect.objectContaining({ connectionId: '201' }),
    )

    isRemote = false
    reg.dispose()
  })
})
