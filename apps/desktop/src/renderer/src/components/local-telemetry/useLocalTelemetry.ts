import { useCallback, useEffect, useRef, useState } from 'react'

import {
  LOCAL_TELEMETRY_MAX_EXTRA_IMAGES,
  LOCAL_TELEMETRY_MAX_IMAGE_BYTES,
  type LocalTelemetryAnalysisErrorCode,
  type LocalTelemetryAnalysisEvent,
  type LocalTelemetryCapturePrompt,
  type LocalTelemetryCategory,
  type LocalTelemetryExtraImageInput,
  type LocalTelemetryStatus,
} from '@pact/contracts'

export interface LocalTelemetryExtraImageItem extends LocalTelemetryExtraImageInput {
  readonly id: string
  readonly previewDataUrl: string
}

export interface LocalTelemetryToastState {
  readonly id: string
  readonly kind:
    | 'saved'
    | 'analyzing'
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
  return status === 'started' ? 1 : 2
}

export function useLocalTelemetry(sessionId: string | null) {
  const [status, setStatus] = useState<LocalTelemetryStatus | null>(null)
  const [prompt, setPrompt] = useState<LocalTelemetryCapturePrompt | null>(null)
  const [frozenSessionId, setFrozenSessionId] = useState<string | null>(null)
  const [includeWindowScreenshot, setIncludeWindowScreenshot] = useState(true)
  const [category, setCategory] = useState<LocalTelemetryCategory | null>(null)
  const [note, setNote] = useState('')
  const [extraImages, setExtraImages] = useState<LocalTelemetryExtraImageItem[]>([])
  const [saving, setSaving] = useState(false)
  const [errorCode, setErrorCode] = useState<LocalTelemetryErrorCode | null>(null)
  const [toast, setToast] = useState<LocalTelemetryToastState | null>(null)

  const sessionIdRef = useRef<string | null>(sessionId)
  useEffect(() => {
    sessionIdRef.current = sessionId
  }, [sessionId])

  const activeCaptureIdRef = useRef<string | null>(null)
  const observedAnalysisStatusRef = useRef<Map<string, LocalTelemetryAnalysisEvent['status']>>(
    new Map(),
  )
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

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

  const showToast = useCallback(
    (next: LocalTelemetryToastState, autoDismiss: boolean) => {
      clearToastTimer()
      setToast(next)
      if (autoDismiss) {
        toastTimerRef.current = setTimeout(() => {
          setToast((current) => (current?.id === next.id ? null : current))
        }, AUTO_DISMISS_MS)
      }
    },
    [clearToastTimer],
  )

  const dismissToast = useCallback(() => {
    clearToastTimer()
    setToast(null)
  }, [clearToastTimer])

  // Single lightweight control-lane status check on mount; when unconfigured, zero listeners are installed.
  useEffect(() => {
    const api = window.pact?.localTelemetry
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

  // Subscribe to Main capture & analysis events ONLY when explicitly enabled by local config.
  useEffect(() => {
    if (!status?.enabled) return undefined
    const api = window.pact?.localTelemetry
    if (!api) return undefined

    const unsubCapture = api.onCapturePrompt((nextPrompt) => {
      activeCaptureIdRef.current = nextPrompt.captureId
      // Freeze the local session identity at capture time so later navigation never mismatches screenshot & state.
      setFrozenSessionId(sessionIdRef.current)
      setPrompt(nextPrompt)
      setIncludeWindowScreenshot(Boolean(nextPrompt.previewDataUrl))
      setCategory(null)
      setNote('')
      setExtraImages([])
      setSaving(false)
      setErrorCode(null)
    })

    const unsubAnalysis = api.onAnalysisEvent((event: LocalTelemetryAnalysisEvent) => {
      if (!recordObservedAnalysisStatus(event.snapshotId, event.status)) {
        return
      }

      if (event.status === 'started') {
        showToast(
          {
            id: `analysis:${event.snapshotId}:started`,
            kind: 'analyzing',
            snapshotId: event.snapshotId,
            snapshotDir: event.snapshotDir,
          },
          false,
        )
        return
      }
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
  }, [status?.enabled, showToast, clearToastTimer, recordObservedAnalysisStatus])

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
    if (!prompt || saving) return
    const captureId = prompt.captureId
    activeCaptureIdRef.current = null
    setPrompt(null)
    setErrorCode(null)
    void window.pact?.localTelemetry?.cancelCapture({ captureId }).catch(() => undefined)
  }, [prompt, saving])

  const submit = useCallback(
    async (runAnalysis: boolean) => {
      if (!prompt || saving) return
      const api = window.pact?.localTelemetry
      if (!api) return
      const targetCaptureId = prompt.captureId
      setSaving(true)
      setErrorCode(null)

      try {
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
        })

        // Guard against a newer capture prompt arriving while this save request was in flight.
        if (activeCaptureIdRef.current !== targetCaptureId) {
          return
        }

        if (!result.ok) {
          setSaving(false)
          if (result.error.code === 'CONFLICT') setErrorCode('expired')
          else if (result.error.code === 'CONTEXT_TOO_LARGE') setErrorCode('quota_exceeded')
          else if (result.error.code === 'VALIDATION') setErrorCode('invalid_image')
          else setErrorCode('save_failed')
          return
        }

        const saved = result.value
        activeCaptureIdRef.current = null
        setPrompt(null)
        setSaving(false)

        if (runAnalysis && saved.analysisStarted) {
          // Monotonic guard: never overwrite an analysis event (e.g. fast failed/completed) that
          // already arrived for this snapshotId before saveSnapshot() resolved.
          if (recordObservedAnalysisStatus(saved.snapshotId, 'started')) {
            showToast(
              {
                id: `analysis:${saved.snapshotId}:started`,
                kind: 'analyzing',
                snapshotId: saved.snapshotId,
                snapshotDir: saved.snapshotDir,
                screenshotCount: saved.screenshotCount,
              },
              false,
            )
          }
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
          setSaving(false)
          setErrorCode('save_failed')
        }
      }
    },
    [
      prompt,
      saving,
      frozenSessionId,
      includeWindowScreenshot,
      category,
      note,
      extraImages,
      showToast,
      recordObservedAnalysisStatus,
    ],
  )

  const revealPath = useCallback((path: string, mode: 'folder' | 'file') => {
    void window.pact?.localTelemetry?.revealPath({ path, mode }).catch(() => undefined)
  }, [])

  return {
    enabled: Boolean(status?.enabled),
    prompt,
    includeWindowScreenshot,
    category,
    setCategory,
    note,
    setNote,
    extraImages,
    saving,
    errorCode,
    toast,
    addExtraFiles,
    removeWindowScreenshot,
    removeExtraImage,
    cancel,
    submit,
    dismissToast,
    revealPath,
  }
}
