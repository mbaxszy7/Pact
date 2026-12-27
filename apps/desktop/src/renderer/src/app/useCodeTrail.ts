import { useCallback, useEffect, useRef, useState } from 'react'

import type { CodeTrail, CodeTrailStep, CodeTrailThreadItem } from '@pact/contracts'

import type { OpenCodeTrailOptions } from '../components/code-review/CodeReviewEntryContext'

import { useI18n } from '../i18n/LocaleProvider'

const MAX_REMEMBERED_TRAILS = 32

export interface CodeTrailState {
  readonly activeTrail: CodeTrail | undefined
  readonly activeRunId: string | undefined
  readonly activeStepIndex: number
  readonly activeStep: CodeTrailStep | undefined
  readonly threads: readonly CodeTrailThreadItem[]
  readonly hasOlderThreads: boolean
  readonly loading: boolean
  readonly error: string | undefined
  readonly lastStepByTrailId: ReadonlyMap<string, number>
  readonly openTrail: (options: OpenCodeTrailOptions) => Promise<CodeTrail | undefined>
  readonly selectStep: (index: number) => CodeTrailStep | undefined
  readonly prevStep: () => CodeTrailStep | undefined
  readonly nextStep: () => CodeTrailStep | undefined
  readonly exitTrail: () => void
  readonly refreshThreads: () => Promise<void>
}

export interface UseCodeTrailOptions {
  readonly activeHostKey?: string | undefined
  readonly sessionId: string | undefined
  readonly enabled: boolean
  readonly refreshPaused?: boolean | undefined
  readonly refreshSignal?: string | undefined
  readonly onNotice: (message: string) => void
}

function rememberStep(
  current: ReadonlyMap<string, number>,
  trailId: string,
  stepIndex: number,
): Map<string, number> {
  const next = new Map(current)
  next.delete(trailId)
  next.set(trailId, stepIndex)
  while (next.size > MAX_REMEMBERED_TRAILS) {
    const oldest = next.keys().next().value
    if (oldest !== undefined) next.delete(oldest)
    else break
  }
  return next
}

export function useCodeTrail({
  activeHostKey,
  sessionId,
  enabled,
  refreshPaused = false,
  refreshSignal,
  onNotice,
}: UseCodeTrailOptions): CodeTrailState {
  const { t } = useI18n()
  const hostKey = activeHostKey ?? 'local'
  const currentOwnerKey = `${hostKey}:${sessionId ?? ''}`
  const [ownerKey, setOwnerKey] = useState<string>(`${activeHostKey ?? 'local'}:${sessionId ?? ''}`)
  const [activeTrail, setActiveTrail] = useState<CodeTrail | undefined>(undefined)
  const [activeRunId, setActiveRunId] = useState<string | undefined>(undefined)
  const [activeStepIndex, setActiveStepIndex] = useState(0)
  const [threads, setThreads] = useState<readonly CodeTrailThreadItem[]>([])
  const [hasOlderThreads, setHasOlderThreads] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [lastStepByTrailId, setLastStepByTrailId] = useState<Map<string, number>>(() => new Map())

  // Separate generations so background thread refresh never cancels foreground openTrail.
  const openSeqRef = useRef(0)
  const threadsSeqRef = useRef(0)
  const lastStepRef = useRef(lastStepByTrailId)
  const activeTrailRef = useRef(activeTrail)
  const activeRunIdRef = useRef(activeRunId)
  const activeStepIndexRef = useRef(activeStepIndex)
  const sessionIdRef = useRef(sessionId)
  const ownerKeyRef = useRef(currentOwnerKey)
  const enabledRef = useRef(enabled)

  // Reset single-active trail state immediately during render when host or session switches.
  if (ownerKey !== currentOwnerKey) {
    setOwnerKey(currentOwnerKey)
    setActiveTrail(undefined)
    setActiveRunId(undefined)
    setActiveStepIndex(0)
    setThreads([])
    setHasOlderThreads(false)
    setLoading(false)
    setError(undefined)
    setLastStepByTrailId(new Map())
  }

  useEffect(() => {
    lastStepRef.current = lastStepByTrailId
  }, [lastStepByTrailId])

  useEffect(() => {
    activeTrailRef.current = activeTrail
    activeRunIdRef.current = activeRunId
    activeStepIndexRef.current = activeStepIndex
    enabledRef.current = enabled
  }, [activeRunId, activeStepIndex, activeTrail, enabled])

  // Sync active host+session identity and invalidate all in-flight fetches on switch or unmount.
  useEffect(() => {
    sessionIdRef.current = sessionId
    ownerKeyRef.current = currentOwnerKey
    return () => {
      openSeqRef.current += 1
      threadsSeqRef.current += 1
    }
  }, [currentOwnerKey, sessionId])

  const exitTrail = useCallback((): void => {
    openSeqRef.current += 1
    threadsSeqRef.current += 1
    activeTrailRef.current = undefined
    activeRunIdRef.current = undefined
    activeStepIndexRef.current = 0
    setActiveTrail(undefined)
    setActiveRunId(undefined)
    setActiveStepIndex(0)
    setThreads([])
    setHasOlderThreads(false)
    setLoading(false)
    setError(undefined)
  }, [])

  const openTrail = useCallback(
    async (options: OpenCodeTrailOptions): Promise<CodeTrail | undefined> => {
      const targetSessionId = sessionIdRef.current
      const targetOwnerKey = ownerKeyRef.current
      if (!enabledRef.current || !targetSessionId || !window.pact?.readCodeTrail) return undefined
      const seq = ++openSeqRef.current
      threadsSeqRef.current += 1
      setLoading(true)
      setError(undefined)
      // Single-active mutex: opening a different trail immediately clears the prior active trail.
      if (activeTrailRef.current && activeTrailRef.current.trailId !== options.trailId) {
        activeTrailRef.current = undefined
        setActiveTrail(undefined)
        setThreads([])
        setHasOlderThreads(false)
      }
      const isCurrent = () =>
        seq === openSeqRef.current && ownerKeyRef.current === targetOwnerKey && enabledRef.current
      try {
        const res = await window.pact.readCodeTrail({
          sessionId: targetSessionId,
          ...(options.runId ? { runId: options.runId } : {}),
          trailId: options.trailId,
        })
        if (!isCurrent()) return undefined
        if (!res.ok) {
          const message = t('code_trail.load_failed')
          setError(message)
          setLoading(false)
          onNotice(message)
          return undefined
        }
        const { trail, threads: loadedThreads, hasOlder } = res.value
        let resolvedIndex = 0
        if (options.stepId) {
          const foundIdx = trail.steps.findIndex((step) => step.stepId === options.stepId)
          if (foundIdx >= 0) resolvedIndex = foundIdx
        } else if (options.stepIndex !== undefined) {
          resolvedIndex = Math.max(0, Math.min(trail.steps.length - 1, options.stepIndex))
        } else {
          const remembered = lastStepRef.current.get(trail.trailId)
          if (remembered !== undefined) {
            resolvedIndex = Math.max(0, Math.min(trail.steps.length - 1, remembered))
          }
        }
        activeTrailRef.current = trail
        activeRunIdRef.current = options.runId
        activeStepIndexRef.current = resolvedIndex
        setActiveTrail(trail)
        setActiveRunId(options.runId)
        setActiveStepIndex(resolvedIndex)
        setThreads(loadedThreads)
        setHasOlderThreads(hasOlder)
        setLastStepByTrailId((prev) => rememberStep(prev, trail.trailId, resolvedIndex))
        setLoading(false)
        return trail
      } catch {
        if (!isCurrent()) return undefined
        const message = t('code_trail.load_failed')
        setError(message)
        setLoading(false)
        onNotice(message)
        return undefined
      }
    },
    [onNotice, t],
  )

  const selectStep = useCallback((index: number): CodeTrailStep | undefined => {
    const trail = activeTrailRef.current
    if (!trail || trail.steps.length === 0) return undefined
    const clamped = Math.max(0, Math.min(trail.steps.length - 1, index))
    activeStepIndexRef.current = clamped
    setActiveStepIndex(clamped)
    setLastStepByTrailId((prev) => rememberStep(prev, trail.trailId, clamped))
    return trail.steps[clamped]
  }, [])

  const prevStep = useCallback((): CodeTrailStep | undefined => {
    const trail = activeTrailRef.current
    if (!trail) return undefined
    return selectStep(activeStepIndexRef.current - 1)
  }, [selectStep])

  const nextStep = useCallback((): CodeTrailStep | undefined => {
    const trail = activeTrailRef.current
    if (!trail) return undefined
    return selectStep(activeStepIndexRef.current + 1)
  }, [selectStep])

  const refreshThreads = useCallback(async (): Promise<void> => {
    const targetSessionId = sessionIdRef.current
    const targetOwnerKey = ownerKeyRef.current
    const trail = activeTrailRef.current
    if (!enabledRef.current || !targetSessionId || !trail || !window.pact?.readCodeTrail) return
    const expectedOpenSeq = openSeqRef.current
    const myThreadsSeq = ++threadsSeqRef.current
    try {
      const res = await window.pact.readCodeTrail({
        sessionId: targetSessionId,
        ...(activeRunIdRef.current ? { runId: activeRunIdRef.current } : {}),
        trailId: trail.trailId,
      })
      if (
        expectedOpenSeq !== openSeqRef.current ||
        myThreadsSeq !== threadsSeqRef.current ||
        ownerKeyRef.current !== targetOwnerKey ||
        activeTrailRef.current?.trailId !== trail.trailId ||
        !res.ok
      ) {
        return
      }
      setThreads(res.value.threads)
      setHasOlderThreads(res.value.hasOlder)
    } catch {
      // Keep last known threads if background refresh fails transiently.
    }
  }, [])

  // Refresh historical Q&A threads cleanly when commentsRevision or session runs update while a trail is open.
  const prevSignalRef = useRef(refreshSignal)
  useEffect(() => {
    if (refreshPaused) return
    if (prevSignalRef.current === refreshSignal) return
    prevSignalRef.current = refreshSignal
    if (!activeTrail || !refreshSignal) return
    void refreshThreads()
  }, [activeTrail, refreshPaused, refreshSignal, refreshThreads])

  return {
    activeTrail,
    activeRunId,
    activeStepIndex,
    activeStep: activeTrail?.steps[activeStepIndex],
    threads,
    hasOlderThreads,
    loading,
    error,
    lastStepByTrailId,
    openTrail,
    selectStep,
    prevStep,
    nextStep,
    exitTrail,
    refreshThreads,
  }
}
