import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState } from 'react'

import type {
  CollaborationSession,
  RemoteActiveHostContext,
  RemoteControlStatus,
  RemoteHostCatalogSnapshot,
  RemoteRelaySettingsInput,
  RpcResult,
} from '@pact/contracts'

import { clearRendererHostCaches } from './remote-host-scope'

export interface RemoteControlFlow {
  readonly status: RemoteControlStatus | undefined
  readonly activeHostKey: string
  readonly hostResolved: boolean
  readonly activeHost: RemoteActiveHostContext | undefined
  readonly isRemoteActive: boolean
  readonly loading: boolean
  readonly busy: boolean
  readonly loadError: string | undefined
  readonly actionError: string | undefined
  readonly expandedRemoteHostId: string | undefined
  readonly remoteCatalog: RemoteHostCatalogSnapshot | undefined
  readonly remoteCatalogLoading: boolean
  readonly remoteCatalogError: string | undefined
  readonly clearActionError: () => void
  readonly retry: () => void
  readonly saveRelay: (input: RemoteRelaySettingsInput) => Promise<boolean>
  readonly clearRelay: () => Promise<boolean>
  readonly setHostEnabled: (enabled: boolean) => Promise<boolean>
  readonly startPairing: () => Promise<boolean>
  readonly cancelPairing: () => Promise<void>
  readonly confirmPairingSas: (sasCode: string) => Promise<boolean>
  readonly disconnectClient: (deviceId: string) => Promise<void>
  readonly revokeClient: (deviceId: string) => Promise<void>
  readonly pairWithHost: (code: string) => Promise<boolean>
  readonly cancelClientPairing: () => Promise<void>
  readonly disconnectHost: (hostId: string) => Promise<void>
  readonly removeHost: (hostId: string) => Promise<void>
  readonly activateHost: (hostId: string | null) => Promise<boolean>
  readonly setSidebarOrder: (order: string[]) => Promise<void>
  readonly toggleRemoteHost: (hostId: string) => Promise<void>
  readonly reconnectHost: (hostId: string) => Promise<void>
  readonly refreshRemoteHostCatalog: (
    hostId: string,
  ) => Promise<RemoteHostCatalogSnapshot | undefined>
  readonly upsertRemoteSession: (session: CollaborationSession) => void
  readonly removeRemoteSession: (sessionId: string) => void
}

export function useRemoteControl(): RemoteControlFlow {
  const queryClient = useQueryClient()
  const [status, setStatus] = useState<RemoteControlStatus | undefined>(undefined)
  const [hostResolved, setHostResolved] = useState(
    () => typeof window.pact?.getRemoteControlStatus !== 'function',
  )
  const [loading, setLoading] = useState(
    () => typeof window.pact?.getRemoteControlStatus === 'function',
  )
  const [busy, setBusy] = useState(false)
  const [loadError, setLoadError] = useState<string | undefined>(undefined)
  const [actionError, setActionError] = useState<string | undefined>(undefined)
  const [expandedRemoteHostId, setExpandedRemoteHostId] = useState<string | undefined>(undefined)
  const [remoteCatalog, setRemoteCatalog] = useState<RemoteHostCatalogSnapshot | undefined>(
    undefined,
  )
  const [remoteCatalogLoading, setRemoteCatalogLoading] = useState(false)
  const [remoteCatalogError, setRemoteCatalogError] = useState<string | undefined>(undefined)
  const lastHostKeyRef = useRef<string>('local')
  const catalogReqGenRef = useRef(0)

  const activeHostKey = status?.activeHost.hostKey ?? 'local'

  useEffect(() => {
    if (lastHostKeyRef.current !== activeHostKey) {
      lastHostKeyRef.current = activeHostKey
      clearRendererHostCaches(queryClient)
    }
  }, [activeHostKey, queryClient])

  useEffect(() => {
    let active = true
    const load = async (): Promise<void> => {
      if (!window.pact.getRemoteControlStatus) {
        if (active) {
          setHostResolved(true)
          setLoading(false)
        }
        return
      }
      try {
        const res = await window.pact.getRemoteControlStatus()
        if (!active) return
        if (res.ok) {
          setStatus(res.value)
          setLoadError(undefined)
          setHostResolved(true)
        } else {
          setLoadError(res.error.message)
        }
      } catch (error) {
        if (!active) return
        setLoadError(
          error instanceof Error ? error.message : 'Failed to load remote control state.',
        )
      } finally {
        if (active) {
          setLoading(false)
        }
      }
    }
    void load()
    const unsubscribe = window.pact.onRemoteControlChanged?.((next) => {
      if (!active) return
      setStatus(next)
      setHostResolved(true)
      setLoadError(undefined)
      if (!next.relayConfigured) {
        setExpandedRemoteHostId(undefined)
        setRemoteCatalog(undefined)
      }
    })
    return () => {
      active = false
      unsubscribe?.()
    }
  }, [])

  const retry = useCallback(() => {
    void (async () => {
      if (!window.pact.getRemoteControlStatus) return
      setLoading(true)
      setLoadError(undefined)
      try {
        const res = await window.pact.getRemoteControlStatus()
        if (res.ok) {
          setStatus(res.value)
          setHostResolved(true)
        } else setLoadError(res.error.message)
      } catch (error) {
        setLoadError(
          error instanceof Error ? error.message : 'Failed to load remote control state.',
        )
      } finally {
        setLoading(false)
      }
    })()
  }, [])

  const runAction = useCallback(
    async (fn: (() => Promise<RpcResult<RemoteControlStatus>>) | undefined): Promise<boolean> => {
      if (!fn) return false
      setBusy(true)
      setActionError(undefined)
      try {
        const res = await fn()
        if (res.ok) {
          setStatus(res.value)
          return true
        }
        setActionError(res.error.message)
        return false
      } catch (error) {
        setActionError(error instanceof Error ? error.message : 'Remote control operation failed.')
        return false
      } finally {
        setBusy(false)
      }
    },
    [],
  )

  const refreshRemoteHostCatalog = useCallback(
    async (hostId: string): Promise<RemoteHostCatalogSnapshot | undefined> => {
      if (!window.pact.readRemoteHostCatalog) return undefined
      const gen = ++catalogReqGenRef.current
      setRemoteCatalogLoading(true)
      setRemoteCatalogError(undefined)
      try {
        const res = await window.pact.readRemoteHostCatalog({ deviceId: hostId })
        if (gen !== catalogReqGenRef.current) return undefined
        if (res.ok) {
          setRemoteCatalog(res.value)
          return res.value
        }
        setRemoteCatalogError(res.error.message)
        return undefined
      } catch (error) {
        if (gen !== catalogReqGenRef.current) return undefined
        setRemoteCatalogError(
          error instanceof Error ? error.message : 'Failed to load remote host projects.',
        )
        return undefined
      } finally {
        if (gen === catalogReqGenRef.current) setRemoteCatalogLoading(false)
      }
    },
    [],
  )

  const toggleRemoteHost = useCallback(
    async (hostId: string): Promise<void> => {
      if (expandedRemoteHostId === hostId) {
        setExpandedRemoteHostId(undefined)
        return
      }
      setExpandedRemoteHostId(hostId)
      if (remoteCatalog?.hostId !== hostId) {
        setRemoteCatalog(undefined)
      }
      await refreshRemoteHostCatalog(hostId)
    },
    [expandedRemoteHostId, refreshRemoteHostCatalog, remoteCatalog?.hostId],
  )

  const reconnectHost = useCallback(
    async (hostId: string): Promise<void> => {
      const activeIsTarget =
        status?.activeHost.kind === 'remote' && status.activeHost.hostId === hostId
      if (activeIsTarget) {
        await runAction(
          window.pact.activateRemoteHost
            ? () => window.pact.activateRemoteHost!({ hostId })
            : undefined,
        )
      } else {
        setExpandedRemoteHostId(hostId)
      }
      await refreshRemoteHostCatalog(hostId)
    },
    [refreshRemoteHostCatalog, runAction, status],
  )

  const upsertRemoteSession = useCallback((session: CollaborationSession): void => {
    setRemoteCatalog((current) => {
      if (!current) return current
      const idx = current.sessions.findIndex((item) => item.id === session.id)
      const nextSessions =
        idx >= 0
          ? current.sessions.map((item, i) => (i === idx ? session : item))
          : [session, ...current.sessions]
      return { ...current, sessions: nextSessions }
    })
  }, [])

  const removeRemoteSession = useCallback((sessionId: string): void => {
    setRemoteCatalog((current) => {
      if (!current) return current
      const nextSessions = current.sessions.filter((item) => item.id !== sessionId)
      if (nextSessions.length === current.sessions.length) return current
      return { ...current, sessions: nextSessions }
    })
  }, [])

  return {
    status,
    activeHostKey,
    hostResolved,
    activeHost: status?.activeHost,
    isRemoteActive: status?.activeHost.kind === 'remote',
    loading,
    busy,
    loadError,
    actionError,
    expandedRemoteHostId,
    remoteCatalog,
    remoteCatalogLoading,
    remoteCatalogError,
    clearActionError: () => setActionError(undefined),
    retry,
    saveRelay: (input) =>
      runAction(
        window.pact.saveRemoteRelaySettings
          ? () => window.pact.saveRemoteRelaySettings!(input)
          : undefined,
      ),
    clearRelay: () =>
      runAction(
        window.pact.clearRemoteRelaySettings
          ? () => window.pact.clearRemoteRelaySettings!()
          : undefined,
      ),
    setHostEnabled: (enabled) =>
      runAction(
        window.pact.setRemoteHostEnabled
          ? () => window.pact.setRemoteHostEnabled!({ enabled })
          : undefined,
      ),
    startPairing: () =>
      runAction(
        window.pact.startRemotePairing ? () => window.pact.startRemotePairing!() : undefined,
      ),
    cancelPairing: async () => {
      await runAction(
        window.pact.cancelRemotePairing ? () => window.pact.cancelRemotePairing!() : undefined,
      )
    },
    confirmPairingSas: (sasCode) =>
      runAction(
        window.pact.confirmRemotePairingSas
          ? () => window.pact.confirmRemotePairingSas!({ sasCode })
          : undefined,
      ),
    disconnectClient: async (deviceId) => {
      await runAction(
        window.pact.disconnectRemoteClient
          ? () => window.pact.disconnectRemoteClient!({ deviceId })
          : undefined,
      )
    },
    revokeClient: async (deviceId) => {
      await runAction(
        window.pact.revokeRemoteClient
          ? () => window.pact.revokeRemoteClient!({ deviceId })
          : undefined,
      )
    },
    pairWithHost: (code) =>
      runAction(
        window.pact.pairWithRemoteHost
          ? () => window.pact.pairWithRemoteHost!({ code })
          : undefined,
      ),
    cancelClientPairing: async () => {
      await runAction(
        window.pact.cancelRemoteClientPairing
          ? () => window.pact.cancelRemoteClientPairing!()
          : undefined,
      )
    },
    disconnectHost: async (hostId) => {
      if (expandedRemoteHostId === hostId) setExpandedRemoteHostId(undefined)
      if (remoteCatalog?.hostId === hostId) setRemoteCatalog(undefined)
      await runAction(
        window.pact.disconnectRemoteHost
          ? () => window.pact.disconnectRemoteHost!({ deviceId: hostId })
          : undefined,
      )
    },
    removeHost: async (hostId) => {
      if (expandedRemoteHostId === hostId) setExpandedRemoteHostId(undefined)
      if (remoteCatalog?.hostId === hostId) setRemoteCatalog(undefined)
      await runAction(
        window.pact.removeRemoteHost
          ? () => window.pact.removeRemoteHost!({ deviceId: hostId })
          : undefined,
      )
    },
    activateHost: (hostId) =>
      runAction(
        window.pact.activateRemoteHost
          ? () => window.pact.activateRemoteHost!({ hostId })
          : undefined,
      ),
    setSidebarOrder: async (order) => {
      await runAction(
        window.pact.setRemoteSidebarOrder
          ? () => window.pact.setRemoteSidebarOrder!({ order })
          : undefined,
      )
    },
    toggleRemoteHost,
    reconnectHost,
    refreshRemoteHostCatalog,
    upsertRemoteSession,
    removeRemoteSession,
  }
}
