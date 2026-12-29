import type { IpcMainInvokeEvent } from 'electron'

import { randomUUID } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  IPC_CHANNELS,
  type SessionDeleteConfirmInput,
  type SessionDeletePrepareInput,
} from '@pact/contracts'

import type { RendererTrust } from '../../renderer-trust'
import type { UtilityProcessClient } from '../../utility-process/client'
import type { ProjectCatalogController } from './project-catalog-controller'

const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>()
const removeHandler = vi.fn<(channel: string) => void>((channel) => {
  handlers.delete(channel)
})

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: vi.fn<() => null>(() => null) },
  shell: { openExternal: vi.fn<() => Promise<void>>() },
  ipcMain: {
    handle: vi.fn<
      (
        channel: string,
        listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown,
      ) => void
    >((channel, listener) => {
      handlers.set(channel, listener)
    }),
    removeHandler: (channel: string) => removeHandler(channel),
  },
}))

import { registerWorkspaceIpcHandlers } from './ipc'

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal IPC invoke event stub for handler dispatch test.
const trustedEvent = { sender: {} } as IpcMainInvokeEvent

describe('workspace IPC session permanent deletion handlers (Module D)', () => {
  beforeEach(() => {
    handlers.clear()
    removeHandler.mockClear()
  })

  it('asserts trusted main frame, validates inputs strictly, forwards to UtilityProcessClient, and removes handlers on dispose', async () => {
    const assertTrustedMainFrame = vi.fn<(event: IpcMainInvokeEvent) => void>()
    const prepareDeleteSession = vi.fn<NonNullable<UtilityProcessClient['prepareDeleteSession']>>(
      async (input: SessionDeletePrepareInput) => ({
        ok: true as const,
        value: {
          operationId: input.operationId,
          sessionId: input.sessionId,
          projectId: randomUUID(),
          title: 'Target',
          sideChatCount: 0,
          tasks: [],
          expiresAt: '2099-01-01T00:00:00.000Z',
        },
      }),
    )
    const confirmDeleteSession = vi.fn<NonNullable<UtilityProcessClient['confirmDeleteSession']>>(
      async (input: SessionDeleteConfirmInput) => ({
        ok: true as const,
        value: {
          operationId: input.operationId,
          sessionId: input.sessionId,
          projectId: randomUUID(),
          deletedSideChatCount: 0,
          worktreeRemoved: input.worktreeDisposition === 'remove',
          revision: 4,
        },
      }),
    )

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal RendererTrust double.
    const trustStub = { assertTrustedMainFrame } as unknown as RendererTrust
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal UtilityProcessClient double.
    const utilityStub = {
      prepareDeleteSession,
      confirmDeleteSession,
    } as unknown as UtilityProcessClient
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal ProjectCatalogController double.
    const catalogStub = { dispose: vi.fn<() => void>() } as unknown as ProjectCatalogController

    const dispose = registerWorkspaceIpcHandlers(trustStub, utilityStub, catalogStub)

    const prepareHandler = handlers.get(IPC_CHANNELS.sessionDeletePrepare)
    const confirmHandler = handlers.get(IPC_CHANNELS.sessionDeleteConfirm)
    expect(prepareHandler).toBeDefined()
    expect(confirmHandler).toBeDefined()

    // Invalid payloads fail closed with VALIDATION before reaching utilityClient
    const badPrepare = await prepareHandler!(trustedEvent, { operationId: 'not-a-uuid' })
    expect(badPrepare).toEqual({
      ok: false,
      error: { code: 'VALIDATION', message: 'Choose a valid Session to delete.' },
    })
    expect(prepareDeleteSession).not.toHaveBeenCalled()

    const badConfirm = await confirmHandler!(trustedEvent, {
      operationId: randomUUID(),
      sessionId: randomUUID(),
      worktreeDisposition: 'invalid-disposition',
    })
    expect(badConfirm).toEqual({
      ok: false,
      error: { code: 'VALIDATION', message: 'Choose a valid Session to delete.' },
    })
    expect(confirmDeleteSession).not.toHaveBeenCalled()

    // Valid payloads forward cleanly
    const operationId = randomUUID()
    const sessionId = randomUUID()
    const goodPrepare = await prepareHandler!(trustedEvent, { operationId, sessionId })
    expect(goodPrepare).toEqual(expect.objectContaining({ ok: true }))
    expect(prepareDeleteSession).toHaveBeenCalledWith({ operationId, sessionId })

    const goodConfirm = await confirmHandler!(trustedEvent, {
      operationId,
      sessionId,
      worktreeDisposition: 'remove',
    })
    expect(goodConfirm).toEqual(expect.objectContaining({ ok: true }))
    expect(confirmDeleteSession).toHaveBeenCalledWith({
      operationId,
      sessionId,
      worktreeDisposition: 'remove',
    })
    expect(assertTrustedMainFrame).toHaveBeenCalledTimes(4)

    // Untrusted frame rejects before validation or forwarding
    assertTrustedMainFrame.mockImplementationOnce(() => {
      throw new Error('Untrusted frame')
    })
    expect(() => prepareHandler!(trustedEvent, { operationId, sessionId })).toThrow(
      'Untrusted frame',
    )

    // Dispose removes every registered handler cleanly (zero leaked ipcMain.handle channels)
    expect(handlers.size).toBeGreaterThan(12)
    dispose()
    expect(removeHandler).toHaveBeenCalledWith(IPC_CHANNELS.sessionDeletePrepare)
    expect(removeHandler).toHaveBeenCalledWith(IPC_CHANNELS.sessionDeleteConfirm)
    expect(handlers.size).toBe(0)
  })
})
