import type { QueryClient } from '@tanstack/react-query'

import { useEffect, useRef, useState } from 'react'

import type {
  Project,
  SessionDeletePreview,
  SessionWorktreeArchiveDisposition,
  WorkspaceArchivePreview,
  WorkspaceArchiveReceipt,
  WorkspaceArchiveScope,
} from '@pact/contracts'

import type { useProjectCatalog } from '../components/workspace/useProjectCatalog'
import type { SessionWorkspaceFlow } from '../components/workspace/useSessionWorkspace'

import {
  ARCHIVE_RESULT_LIMIT,
  type ArchiveAction,
  type ArchivedItem,
  type ArchiveResult,
} from '../components/workspace/ArchiveNotice'
import { removeDeletedSession } from '../components/workspace/session-catalog-cache'
import { useI18n } from '../i18n/LocaleProvider'
import { conversationQueryKeys, sessionWorkspaceQueryKeys, unwrapRpcResult } from '../query-client'

function archiveItem(item: WorkspaceArchivePreview): ArchivedItem {
  return item.scope.kind === 'session'
    ? { kind: 'session', id: item.scope.sessionId, title: item.title, projectId: item.projectId }
    : { kind: 'project', id: item.scope.projectId, title: item.title }
}

export interface ArchiveFlow {
  archiveResults: ArchiveResult[]
  archiveAction: ArchiveAction | undefined
  archiveResultId: string | undefined
  archivePreview: WorkspaceArchivePreview | undefined
  archiveDefaultWorktreeDisposition: SessionWorktreeArchiveDisposition | undefined
  archiveReceipt: WorkspaceArchiveReceipt | undefined
  archiveError: string | undefined
  archiveStopping: boolean
  deletePreview: SessionDeletePreview | undefined
  deleteError: string | undefined
  deleteBusy: boolean
  requestArchive: (
    scope: WorkspaceArchiveScope,
    resultId?: string,
    defaultWorktreeDisposition?: SessionWorktreeArchiveDisposition,
  ) => Promise<void>
  confirmArchive: (worktreeDisposition?: SessionWorktreeArchiveDisposition) => Promise<void>
  closeArchive: () => void
  checkArchive: () => Promise<void>
  checkArchiveResult: (result: ArchiveResult, inDialog?: boolean) => Promise<void>
  reviewArchive: () => void
  removeFromSidebar: () => Promise<void>
  dismissArchiveResults: (id?: string) => void
  restoreArchived: (result: ArchiveResult) => Promise<void>
  requestDeleteSession: (sessionId: string) => Promise<void>
  confirmDeleteSession: (worktreeDisposition?: SessionWorktreeArchiveDisposition) => Promise<void>
  closeDeleteSession: () => void
}

export function useArchiveFlow({
  queryClient,
  projectCatalog,
  sessionWorkspace,
  userSelectionEpochRef,
  beginUserSelection,
  requestSessionLocation,
  settingsButtonRef,
  showToast,
  showWarning,
  showError,
  purgeSideChatCaches,
  onSessionArchived,
  onProjectArchived,
  onProjectRestored,
  remoteContext,
}: {
  queryClient: QueryClient
  projectCatalog: ReturnType<typeof useProjectCatalog>
  sessionWorkspace: SessionWorkspaceFlow
  userSelectionEpochRef: React.RefObject<number>
  beginUserSelection: () => number
  requestSessionLocation: (projectId: string, sessionId: string) => void
  settingsButtonRef: React.RefObject<HTMLButtonElement | null>
  showToast: (message: string) => void
  showWarning: (message: string) => void
  showError: (message: string) => void
  purgeSideChatCaches: (scope: { sessionId?: string; projectId?: string }) => void
  onSessionArchived: (sessionId: string, projectId: string) => void
  onProjectArchived: (projectId: string) => void
  onProjectRestored: (projectId: string) => void
  remoteContext?: {
    readonly activeHostKey: string
    readonly isRemoteActive: boolean
    readonly remoteProjects: readonly Project[]
    readonly onRemoteSessionDeleted: (sessionId: string) => void
  }
}): ArchiveFlow {
  const { t, tKey } = useI18n()
  const [archiveResults, setArchiveResults] = useState<ArchiveResult[]>([])
  const archiveResultsRef = useRef<ArchiveResult[]>([])
  const lastArchiveHostKeyRef = useRef(remoteContext?.activeHostKey ?? 'local')
  useEffect(() => {
    const nextHostKey = remoteContext?.activeHostKey ?? 'local'
    if (lastArchiveHostKeyRef.current !== nextHostKey) {
      lastArchiveHostKeyRef.current = nextHostKey
      archiveResultsRef.current = archiveResultsRef.current.filter(
        (entry) => entry.state === 'unresolved',
      )
      setArchiveResults(archiveResultsRef.current)
    }
  }, [remoteContext?.activeHostKey])
  const [archiveAction, setArchiveAction] = useState<ArchiveAction>()
  const [archiveResultId, setArchiveResultId] = useState<string>()
  const [archivePreview, setArchivePreview] = useState<WorkspaceArchivePreview>()
  const [archiveDefaultWorktreeDisposition, setArchiveDefaultWorktreeDisposition] =
    useState<SessionWorktreeArchiveDisposition>()
  const [archiveReceipt, setArchiveReceipt] = useState<WorkspaceArchiveReceipt>()
  const [archiveError, setArchiveError] = useState<string>()
  const [archiveStopping, setArchiveStopping] = useState(false)
  const [deletePreview, setDeletePreview] = useState<SessionDeletePreview>()
  const [deleteError, setDeleteError] = useState<string>()
  const [deleteBusy, setDeleteBusy] = useState(false)
  const archiveBusyRef = useRef(false)
  const archiveStoppingRef = useRef(false)

  const archiveSession = async (
    sessionId: string,
    operationId?: string,
    prepared?: WorkspaceArchivePreview,
    selectionEpoch = userSelectionEpochRef.current,
    worktreeDisposition?: SessionWorktreeArchiveDisposition,
  ): Promise<boolean> => {
    const session =
      sessionWorkspace.catalog?.sessions.find((item) => item.id === sessionId) ??
      (prepared?.scope.kind === 'session' && prepared.scope.sessionId === sessionId
        ? { id: sessionId, title: prepared.title, projectId: prepared.projectId }
        : undefined)
    if (!session || !(await sessionWorkspace.archive(sessionId, operationId, worktreeDisposition)))
      return false
    purgeSideChatCaches({ sessionId })
    if (selectionEpoch !== userSelectionEpochRef.current) return true
    onSessionArchived(sessionId, session.projectId)
    return true
  }

  const archiveProject = async (
    projectId: string,
    operationId?: string,
    prepared?: WorkspaceArchivePreview,
    selectionEpoch = userSelectionEpochRef.current,
  ): Promise<boolean> => {
    const project =
      projectCatalog.catalog?.projects.find((item) => item.id === projectId) ??
      (prepared?.scope.kind === 'project' && prepared.scope.projectId === projectId
        ? { id: projectId, name: prepared.title }
        : undefined)
    if (!project || !(await projectCatalog.archive(projectId, operationId))) return false
    purgeSideChatCaches({ projectId })
    if (selectionEpoch !== userSelectionEpochRef.current) return true
    onProjectArchived(projectId)
    return true
  }

  const completeArchive = (
    item: WorkspaceArchivePreview,
    selectionEpoch = userSelectionEpochRef.current,
    worktreeDisposition?: SessionWorktreeArchiveDisposition,
  ): Promise<boolean> =>
    item.scope.kind === 'session'
      ? archiveSession(
          item.scope.sessionId,
          item.operationId,
          item,
          selectionEpoch,
          worktreeDisposition,
        )
      : archiveProject(item.scope.projectId, item.operationId, item, selectionEpoch)

  // This ref is the synchronous admission view of the same App-owned result projection.
  const updateArchiveResults = (update: (current: ArchiveResult[]) => ArchiveResult[]): void => {
    const next = update(archiveResultsRef.current)
    archiveResultsRef.current = next
    setArchiveResults(next)
  }

  const recordArchiveResult = (result: ArchiveResult): void => {
    updateArchiveResults((current) => {
      const previous = current.find((item) => item.id === result.id)
      return previous
        ? current.map((item) => (item.id === result.id ? result : item))
        : [result, ...current]
    })
  }

  const setArchiveActionError = (id: string, message?: string): void => {
    updateArchiveResults((current) =>
      current.map((result) => {
        if (result.id !== id) return result
        const { actionError: _previous, ...rest } = result
        return message ? { ...rest, actionError: message } : rest
      }),
    )
  }

  const acceptArchiveReceipt = async (
    id: string,
    item: WorkspaceArchivePreview,
    receipt: WorkspaceArchiveReceipt,
    inDialog: boolean,
    selectionEpoch: number,
  ): Promise<void> => {
    const receiptTarget =
      receipt.preview.scope.kind === 'session'
        ? receipt.preview.scope.sessionId
        : receipt.preview.scope.projectId
    const target = item.scope.kind === 'session' ? item.scope.sessionId : item.scope.projectId
    if (
      receipt.preview.operationId !== item.operationId ||
      receipt.preview.scope.kind !== item.scope.kind ||
      receiptTarget !== target
    )
      throw new Error('The archive receipt did not match this operation.')
    const state =
      receipt.state === 'archived'
        ? 'archived'
        : receipt.state === 'unresolved' || receipt.state === 'stopping'
          ? 'unresolved'
          : 'failed'
    const message =
      receipt.message ??
      (state === 'unresolved'
        ? 'Couldn’t confirm whether archiving finished. Check its status before trying again.'
        : state === 'failed'
          ? 'Not archived. Tasks changed or this confirmation expired—review again.'
          : undefined)
    const existingEntry = archiveResultsRef.current.find((entry) => entry.id === id)
    const sidebarRemoved = existingEntry?.sidebarRemoved
    const worktreeRemoved = Boolean(receipt.worktreeRemoved || existingEntry?.worktreeRemoved)
    recordArchiveResult({
      id,
      item: archiveItem(item),
      state,
      preview: item,
      receipt,
      ...(state === 'archived' && worktreeRemoved ? { worktreeRemoved: true as const } : {}),
      ...(state !== 'archived' && sidebarRemoved ? { sidebarRemoved } : {}),
      ...(message ? { message } : {}),
    })
    if (state === 'archived') {
      // Only durable success permits this idempotent catalog read; it never repeats Stop.
      if (!(await completeArchive(item, selectionEpoch))) {
        setArchiveActionError(id, 'Archived, but the sidebar couldn’t refresh. Reload to update.')
        sessionWorkspace.retry()
        projectCatalog.retry()
      }
      if (inDialog) {
        setArchivePreview(undefined)
        archiveBusyRef.current = false
      }
    } else if (inDialog) {
      setArchiveReceipt(receipt)
      setArchiveError(message)
    }
  }

  const runArchive = async (
    id: string,
    item: WorkspaceArchivePreview,
    selectionEpoch = userSelectionEpochRef.current,
    worktreeDisposition?: SessionWorktreeArchiveDisposition,
  ): Promise<void> => {
    if (archiveStoppingRef.current) return
    archiveStoppingRef.current = true
    setArchiveStopping(true)
    setArchiveAction({ id, kind: 'archiving' })
    setArchiveError(undefined)
    try {
      if (await completeArchive(item, selectionEpoch, worktreeDisposition)) {
        recordArchiveResult({
          id,
          item: archiveItem(item),
          state: 'archived',
          preview: item,
          ...(worktreeDisposition === 'remove' && item.worktree
            ? { worktreeRemoved: true as const }
            : {}),
        })
        setArchivePreview(undefined)
        archiveBusyRef.current = false
      } else {
        const receipt = unwrapRpcResult(
          await window.pact.readWorkspaceArchive({ operationId: item.operationId }),
        )
        await acceptArchiveReceipt(id, item, receipt, true, selectionEpoch)
      }
    } catch {
      const message =
        'Couldn’t confirm whether archiving finished. Check its status before trying again.'
      recordArchiveResult({
        id,
        item: archiveItem(item),
        state: 'unresolved',
        preview: item,
        message,
      })
      setArchiveError(message)
      // An unknown outcome stays read-only even when no durable receipt was returned.
      setArchiveReceipt(undefined)
    } finally {
      archiveStoppingRef.current = false
      setArchiveStopping(false)
      setArchiveAction(undefined)
    }
  }

  const closeArchive = (): void => {
    if (archiveStoppingRef.current) return
    const result = archiveResultsRef.current.find((item) => item.id === archiveResultId)
    if (
      archivePreview &&
      result?.state !== 'unresolved' &&
      (!archiveReceipt || archiveReceipt.state === 'prepared')
    )
      void window.pact
        .cancelWorkspaceArchive({ operationId: archivePreview.operationId })
        .catch(() => undefined)
    setArchivePreview(undefined)
    setArchiveDefaultWorktreeDisposition(undefined)
    setArchiveReceipt(undefined)
    setArchiveError(undefined)
    setArchiveResultId(undefined)
    archiveBusyRef.current = false
  }

  const checkArchiveResult = async (result: ArchiveResult, inDialog = false): Promise<void> => {
    if ((!inDialog && archiveBusyRef.current) || archiveStoppingRef.current || !result.preview)
      return
    const selectionEpoch = userSelectionEpochRef.current
    archiveStoppingRef.current = true
    archiveBusyRef.current = true
    setArchiveAction({ id: result.id, kind: 'checking' })
    setArchiveActionError(result.id)
    if (inDialog) setArchiveStopping(true)
    try {
      const receipt = unwrapRpcResult(
        await window.pact.readWorkspaceArchive({ operationId: result.preview.operationId }),
      )
      await acceptArchiveReceipt(result.id, result.preview, receipt, inDialog, selectionEpoch)
    } catch {
      const message = 'Couldn’t check status. Try Check status again.'
      setArchiveActionError(result.id, message)
      if (inDialog) setArchiveError(message)
    } finally {
      archiveStoppingRef.current = false
      setArchiveAction(undefined)
      if (inDialog) setArchiveStopping(false)
      else archiveBusyRef.current = false
    }
  }

  const requestArchive = async (
    scope: WorkspaceArchiveScope,
    resultId?: string,
    defaultWorktreeDisposition?: SessionWorktreeArchiveDisposition,
  ): Promise<void> => {
    if (archiveBusyRef.current) return
    const targetId = scope.kind === 'session' ? scope.sessionId : scope.projectId
    const existing = archiveResultsRef.current.find(
      (result) => result.item.kind === scope.kind && result.item.id === targetId,
    )
    if (existing?.state === 'unresolved') {
      await checkArchiveResult(existing)
      return
    }
    if (existing?.state === 'archived') {
      showWarning('Already archived. Click Undo to restore it first.')
      return
    }
    if (existing?.sidebarRemoved) {
      showWarning('Already removed from the sidebar. Click Undo to bring it back.')
      return
    }
    if (!existing && archiveResultsRef.current.length >= ARCHIVE_RESULT_LIMIT) {
      showWarning('Dismiss or review older archive results before archiving more items.')
      return
    }
    const id = existing?.id ?? resultId ?? crypto.randomUUID()
    const fallback: ArchivedItem | undefined =
      scope.kind === 'session'
        ? (() => {
            const session = sessionWorkspace.catalog?.sessions.find(
              (item) => item.id === scope.sessionId,
            )
            return session
              ? {
                  kind: 'session' as const,
                  id: session.id,
                  title: session.title,
                  projectId: session.projectId,
                }
              : undefined
          })()
        : (() => {
            const project = projectCatalog.catalog?.projects.find(
              (item) => item.id === scope.projectId,
            )
            return project
              ? { kind: 'project' as const, id: project.id, title: project.name }
              : undefined
          })()
    if (fallback && fallback.title.length > 4096) {
      showError('This name is too long to archive. Rename it first.')
      return
    }
    const selectionEpoch = userSelectionEpochRef.current
    archiveBusyRef.current = true
    setArchiveResultId(id)
    setArchiveDefaultWorktreeDisposition(defaultWorktreeDisposition)
    setArchiveAction({ id, kind: 'preparing' })
    setArchiveReceipt(undefined)
    setArchiveError(undefined)
    try {
      const prepared = unwrapRpcResult(
        await window.pact.prepareWorkspaceArchive({ operationId: crypto.randomUUID(), scope }),
      )
      setArchivePreview(prepared)
      if (prepared.blockedReason)
        recordArchiveResult({
          id,
          item: archiveItem(prepared),
          state: 'failed',
          preview: prepared,
          message: prepared.blockedReason,
        })
      else if (!prepared.tasks.length && !prepared.worktree)
        await runArchive(id, prepared, selectionEpoch)
    } catch (error) {
      const message =
        error instanceof Error && error.message.length <= 2048
          ? error.message
          : 'Couldn’t prepare archive. Review the item and try again.'
      if (fallback || existing)
        recordArchiveResult({ id, item: fallback ?? existing!.item, state: 'failed', message })
      else showError(message)
      setArchivePreview(undefined)
      archiveBusyRef.current = false
    } finally {
      setArchiveAction(undefined)
    }
  }

  const confirmArchive = async (
    worktreeDisposition?: SessionWorktreeArchiveDisposition,
  ): Promise<void> => {
    if (!archivePreview || archiveStoppingRef.current || !archiveResultId) return
    await runArchive(
      archiveResultId,
      archivePreview,
      userSelectionEpochRef.current,
      worktreeDisposition,
    )
  }

  const checkArchive = async (): Promise<void> => {
    const result = archiveResultsRef.current.find((item) => item.id === archiveResultId)
    if (result) await checkArchiveResult(result, true)
  }

  const reviewArchive = (): void => {
    if (!archivePreview || archiveStoppingRef.current) return
    const scope = archivePreview.scope
    const id = archiveResultId
    const defaultDisposition = archiveDefaultWorktreeDisposition
    closeArchive()
    void requestArchive(scope, id, defaultDisposition)
  }

  const removeFromSidebar = async (): Promise<void> => {
    const scope = archivePreview?.scope
    const result = archiveResultsRef.current.find((item) => item.id === archiveResultId)
    if (
      scope?.kind !== 'session' ||
      !result ||
      result.state === 'archived' ||
      result.sidebarRemoved ||
      archiveStoppingRef.current
    )
      return
    archiveStoppingRef.current = true
    setArchiveStopping(true)
    setArchiveAction({ id: result.id, kind: 'removing' })
    let removed = false
    try {
      await sessionWorkspace.setSidebarHidden(scope.sessionId, true)
      updateArchiveResults((current) => [
        { ...result, sidebarRemoved: true },
        ...current.filter((entry) => entry.id !== result.id),
      ])
      removed = true
    } catch {
      setArchiveError(
        'Could not confirm removal from the sidebar. Try again to check the saved state.',
      )
    } finally {
      archiveStoppingRef.current = false
      setArchiveStopping(false)
      setArchiveAction(undefined)
    }
    if (removed) closeArchive()
  }

  const dismissArchiveResults = (id?: string): void => {
    if (archiveBusyRef.current) return
    updateArchiveResults((current) =>
      current.filter(
        (result) => result.state === 'unresolved' || (id !== undefined && result.id !== id),
      ),
    )
    if (!archiveResultsRef.current.length) settingsButtonRef.current?.focus()
  }

  const restoreArchived = async (result: ArchiveResult): Promise<void> => {
    if (
      archiveBusyRef.current ||
      result.worktreeRemoved ||
      (result.state !== 'archived' && !result.sidebarRemoved) ||
      !archiveResultsRef.current.some((item) => item.id === result.id)
    )
      return
    const item = result.item
    const restoreError = result.sidebarRemoved
      ? 'Could not confirm that the Session is back in the sidebar. Try Undo again.'
      : 'Could not confirm the restore. Try Undo again to check its saved state.'
    const activeProjects = remoteContext?.isRemoteActive
      ? remoteContext.remoteProjects
      : (projectCatalog.catalog?.projects ?? [])
    if (
      item.kind === 'session' &&
      !activeProjects.some((project) => project.id === item.projectId)
    ) {
      setArchiveActionError(result.id, 'Restore or re-add its Project first, then try Undo again.')
      return
    }
    const selectionEpoch =
      item.kind === 'project' ? beginUserSelection() : userSelectionEpochRef.current
    archiveBusyRef.current = true
    setArchiveAction({ id: result.id, kind: 'restoring' })
    setArchiveActionError(result.id)
    try {
      const restored =
        item.kind === 'session'
          ? result.sidebarRemoved
            ? await sessionWorkspace.setSidebarHidden(item.id, false)
            : await sessionWorkspace.restore(item.id)
          : await projectCatalog.restore(item.id)
      if (!restored) {
        setArchiveActionError(result.id, restoreError)
        return
      }
      updateArchiveResults((current) =>
        current.flatMap((entry) => {
          if (entry.id !== result.id) return [entry]
          if (entry.state !== 'unresolved') return []
          const { sidebarRemoved: _removed, ...archive } = entry
          return [archive]
        }),
      )
      if (selectionEpoch !== userSelectionEpochRef.current) return
      if (item.kind === 'session') {
        if (!remoteContext?.isRemoteActive) {
          requestSessionLocation(item.projectId, item.id)
        }
      } else {
        onProjectRestored(item.id)
      }
      if (!archiveResultsRef.current.length) settingsButtonRef.current?.focus()
    } catch {
      setArchiveActionError(result.id, restoreError)
    } finally {
      archiveBusyRef.current = false
      setArchiveAction(undefined)
    }
  }

  const requestDeleteSession = async (sessionId: string): Promise<void> => {
    if (archiveBusyRef.current || typeof window.pact?.prepareDeleteSession !== 'function') return
    archiveBusyRef.current = true
    setDeleteError(undefined)
    try {
      const result = await window.pact.prepareDeleteSession({
        operationId: crypto.randomUUID(),
        sessionId,
      })
      if (!result.ok) {
        const localized = result.error.messageKey
          ? tKey(result.error.messageKey, result.error.messageParams)
          : undefined
        showError(localized || result.error.message || t('delete_session.error.prepare'))
        archiveBusyRef.current = false
        return
      }
      setDeletePreview(result.value)
    } catch {
      showError(t('delete_session.error.prepare'))
      archiveBusyRef.current = false
    }
  }

  const closeDeleteSession = (): void => {
    if (archiveStoppingRef.current) return
    if (deletePreview) {
      void window.pact
        .cancelWorkspaceArchive({ operationId: deletePreview.operationId })
        .catch(() => undefined)
    }
    setDeletePreview(undefined)
    setDeleteError(undefined)
    archiveBusyRef.current = false
  }

  const confirmDeleteSession = async (
    worktreeDisposition?: SessionWorktreeArchiveDisposition,
  ): Promise<void> => {
    if (
      !deletePreview ||
      archiveStoppingRef.current ||
      typeof window.pact?.confirmDeleteSession !== 'function'
    )
      return
    const preview = deletePreview
    const selectionEpoch = userSelectionEpochRef.current
    archiveStoppingRef.current = true
    setDeleteBusy(true)
    setDeleteError(undefined)
    try {
      const result = await window.pact.confirmDeleteSession({
        operationId: preview.operationId,
        sessionId: preview.sessionId,
        ...(worktreeDisposition ? { worktreeDisposition } : {}),
      })
      if (!result.ok) {
        const localized = result.error.messageKey
          ? tKey(result.error.messageKey, result.error.messageParams)
          : undefined
        setDeleteError(localized || result.error.message || t('delete_session.error.confirm'))
        if (result.error.code === 'UNCERTAIN') {
          sessionWorkspace.retry()
        }
        return
      }
      const receipt = result.value
      if (remoteContext?.isRemoteActive) {
        remoteContext.onRemoteSessionDeleted(receipt.sessionId)
      } else {
        removeDeletedSession(queryClient, {
          sessionId: receipt.sessionId,
          projectId: receipt.projectId,
          groupId: receipt.groupId,
          dissolvedGroupId: receipt.dissolvedGroupId,
          groupRevision: receipt.groupRevision,
          revision: receipt.revision,
        })
      }
      queryClient.removeQueries({ queryKey: conversationQueryKeys.session(receipt.sessionId) })
      queryClient.removeQueries({ queryKey: sessionWorkspaceQueryKeys.settings(receipt.sessionId) })
      purgeSideChatCaches({ sessionId: receipt.sessionId })
      // Permanent deletion never enters ArchiveNotice undo history; drop any stale notice for this session.
      updateArchiveResults((current) =>
        current.filter(
          (entry) => !(entry.item.kind === 'session' && entry.item.id === receipt.sessionId),
        ),
      )
      setDeletePreview(undefined)
      setDeleteError(undefined)
      archiveBusyRef.current = false
      if (selectionEpoch === userSelectionEpochRef.current) {
        onSessionArchived(receipt.sessionId, receipt.projectId)
      }
      showToast(t('delete_session.toast.deleted'))
    } catch {
      setDeleteError(t('delete_session.error.confirm'))
    } finally {
      archiveStoppingRef.current = false
      setDeleteBusy(false)
    }
  }

  return {
    archiveResults,
    archiveAction,
    archiveResultId,
    archivePreview,
    archiveDefaultWorktreeDisposition,
    archiveReceipt,
    archiveError,
    archiveStopping,
    deletePreview,
    deleteError,
    deleteBusy,
    requestArchive,
    confirmArchive,
    closeArchive,
    checkArchive,
    checkArchiveResult,
    reviewArchive,
    removeFromSidebar,
    dismissArchiveResults,
    restoreArchived,
    requestDeleteSession,
    confirmDeleteSession,
    closeDeleteSession,
  }
}
