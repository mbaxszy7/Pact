import type { QueryClient } from '@tanstack/react-query'

import { useRef, useState } from 'react'

import type {
  CollaborationSession,
  Project,
  RemoteHostCatalogSnapshot,
  SessionDeletePreview,
  SessionWorktreeArchiveDisposition,
  WorkspaceArchivePreview,
  WorkspaceArchiveReceipt,
  WorkspaceArchiveScope,
} from '@pact/contracts'

import type { useProjectCatalog } from '../components/workspace/useProjectCatalog'
import type { SessionWorkspaceFlow } from '../components/workspace/useSessionWorkspace'

import { localizeAppError } from '../components/runtime-preparation/runtime-cli-format'
import {
  ARCHIVE_RESULT_LIMIT,
  type ArchiveAction,
  type ArchivedItem,
  type ArchiveResult,
} from '../components/workspace/ArchiveNotice'
import { removeDeletedSession } from '../components/workspace/session-catalog-cache'
import { useI18n } from '../i18n/LocaleProvider'
import { conversationQueryKeys, sessionWorkspaceQueryKeys, unwrapRpcResult } from '../query-client'
import { formatLocalizedError } from '../rpc-result'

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
    targetHostKey?: string,
  ) => Promise<void>
  confirmArchive: (worktreeDisposition?: SessionWorktreeArchiveDisposition) => Promise<void>
  closeArchive: () => void
  checkArchive: () => Promise<void>
  checkArchiveResult: (result: ArchiveResult, inDialog?: boolean) => Promise<void>
  reviewArchive: () => void
  removeFromSidebar: () => Promise<void>
  dismissArchiveResults: (id?: string) => void
  restoreArchived: (result: ArchiveResult) => Promise<void>
  requestDeleteSession: (sessionId: string, targetHostKey?: string) => Promise<void>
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
  showToast: _showToast,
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
  onSessionArchived: (sessionId: string, projectId: string, hostKey: string) => void
  onProjectArchived: (projectId: string, hostKey: string) => void
  onProjectRestored: (projectId: string, hostKey: string) => void
  remoteContext?: {
    readonly activeHostKey: string
    readonly isRemoteActive: boolean
    readonly remoteHostId?: string | undefined
    readonly remoteProjects: readonly Project[]
    readonly remoteSessions: readonly CollaborationSession[]
    readonly getRemoteCatalog?: (
      hostId: string | undefined,
    ) => RemoteHostCatalogSnapshot | undefined
    readonly isRemoteHostExpanded?: (hostId: string) => boolean
    readonly onRemoteSessionDeleted: (
      deletion:
        | string
        | {
            readonly sessionId: string
            readonly projectId: string
            readonly dissolvedGroupId?: string | null | undefined
            readonly groupRevision?: number | undefined
          },
      hostId?: string,
    ) => void
    readonly onRemoteProjectsChanged: (hostId: string, projects: readonly Project[]) => void
    readonly onRefreshRemoteCatalog?: (hostId: string) => Promise<unknown>
  }
}): ArchiveFlow {
  const { t, tKey } = useI18n()
  const [archiveResults, setArchiveResults] = useState<ArchiveResult[]>([])
  const archiveResultsRef = useRef<ArchiveResult[]>([])
  const [archiveAction, setArchiveAction] = useState<ArchiveAction>()
  const [archiveResultId, setArchiveResultId] = useState<string>()
  const [archivePreview, setArchivePreview] = useState<WorkspaceArchivePreview>()
  const [archiveTargetHostKey, setArchiveTargetHostKey] = useState<string>('local')
  const [archiveDefaultWorktreeDisposition, setArchiveDefaultWorktreeDisposition] =
    useState<SessionWorktreeArchiveDisposition>()
  const [archiveReceipt, setArchiveReceipt] = useState<WorkspaceArchiveReceipt>()
  const [archiveError, setArchiveError] = useState<string>()
  const [archiveStopping, setArchiveStopping] = useState(false)
  const [deletePreview, setDeletePreview] = useState<SessionDeletePreview>()
  const [deleteTargetHostKey, setDeleteTargetHostKey] = useState<string>('local')
  const [deleteError, setDeleteError] = useState<string>()
  const [deleteBusy, setDeleteBusy] = useState(false)
  const archiveBusyRef = useRef(false)
  const archiveStoppingRef = useRef(false)

  const archiveSession = async (
    sessionId: string,
    hostKey: string,
    operationId?: string,
    prepared?: WorkspaceArchivePreview,
    selectionEpoch = userSelectionEpochRef.current,
    worktreeDisposition?: SessionWorktreeArchiveDisposition,
  ): Promise<boolean> => {
    const isRemote = hostKey.startsWith('remote:')
    const sourceSessions = isRemote
      ? (remoteContext?.remoteSessions ?? [])
      : (sessionWorkspace.catalog?.sessions ?? [])
    const session =
      sourceSessions.find((item) => item.id === sessionId) ??
      (prepared?.scope.kind === 'session' && prepared.scope.sessionId === sessionId
        ? { id: sessionId, title: prepared.title, projectId: prepared.projectId }
        : undefined)
    if (
      !session ||
      !(await sessionWorkspace.archive(sessionId, operationId, worktreeDisposition, hostKey))
    )
      return false
    if (hostKey === (remoteContext?.activeHostKey ?? 'local')) {
      purgeSideChatCaches({ sessionId })
    }
    if (selectionEpoch !== userSelectionEpochRef.current) return true
    onSessionArchived(sessionId, session.projectId, hostKey)
    return true
  }

  const archiveProject = async (
    projectId: string,
    hostKey: string,
    operationId?: string,
    prepared?: WorkspaceArchivePreview,
    selectionEpoch = userSelectionEpochRef.current,
  ): Promise<boolean> => {
    if (hostKey.startsWith('remote:')) {
      const hostId = hostKey.slice('remote:'.length)
      const project =
        remoteContext?.remoteProjects.find((item) => item.id === projectId) ??
        (prepared?.scope.kind === 'project' && prepared.scope.projectId === projectId
          ? { id: projectId, name: prepared.title }
          : undefined)
      if (!project) return false
      let result = await window.pact.archiveProject(projectId, operationId, hostKey)
      if (!result.ok && result.error.code === 'UNCERTAIN' && operationId) {
        const receipt = await window.pact.readWorkspaceArchive({
          operationId,
          targetHostKey: hostKey,
        })
        if (
          receipt.ok &&
          receipt.value.state === 'archived' &&
          receipt.value.preview.operationId === operationId &&
          receipt.value.preview.scope.kind === 'project' &&
          receipt.value.preview.scope.projectId === projectId
        ) {
          result = await window.pact.archiveProject(projectId, operationId, hostKey)
        }
      }
      if (!result.ok) return false
      remoteContext?.onRemoteProjectsChanged(hostId, result.value.projects)
      if (hostKey === (remoteContext?.activeHostKey ?? 'local')) {
        purgeSideChatCaches({ projectId })
      }
      if (selectionEpoch !== userSelectionEpochRef.current) return true
      onProjectArchived(projectId, hostKey)
      return true
    }
    const project =
      projectCatalog.catalog?.projects.find((item) => item.id === projectId) ??
      (prepared?.scope.kind === 'project' && prepared.scope.projectId === projectId
        ? { id: projectId, name: prepared.title }
        : undefined)
    if (!project || !(await projectCatalog.archive(projectId, operationId))) return false
    if (hostKey === (remoteContext?.activeHostKey ?? 'local')) {
      purgeSideChatCaches({ projectId })
    }
    if (selectionEpoch !== userSelectionEpochRef.current) return true
    onProjectArchived(projectId, hostKey)
    return true
  }

  const completeArchive = (
    item: WorkspaceArchivePreview,
    hostKey: string,
    selectionEpoch = userSelectionEpochRef.current,
    worktreeDisposition?: SessionWorktreeArchiveDisposition,
  ): Promise<boolean> =>
    item.scope.kind === 'session'
      ? archiveSession(
          item.scope.sessionId,
          hostKey,
          item.operationId,
          item,
          selectionEpoch,
          worktreeDisposition,
        )
      : archiveProject(item.scope.projectId, hostKey, item.operationId, item, selectionEpoch)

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
    hostKey: string,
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
        ? t('archive.error.unresolved')
        : state === 'failed'
          ? t('archive.error.failed_expired')
          : undefined)
    const existingEntry = archiveResultsRef.current.find((entry) => entry.id === id)
    const sidebarRemoved = existingEntry?.sidebarRemoved
    const worktreeRemoved = Boolean(receipt.worktreeRemoved || existingEntry?.worktreeRemoved)
    recordArchiveResult({
      id,
      item: archiveItem(item),
      state,
      hostKey,
      preview: item,
      receipt,
      ...(state === 'archived' && worktreeRemoved ? { worktreeRemoved: true as const } : {}),
      ...(state !== 'archived' && sidebarRemoved ? { sidebarRemoved } : {}),
      ...(message ? { message } : {}),
    })
    if (state === 'archived') {
      // Only durable success permits this idempotent catalog read; it never repeats Stop.
      if (!(await completeArchive(item, hostKey, selectionEpoch))) {
        setArchiveActionError(id, t('archive.error.sidebar_refresh_failed'))
        if (hostKey.startsWith('remote:')) {
          void remoteContext?.onRefreshRemoteCatalog?.(hostKey.slice('remote:'.length))
        } else {
          sessionWorkspace.retry()
          projectCatalog.retry()
        }
      }
      if (inDialog) {
        setArchivePreview(undefined)
        archiveBusyRef.current = false
      }
    } else if (inDialog) {
      setArchivePreview(item)
      setArchiveReceipt(receipt)
      setArchiveError(message)
    }
  }

  const runArchive = async (
    id: string,
    item: WorkspaceArchivePreview,
    hostKey: string,
    selectionEpoch = userSelectionEpochRef.current,
    worktreeDisposition?: SessionWorktreeArchiveDisposition,
  ): Promise<void> => {
    if (archiveStoppingRef.current) return
    archiveStoppingRef.current = true
    setArchiveStopping(true)
    setArchiveAction({ id, kind: 'archiving' })
    setArchiveError(undefined)
    try {
      if (await completeArchive(item, hostKey, selectionEpoch, worktreeDisposition)) {
        recordArchiveResult({
          id,
          item: archiveItem(item),
          state: 'archived',
          hostKey,
          preview: item,
          ...(worktreeDisposition === 'remove' && item.worktree
            ? { worktreeRemoved: true as const }
            : {}),
        })
        setArchivePreview(undefined)
        archiveBusyRef.current = false
      } else {
        const receipt = unwrapRpcResult(
          await window.pact.readWorkspaceArchive({
            operationId: item.operationId,
            ...(hostKey !== 'local' ? { targetHostKey: hostKey } : {}),
          }),
        )
        await acceptArchiveReceipt(id, item, receipt, true, selectionEpoch, hostKey)
      }
    } catch {
      const message = t('archive.error.unresolved')
      recordArchiveResult({
        id,
        item: archiveItem(item),
        state: 'unresolved',
        hostKey,
        preview: item,
        message,
      })
      setArchivePreview(item)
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
        .cancelWorkspaceArchive({
          operationId: archivePreview.operationId,
          ...(archiveTargetHostKey !== 'local' ? { targetHostKey: archiveTargetHostKey } : {}),
        })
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
    const hostKey = result.hostKey ?? 'local'
    const selectionEpoch = userSelectionEpochRef.current
    archiveStoppingRef.current = true
    archiveBusyRef.current = true
    setArchiveAction({ id: result.id, kind: 'checking' })
    setArchiveActionError(result.id)
    if (inDialog) setArchiveStopping(true)
    try {
      const receipt = unwrapRpcResult(
        await window.pact.readWorkspaceArchive({
          operationId: result.preview.operationId,
          reconcile: true,
          ...(hostKey !== 'local' ? { targetHostKey: hostKey } : {}),
        }),
      )
      await acceptArchiveReceipt(
        result.id,
        result.preview,
        receipt,
        inDialog,
        selectionEpoch,
        hostKey,
      )
    } catch {
      const message = t('archive.error.check_status_failed')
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
    targetHostKey?: string,
  ): Promise<void> => {
    if (archiveBusyRef.current) return
    const resolvedHostKey =
      targetHostKey ??
      (() => {
        if (scope.kind === 'session') {
          if (sessionWorkspace.catalog?.sessions.some((s) => s.id === scope.sessionId)) {
            return 'local'
          }
          if (
            remoteContext?.remoteHostId &&
            remoteContext.remoteSessions.some((s) => s.id === scope.sessionId)
          ) {
            return `remote:${remoteContext.remoteHostId}`
          }
        } else {
          if (projectCatalog.catalog?.projects.some((p) => p.id === scope.projectId)) {
            return 'local'
          }
          if (
            remoteContext?.remoteHostId &&
            remoteContext.remoteProjects.some((p) => p.id === scope.projectId)
          ) {
            return `remote:${remoteContext.remoteHostId}`
          }
        }
        return remoteContext?.isRemoteActive ? remoteContext.activeHostKey : 'local'
      })()
    const targetId = scope.kind === 'session' ? scope.sessionId : scope.projectId
    const existing = archiveResultsRef.current.find(
      (result) =>
        (result.hostKey ?? 'local') === resolvedHostKey &&
        result.item.kind === scope.kind &&
        result.item.id === targetId,
    )
    if (existing?.state === 'unresolved') {
      await checkArchiveResult(existing)
      return
    }
    if (existing?.state === 'archived') {
      showWarning(t('archive.notice.already_archived'))
      return
    }
    if (existing?.sidebarRemoved) {
      showWarning(t('archive.notice.already_removed'))
      return
    }
    if (!existing && archiveResultsRef.current.length >= ARCHIVE_RESULT_LIMIT) {
      showWarning(t('archive.notice.review_older_first'))
      return
    }
    const id = existing?.id ?? resultId ?? crypto.randomUUID()
    const isRemote = resolvedHostKey.startsWith('remote:')
    const fallback: ArchivedItem | undefined =
      scope.kind === 'session'
        ? (() => {
            const sourceSessions = isRemote
              ? (remoteContext?.remoteSessions ?? [])
              : (sessionWorkspace.catalog?.sessions ?? [])
            const session = sourceSessions.find((item) => item.id === scope.sessionId)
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
            const sourceProjects = isRemote
              ? (remoteContext?.remoteProjects ?? [])
              : (projectCatalog.catalog?.projects ?? [])
            const project = sourceProjects.find((item) => item.id === scope.projectId)
            return project
              ? { kind: 'project' as const, id: project.id, title: project.name }
              : undefined
          })()
    if (fallback && fallback.title.length > 4096) {
      showError(t('archive.error.name_too_long'))
      return
    }
    const selectionEpoch = userSelectionEpochRef.current
    archiveBusyRef.current = true
    setArchiveResultId(id)
    setArchiveTargetHostKey(resolvedHostKey)
    setArchiveDefaultWorktreeDisposition(defaultWorktreeDisposition)
    setArchiveAction({ id, kind: 'preparing' })
    setArchiveReceipt(undefined)
    setArchiveError(undefined)
    try {
      const prepared = unwrapRpcResult(
        await window.pact.prepareWorkspaceArchive({
          operationId: crypto.randomUUID(),
          scope,
          ...(resolvedHostKey !== 'local' ? { targetHostKey: resolvedHostKey } : {}),
        }),
      )
      if (prepared.blockedReason) {
        setArchivePreview(prepared)
        recordArchiveResult({
          id,
          item: archiveItem(prepared),
          state: 'failed',
          hostKey: resolvedHostKey,
          preview: prepared,
          message: prepared.blockedReason,
        })
      } else if (prepared.tasks.length || prepared.worktree) {
        setArchivePreview(prepared)
      } else {
        await runArchive(id, prepared, resolvedHostKey, selectionEpoch)
      }
    } catch (error) {
      const message =
        error instanceof Error && error.message.length <= 2048
          ? error.message
          : t('archive.error.prepare_failed')
      if (fallback || existing)
        recordArchiveResult({
          id,
          item: fallback ?? existing!.item,
          state: 'failed',
          hostKey: resolvedHostKey,
          message,
        })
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
      archiveTargetHostKey,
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
    const hostKey = archiveTargetHostKey
    const defaultDisposition = archiveDefaultWorktreeDisposition
    closeArchive()
    void requestArchive(scope, id, defaultDisposition, hostKey)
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
    const hostKey = result.hostKey ?? archiveTargetHostKey
    archiveStoppingRef.current = true
    setArchiveStopping(true)
    setArchiveAction({ id: result.id, kind: 'removing' })
    let removed = false
    try {
      await sessionWorkspace.setSidebarHidden(scope.sessionId, true, hostKey)
      updateArchiveResults((current) => [
        { ...result, sidebarRemoved: true },
        ...current.filter((entry) => entry.id !== result.id),
      ])
      removed = true
    } catch {
      setArchiveError(t('archive.error.sidebar_remove_unconfirmed'))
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
    const hostKey = result.hostKey ?? 'local'
    const isRemote = hostKey.startsWith('remote:')
    const targetRemoteHostId = isRemote ? hostKey.slice('remote:'.length) : undefined
    const restoreError = result.sidebarRemoved
      ? t('conversation.archive.undo_sidebar_unconfirmed')
      : t('conversation.archive.restore_unconfirmed')
    const remoteSnap = targetRemoteHostId
      ? remoteContext?.getRemoteCatalog?.(targetRemoteHostId)
      : undefined
    const canVerifyProjectsLocally =
      !isRemote ||
      Boolean(remoteSnap) ||
      (targetRemoteHostId !== undefined && remoteContext?.remoteHostId === targetRemoteHostId)
    const owningProjects = isRemote
      ? (remoteSnap?.projects ?? remoteContext?.remoteProjects ?? [])
      : (projectCatalog.catalog?.projects ?? [])
    if (
      item.kind === 'session' &&
      canVerifyProjectsLocally &&
      !owningProjects.some((project) => project.id === item.projectId)
    ) {
      setArchiveActionError(result.id, t('conversation.archive.project_unavailable'))
      return
    }
    const currentHostKey = remoteContext?.activeHostKey ?? 'local'
    const selectionEpoch =
      item.kind === 'project' && hostKey === currentHostKey
        ? beginUserSelection()
        : userSelectionEpochRef.current
    archiveBusyRef.current = true
    setArchiveAction({ id: result.id, kind: 'restoring' })
    setArchiveActionError(result.id)
    let restoreFailure: string | undefined
    try {
      const restored =
        item.kind === 'session'
          ? result.sidebarRemoved
            ? await sessionWorkspace.setSidebarHidden(item.id, false, hostKey)
            : await sessionWorkspace.restore(item.id, hostKey, (code, error) => {
                restoreFailure = error.messageKey
                  ? localizeAppError(error, tKey, t)
                  : code === 'UNCERTAIN'
                    ? restoreError
                    : t('conversation.archive.restore_failed')
                return true
              })
          : isRemote && targetRemoteHostId
            ? await (async () => {
                const res = await window.pact.restoreProject(item.id, hostKey)
                if (!res.ok) return false
                remoteContext?.onRemoteProjectsChanged(targetRemoteHostId, res.value.projects)
                if (
                  remoteSnap ||
                  remoteContext?.isRemoteHostExpanded?.(targetRemoteHostId) ||
                  remoteContext?.remoteHostId === targetRemoteHostId ||
                  remoteContext?.activeHostKey === hostKey
                ) {
                  void remoteContext?.onRefreshRemoteCatalog?.(targetRemoteHostId)
                }
                return true
              })()
            : await projectCatalog.restore(item.id)
      if (!restored) {
        setArchiveActionError(result.id, restoreFailure ?? restoreError)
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
        if (!isRemote && !remoteContext?.isRemoteActive) {
          requestSessionLocation(item.projectId, item.id)
        }
      } else {
        onProjectRestored(item.id, hostKey)
      }
      if (!archiveResultsRef.current.length) settingsButtonRef.current?.focus()
    } catch {
      setArchiveActionError(result.id, restoreError)
    } finally {
      archiveBusyRef.current = false
      setArchiveAction(undefined)
    }
  }

  const requestDeleteSession = async (sessionId: string, targetHostKey?: string): Promise<void> => {
    if (archiveBusyRef.current || typeof window.pact?.prepareDeleteSession !== 'function') return
    const resolvedHostKey =
      targetHostKey ??
      (sessionWorkspace.catalog?.sessions.some((s) => s.id === sessionId)
        ? 'local'
        : remoteContext?.remoteHostId &&
            remoteContext.remoteSessions.some((s) => s.id === sessionId)
          ? `remote:${remoteContext.remoteHostId}`
          : remoteContext?.isRemoteActive
            ? remoteContext.activeHostKey
            : 'local')
    archiveBusyRef.current = true
    setDeleteError(undefined)
    setDeleteTargetHostKey(resolvedHostKey)
    try {
      const result = await window.pact.prepareDeleteSession({
        operationId: crypto.randomUUID(),
        sessionId,
        ...(resolvedHostKey !== 'local' ? { targetHostKey: resolvedHostKey } : {}),
      })
      if (!result.ok) {
        showError(formatLocalizedError(result.error, tKey, t('delete_session.error.prepare')))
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
        .cancelWorkspaceArchive({
          operationId: deletePreview.operationId,
          ...(deleteTargetHostKey !== 'local' ? { targetHostKey: deleteTargetHostKey } : {}),
        })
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
    const hostKey = deleteTargetHostKey
    const selectionEpoch = userSelectionEpochRef.current
    archiveStoppingRef.current = true
    setDeleteBusy(true)
    setDeleteError(undefined)
    try {
      const result = await window.pact.confirmDeleteSession({
        operationId: preview.operationId,
        sessionId: preview.sessionId,
        ...(hostKey !== 'local' ? { targetHostKey: hostKey } : {}),
        ...(worktreeDisposition ? { worktreeDisposition } : {}),
      })
      if (!result.ok) {
        setDeleteError(formatLocalizedError(result.error, tKey, t('delete_session.error.confirm')))
        if (result.error.code === 'UNCERTAIN' && hostKey === 'local') {
          sessionWorkspace.retry()
        }
        return
      }
      const receipt = result.value
      if (hostKey.startsWith('remote:')) {
        remoteContext?.onRemoteSessionDeleted(
          {
            sessionId: receipt.sessionId,
            projectId: receipt.projectId,
            dissolvedGroupId: receipt.dissolvedGroupId,
            groupRevision: receipt.groupRevision,
          },
          hostKey.slice('remote:'.length),
        )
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
      queryClient.removeQueries({
        queryKey: conversationQueryKeys.session(receipt.sessionId, hostKey),
      })
      const sideChatScopePrefix = `${hostKey}:${receipt.sessionId}`
      queryClient.removeQueries({
        predicate: (query) =>
          query.queryKey[0] === 'conversation' &&
          (query.queryKey[1] === sideChatScopePrefix ||
            (query.queryKey[1] === hostKey && query.queryKey[2] === receipt.sessionId)),
      })
      if (hostKey === (remoteContext?.activeHostKey ?? 'local')) {
        queryClient.removeQueries({
          queryKey: sessionWorkspaceQueryKeys.settings(receipt.sessionId),
        })
        purgeSideChatCaches({ sessionId: receipt.sessionId })
      }
      // Permanent deletion never enters ArchiveNotice undo history; drop any stale notice for this session.
      updateArchiveResults((current) =>
        current.filter(
          (entry) =>
            !(
              (entry.hostKey ?? 'local') === hostKey &&
              entry.item.kind === 'session' &&
              entry.item.id === receipt.sessionId
            ),
        ),
      )
      setDeletePreview(undefined)
      setDeleteError(undefined)
      archiveBusyRef.current = false
      if (selectionEpoch === userSelectionEpochRef.current) {
        onSessionArchived(receipt.sessionId, receipt.projectId, hostKey)
      }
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
