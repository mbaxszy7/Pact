// @vitest-environment jsdom
import type { ReactNode } from 'react'

import { QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { DesktopBridge, RuntimePreparation } from '@pact/contracts'

import {
  conversationQueryKeys,
  createRendererQueryClient,
  foundationQueryKeys,
  projectCatalogQueryKeys,
  sessionWorkspaceQueryKeys,
} from '../query-client'
import { clearRendererHostCaches } from './remote-host-scope'
import { useRuntimePreparationFlow } from './useSessionSettingsFlow'

const timestamp = '2026-12-11T06:00:00.000Z'

function makePreparation(firstUse = false): RuntimePreparation {
  return {
    firstUse,
    agents: [
      { agentId: 'claude', state: 'ready', checkedAt: timestamp },
      { agentId: 'codex', state: 'ready', checkedAt: timestamp },
      { agentId: 'agy', state: 'ready', checkedAt: timestamp },
    ],
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('remote host cache isolation and zero-flash switching', () => {
  it('preserves local sidebar, appInfo, and exact local runtimePreparation while purging remote and host-bound queries', () => {
    const queryClient = createRendererQueryClient()
    const localPrep = makePreparation(false)
    const remotePrep = makePreparation(false)
    const appInfo = {
      name: 'Pact',
      version: '0.4.0',
      platform: 'darwin',
      arch: 'arm64',
      packaged: false,
    }

    queryClient.setQueryData(projectCatalogQueryKeys.catalog, { projects: [] })
    queryClient.setQueryData(sessionWorkspaceQueryKeys.catalog, { sessions: [] })
    queryClient.setQueryData(foundationQueryKeys.appInfo, appInfo)
    queryClient.setQueryData(foundationQueryKeys.runtimePreparation, localPrep)
    queryClient.setQueryData(
      [...foundationQueryKeys.runtimePreparation, 'remote:host-1'],
      remotePrep,
    )
    queryClient.setQueryData(conversationQueryKeys.session('sess-1'), { messages: [] })

    clearRendererHostCaches(queryClient)

    expect(queryClient.getQueryData(projectCatalogQueryKeys.catalog)).toEqual({ projects: [] })
    expect(queryClient.getQueryData(sessionWorkspaceQueryKeys.catalog)).toEqual({ sessions: [] })
    expect(queryClient.getQueryData(foundationQueryKeys.appInfo)).toEqual(appInfo)
    expect(queryClient.getQueryData(foundationQueryKeys.runtimePreparation)).toEqual(localPrep)
    expect(
      queryClient.getQueryData([...foundationQueryKeys.runtimePreparation, 'remote:host-1']),
    ).toBeUndefined()
    expect(queryClient.getQueryData(conversationQueryKeys.session('sess-1'))).toBeUndefined()
  })

  it('keeps workspaceBootstrapped true while switching between local and remote hosts even while remote runtime preparation is pending', async () => {
    const queryClient = createRendererQueryClient()
    let resolveRemotePrep: ((value: { ok: true; value: RuntimePreparation }) => void) | undefined
    const getRuntimePreparation = vi
      .fn<DesktopBridge['getRuntimePreparation']>()
      .mockResolvedValueOnce({ ok: true, value: makePreparation(false) })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRemotePrep = resolve
          }),
      )

    vi.stubGlobal('pact', {
      getAppInfo: vi.fn<DesktopBridge['getAppInfo']>(async () => ({
        ok: true,
        value: {
          name: 'Pact',
          version: '0.4.0',
          platform: 'darwin',
          arch: 'arm64',
          packaged: false,
        },
      })),
      getRuntimePreparation,
    })

    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )

    const { result, rerender } = renderHook(
      ({ activeHostKey }: { activeHostKey: string }) =>
        useRuntimePreparationFlow({
          documentVisible: true,
          settingsPage: null,
          activeHostKey,
        }),
      {
        initialProps: { activeHostKey: 'local' },
        wrapper,
      },
    )

    await waitFor(() => expect(result.current.workspaceBootstrapped).toBe(true))

    // Switch to remote host and clear host caches: local bootstrap stays latched without flashing.
    act(() => {
      clearRendererHostCaches(queryClient)
    })
    rerender({ activeHostKey: 'remote:host-1' })

    expect(result.current.workspaceBootstrapped).toBe(true)
    expect(result.current.preparation).toBeUndefined()

    // Resolve remote runtime preparation, then switch back to local host with cached preparation immediately available.
    await act(async () => {
      resolveRemotePrep?.({ ok: true, value: makePreparation(false) })
    })
    await waitFor(() => expect(result.current.preparation).toBeDefined())

    act(() => {
      clearRendererHostCaches(queryClient)
    })
    rerender({ activeHostKey: 'local' })
    expect(result.current.workspaceBootstrapped).toBe(true)
    expect(result.current.preparation?.firstUse).toBe(false)
  })
})
