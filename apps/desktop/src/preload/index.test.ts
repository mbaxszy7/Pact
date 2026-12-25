import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  IPC_CHANNELS,
  IPC_TRAFFIC_UNIT,
  SIDE_CHAT_SYNC_INLINE_BYTES,
  type CreateSideChatReceipt,
  type DesktopBridge,
  type ListSideChatsPage,
  type SideChatSyncMainReceipt,
} from '@pact/contracts'

import {
  LogicalIpcTrafficCollector,
  logicalIpcTrafficSnapshot,
} from '../shared/logical-ipc-traffic.js'

const harness = vi.hoisted(() => ({
  bridge: undefined as DesktopBridge | undefined,
  handlers: new Map<string, Set<(...args: unknown[]) => void>>(),
  invoke: vi.fn<(channel: string, ...args: unknown[]) => Promise<unknown>>(),
  send: vi.fn<(channel: string, ...args: unknown[]) => void>(),
  emitter: undefined as EventEmitter | undefined,
}))
vi.mock('electron', async () => {
  const { EventEmitter: Emitter } = await import('node:events')
  const emitter = new Emitter()
  harness.emitter = emitter
  return {
    contextBridge: {
      exposeInMainWorld: (_name: string, bridge: DesktopBridge) => {
        harness.bridge = bridge
      },
    },
    ipcRenderer: {
      invoke: harness.invoke,
      send: harness.send,
      on: (channel: string, listener: (...args: unknown[]) => void) => {
        const callbacks = harness.handlers.get(channel) ?? new Set()
        callbacks.add(listener)
        harness.handlers.set(channel, callbacks)
        emitter.on(channel, listener)
      },
      removeListener: (channel: string, listener: (...args: unknown[]) => void) => {
        harness.handlers.get(channel)?.delete(listener)
        emitter.removeListener(channel, listener)
      },
    },
  }
})

const epoch = '00000000-0000-4000-8000-000000000001'
function health() {
  return {
    ok: true,
    value: {
      status: 'ready',
      database: 'ready',
      pid: 100,
      checkedAt: new Date().toISOString(),
      ipcTraffic: logicalIpcTrafficSnapshot(
        new LogicalIpcTrafficCollector('main-utility', epoch).snapshot(),
      ),
    },
  }
}
function exposedBridge(): DesktopBridge {
  const bridge = harness.bridge
  if (!bridge) throw new Error('Named bridge was not exposed.')
  return bridge
}
async function load(measure: boolean, contextIsolated = true) {
  vi.resetModules()
  harness.handlers.clear()
  harness.emitter?.removeAllListeners()
  harness.invoke.mockReset()
  harness.send.mockReset()
  harness.bridge = undefined
  vi.stubEnv('NODE_ENV', measure ? 'test' : 'production')
  vi.stubEnv('PACT_E2E_IPC_NONCE', measure ? 'a'.repeat(64) : '')
  vi.stubEnv('PACT_E2E_ROOT', measure ? '/isolated-fixture' : '')
  vi.stubGlobal('process', { ...process, contextIsolated })
  const unload: (() => void)[] = []
  vi.stubGlobal('addEventListener', (_event: string, listener: () => void) => {
    unload.push(listener)
  })
  harness.invoke.mockImplementation(async (channel) =>
    channel === IPC_CHANNELS.runtimeHealth
      ? structuredClone(health())
      : { ok: true, value: { ready: true } },
  )
  await import('./index.js')
  return { bridge: exposedBridge(), unload }
}
function emit(channel: string, value: unknown) {
  const cloned: unknown = structuredClone(value)
  harness.emitter?.emit(channel, {}, cloned)
}
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('Preload logical IPC observation at named bridge seams', () => {
  it('accepts current typed local observations and rejects older units without generic IPC', async () => {
    const { bridge } = await load(true)
    const observe: unknown = Reflect.get(bridge, 'observeMonacoWorkerTraffic')
    if (typeof observe !== 'function') throw new Error('Missing fixture-only local observation.')
    Reflect.apply(observe, undefined, [{ type: 'created', unit: IPC_TRAFFIC_UNIT }])
    const message = {
      type: 'message',
      unit: IPC_TRAFFIC_UNIT,
      category: 'renderer-monaco.request',
      measurement: { complete: true, jsonBytes: 38, binaryBytes: 0, totalBytes: 38 },
    }
    Reflect.apply(observe, undefined, [message])
    Reflect.apply(observe, undefined, [
      { ...message, unit: 'json-utf8-null-binary-skeleton-plus-visible-binary-bytes' },
    ])
    Reflect.apply(observe, undefined, [{ ...message, unit: undefined }])
    expect(harness.invoke).not.toHaveBeenCalled()
    expect(harness.send).not.toHaveBeenCalled()
    const result = await bridge.getRuntimeHealth()
    if (!result.ok) throw new Error('Missing measured health.')
    const owner = result.value.ipcTraffic?.owners.find((value) => value.owner === 'renderer-monaco')
    expect(owner?.issues).toEqual(['cleanup_unavailable', 'unvalidated_message'])
    expect(owner?.counters[0]?.business).toMatchObject({
      messages: 1,
      incompleteMessages: 0,
      totalBytes: 38,
    })
    expect(owner?.activeTransports).toBe(1)
  })
  it.each([false, true])(
    'preserves independent duplicate callback subscriptions (measurement %s)',
    async (measure) => {
      const { bridge } = await load(measure)
      const listener = vi.fn<() => void>()
      const first = bridge.onDiagnosticStatusChanged?.(listener)
      const second = bridge.onDiagnosticStatusChanged?.(listener)
      const payload = { state: 'ready', dropped: 0, debugUntil: 0 }
      emit(IPC_CHANNELS.diagnosticChanged, payload)
      expect(listener).toHaveBeenCalledTimes(2)
      first?.()
      emit(IPC_CHANNELS.diagnosticChanged, payload)
      expect(listener).toHaveBeenCalledTimes(3)
      second?.()
    },
  )
  it.each([false, true])(
    'keeps genuine EventEmitter dispatch snapshots during reentrant changes (measurement %s)',
    async (measure) => {
      const { bridge } = await load(measure)
      const added = vi.fn<() => void>()
      const removed = vi.fn<() => void>()
      let removeSecond: (() => void) | undefined
      let removeAdded: (() => void) | undefined
      bridge.onDiagnosticStatusChanged?.(() => {
        removeSecond?.()
        removeAdded ??= bridge.onDiagnosticStatusChanged?.(added)
      })
      removeSecond = bridge.onDiagnosticStatusChanged?.(removed)
      const payload = { state: 'ready', dropped: 0, debugUntil: 0 }
      emit(IPC_CHANNELS.diagnosticChanged, payload)
      expect(removed).toHaveBeenCalledTimes(1)
      expect(added).not.toHaveBeenCalled()
      emit(IPC_CHANNELS.diagnosticChanged, payload)
      expect(removed).toHaveBeenCalledTimes(1)
      expect(added).toHaveBeenCalledTimes(1)
      removeAdded?.()
    },
  )
  it('retains the context isolation hard gate before registering observation taps', async () => {
    await expect(load(true, false)).rejects.toThrow('Pact requires context isolation')
    expect(harness.handlers.size).toBe(0)
    expect(harness.bridge).toBeUndefined()
  })
  it('does not create fixture taps/stats in ordinary production and preserves subscription cleanup', async () => {
    const { bridge, unload } = await load(false)
    expect(harness.handlers.size).toBe(0)
    const listener = vi.fn<() => void>()
    const remove = bridge.onDiagnosticStatusChanged?.(listener)
    emit(IPC_CHANNELS.diagnosticChanged, { state: 'ready', dropped: 0, debugUntil: 0 })
    expect(listener).toHaveBeenCalledTimes(1)
    remove?.()
    expect(harness.handlers.get(IPC_CHANNELS.diagnosticChanged)?.size).toBe(0)
    expect(unload).toHaveLength(0)
  })

  it('counts one real event before two consumers, including events without consumers; separates probes', async () => {
    const { bridge, unload } = await load(true)
    const first = vi.fn<() => void>(),
      second = vi.fn<() => void>()
    const removeFirst = bridge.onDiagnosticStatusChanged?.(first)
    const removeSecond = bridge.onDiagnosticStatusChanged?.(second)
    expect(harness.handlers.get(IPC_CHANNELS.diagnosticChanged)?.size).toBe(3)
    const payload = { state: 'ready', dropped: 0, debugUntil: 0 }
    emit(IPC_CHANNELS.diagnosticChanged, payload)
    removeFirst?.()
    removeSecond?.()
    emit(IPC_CHANNELS.diagnosticChanged, payload)
    await bridge.getProjectCatalog()
    bridge.reportRendererFault?.('view')
    const result = await bridge.getRuntimeHealth()
    if (!result.ok) throw new Error('Missing health.')
    const owner = result.value.ipcTraffic?.owners.find((value) => value.owner === 'renderer-bridge')
    expect(owner?.complete).toBe(true)
    expect(
      owner?.counters.find((row) => row.category === 'main-renderer.event')?.control.messages,
    ).toBe(2)
    expect(
      owner?.counters.find((row) => row.category === 'renderer-main.invoke')?.business.messages,
    ).toBe(1)
    expect(
      owner?.counters.find((row) => row.category === 'renderer-main.invoke')?.control.messages,
    ).toBe(1)
    expect(
      owner?.counters.find((row) => row.category === 'renderer-main.send')?.control.messages,
    ).toBe(1)
    expect(result.value.ipcTraffic?.complete).toBe(false)
    expect(result.value.ipcTraffic?.uncovered).toContain('main-directory-worker')
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledTimes(1)
    unload[0]?.()
    expect([...harness.handlers.values()].every((set) => set.size === 0)).toBe(true)
  })

  it('marks malformed/unknown cloned event data sticky incomplete without changing consumers', async () => {
    const { bridge } = await load(true)
    const listener = vi.fn<() => void>()
    bridge.onDiagnosticStatusChanged?.(listener)
    emit(IPC_CHANNELS.diagnosticChanged, { state: 'invalid', dropped: 0, debugUntil: 0 })
    emit(IPC_CHANNELS.diagnosticChanged, { state: 'ready', dropped: 0, debugUntil: 0 })
    const appearance = vi.fn<() => void>()
    bridge.onAppearanceSettingsChanged(appearance)
    emit(IPC_CHANNELS.appearanceChanged, {
      requested: {
        theme: 'system',
        windowMaterial: 'system',
        materialOpacity: 85,
        textSize: 'default',
        conversationWidth: 'standard',
        revision: 0,
      },
      effective: { theme: 'light', windowMaterial: 'solid', revision: 0 },
      projectionVersion: 0,
      extra: new Date(0),
    })
    const result = await bridge.getRuntimeHealth()
    if (!result.ok) throw new Error('Missing health.')
    const owner = result.value.ipcTraffic?.owners.find((value) => value.owner === 'renderer-bridge')
    expect(owner?.complete).toBe(false)
    expect(owner?.issues).toContain('unvalidated_message')
    expect(owner?.issues).toContain('unsupported_prototype')
    expect(listener).toHaveBeenCalledTimes(1)
    expect(appearance).toHaveBeenCalledTimes(1)
  })

  it('retains invoke rejection and records a blocking transport observation', async () => {
    const { bridge } = await load(true)
    harness.invoke.mockRejectedValueOnce(new Error('Existing transport failure'))
    await expect(bridge.getProjectCatalog()).rejects.toThrow('Existing transport failure')
    const result = await bridge.getRuntimeHealth()
    if (!result.ok) throw new Error('Missing health.')
    expect(
      result.value.ipcTraffic?.owners.find((owner) => owner.owner === 'renderer-bridge')?.issues,
    ).toContain('transport_error')
  })
})

function sideChatReceipt(parentSessionId: string, operationId: string): CreateSideChatReceipt {
  const now = new Date().toISOString()
  return {
    operationId,
    sideChat: {
      id: randomUUID(),
      parentSessionId,
      projectId: randomUUID(),
      title: 'New side chat',
      origin: 'btw',
      anchorQuotePreview: null,
      previewText: null,
      status: 'draft',
      isRunning: false,
      needsAttention: false,
      hasUnread: false,
      createdAt: now,
      updatedAt: now,
    },
    cutoffId: randomUUID(),
    maxMessageSequence: 2,
  }
}

describe('Side-chat DesktopBridge Zod validation at named seams', () => {
  it('validates all 6 side-chat RPC inputs and responses and forwards multi-session interest', async () => {
    const { bridge } = await load(false)
    const parentSessionId = randomUUID()
    const createOpId = randomUUID()
    const createReceipt = sideChatReceipt(parentSessionId, createOpId)
    const sideChatId = createReceipt.sideChat.id
    const listPage: ListSideChatsPage = {
      parentSessionId,
      items: [createReceipt.sideChat],
      nextCursor: null,
      prevCursor: null,
      hasMoreOlder: false,
      hasMoreNewer: false,
      activeCount: 0,
      attentionCount: 0,
      unreadCount: 0,
    }
    const syncOpId = randomUUID()
    const syncReceipt: SideChatSyncMainReceipt = {
      operationId: syncOpId,
      sideChatId,
      parentSessionId,
      cutoffId: randomUUID(),
      disposition: 'sent',
      mainMessageId: randomUUID(),
      queuedOperationId: null,
    }

    harness.invoke.mockImplementation(async (channel) => {
      switch (channel) {
        case IPC_CHANNELS.sideChatCreate:
          return { ok: true, value: createReceipt }
        case IPC_CHANNELS.sideChatCreateReceipt:
          return { ok: true, value: createReceipt }
        case IPC_CHANNELS.sideChatList:
          return { ok: true, value: listPage }
        case IPC_CHANNELS.sideChatDiscardEmpty:
          return { ok: true, value: { discarded: true } }
        case IPC_CHANNELS.sideChatSyncMain:
          return { ok: true, value: syncReceipt }
        case IPC_CHANNELS.sideChatSyncMainReceipt:
          return { ok: true, value: null }
        default:
          return { ok: true, value: { ready: true } }
      }
    })

    await expect(
      bridge.createSideChat({ origin: 'btw', operationId: createOpId, parentSessionId }),
    ).resolves.toEqual({ ok: true, value: createReceipt })
    expect(harness.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.sideChatCreate, {
      origin: 'btw',
      operationId: createOpId,
      parentSessionId,
    })

    await expect(bridge.readCreateSideChatReceipt({ operationId: createOpId })).resolves.toEqual({
      ok: true,
      value: createReceipt,
    })
    expect(harness.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.sideChatCreateReceipt, {
      operationId: createOpId,
    })

    await expect(
      bridge.listSideChats({ parentSessionId, direction: 'older', limit: 5 }),
    ).resolves.toEqual({
      ok: true,
      value: listPage,
    })
    expect(harness.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.sideChatList, {
      parentSessionId,
      direction: 'older',
      limit: 5,
    })

    await expect(bridge.discardEmptySideChat({ sideChatId })).resolves.toEqual({
      ok: true,
      value: { discarded: true },
    })
    expect(harness.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.sideChatDiscardEmpty, {
      sideChatId,
    })

    await expect(
      bridge.syncSideChatToMain({
        operationId: syncOpId,
        sideChatId,
        content: '@Main Summarize key findings',
        imageIds: [],
        commentIds: [],
        skills: [],
        expectedCommentsRevision: 0,
      }),
    ).resolves.toEqual({ ok: true, value: syncReceipt })
    expect(harness.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.sideChatSyncMain, {
      operationId: syncOpId,
      sideChatId,
      content: '@Main Summarize key findings',
      imageIds: [],
      commentIds: [],
      skills: [],
      expectedCommentsRevision: 0,
    })

    await expect(bridge.readSyncSideChatReceipt({ operationId: syncOpId })).resolves.toEqual({
      ok: true,
      value: null,
    })
    expect(harness.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.sideChatSyncMainReceipt, {
      operationId: syncOpId,
    })

    await bridge.setConversationInterest([parentSessionId, sideChatId], 3)
    expect(harness.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.conversationInterest, {
      sessionIds: [parentSessionId, sideChatId],
      generation: 3,
    })
  })

  it('rejects invalid inputs before invoking IPC and rejects malformed responses for all 6 side-chat RPCs', async () => {
    const { bridge } = await load(false)
    const parentSessionId = randomUUID()
    const sideChatId = randomUUID()
    const opId = randomUUID()

    await expect(
      bridge.createSideChat({
        origin: 'selection',
        operationId: opId,
        parentSessionId,
        messageId: randomUUID(),
        quote: 'quoted',
        startOffset: 5,
        endOffset: 5,
      }),
    ).rejects.toThrow(/range is invalid/u)
    await expect(bridge.readCreateSideChatReceipt({ operationId: 'not-a-uuid' })).rejects.toThrow(
      /UUID/iu,
    )
    await expect(
      bridge.listSideChats({ parentSessionId, direction: 'older', limit: 6 }),
    ).rejects.toThrow(/<=5|at most 5|too_big/iu)
    await expect(bridge.discardEmptySideChat({ sideChatId: 'not-a-uuid' })).rejects.toThrow(
      /UUID/iu,
    )
    await expect(
      bridge.syncSideChatToMain({
        operationId: opId,
        sideChatId,
        content: '   ',
        imageIds: [],
        commentIds: [],
        skills: [],
        expectedCommentsRevision: 0,
      }),
    ).rejects.toThrow(/required/u)
    await expect(
      bridge.syncSideChatToMain({
        operationId: opId,
        sideChatId,
        content: 'a'.repeat(SIDE_CHAT_SYNC_INLINE_BYTES + 1),
        imageIds: [],
        commentIds: [],
        skills: [],
        expectedCommentsRevision: 0,
      }),
    ).rejects.toThrow(/64 KiB/u)
    await expect(
      bridge.syncSideChatToMain({
        operationId: opId,
        sideChatId,
        inputId: randomUUID(),
        content: '',
        imageIds: [],
        commentIds: [],
        skills: [],
        expectedCommentsRevision: 0,
      }),
    ).rejects.toThrow(/contentSha256/u)
    await expect(
      bridge.syncSideChatToMain({
        operationId: opId,
        sideChatId,
        content: 'dup comments',
        imageIds: [],
        commentIds: [opId, opId],
        skills: [],
        expectedCommentsRevision: 0,
      }),
    ).rejects.toThrow(/unique/u)
    await expect(bridge.readSyncSideChatReceipt({ operationId: 'bad-id' })).rejects.toThrow(
      /UUID/iu,
    )

    expect(harness.invoke).not.toHaveBeenCalled()

    harness.invoke.mockResolvedValueOnce({ ok: true, value: { discarded: 'yes' } })
    await expect(bridge.discardEmptySideChat({ sideChatId })).rejects.toThrow(/boolean/iu)
    harness.invoke.mockResolvedValueOnce({ ok: true, value: { unexpected: true } })
    await expect(bridge.readCreateSideChatReceipt({ operationId: opId })).rejects.toThrow(/.+/u)

    harness.invoke.mockResolvedValue({
      ok: true,
      value: { firstUse: false, agents: [] },
    })
    await bridge.getRuntimePreparation()
    expect(harness.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.runtimePreparationGet)
    await bridge.getRuntimePreparation({ forceRefresh: true })
    expect(harness.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.runtimePreparationGet, {
      forceRefresh: true,
    })
    const invalidRuntimePrepInput: Record<string, unknown> = { forceRefresh: 'yes' }
    await expect(
      Reflect.apply(
        (input?: Parameters<DesktopBridge['getRuntimePreparation']>[0]) =>
          bridge.getRuntimePreparation(input),
        undefined,
        [invalidRuntimePrepInput],
      ),
    ).rejects.toThrow(/.+/u)
    expect(harness.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.runtimePreparationGet, {
      forceRefresh: true,
    })
  })

  it('meters valid reportTranscriptScrollDiagnostic sends and silently drops invalid inputs without invalidating bridge traffic', async () => {
    const { bridge } = await load(true)
    const validPayload = {
      sessionId: randomUUID(),
      kind: 'unexplained_upward_scroll' as const,
      mode: 'reading' as const,
      dir: 'older' as const,
      top: 3200,
      prevTop: 4100,
      vOff: 3200,
      sh: 10_000,
      prevSh: 10_000,
      ch: 800,
      listOff: 28,
      msgs: 100,
      rows: 100,
      oldSeq: 0,
      newSeq: 99,
      r0: 14,
      r1: 24,
      aIdx: 16,
      aSeq: 16,
      unmeasAbove: 3,
      dropped: 0,
      trace: [
        {
          dt: 0,
          op: 'scroll' as const,
          m: 'reading' as const,
          d: 'older' as const,
          top: 3200,
          vOff: 3200,
          sh: 10_000,
          ch: 800,
          r0: 14,
          r1: 24,
          dSz: -900,
        },
      ],
    }

    // Invalid input is rejected locally before ipcRenderer.send and must NOT invalidate renderer-bridge traffic.
    const invalidPayload: Record<string, unknown> = {
      ...validPayload,
      content: 'forbidden-free-text',
    }
    Reflect.apply(
      (input: Parameters<NonNullable<DesktopBridge['reportTranscriptScrollDiagnostic']>>[0]) =>
        bridge.reportTranscriptScrollDiagnostic?.(input),
      undefined,
      [invalidPayload],
    )
    expect(harness.send).not.toHaveBeenCalled()

    // Valid input sends once and is metered under renderer-main.send control traffic.
    bridge.reportTranscriptScrollDiagnostic?.(validPayload)
    expect(harness.send).toHaveBeenCalledTimes(1)
    expect(harness.send).toHaveBeenCalledWith(IPC_CHANNELS.transcriptScrollDiagnostic, validPayload)

    const result = await bridge.getRuntimeHealth()
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('Expected runtime health snapshot.')
    const rendererBridge = result.value.ipcTraffic?.owners.find(
      (owner) => owner.owner === 'renderer-bridge',
    )
    expect(rendererBridge?.complete).toBe(true)
    expect(rendererBridge?.issues).toEqual([])
    const sendRow = rendererBridge?.counters.find(
      (counter) => counter.category === 'renderer-main.send',
    )
    expect(sendRow?.control.messages).toBe(1)
    expect(sendRow?.control.totalBytes).toBeGreaterThan(0)
  })
})
