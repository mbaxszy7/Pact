import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import type { AgentRun, WorkspaceChangeSet } from '@pact/contracts'

import { WORKSPACE_CHANGE_FILES, WORKSPACE_OPERATION_TIMEOUT_MS } from '@pact/contracts'

import type { ConversationViewProjection } from './conversation-window'

import { useI18n } from '../../i18n/LocaleProvider'
import {
  cancelWorkspaceFileLoadWaiters,
  coalesceWorkspaceLoadIntent,
  enqueueWorkspaceFileLoadWaiter,
  hasVisibleChanges,
  promoteWorkspaceFileLoadWaiter,
  tryAcquireWorkspaceFileLoadSlot,
  upsertWorkspaceFilesLru,
  type WorkspaceFileLoadIntent,
} from './conversation-view-helpers'
import { WorkspaceChangesCard, type WorkspaceChangesList } from './WorkspaceChangesCard'

type OpenWorkspaceChangesHandler = (
  changeSetId: string,
  path: string,
  expectedGeneration?: number,
  revision?: number,
) => void

export interface RenderWorkspaceChangesOverrides {
  readonly allowRestore?: boolean | undefined
  readonly onPrepareChanges?: (() => number) | undefined
  readonly onOpenChanges?: OpenWorkspaceChangesHandler | undefined
}

export type RenderWorkspaceChangesFn = (
  changeSet: WorkspaceChangeSet,
  overrides?: RenderWorkspaceChangesOverrides,
) => React.JSX.Element

interface WorkspaceFileLoadSlot {
  changeSetId: string
  generation: number
  inFlight: boolean
  inFlightRevision: number
  inFlightExpand: boolean
  inFlightOpen: boolean
  inFlightContextGeneration?: number | undefined
  inFlightOpenHandler?: OpenWorkspaceChangesHandler | undefined
  timedOut: boolean
  timeout?: number | undefined
  waitingForConcurrency: boolean
  queued?: WorkspaceFileLoadIntent | undefined
  queuedOpenHandler?: OpenWorkspaceChangesHandler | undefined
}

export interface UseConversationWorkspaceChangesOptions {
  readonly enabled?: boolean | undefined
  readonly sessionId: string
  readonly isSideChat?: boolean | undefined
  readonly visible: boolean
  readonly snapshot: ConversationViewProjection | undefined
  readonly latestChangesRun: AgentRun | undefined
  readonly hasNewerHistory?: boolean | undefined
  readonly activeRun: AgentRun | undefined
  readonly activeWorkspaceDiff: { sessionId: string; changeSetId: string; path: string } | undefined
  readonly activeWorkspaceFilePath: string | undefined
  readonly onUndoWorkspaceChanges: (changeSetId: string) => Promise<boolean>
  readonly onUndoWorkspaceFile:
    | ((changeSetId: string, path: string) => Promise<boolean>)
    | undefined
  readonly onRequestRestoreCheckpoint?:
    | ((checkpointId: string, options?: { fromForkedDivider?: boolean }) => void)
    | undefined
  readonly onPrepareWorkspaceChanges: () => number
  readonly onOpenWorkspaceChanges: (
    changeSetId: string,
    path: string,
    expectedGeneration?: number,
    revision?: number,
  ) => void
  readonly onNotice: (message: string) => void
}

/**
 * Cohesive hook owning bounded LRU workspace-file listings, physical concurrency slots,
 * revision-driven auto-refresh, and single-flight undo actions for WorkspaceChangesCard rows.
 */
export function useConversationWorkspaceChanges(options: UseConversationWorkspaceChangesOptions): {
  renderWorkspaceChanges: RenderWorkspaceChangesFn
} {
  const {
    enabled = true,
    sessionId,
    isSideChat = false,
    visible,
    snapshot,
    latestChangesRun,
    hasNewerHistory = false,
    activeRun,
    activeWorkspaceDiff,
    activeWorkspaceFilePath,
    onUndoWorkspaceChanges,
    onUndoWorkspaceFile,
    onRequestRestoreCheckpoint,
    onPrepareWorkspaceChanges,
    onOpenWorkspaceChanges,
    onNotice,
  } = options
  const { t } = useI18n()

  const snapshotRef = useRef(snapshot)
  useLayoutEffect(() => {
    snapshotRef.current = snapshot
  }, [snapshot])

  // Bounded LRU map (max 8 entries) keyed by changeSetId prevents expanding Card B from wiping Card A.
  const [workspaceFilesState, setWorkspaceFilesState] = useState<{
    sessionId: string
    files: Map<string, WorkspaceChangesList>
  }>(() => ({ sessionId, files: new Map() }))
  const workspaceFilesById = useMemo(
    () =>
      workspaceFilesState.sessionId === sessionId
        ? workspaceFilesState.files
        : new Map<string, WorkspaceChangesList>(),
    [workspaceFilesState, sessionId],
  )
  const workspaceFilesMapRef = useRef<Map<string, WorkspaceChangesList>>(new Map())
  const lastSessionIdRef = useRef(sessionId)
  const workspaceFileLoadsRef = useRef<Map<string, WorkspaceFileLoadSlot>>(new Map())
  const workspaceLoadOwnerIdRef = useRef<symbol>(Symbol('workspace-file-loads'))
  const loadWorkspaceFilesRef = useRef<
    | ((
        changeSetId: string,
        expand?: boolean,
        open?: boolean,
        contextGeneration?: number,
        targetRevision?: number,
        openHandler?: OpenWorkspaceChangesHandler,
      ) => Promise<void>)
    | undefined
  >(undefined)
  const [undoingChangeSetId, setUndoingChangeSetId] = useState<string>()
  const undoingChangeSetRef = useRef<string | undefined>(undefined)
  const [undoingFile, setUndoingFile] = useState<{ changeSetId: string; path: string }>()
  const undoingFileRef = useRef<{ changeSetId: string; path: string } | undefined>(undefined)
  const workspaceOwnerActiveRef = useRef(true)
  const defaultWorkspaceChangesIdRef = useRef<string | undefined>(undefined)

  const upsertWorkspaceFiles = useCallback(
    (changeSetId: string, entry: WorkspaceChangesList): void => {
      const next = upsertWorkspaceFilesLru(workspaceFilesMapRef.current, changeSetId, entry)
      workspaceFilesMapRef.current = next
      setWorkspaceFilesState({ sessionId, files: next })
    },
    [sessionId],
  )

  const currentWorkspaceChangeSetRevision = useCallback(
    (changeSetId: string): number | undefined => {
      const summary = snapshotRef.current?.runs.find(
        (run) => run.workspaceChanges?.id === changeSetId,
      )?.workspaceChanges
      return summary ? (summary.revision ?? 0) : undefined
    },
    [],
  )

  const clearAllWorkspaceLoads = useCallback((): void => {
    cancelWorkspaceFileLoadWaiters(workspaceLoadOwnerIdRef.current)
    workspaceLoadOwnerIdRef.current = Symbol('workspace-file-loads')
    for (const slot of workspaceFileLoadsRef.current.values()) {
      slot.generation += 1
      slot.queued = undefined
      slot.waitingForConcurrency = false
      if (slot.timeout !== undefined) {
        window.clearTimeout(slot.timeout)
        slot.timeout = undefined
      }
    }
    workspaceFileLoadsRef.current.clear()
  }, [])

  useEffect(() => {
    workspaceOwnerActiveRef.current = true
    return () => {
      workspaceOwnerActiveRef.current = false
      clearAllWorkspaceLoads()
    }
  }, [clearAllWorkspaceLoads])

  useEffect(() => {
    if (lastSessionIdRef.current === sessionId) return
    lastSessionIdRef.current = sessionId
    clearAllWorkspaceLoads()
    workspaceFilesMapRef.current = new Map()
    defaultWorkspaceChangesIdRef.current = undefined
  }, [sessionId, clearAllWorkspaceLoads])

  const loadWorkspaceFiles = useCallback(
    async (
      changeSetId: string,
      expand = false,
      open = false,
      contextGeneration?: number,
      targetRevision?: number,
      openHandler?: OpenWorkspaceChangesHandler,
    ): Promise<void> => {
      const resolveOpenHandler = openHandler ?? onOpenWorkspaceChanges
      const existing = workspaceFilesMapRef.current.get(changeSetId)
      const revision = currentWorkspaceChangeSetRevision(changeSetId) ?? targetRevision ?? 0
      const current = (existing?.revision ?? 0) === revision ? existing : undefined
      let slot = workspaceFileLoadsRef.current.get(changeSetId)

      // Cache hits never allocate a tracking slot.
      if (!slot) {
        if (
          current &&
          !current.loading &&
          !current.error &&
          ((!expand && current.files.length) || (expand && !current.expanded))
        ) {
          upsertWorkspaceFiles(changeSetId, { ...current, expanded: expand || current.expanded })
          if (open && current.files[0])
            resolveOpenHandler(
              changeSetId,
              current.files[0].path,
              contextGeneration,
              current.revision,
            )
          return
        }
        if (current && !current.loading && expand && !current.nextPath && !current.error) return
      }

      if (slot && (slot.inFlight || slot.waitingForConcurrency)) {
        slot.queued = coalesceWorkspaceLoadIntent(slot.queued, {
          expand,
          open,
          contextGeneration,
          targetRevision: revision,
        })
        if (open) slot.queuedOpenHandler = openHandler
        if (slot.waitingForConcurrency && slot.queued.open) {
          promoteWorkspaceFileLoadWaiter(workspaceLoadOwnerIdRef.current, changeSetId)
        }
        return
      }

      if (!slot) {
        slot = {
          changeSetId,
          generation: 0,
          inFlight: false,
          inFlightRevision: revision,
          inFlightExpand: expand,
          inFlightOpen: open,
          inFlightContextGeneration: contextGeneration,
          inFlightOpenHandler: openHandler,
          timedOut: false,
          waitingForConcurrency: false,
        }
        workspaceFileLoadsRef.current.set(changeSetId, slot)
      }

      const releasePhysicalSlot = tryAcquireWorkspaceFileLoadSlot()
      if (!releasePhysicalSlot) {
        const waitingSlot = slot
        waitingSlot.waitingForConcurrency = true
        waitingSlot.queued = coalesceWorkspaceLoadIntent(waitingSlot.queued, {
          expand,
          open,
          contextGeneration,
          targetRevision: revision,
        })
        if (open) waitingSlot.queuedOpenHandler = openHandler
        enqueueWorkspaceFileLoadWaiter({
          ownerId: workspaceLoadOwnerIdRef.current,
          changeSetId,
          priority: waitingSlot.queued.open,
          timeoutMs: WORKSPACE_OPERATION_TIMEOUT_MS,
          shouldDispatch: () => {
            if (!workspaceOwnerActiveRef.current) return false
            const currentSlot = workspaceFileLoadsRef.current.get(changeSetId)
            if (
              currentSlot !== waitingSlot ||
              currentSlot.inFlight ||
              !currentSlot.waitingForConcurrency
            ) {
              return false
            }
            const intent = currentSlot.queued
            if (!intent) return false
            if (!intent.open && currentWorkspaceChangeSetRevision(changeSetId) === undefined) {
              currentSlot.waitingForConcurrency = false
              currentSlot.queued = undefined
              workspaceFileLoadsRef.current.delete(changeSetId)
              return false
            }
            return true
          },
          onGrant: () => {
            const currentSlot = workspaceFileLoadsRef.current.get(changeSetId)
            if (
              currentSlot !== waitingSlot ||
              currentSlot.inFlight ||
              !currentSlot.waitingForConcurrency
            ) {
              return
            }
            const intent = currentSlot.queued
            const nextOpenHandler = currentSlot.queuedOpenHandler
            currentSlot.waitingForConcurrency = false
            currentSlot.queued = undefined
            currentSlot.queuedOpenHandler = undefined
            workspaceFileLoadsRef.current.delete(changeSetId)
            if (intent) {
              void loadWorkspaceFilesRef.current?.(
                changeSetId,
                intent.expand,
                intent.open,
                intent.contextGeneration,
                intent.targetRevision,
                nextOpenHandler,
              )
            }
          },
          onReject: (reason) => {
            const currentSlot = workspaceFileLoadsRef.current.get(changeSetId)
            if (
              currentSlot !== waitingSlot ||
              currentSlot.inFlight ||
              !currentSlot.waitingForConcurrency
            ) {
              return
            }
            const intent = currentSlot.queued
            currentSlot.waitingForConcurrency = false
            currentSlot.queued = undefined
            workspaceFileLoadsRef.current.delete(changeSetId)
            if (!workspaceOwnerActiveRef.current || !intent) return
            const message =
              reason === 'queue_full'
                ? t('conversation.changes_card.load_queue_full')
                : t('conversation.changes_card.load_timeout')
            const existingEntry = workspaceFilesMapRef.current.get(changeSetId)
            const latestRev =
              currentWorkspaceChangeSetRevision(changeSetId) ?? intent.targetRevision
            const currentEntry =
              (existingEntry?.revision ?? 0) === latestRev ? existingEntry : undefined
            upsertWorkspaceFiles(changeSetId, {
              changeSetId,
              revision: latestRev,
              files: currentEntry?.files ?? [],
              nextPath: currentEntry?.nextPath ?? null,
              loading: false,
              expanded: intent.expand || existingEntry?.expanded || false,
              error: message,
            })
            if (intent.open) onNotice(message)
          },
        })
        return
      }

      const activeSlot = slot
      const generation = ++activeSlot.generation
      activeSlot.waitingForConcurrency = false
      activeSlot.inFlight = true
      activeSlot.inFlightRevision = revision
      activeSlot.inFlightExpand = expand || existing?.expanded || false
      activeSlot.inFlightOpen = open
      activeSlot.inFlightContextGeneration = contextGeneration
      activeSlot.timedOut = false
      if (activeSlot.timeout !== undefined) window.clearTimeout(activeSlot.timeout)
      const initial: WorkspaceChangesList = {
        changeSetId,
        revision,
        files: current?.files ?? [],
        nextPath: current?.nextPath ?? null,
        loading: true,
        expanded: expand || existing?.expanded || false,
      }
      upsertWorkspaceFiles(changeSetId, initial)
      const localTimeout = window.setTimeout(() => {
        if (
          !workspaceOwnerActiveRef.current ||
          workspaceFileLoadsRef.current.get(changeSetId) !== activeSlot ||
          generation !== activeSlot.generation
        )
          return
        activeSlot.generation += 1
        activeSlot.timedOut = true
        activeSlot.timeout = undefined
        upsertWorkspaceFiles(changeSetId, {
          ...initial,
          loading: false,
          error: t('conversation.changes_card.load_timeout'),
        })
        if (open) onNotice(t('conversation.changes_card.load_timeout'))
      }, WORKSPACE_OPERATION_TIMEOUT_MS)
      activeSlot.timeout = localTimeout
      try {
        const result = await window.pact.readWorkspaceChanges({
          changeSetId,
          ...(current?.nextPath ? { afterPath: current.nextPath } : {}),
        })
        if (
          !workspaceOwnerActiveRef.current ||
          workspaceFileLoadsRef.current.get(changeSetId) !== activeSlot ||
          generation !== activeSlot.generation ||
          activeSlot.timedOut
        )
          return
        const latestRevision = currentWorkspaceChangeSetRevision(changeSetId)
        if (latestRevision !== undefined && latestRevision !== revision) {
          activeSlot.queued = coalesceWorkspaceLoadIntent(
            activeSlot.queued,
            {
              expand: initial.expanded,
              open,
              contextGeneration,
              targetRevision: latestRevision,
            },
            { autoRefresh: true },
          )
          return
        }
        if (!result.ok) {
          upsertWorkspaceFiles(changeSetId, {
            ...initial,
            loading: false,
            error: result.error.message,
          })
          return
        }
        if (
          result.value.changeSet.id !== changeSetId ||
          result.value.changeSet.sessionId !== sessionId
        )
          throw new Error(t('conversation.changes_card.load_wrong_session'))
        if ((result.value.changeSet.revision ?? 0) !== revision)
          throw new Error(t('conversation.changes_card.load_stale'))
        const files = [...initial.files, ...result.value.files]
        if (files.length > WORKSPACE_CHANGE_FILES)
          throw new Error(t('conversation.changes_card.load_too_many'))
        if (new Set(files.map((file) => file.path)).size !== files.length)
          throw new Error(t('conversation.changes_card.load_duplicates'))
        if (!result.value.nextPath && files.length !== result.value.changeSet.fileCount)
          throw new Error(t('conversation.changes_card.load_incomplete'))
        if (result.value.nextPath && result.value.nextPath === current?.nextPath)
          throw new Error(t('conversation.changes_card.load_next_failed'))
        upsertWorkspaceFiles(changeSetId, {
          ...initial,
          revision: result.value.changeSet.revision ?? 0,
          files,
          nextPath: result.value.nextPath,
          loading: false,
        })
        if (open) {
          const first = files[0]
          if (first)
            resolveOpenHandler(
              changeSetId,
              first.path,
              contextGeneration,
              result.value.changeSet.revision,
            )
          else onNotice(t('conversation.changes_card.load_empty'))
        }
      } catch (failure) {
        if (
          !workspaceOwnerActiveRef.current ||
          workspaceFileLoadsRef.current.get(changeSetId) !== activeSlot ||
          generation !== activeSlot.generation ||
          activeSlot.timedOut
        )
          return
        const latestRevision = currentWorkspaceChangeSetRevision(changeSetId)
        if (latestRevision !== undefined && latestRevision !== revision) {
          activeSlot.queued = coalesceWorkspaceLoadIntent(
            activeSlot.queued,
            {
              expand: initial.expanded,
              open,
              contextGeneration,
              targetRevision: latestRevision,
            },
            { autoRefresh: true },
          )
          return
        }
        const message =
          failure instanceof Error ? failure.message : t('conversation.changes_card.load_failed')
        upsertWorkspaceFiles(changeSetId, { ...initial, loading: false, error: message })
        if (open) onNotice(message)
      } finally {
        window.clearTimeout(localTimeout)
        let replayIntent: WorkspaceFileLoadIntent | undefined
        let replayOpenHandler: OpenWorkspaceChangesHandler | undefined
        if (workspaceFileLoadsRef.current.get(changeSetId) === activeSlot) {
          if (activeSlot.timeout === localTimeout) activeSlot.timeout = undefined
          activeSlot.inFlight = false
          activeSlot.timedOut = false
          replayIntent = activeSlot.queued
          replayOpenHandler = activeSlot.queuedOpenHandler ?? activeSlot.inFlightOpenHandler
          activeSlot.queued = undefined
          activeSlot.queuedOpenHandler = undefined
          if (!activeSlot.waitingForConcurrency) {
            workspaceFileLoadsRef.current.delete(changeSetId)
          }
        }
        releasePhysicalSlot()
        if (workspaceOwnerActiveRef.current && replayIntent) {
          void loadWorkspaceFilesRef.current?.(
            changeSetId,
            replayIntent.expand,
            replayIntent.open,
            replayIntent.contextGeneration,
            replayIntent.targetRevision,
            replayIntent.open ? replayOpenHandler : undefined,
          )
        }
      }
    },
    [
      currentWorkspaceChangeSetRevision,
      onNotice,
      onOpenWorkspaceChanges,
      sessionId,
      t,
      upsertWorkspaceFiles,
    ],
  )

  useLayoutEffect(() => {
    loadWorkspaceFilesRef.current = loadWorkspaceFiles
  }, [loadWorkspaceFiles])

  const newestChangesId = hasVisibleChanges(latestChangesRun)
    ? latestChangesRun?.workspaceChanges?.id
    : undefined
  useEffect(() => {
    if (
      enabled &&
      visible &&
      newestChangesId &&
      defaultWorkspaceChangesIdRef.current !== newestChangesId
    ) {
      defaultWorkspaceChangesIdRef.current = newestChangesId
      void loadWorkspaceFiles(newestChangesId)
    }
  }, [enabled, visible, newestChangesId, loadWorkspaceFiles])

  // Refresh any cached workspace file lists whose changeSet revision advanced (e.g. recording -> settled).
  const workspaceChangesRevisionKey = useMemo(
    () =>
      (snapshot?.runs ?? [])
        .filter((run) => Boolean(run.workspaceChanges))
        .map((run) => `${run.workspaceChanges!.id}:${run.workspaceChanges!.revision ?? 0}`)
        .join('|'),
    [snapshot?.runs],
  )
  useEffect(() => {
    if (!enabled) return
    const runs = snapshotRef.current?.runs
    if (!workspaceChangesRevisionKey || !runs?.length) return
    const trackedIds = new Set<string>([
      ...workspaceFilesMapRef.current.keys(),
      ...workspaceFileLoadsRef.current.keys(),
    ])
    for (const changeSetId of trackedIds) {
      const summary = runs.find((run) => run.workspaceChanges?.id === changeSetId)?.workspaceChanges
      if (!summary) continue
      const nextRevision = summary.revision ?? 0
      const list = workspaceFilesMapRef.current.get(changeSetId)
      const slot = workspaceFileLoadsRef.current.get(changeSetId)
      if (slot?.inFlight) {
        if (slot.inFlightRevision === nextRevision) continue
        slot.generation += 1
        if (slot.timeout !== undefined) {
          window.clearTimeout(slot.timeout)
          slot.timeout = undefined
        }
        slot.queued = coalesceWorkspaceLoadIntent(
          slot.queued,
          {
            expand: slot.inFlightExpand || list?.expanded || false,
            open: slot.inFlightOpen,
            contextGeneration: slot.inFlightContextGeneration,
            targetRevision: nextRevision,
          },
          { autoRefresh: true },
        )
        continue
      }
      if (slot?.waitingForConcurrency && slot.queued) {
        if (slot.queued.targetRevision !== nextRevision) {
          slot.queued = { ...slot.queued, targetRevision: nextRevision }
        }
        continue
      }
      if (list && (list.revision ?? 0) !== nextRevision) {
        void loadWorkspaceFiles(changeSetId, list.expanded)
      }
    }
  }, [enabled, workspaceChangesRevisionKey, loadWorkspaceFiles])

  const undoWorkspaceChanges = useCallback(
    (changeSetId: string): void => {
      if (undoingChangeSetRef.current || undoingFileRef.current) return
      undoingChangeSetRef.current = changeSetId
      setUndoingChangeSetId(changeSetId)
      void onUndoWorkspaceChanges(changeSetId).finally(() => {
        undoingChangeSetRef.current = undefined
        if (workspaceOwnerActiveRef.current) setUndoingChangeSetId(undefined)
      })
    },
    [onUndoWorkspaceChanges],
  )

  const handleUndoWorkspaceFile = useCallback(
    async (changeSetId: string, path: string): Promise<boolean> => {
      if (!onUndoWorkspaceFile || undoingChangeSetRef.current || undoingFileRef.current) {
        return false
      }
      const target = { changeSetId, path }
      undoingFileRef.current = target
      setUndoingFile(target)
      try {
        return await onUndoWorkspaceFile(changeSetId, path)
      } finally {
        undoingFileRef.current = undefined
        if (workspaceOwnerActiveRef.current) setUndoingFile(undefined)
      }
    },
    [onUndoWorkspaceFile],
  )

  const windowLatestChangeSetId = useMemo(() => {
    const messageSequenceById = new Map<string, number>()
    const messageSequenceByRunId = new Map<string, number>()
    for (const message of snapshot?.messages ?? []) {
      messageSequenceById.set(message.id, message.sequence)
      if (message.runId) {
        const previous = messageSequenceByRunId.get(message.runId)
        if (previous === undefined || message.sequence > previous) {
          messageSequenceByRunId.set(message.runId, message.sequence)
        }
      }
    }

    const candidates: AgentRun[] = [...(snapshot?.runs ?? [])]
    if (latestChangesRun && !candidates.some((run) => run.id === latestChangesRun.id)) {
      candidates.push(latestChangesRun)
    }

    let newest: AgentRun | undefined
    let newestOrder = -1
    let newestTime = -1
    for (const candidate of candidates) {
      if (!hasVisibleChanges(candidate) || !candidate.workspaceChanges) continue
      const order =
        messageSequenceByRunId.get(candidate.id) ??
        messageSequenceById.get(candidate.userMessageId) ??
        -1
      const timestamp = Date.parse(candidate.workspaceChanges.finalizedAt ?? candidate.createdAt)
      const safeTime = Number.isNaN(timestamp) ? 0 : timestamp
      if (
        !newest ||
        (order >= 0 && newestOrder >= 0
          ? order > newestOrder || (order === newestOrder && safeTime >= newestTime)
          : safeTime >= newestTime)
      ) {
        newest = candidate
        newestOrder = order
        newestTime = safeTime
      }
    }
    return newest?.workspaceChanges?.id
  }, [snapshot?.messages, snapshot?.runs, latestChangesRun])

  // Cache the last confirmed tail changeSetId whenever viewing the newest page (`!hasNewerHistory`),
  // so scrolling upward into older history pages never misclassifies an old card as the session tail.
  const [confirmedTailState, setConfirmedTailState] = useState<{
    sessionId: string
    changeSetId: string | undefined
  }>(() => ({ sessionId, changeSetId: hasNewerHistory ? undefined : windowLatestChangeSetId }))
  if (
    !hasNewerHistory &&
    (confirmedTailState.sessionId !== sessionId ||
      confirmedTailState.changeSetId !== windowLatestChangeSetId)
  ) {
    setConfirmedTailState({ sessionId, changeSetId: windowLatestChangeSetId })
  }
  const confirmedTailChangeSetId =
    confirmedTailState.sessionId === sessionId ? confirmedTailState.changeSetId : undefined

  // When viewing older paginated history (`hasNewerHistory`), query SQLite checkpoints (paginated ASC
  // up to a bounded cap) to identify the true session-wide latest `turn_settled` checkpoint.
  const [sessionLatestCheckpointState, setSessionLatestCheckpointState] = useState<{
    sessionId: string
    refreshKey: string
    checkpointId?: string | undefined
    runId?: string | undefined
  }>({ sessionId, refreshKey: '' })
  const latestRunRefreshKey = latestChangesRun?.id ?? ''
  useEffect(() => {
    if (
      !enabled ||
      !hasNewerHistory ||
      isSideChat ||
      !onRequestRestoreCheckpoint ||
      typeof window.pact?.listSessionCheckpoints !== 'function'
    ) {
      return undefined
    }
    let cancelled = false
    const requestedSessionId = sessionId
    const requestedRefreshKey = latestRunRefreshKey
    const loadLatestSettledCheckpoint = async (): Promise<void> => {
      try {
        const MAX_CHECKPOINT_PAGES = 32
        let afterSequence: number | undefined
        let latestSettled: { id: string; runId?: string | undefined; sequence: number } | undefined
        for (let pageIndex = 0; pageIndex < MAX_CHECKPOINT_PAGES; pageIndex += 1) {
          // oxlint-disable-next-line no-await-in-loop -- Cursor pagination follows ascending sequence pages to reach the newest checkpoint.
          const result = await window.pact.listSessionCheckpoints?.({
            sessionId: requestedSessionId,
            ...(afterSequence !== undefined ? { afterSequence } : {}),
          })
          if (cancelled || !result || !result.ok) return
          for (const item of result.value.checkpoints) {
            if (
              item.kind === 'turn_settled' &&
              (!latestSettled || item.sequence > latestSettled.sequence)
            ) {
              latestSettled = {
                id: item.id,
                runId: item.runId ?? undefined,
                sequence: item.sequence,
              }
            }
          }
          const nextSequence = result.value.nextSequence
          if (
            nextSequence === null ||
            nextSequence === undefined ||
            (afterSequence !== undefined && nextSequence <= afterSequence)
          ) {
            break
          }
          afterSequence = nextSequence
        }
        if (cancelled) return
        setSessionLatestCheckpointState({
          sessionId: requestedSessionId,
          refreshKey: requestedRefreshKey,
          checkpointId: latestSettled?.id,
          runId: latestSettled?.runId,
        })
      } catch {
        // Keep conservative fallback when checkpoint metadata lookup fails.
      }
    }
    void loadLatestSettledCheckpoint()
    return () => {
      cancelled = true
    }
  }, [
    enabled,
    hasNewerHistory,
    isSideChat,
    latestRunRefreshKey,
    onRequestRestoreCheckpoint,
    sessionId,
  ])

  const sessionLatestCheckpoint =
    sessionLatestCheckpointState.sessionId === sessionId ? sessionLatestCheckpointState : undefined
  const latestChangesRunId =
    latestChangesRun && hasVisibleChanges(latestChangesRun)
      ? latestChangesRun.workspaceChanges?.id
      : undefined

  const handleRestoreCheckpoint = useCallback(
    (checkpointId: string): void => {
      onRequestRestoreCheckpoint?.(checkpointId)
    },
    [onRequestRestoreCheckpoint],
  )

  const renderWorkspaceChanges = useCallback<RenderWorkspaceChangesFn>(
    (
      changeSet: WorkspaceChangeSet,
      overrides?: RenderWorkspaceChangesOverrides,
    ): React.JSX.Element => {
      const cached = workspaceFilesById.get(changeSet.id)
      const list =
        cached && (cached.revision ?? 0) === (changeSet.revision ?? 0) ? cached : undefined
      const activeFilePathForCard = activeWorkspaceDiff
        ? activeWorkspaceDiff.sessionId === sessionId &&
          activeWorkspaceDiff.changeSetId === changeSet.id
          ? activeWorkspaceDiff.path
          : undefined
        : activeWorkspaceFilePath
      let isLatestChangeCard = false
      if (!hasNewerHistory) {
        isLatestChangeCard = changeSet.id === windowLatestChangeSetId
      } else if (sessionLatestCheckpoint?.checkpointId) {
        isLatestChangeCard =
          changeSet.postCheckpointId === sessionLatestCheckpoint.checkpointId ||
          (Boolean(sessionLatestCheckpoint.runId) &&
            changeSet.runId === sessionLatestCheckpoint.runId)
      } else if (confirmedTailChangeSetId) {
        isLatestChangeCard = changeSet.id === confirmedTailChangeSetId
      } else if (latestChangesRunId) {
        isLatestChangeCard = changeSet.id === latestChangesRunId
      }
      const isEarlierWorkspace =
        (changeSet.workspaceGeneration ?? 0) < (snapshot?.session.workspaceGeneration ?? 0)
      const showRestore = Boolean(
        overrides?.allowRestore !== false &&
        !isSideChat &&
        !isEarlierWorkspace &&
        onRequestRestoreCheckpoint &&
        changeSet.postCheckpointId &&
        !isLatestChangeCard &&
        changeSet.state !== 'recording' &&
        changeSet.undoUnavailableCode !== 'inherited_history' &&
        changeSet.undoUnavailableReason !== 'Inherited history is read-only.',
      )
      const openHandler = overrides?.onOpenChanges ?? onOpenWorkspaceChanges
      const prepareHandler = overrides?.onPrepareChanges ?? onPrepareWorkspaceChanges
      return (
        <WorkspaceChangesCard
          changeSet={changeSet}
          list={list}
          undoing={undoingChangeSetId === changeSet.id}
          disabled={Boolean(activeRun || undoingChangeSetId || undoingFile)}
          workspaceMutationBlocked={Boolean(snapshot?.workspaceMutationBlocked)}
          isEarlierWorkspace={isEarlierWorkspace}
          activeFilePath={activeFilePathForCard}
          undoingPath={undoingFile?.changeSetId === changeSet.id ? undoingFile.path : undefined}
          showRestore={showRestore}
          onUndo={undoWorkspaceChanges}
          onUndoFile={onUndoWorkspaceFile ? handleUndoWorkspaceFile : undefined}
          onRestore={showRestore ? handleRestoreCheckpoint : undefined}
          onView={(id) =>
            void loadWorkspaceFiles(id, false, true, prepareHandler(), undefined, openHandler)
          }
          onShowFiles={(id) => void loadWorkspaceFiles(id, true)}
          onOpenFile={(id, path) => openHandler(id, path, undefined, changeSet.revision)}
        />
      )
    },
    [
      workspaceFilesById,
      undoingChangeSetId,
      undoingFile,
      activeRun,
      activeWorkspaceDiff,
      activeWorkspaceFilePath,
      sessionId,
      isSideChat,
      snapshot?.session.workspaceGeneration,
      snapshot?.workspaceMutationBlocked,
      hasNewerHistory,
      windowLatestChangeSetId,
      sessionLatestCheckpoint,
      confirmedTailChangeSetId,
      latestChangesRunId,
      onRequestRestoreCheckpoint,
      handleRestoreCheckpoint,
      undoWorkspaceChanges,
      onUndoWorkspaceFile,
      handleUndoWorkspaceFile,
      loadWorkspaceFiles,
      onPrepareWorkspaceChanges,
      onOpenWorkspaceChanges,
    ],
  )

  return { renderWorkspaceChanges }
}
