import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  IPC_CHANNELS,
  type WorkspaceFileSearchInput,
  type WorkspaceFileSearchResult,
  type WorkspaceSearchInput,
  type WorkspaceSearchResult,
} from '@pact/contracts'

import { createRendererTrust, type TrustedIpcEvent } from '../../renderer-trust.js'
import { registerSearchIpcHandlers } from './ipc.js'

const harness = vi.hoisted(() => ({
  handlers: new Map<string, (event: TrustedIpcEvent, input?: unknown) => unknown>(),
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, listener: (event: TrustedIpcEvent, input?: unknown) => unknown) =>
      harness.handlers.set(channel, listener),
    removeHandler: (channel: string) => harness.handlers.delete(channel),
  },
}))

afterEach(() => {
  harness.handlers.clear()
})

describe('registerSearchIpcHandlers', () => {
  it('enforces RendererTrust, validates inputs, forwards valid queries, and cleans up on dispose', async () => {
    const trust = createRendererTrust({ isPackaged: true })
    const trustedFrame = { url: trust.loadUrl }
    const trustedSender: TrustedIpcEvent['sender'] = {
      mainFrame: trustedFrame,
      getURL: () => trust.loadUrl,
      isDestroyed: () => false,
      send: () => undefined,
    }
    trust.registerWindow({
      webContents: trustedSender,
      isDestroyed: () => false,
      once: () => undefined,
    })

    const sampleResult: WorkspaceSearchResult = {
      query: 'terminal',
      hits: [],
      truncated: false,
    }
    const sampleFileResult: WorkspaceFileSearchResult = {
      query: 'diff',
      hits: [
        {
          path: 'src/diff.ts',
          name: 'diff.ts',
          parentDir: 'src',
          gitStatus: 'M',
          matchStart: 0,
          matchLength: 4,
        },
      ],
      truncated: false,
    }
    const searchWorkspace = vi.fn<
      (input: WorkspaceSearchInput) => Promise<{ ok: true; value: WorkspaceSearchResult }>
    >(async () => ({ ok: true, value: sampleResult }))
    const searchWorkspaceFiles = vi.fn<
      (input: WorkspaceFileSearchInput) => Promise<{ ok: true; value: WorkspaceFileSearchResult }>
    >(async () => ({ ok: true, value: sampleFileResult }))

    const dispose = registerSearchIpcHandlers(trust, { searchWorkspace, searchWorkspaceFiles })

    try {
      const handler = harness.handlers.get(IPC_CHANNELS.workspaceSearch)
      expect(handler).toBeTypeOf('function')

      const untrustedEvent: TrustedIpcEvent = {
        sender: {
          mainFrame: { url: 'https://untrusted.example' },
          getURL: () => 'https://untrusted.example',
          isDestroyed: () => false,
          send: () => undefined,
        },
        senderFrame: { url: 'https://untrusted.example' },
      }
      expect(() => handler!(untrustedEvent, {})).toThrow(/untrusted|origin|frame|renderer/iu)

      const trustedEvent: TrustedIpcEvent = {
        sender: trustedSender,
        senderFrame: trustedFrame,
      }

      const invalid = await handler!(trustedEvent, { projectId: 'not-a-uuid', query: 'abc' })
      expect(invalid).toEqual({
        ok: false,
        error: { code: 'VALIDATION', message: 'Invalid workspace search request.' },
      })
      expect(searchWorkspace).not.toHaveBeenCalled()

      const projectId = randomUUID()
      const valid = await handler!(trustedEvent, { projectId, query: 'terminal' })
      expect(valid).toEqual({ ok: true, value: sampleResult })
      expect(searchWorkspace).toHaveBeenCalledWith({
        projectId,
        query: 'terminal',
      })

      const filesHandler = harness.handlers.get(IPC_CHANNELS.workspaceSearchFiles)
      expect(filesHandler).toBeTypeOf('function')
      expect(() => filesHandler!(untrustedEvent, {})).toThrow(/untrusted|origin|frame|renderer/iu)

      const invalidFiles = await filesHandler!(trustedEvent, { projectId: 'bad', query: 'diff' })
      expect(invalidFiles).toEqual({
        ok: false,
        error: { code: 'VALIDATION', message: 'Invalid workspace file search request.' },
      })
      expect(searchWorkspaceFiles).not.toHaveBeenCalled()

      const validFiles = await filesHandler!(trustedEvent, { projectId, query: 'diff', limit: 12 })
      expect(validFiles).toEqual({ ok: true, value: sampleFileResult })
      expect(searchWorkspaceFiles).toHaveBeenCalledWith({ projectId, query: 'diff', limit: 12 })
    } finally {
      dispose()
    }

    expect(harness.handlers.has(IPC_CHANNELS.workspaceSearch)).toBe(false)
    expect(harness.handlers.has(IPC_CHANNELS.workspaceSearchFiles)).toBe(false)
  })
})
