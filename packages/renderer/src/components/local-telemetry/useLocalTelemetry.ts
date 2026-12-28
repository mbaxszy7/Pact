import { useCallback, useEffect, useRef, useState } from 'react'

import {
  LOCAL_TELEMETRY_MAX_EXTRA_IMAGES,
  LOCAL_TELEMETRY_MAX_IMAGE_BYTES,
  type LocalTelemetryAnalysisEntry,
  type LocalTelemetryAnalysisErrorCode,
  type LocalTelemetryAnalysisEvent,
  type LocalTelemetryCapturePrompt,
  type LocalTelemetryCategory,
  type LocalTelemetryExtraImageInput,
  type LocalTelemetryRemoteViewInput,
  type LocalTelemetryStateSnapshot,
  type LocalTelemetryStatus,
} from '@pact/contracts'

import { isWebClientEnvironment } from '../../app/client-environment'

export interface LocalTelemetryExtraImageItem extends LocalTelemetryExtraImageInput {
  readonly id: string
  readonly previewDataUrl: string
}

export interface LocalTelemetryToastState {
  readonly id: string
  readonly kind:
    | 'saved'
    | 'analyzing'
    | 'queued'
    | 'analysis_busy'
    | 'analysis_done'
    | 'analysis_failed'
    | 'analysis_timeout'
  readonly snapshotId: string
  readonly snapshotDir: string
  readonly screenshotCount?: number | undefined
  readonly analysisFile?: string | undefined
  readonly durationMs?: number | undefined
  readonly errorCode?: LocalTelemetryAnalysisErrorCode | undefined
  readonly errorMessage?: string | undefined
}

export type LocalTelemetrySavingMode = 'save_only' | 'analyze' | null

export type LocalTelemetryErrorCode =
  | 'invalid_image'
  | 'limit_reached'
  | 'expired'
  | 'quota_exceeded'
  | 'save_failed'

function isAcceptedMimeType(
  mimeType: string,
): mimeType is LocalTelemetryExtraImageInput['mimeType'] {
  return mimeType === 'image/png' || mimeType === 'image/jpeg' || mimeType === 'image/webp'
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.addEventListener(
      'load',
      () => {
        if (typeof reader.result === 'string') resolve(reader.result)
        else reject(new Error('Could not read image data.'))
      },
      { once: true },
    )
    reader.addEventListener('error', () => reject(new Error('Could not read image file.')), {
      once: true,
    })
    reader.readAsDataURL(file)
  })
}

const AUTO_DISMISS_MS = 10_000
const MAX_TRACKED_ANALYSIS_SNAPSHOTS = 64

function analysisStatusRank(status: LocalTelemetryAnalysisEvent['status']): number {
  if (status === 'queued') return 1
  if (status === 'started') return 2
  return 3
}

function mapEventStatusToEntryStatus(
  status: LocalTelemetryAnalysisEvent['status'],
): LocalTelemetryAnalysisEntry['status'] {
  if (status === 'queued') return 'queued'
  if (status === 'started') return 'running'
  if (status === 'completed') return 'completed'
  if (status === 'timeout') return 'timeout'
  return 'failed'
}

function applyAnalysisEventToState(
  current: LocalTelemetryStateSnapshot | null,
  event: LocalTelemetryAnalysisEvent,
  fallbackStatus: LocalTelemetryStatus | null,
): LocalTelemetryStateSnapshot | null {
  const base: LocalTelemetryStateSnapshot | null =
    current ??
    (fallbackStatus?.enabled
      ? {
          enabled: true,
          analysisEnabled: fallbackStatus.analysisEnabled,
          ...(fallbackStatus.shortcut ? { shortcut: fallbackStatus.shortcut } : {}),
          analysisAgent: fallbackStatus.analysisAgent,
          ...(fallbackStatus.analysisModel ? { analysisModel: fallbackStatus.analysisModel } : {}),
          ...(fallbackStatus.analysisRepoDir
            ? { analysisRepoDir: fallbackStatus.analysisRepoDir }
            : {}),
          activeCount: 0,
          queuedCount: 0,
          entries: [],
        }
      : null)
  if (!base) return current
  const nextStatus = mapEventStatusToEntryStatus(event.status)
  const existing = base.entries.find((item) => item.snapshotId === event.snapshotId)
  const updatedEntry: LocalTelemetryAnalysisEntry = {
    snapshotId: event.snapshotId,
    snapshotDir: event.snapshotDir,
    capturedAt: event.capturedAt ?? existing?.capturedAt ?? new Date().toISOString(),
    status: nextStatus,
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
  }
  const rest = base.entries.filter((item) => item.snapshotId !== event.snapshotId)
  const nextEntries = [updatedEntry, ...rest].slice(0, 32)
  const activeCount = nextEntries.filter((item) => item.status === 'running').length
  const queuedCount = nextEntries.filter((item) => item.status === 'queued').length
  return {
    ...base,
    activeCount,
    queuedCount,
    entries: nextEntries,
  }
}

export function useLocalTelemetry(
  sessionId: string | null,
  remoteView?: LocalTelemetryRemoteViewInput,
) {
  const [status, setStatus] = useState<LocalTelemetryStatus | null>(null)
  const [stateSnapshot, setStateSnapshot] = useState<LocalTelemetryStateSnapshot | null>(null)
  const [prompt, setPrompt] = useState<LocalTelemetryCapturePrompt | null>(null)
  const [frozenSessionId, setFrozenSessionId] = useState<string | null>(null)
  const [frozenRemoteView, setFrozenRemoteView] = useState<
    LocalTelemetryRemoteViewInput | undefined
  >(undefined)
  const [includeWindowScreenshot, setIncludeWindowScreenshot] = useState(true)
  const [category, setCategory] = useState<LocalTelemetryCategory | null>(null)
  const [note, setNote] = useState('')
  const [extraImages, setExtraImages] = useState<LocalTelemetryExtraImageItem[]>([])
  const [savingMode, setSavingMode] = useState<LocalTelemetrySavingMode>(null)
  const [errorCode, setErrorCode] = useState<LocalTelemetryErrorCode | null>(null)
  const [toast, setToast] = useState<LocalTelemetryToastState | null>(null)

  const sessionIdRef = useRef<string | null>(sessionId)
  useEffect(() => {
    sessionIdRef.current = sessionId
  }, [sessionId])

  const remoteViewRef = useRef<LocalTelemetryRemoteViewInput | undefined>(remoteView)
  useEffect(() => {
    remoteViewRef.current = remoteView
  }, [remoteView])

  const activeCaptureIdRef = useRef<string | null>(null)
  const observedAnalysisStatusRef = useRef<Map<string, LocalTelemetryAnalysisEvent['status']>>(
    new Map(),
  )
  const backgroundToastsRef = useRef<Map<string, LocalTelemetryToastState>>(new Map())
  const dismissedBackgroundIdsRef = useRef<Set<string>>(new Set())
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const stateReqSeqRef = useRef(0)
  const appliedSeqRef = useRef(0)
  const prepareCapturePromiseRef = useRef<Promise<unknown> | null>(null)

  const recordObservedAnalysisStatus = useCallback(
    (snapshotId: string, nextStatus: LocalTelemetryAnalysisEvent['status']): boolean => {
      const observed = observedAnalysisStatusRef.current
      const previous = observed.get(snapshotId)
      if (previous && analysisStatusRank(previous) >= analysisStatusRank(nextStatus)) {
        return false
      }
      if (observed.size >= MAX_TRACKED_ANALYSIS_SNAPSHOTS && !observed.has(snapshotId)) {
        const oldestKey = observed.keys().next().value
        if (oldestKey !== undefined) observed.delete(oldestKey)
      }
      observed.set(snapshotId, nextStatus)
      return true
    },
    [],
  )

  const clearToastTimer = useCallback(() => {
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current)
      toastTimerRef.current = null
    }
  }, [])

  const pickUndismissedBackgroundToast = useCallback((): LocalTelemetryToastState | null => {
    let queuedCandidate: LocalTelemetryToastState | null = null
    for (const candidate of backgroundToastsRef.current.values()) {
      if (dismissedBackgroundIdsRef.current.has(candidate.snapshotId)) continue
      if (candidate.kind === 'analyzing') return candidate
      if (!queuedCandidate) queuedCandidate = candidate
    }
    return queuedCandidate
  }, [])

  const showToast = useCallback(
    (next: LocalTelemetryToastState, autoDismiss: boolean) => {
      clearToastTimer()
      setToast(next)
      if (autoDismiss) {
        toastTimerRef.current = setTimeout(() => {
          setToast((current) => {
            if (current?.id !== next.id) return current
            return pickUndismissedBackgroundToast()
          })
        }, AUTO_DISMISS_MS)
      }
    },
    [clearToastTimer, pickUndismissedBackgroundToast],
  )

  const dismissToast = useCallback(() => {
    clearToastTimer()
    setToast((current) => {
      if (current && (current.kind === 'analyzing' || current.kind === 'queued')) {
        dismissedBackgroundIdsRef.current.add(current.snapshotId)
      }
      return pickUndismissedBackgroundToast()
    })
  }, [clearToastTimer, pickUndismissedBackgroundToast])

  const refreshState = useCallback(async () => {
    const api = window.pact?.localTelemetry
    if (!api?.getState) return
    const reqSeq = ++stateReqSeqRef.current
    try {
      const result = await api.getState()
      if (result.ok && result.value.enabled && reqSeq >= appliedSeqRef.current) {
        appliedSeqRef.current = reqSeq
        setStateSnapshot(result.value)
      }
    } catch {
      /* Best-effort Settings state refresh. */
    }
  }, [])

  // Single lightweight control-lane status check on mount; when unconfigured, zero listeners are installed.
  useEffect(() => {
    const api = isWebClientEnvironment() ? undefined : window.pact?.localTelemetry
    if (!api) return undefined
    let cancelled = false
    void api
      .getStatus()
      .then((result) => {
        if (!cancelled && result.ok && result.value.enabled) {
          setStatus(result.value)
        }
        return undefined
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  // Hydrate full snapshot/analysis state ONLY when explicitly enabled by local config.
  useEffect(() => {
    if (!status?.enabled) return undefined
    const api = window.pact?.localTelemetry
    if (!api?.getState) return undefined
    let cancelled = false
    const reqSeq = ++stateReqSeqRef.current
    void api
      .getState()
      .then((result) => {
        if (!cancelled && result.ok && result.value.enabled && reqSeq >= appliedSeqRef.current) {
          appliedSeqRef.current = reqSeq
          setStateSnapshot(result.value)
        }
        return undefined
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [status?.enabled])

  // Subscribe to Main capture & analysis events ONLY when explicitly enabled by local config.
  useEffect(() => {
    if (!status?.enabled) return undefined
    const api = window.pact?.localTelemetry
    if (!api) return undefined

    const unsubCapture = api.onCapturePrompt((nextPrompt) => {
      activeCaptureIdRef.current = nextPrompt.captureId
      const currentSessionId = sessionIdRef.current
      // Freeze the local session identity and trigger immediate DB state snapshot at capture instant.
      setFrozenSessionId(currentSessionId)
      setFrozenRemoteView(remoteViewRef.current)
      prepareCapturePromiseRef.current = api.prepareCapture
        ? api
            .prepareCapture({ captureId: nextPrompt.captureId, sessionId: currentSessionId })
            .catch(() => undefined)
        : null
      setPrompt(nextPrompt)
      setIncludeWindowScreenshot(Boolean(nextPrompt.previewDataUrl))
      setCategory(null)
      setNote('')
      setExtraImages([])
      setSavingMode(null)
      setErrorCode(null)
    })

    const unsubAnalysis = api.onAnalysisEvent((event: LocalTelemetryAnalysisEvent) => {
      appliedSeqRef.current = ++stateReqSeqRef.current
      setStateSnapshot((current) => applyAnalysisEventToState(current, event, status))
      void refreshState()

      if (!recordObservedAnalysisStatus(event.snapshotId, event.status)) {
        return
      }

      if (event.status === 'queued') {
        const nextToast: LocalTelemetryToastState = {
          id: `analysis:${event.snapshotId}:queued`,
          kind: 'queued',
          snapshotId: event.snapshotId,
          snapshotDir: event.snapshotDir,
        }
        backgroundToastsRef.current.set(event.snapshotId, nextToast)
        if (!dismissedBackgroundIdsRef.current.has(event.snapshotId)) {
          showToast(nextToast, false)
        }
        return
      }

      if (event.status === 'started') {
        const nextToast: LocalTelemetryToastState = {
          id: `analysis:${event.snapshotId}:started`,
          kind: 'analyzing',
          snapshotId: event.snapshotId,
          snapshotDir: event.snapshotDir,
        }
        backgroundToastsRef.current.set(event.snapshotId, nextToast)
        if (!dismissedBackgroundIdsRef.current.has(event.snapshotId)) {
          showToast(nextToast, false)
        }
        return
      }

      dismissedBackgroundIdsRef.current.delete(event.snapshotId)
      backgroundToastsRef.current.delete(event.snapshotId)

      if (event.status === 'completed') {
        showToast(
          {
            id: `analysis:${event.snapshotId}:done`,
            kind: 'analysis_done',
            snapshotId: event.snapshotId,
            snapshotDir: event.snapshotDir,
            analysisFile: event.analysisFile,
            durationMs: event.durationMs,
          },
          false,
        )
        return
      }

      showToast(
        {
          id: `analysis:${event.snapshotId}:${event.status}`,
          kind: event.status === 'timeout' ? 'analysis_timeout' : 'analysis_failed',
          snapshotId: event.snapshotId,
          snapshotDir: event.snapshotDir,
          durationMs: event.durationMs,
          errorCode: event.errorCode,
          errorMessage: event.errorMessage,
        },
        false,
      )
    })

    return () => {
      unsubCapture()
      unsubAnalysis()
      clearToastTimer()
    }
  }, [status, showToast, clearToastTimer, recordObservedAnalysisStatus, refreshState])

  const addExtraFiles = useCallback(
    async (files: readonly File[]) => {
      const targetCaptureId = activeCaptureIdRef.current
      if (!targetCaptureId || files.length === 0) return
      setErrorCode(null)

      const remaining = LOCAL_TELEMETRY_MAX_EXTRA_IMAGES - extraImages.length
      if (remaining <= 0) {
        setErrorCode('limit_reached')
        return
      }

      const nextItems: LocalTelemetryExtraImageItem[] = []
      let hitLimit = false
      let hitInvalid = false

      for (const file of files) {
        if (nextItems.length >= remaining) {
          hitLimit = true
          break
        }
        if (
          !isAcceptedMimeType(file.type) ||
          file.size <= 0 ||
          file.size > LOCAL_TELEMETRY_MAX_IMAGE_BYTES
        ) {
          hitInvalid = true
          continue
        }
        try {
          // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded <= 5 user-selected images.
          const dataUrl = await readFileAsDataUrl(file)
          if (activeCaptureIdRef.current !== targetCaptureId) return
          const commaIndex = dataUrl.indexOf(',')
          if (commaIndex <= 0) {
            hitInvalid = true
            continue
          }
          const dataBase64 = dataUrl.slice(commaIndex + 1)
          nextItems.push({
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            name: (file.name || 'clipboard.png').slice(0, 128),
            mimeType: file.type,
            dataBase64,
            previewDataUrl: dataUrl,
          })
        } catch {
          hitInvalid = true
        }
      }

      if (activeCaptureIdRef.current !== targetCaptureId) return
      if (nextItems.length > 0) {
        setExtraImages((current) =>
          [...current, ...nextItems].slice(0, LOCAL_TELEMETRY_MAX_EXTRA_IMAGES),
        )
      }
      if (hitInvalid) setErrorCode('invalid_image')
      else if (hitLimit) setErrorCode('limit_reached')
    },
    [extraImages.length],
  )

  const removeWindowScreenshot = useCallback(() => {
    setIncludeWindowScreenshot(false)
    setErrorCode(null)
  }, [])

  const removeExtraImage = useCallback((id: string) => {
    setExtraImages((current) => current.filter((item) => item.id !== id))
    setErrorCode(null)
  }, [])

  const cancel = useCallback(() => {
    if (!prompt || savingMode !== null) return
    const captureId = prompt.captureId
    activeCaptureIdRef.current = null
    setPrompt(null)
    setErrorCode(null)
    void window.pact?.localTelemetry?.cancelCapture({ captureId }).catch(() => undefined)
  }, [prompt, savingMode])

  const submit = useCallback(
    async (runAnalysis: boolean) => {
      if (!prompt || savingMode !== null) return
      const api = window.pact?.localTelemetry
      if (!api) return
      const targetCaptureId = prompt.captureId
      setSavingMode(runAnalysis ? 'analyze' : 'save_only')
      setErrorCode(null)

      try {
        if (prepareCapturePromiseRef.current) {
          await prepareCapturePromiseRef.current
        }
        const result = await api.saveSnapshot({
          captureId: targetCaptureId,
          sessionId: frozenSessionId,
          includeWindowScreenshot,
          category,
          note,
          extraImages: extraImages.map(({ name, mimeType, dataBase64 }) => ({
            name,
            mimeType,
            dataBase64,
          })),
          runAnalysis,
          ...(frozenRemoteView ? { remoteView: frozenRemoteView } : {}),
        })

        // Guard against a newer capture prompt arriving while this save request was in flight.
        if (activeCaptureIdRef.current !== targetCaptureId) {
          return
        }

        if (!result.ok) {
          setSavingMode(null)
          if (result.error.code === 'CONFLICT') setErrorCode('expired')
          else if (result.error.code === 'CONTEXT_TOO_LARGE') setErrorCode('quota_exceeded')
          else if (result.error.code === 'VALIDATION') setErrorCode('invalid_image')
          else setErrorCode('save_failed')
          return
        }

        const saved = result.value
        activeCaptureIdRef.current = null
        setPrompt(null)
        setSavingMode(null)
        void refreshState()

        if (runAnalysis && saved.analysisStarted) {
          const initialStatus = saved.analysisQueued ? 'queued' : 'started'
          if (recordObservedAnalysisStatus(saved.snapshotId, initialStatus)) {
            const nextToast: LocalTelemetryToastState = {
              id: `analysis:${saved.snapshotId}:${initialStatus}`,
              kind: saved.analysisQueued ? 'queued' : 'analyzing',
              snapshotId: saved.snapshotId,
              snapshotDir: saved.snapshotDir,
              screenshotCount: saved.screenshotCount,
            }
            backgroundToastsRef.current.set(saved.snapshotId, nextToast)
            showToast(nextToast, false)
          }
        } else if (runAnalysis && saved.analysisSkippedReason === 'queue_full') {
          showToast(
            {
              id: `saved:${saved.snapshotId}:queue_full`,
              kind: 'analysis_failed',
              snapshotId: saved.snapshotId,
              snapshotDir: saved.snapshotDir,
              screenshotCount: saved.screenshotCount,
              errorCode: 'queue_full',
            },
            false,
          )
        } else if (runAnalysis && saved.analysisSkippedReason === 'busy') {
          showToast(
            {
              id: `saved:${saved.snapshotId}:busy`,
              kind: 'analysis_busy',
              snapshotId: saved.snapshotId,
              snapshotDir: saved.snapshotDir,
              screenshotCount: saved.screenshotCount,
            },
            true,
          )
        } else {
          showToast(
            {
              id: `saved:${saved.snapshotId}`,
              kind: 'saved',
              snapshotId: saved.snapshotId,
              snapshotDir: saved.snapshotDir,
              screenshotCount: saved.screenshotCount,
            },
            true,
          )
        }
      } catch {
        if (activeCaptureIdRef.current === targetCaptureId) {
          setSavingMode(null)
          setErrorCode('save_failed')
        }
      }
    },
    [
      prompt,
      savingMode,
      frozenSessionId,
      frozenRemoteView,
      includeWindowScreenshot,
      category,
      note,
      extraImages,
      showToast,
      recordObservedAnalysisStatus,
      refreshState,
    ],
  )

  const revealPath = useCallback((path: string, mode: 'folder' | 'file') => {
    void window.pact?.localTelemetry?.revealPath({ path, mode }).catch(() => undefined)
  }, [])

  const triggerCapture = useCallback(() => {
    void window.pact?.localTelemetry?.triggerCapture?.().catch(() => undefined)
  }, [])

  const openSnapshotsFolder = useCallback(() => {
    void window.pact?.localTelemetry?.openSnapshotsFolder?.().catch(() => undefined)
  }, [])

  const activeCount = stateSnapshot?.activeCount ?? 0
  const queuedCount = stateSnapshot?.queuedCount ?? 0

  return {
    enabled: Boolean(status?.enabled),
    status,
    stateSnapshot,
    activeCount,
    queuedCount,
    prompt,
    includeWindowScreenshot,
    category,
    setCategory,
    note,
    setNote,
    extraImages,
    saving: savingMode !== null,
    savingMode,
    errorCode,
    toast,
    addExtraFiles,
    removeWindowScreenshot,
    removeExtraImage,
    cancel,
    submit,
    dismissToast,
    revealPath,
    triggerCapture,
    openSnapshotsFolder,
    refreshState,
  }
}

export type LocalTelemetryFlow = ReturnType<typeof useLocalTelemetry>
