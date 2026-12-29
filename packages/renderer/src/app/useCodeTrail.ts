import { useCallback, useEffect, useRef, useState } from 'react'

import type { CodeTrail, CodeTrailStep, CodeTrailThreadItem } from '@pact/contracts'

import type { OpenCodeTrailOptions } from '../components/code-review/CodeReviewEntryContext'

import { useI18n } from '../i18n/LocaleProvider'

const MAX_REMEMBERED_TRAILS = 32

export type CodeTrailReplyLiveStatus =
  | 'thinking'
  | 'streaming'
  | 'complete'
  | 'stopped'
  | 'incomplete'
  | 'empty'

export interface CodeTrailDisplayThread extends CodeTrailThreadItem {
  readonly replyStatus?: CodeTrailReplyLiveStatus | undefined
  readonly replyContent?: string | undefined
}

export interface CodeTrailLiveMessageLike {
  readonly id: string
  readonly runId?: string | undefined
  readonly replyToMessageId?: string | undefined
  readonly pendingAgentId?: string | undefined
  readonly delegationId?: string | undefined
  readonly historicalBackgroundReport?: true | undefined
  readonly sequence?: number | undefined
  readonly role: 'user' | 'assistant' | 'system'
  readonly content: string
  readonly state: 'complete' | 'streaming' | 'incomplete'
}

export interface CodeTrailLiveRunLike {
  readonly id?: string | undefined
  readonly userMessageId?: string | undefined
  readonly status?: string | undefined
  readonly responseMessageId?: string | null | undefined
  readonly failureKind?: string | undefined
  readonly controlDisposition?: 'retained' | 'abandoned' | undefined
  readonly delegationId?: string | undefined
  readonly createdAt?: string | undefined
  readonly steerSummary?:
    | {
        readonly lastInputMessageId: string
      }
    | undefined
}

function isPreferredLiveRun(
  candidate: CodeTrailLiveRunLike,
  existing: CodeTrailLiveRunLike | undefined,
): boolean {
  if (!existing) return true
  const candidateDelegated = Boolean(candidate.delegationId)
  const existingDelegated = Boolean(existing.delegationId)
  if (candidateDelegated !== existingDelegated) return !candidateDelegated
  if (candidate.createdAt && existing.createdAt && candidate.createdAt !== existing.createdAt) {
    return candidate.createdAt > existing.createdAt
  }
  return true
}

function isPreferredAssistantMessage(
  candidate: CodeTrailLiveMessageLike,
  existing: CodeTrailLiveMessageLike | undefined,
): boolean {
  if (!existing) return true
  const candidateDelegated = Boolean(candidate.delegationId)
  const existingDelegated = Boolean(existing.delegationId)
  if (candidateDelegated !== existingDelegated) return !candidateDelegated
  if (
    candidate.sequence !== undefined &&
    existing.sequence !== undefined &&
    candidate.sequence !== existing.sequence
  ) {
    return candidate.sequence > existing.sequence
  }
  return true
}

export function resolveCodeTrailDisplayThreads(
  threads: readonly CodeTrailThreadItem[],
  live: {
    readonly messages?: readonly CodeTrailLiveMessageLike[] | undefined
    readonly runs?: readonly CodeTrailLiveRunLike[] | undefined
  },
): readonly CodeTrailDisplayThread[] {
  if (threads.length === 0) return threads
  const messages = live.messages ?? []
  const runs = live.runs ?? []
  if (messages.length === 0 && runs.length === 0) {
    return threads.map((item) => ({
      ...item,
      replyStatus: item.assistantReplyExcerpt?.trim() ? 'complete' : 'empty',
      replyContent: item.assistantReplyExcerpt,
    }))
  }

  const runsById = new Map<string, CodeTrailLiveRunLike>()
  const retainedRunsByUserMessageId = new Map<string, CodeTrailLiveRunLike>()
  for (const run of runs) {
    if (run.id) runsById.set(run.id, run)
    if (run.controlDisposition === 'abandoned') continue
    if (
      run.userMessageId &&
      isPreferredLiveRun(run, retainedRunsByUserMessageId.get(run.userMessageId))
    ) {
      retainedRunsByUserMessageId.set(run.userMessageId, run)
    }
  }

  const messagesById = new Map<string, CodeTrailLiveMessageLike>()
  const assistantByReplyTo = new Map<string, CodeTrailLiveMessageLike>()
  const latestUserSeqByRunId = new Map<string, { readonly id: string; readonly seq: number }>()
  messages.forEach((msg, index) => {
    messagesById.set(msg.id, msg)
    if (msg.role === 'user' && msg.runId) {
      const seq = msg.sequence ?? index
      const prev = latestUserSeqByRunId.get(msg.runId)
      if (!prev || seq >= prev.seq) latestUserSeqByRunId.set(msg.runId, { id: msg.id, seq })
    }
    if (msg.role === 'assistant' && msg.replyToMessageId && !msg.historicalBackgroundReport) {
      const msgRun = msg.runId ? runsById.get(msg.runId) : undefined
      if (msgRun?.controlDisposition === 'abandoned') return
      if (isPreferredAssistantMessage(msg, assistantByReplyTo.get(msg.replyToMessageId))) {
        assistantByReplyTo.set(msg.replyToMessageId, msg)
      }
    }
  })

  return threads.map((item) => {
    const userMsg = messagesById.get(item.sentWithMessageId)
    const retryRun = retainedRunsByUserMessageId.get(item.sentWithMessageId)

    let assistantMsg = assistantByReplyTo.get(item.sentWithMessageId)
    if (!assistantMsg && item.assistantMessageId) {
      const candidate = messagesById.get(item.assistantMessageId)
      const candRun = candidate?.runId ? runsById.get(candidate.runId) : undefined
      if (
        candidate?.role === 'assistant' &&
        !candidate.historicalBackgroundReport &&
        candRun?.controlDisposition !== 'abandoned'
      ) {
        assistantMsg = candidate
      }
    }

    const assistantRun = assistantMsg?.runId ? runsById.get(assistantMsg.runId) : undefined
    const userRun = userMsg?.runId ? runsById.get(userMsg.runId) : undefined
    const run =
      (retryRun && (!assistantRun || assistantRun.controlDisposition === 'abandoned')
        ? retryRun
        : undefined) ??
      (assistantRun && assistantRun.controlDisposition !== 'abandoned'
        ? assistantRun
        : undefined) ??
      (userRun && userRun.controlDisposition !== 'abandoned' ? userRun : undefined) ??
      retryRun

    // When a retained retry run superseded an older abandoned run, ignore stale incomplete output from the abandoned run.
    if (
      assistantMsg &&
      run?.id &&
      assistantMsg.runId &&
      assistantMsg.runId !== run.id &&
      runsById.get(assistantMsg.runId)?.controlDisposition === 'abandoned'
    ) {
      assistantMsg = undefined
    }

    const isFrozenEarlierSteerSegment = Boolean(
      run?.id &&
      ((run.steerSummary?.lastInputMessageId &&
        run.steerSummary.lastInputMessageId !== item.sentWithMessageId) ||
        (latestUserSeqByRunId.get(run.id) &&
          latestUserSeqByRunId.get(run.id)!.id !== item.sentWithMessageId)),
    )

    if (!assistantMsg && !isFrozenEarlierSteerSegment && run?.responseMessageId) {
      const candidate = messagesById.get(run.responseMessageId)
      if (
        candidate?.role === 'assistant' &&
        !candidate.delegationId &&
        !candidate.historicalBackgroundReport &&
        (!candidate.replyToMessageId || candidate.replyToMessageId === item.sentWithMessageId)
      ) {
        assistantMsg = candidate
      }
    }

    const isRunActive =
      !isFrozenEarlierSteerSegment &&
      (run?.status === 'starting' || run?.status === 'running' || run?.status === 'recovering')
    const isQueuedPending = Boolean(userMsg?.pendingAgentId) && !assistantMsg && !run
    const isRunFailedOrInterrupted =
      !isFrozenEarlierSteerSegment && (run?.status === 'failed' || run?.status === 'interrupted')
    const isUserStopped = run?.failureKind === 'user_stopped'

    // If a live retry run is actively running with no new reply yet, do not show a stale excerpt from an abandoned run.
    const fallbackExcerpt = isRunActive && !assistantMsg ? undefined : item.assistantReplyExcerpt
    const liveText = assistantMsg?.content.trim()
      ? assistantMsg.content
      : fallbackExcerpt?.trim()
        ? fallbackExcerpt
        : undefined
    const resolvedAssistantId =
      assistantMsg?.id ?? (isRunActive ? undefined : item.assistantMessageId)

    let replyStatus: CodeTrailReplyLiveStatus
    if (assistantMsg?.state === 'streaming') {
      replyStatus = liveText ? 'streaming' : 'thinking'
    } else if (assistantMsg?.state === 'complete' && liveText) {
      replyStatus = 'complete'
    } else if (assistantMsg?.state === 'incomplete') {
      replyStatus = isUserStopped ? 'stopped' : 'incomplete'
    } else if (isRunActive || isQueuedPending) {
      replyStatus = liveText ? 'streaming' : 'thinking'
    } else if (liveText) {
      replyStatus = isRunFailedOrInterrupted
        ? isUserStopped
          ? 'stopped'
          : 'incomplete'
        : 'complete'
    } else if (isRunFailedOrInterrupted) {
      replyStatus = isUserStopped ? 'stopped' : 'incomplete'
    } else {
      replyStatus = 'empty'
    }

    return {
      ...item,
      ...(resolvedAssistantId ? { assistantMessageId: resolvedAssistantId } : {}),
      replyStatus,
      ...(liveText !== undefined ? { replyContent: liveText } : {}),
    }
  })
}

export interface CodeTrailState {
  readonly activeTrail: CodeTrail | undefined
  readonly activeRunId: string | undefined
  readonly activeStepIndex: number
  readonly activeStep: CodeTrailStep | undefined
  readonly threads: readonly CodeTrailDisplayThread[]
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
