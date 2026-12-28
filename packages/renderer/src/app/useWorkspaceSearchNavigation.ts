import type { QueryClient } from '@tanstack/react-query'

import { useRef } from 'react'

import type { CollaborationSession, ProjectCatalogState, WorkspaceSearchHit } from '@pact/contracts'
import type { WorkspaceSearchResolution } from '@pact/contracts'

import { MESSAGE_ANCHOR_TEXT_BASIS } from '@pact/contracts'

import type { SessionCatalogCache } from '../components/workspace/session-catalog-cache'
import type { WorkspacePanelsFlow } from './useWorkspacePanels'

import { acceptSessionCatalogChange } from '../components/workspace/session-catalog-cache'
import { useI18n } from '../i18n/LocaleProvider'
import { projectCatalogQueryKeys, sessionWorkspaceQueryKeys } from '../query-client'

interface ConversationMessageSummary {
  readonly id: string
  readonly runId?: string | undefined
  readonly role: string
}

export interface WorkspaceSearchNavigationDeps {
  queryClient: QueryClient
  selectedSessionId: string | undefined
  selectedSessionIdRef: React.RefObject<string | undefined>
  catalogSessions: readonly CollaborationSession[]
  setArchiveSearchSelection?: (value: WorkspaceSearchResolution | undefined) => void
  isRemoteActive?: boolean | undefined
  residentMessages?: readonly ConversationMessageSummary[] | undefined
  userSelectionEpochRef: React.RefObject<number>
  inspectorNavigationEpochRef?: React.RefObject<number> | undefined
  beginUserSelection: () => number
  bumpInspectorNavigationEpoch: () => void
  selectSession: (
    sessionId: string,
    options?: {
      projectId?: string
      openingId?: string
      native?: boolean
      sidebarHidden?: boolean | undefined
      skipOpenedRecord?: boolean
    },
  ) => void
  panels: Pick<
    WorkspacePanelsFlow,
    | 'clearContextPanels'
    | 'clearInspectionTargets'
    | 'dismissInspectorForMainFocus'
    | 'setMessageNavigation'
    | 'navigateMainMessageTarget'
    | 'openCommentById'
    | 'openProjectFile'
    | 'openSideChatProjectFile'
  >
  clearSessionSettingsState: () => void
  setPreviewBackToSideChatId: (id: string | undefined) => void
  applyResolvedSideChat: (session: CollaborationSession) => void
  showWarning: (message: string) => void
  showToast: (message: string) => void
}

interface OpenedSessionContext {
  targetSessionId: string
  parentSessionId: string
  switched: boolean
  isCurrent: () => boolean
  archived?: boolean
}

function clearStaleTextSelection(): void {
  const selection = typeof window !== 'undefined' ? window.getSelection() : null
  if (selection && !selection.isCollapsed) {
    selection.removeAllRanges()
  }
}

export function useWorkspaceSearchNavigation(
  deps: WorkspaceSearchNavigationDeps,
): (hit: WorkspaceSearchHit) => void {
  const { t } = useI18n()
  const searchNavigationSeqRef = useRef(0)

  const openSessionForSearch = (
    targetSessionId: string,
    isSideChat: boolean,
    seq: number,
    projectId: string,
    afterOpen?: (context: OpenedSessionContext) => void,
  ): void => {
    const isCurrent = (epoch: number, inspectorEpoch: number | undefined): boolean =>
      epoch === deps.userSelectionEpochRef.current &&
      seq === searchNavigationSeqRef.current &&
      (!deps.inspectorNavigationEpochRef ||
        inspectorEpoch === deps.inspectorNavigationEpochRef.current)

    if (!isSideChat && (deps.isRemoteActive || !window.pact.resolveWorkspaceSearchHit)) {
      if (deps.selectedSessionIdRef.current === targetSessionId) {
        const epoch = deps.beginUserSelection()
        const inspectorEpoch = deps.inspectorNavigationEpochRef?.current
        afterOpen?.({
          targetSessionId,
          parentSessionId: targetSessionId,
          switched: false,
          isCurrent: () => isCurrent(epoch, inspectorEpoch),
        })
        return
      }
      const cached = deps.catalogSessions.find(
        (item) =>
          item.id === targetSessionId && item.status !== 'archived' && !item.parentSessionId,
      )
      if (cached) {
        deps.selectSession(cached.id, {
          projectId: cached.projectId,
          sidebarHidden: cached.sidebarHidden,
          ...(deps.isRemoteActive ? { skipOpenedRecord: true } : {}),
        })
        const epoch = deps.userSelectionEpochRef.current
        const inspectorEpoch = deps.inspectorNavigationEpochRef?.current
        afterOpen?.({
          targetSessionId: cached.id,
          parentSessionId: cached.id,
          switched: true,
          isCurrent: () => isCurrent(epoch, inspectorEpoch),
        })
        return
      }
      if (deps.isRemoteActive) {
        deps.showWarning(t('search.nav.session_unavailable'))
        return
      }
    }

    if (deps.isRemoteActive) {
      deps.showWarning(t('search.nav.side_chat_unavailable'))
      return
    }

    const epoch = deps.beginUserSelection()
    const resolveInspectorEpoch = deps.inspectorNavigationEpochRef?.current
    void (async () => {
      const searchResolution = await window.pact
        .resolveWorkspaceSearchHit?.({
          projectId,
          sessionId: targetSessionId,
        })
        .catch(() => undefined)
      const resolved = window.pact.resolveWorkspaceSearchHit
        ? searchResolution?.ok
          ? { ok: true as const, value: searchResolution.value.change }
          : searchResolution
        : await window.pact
            .resolveNativeSession({ sessionId: targetSessionId })
            .catch(() => undefined)
      if (!isCurrent(epoch, resolveInspectorEpoch)) return
      if (!resolved || !resolved.ok || !('session' in resolved.value)) {
        deps.showWarning(t('search.nav.session_unavailable'))
        return
      }
      const sideChat = resolved.value.resolvedSideChat
      const archived =
        resolved.value.session.status === 'archived' || sideChat?.status === 'archived'
      if (archived && !searchResolution?.ok) {
        deps.showWarning(
          t(isSideChat ? 'search.nav.side_chat_unavailable' : 'search.nav.session_unavailable'),
        )
        return
      }
      if (!archived) acceptSessionCatalogChange(deps.queryClient, resolved.value)
      const accepted = archived
        ? resolved.value.session
        : deps.queryClient
            .getQueryData<SessionCatalogCache>(sessionWorkspaceQueryKeys.catalog)
            ?.sessions.find((session) => session.id === resolved.value.session.id)
      const projects = deps.queryClient.getQueryData<ProjectCatalogState>(
        projectCatalogQueryKeys.catalog,
      )
      if (
        !accepted ||
        (projects && !projects.projects.some((project) => project.id === accepted.projectId))
      ) {
        deps.showWarning(t('app.notice.session_unavailable'))
        return
      }

      if (sideChat || isSideChat) {
        if (!sideChat) {
          deps.showWarning(t('search.nav.side_chat_unavailable'))
          return
        }
        const switched = deps.selectedSessionIdRef.current !== accepted.id
        if (switched) {
          deps.selectSession(accepted.id, {
            projectId: accepted.projectId,
            native: true,
            sidebarHidden: accepted.sidebarHidden,
            skipOpenedRecord: true,
          })
        } else {
          deps.bumpInspectorNavigationEpoch()
          deps.panels.clearContextPanels({ clearMessageNavigation: true })
          deps.panels.clearInspectionTargets()
          deps.clearSessionSettingsState()
          deps.setPreviewBackToSideChatId(undefined)
        }
        deps.setArchiveSearchSelection?.(
          archived && searchResolution?.ok ? searchResolution.value : undefined,
        )
        deps.applyResolvedSideChat(sideChat)
        const postOpenInspectorEpoch = deps.inspectorNavigationEpochRef?.current
        afterOpen?.({
          targetSessionId: sideChat.id,
          parentSessionId: accepted.id,
          switched,
          archived,
          isCurrent: () => isCurrent(epoch, postOpenInspectorEpoch),
        })
        return
      }

      const switched = deps.selectedSessionIdRef.current !== accepted.id
      if (switched) {
        deps.selectSession(accepted.id, {
          projectId: accepted.projectId,
          native: true,
          sidebarHidden: accepted.sidebarHidden,
          ...(archived ? { skipOpenedRecord: true } : {}),
        })
      }
      deps.setArchiveSearchSelection?.(
        archived && searchResolution?.ok ? searchResolution.value : undefined,
      )
      const postOpenInspectorEpoch = deps.inspectorNavigationEpochRef?.current
      afterOpen?.({
        targetSessionId: accepted.id,
        parentSessionId: accepted.id,
        switched,
        archived,
        isCurrent: () => isCurrent(epoch, postOpenInspectorEpoch),
      })
    })()
  }

  return (hit: WorkspaceSearchHit): void => {
    const seq = ++searchNavigationSeqRef.current
    if (hit.kind === 'message' || hit.kind === 'comment' || hit.kind === 'review_finding') {
      clearStaleTextSelection()
    }

    if (hit.kind === 'session') {
      if (hit.sessionId) {
        const isSideChat = Boolean(hit.parentSessionId)
        openSessionForSearch(hit.sessionId, isSideChat, seq, hit.projectId, ({ switched }) => {
          if (!isSideChat) {
            if (!switched) {
              deps.bumpInspectorNavigationEpoch()
              deps.clearSessionSettingsState()
            }
            deps.panels.dismissInspectorForMainFocus({ clearMessageNavigation: true })
          }
        })
      }
      return
    }

    if (hit.kind === 'message') {
      if (!hit.sessionId) return
      openSessionForSearch(
        hit.sessionId,
        Boolean(hit.parentSessionId),
        seq,
        hit.projectId,
        ({ targetSessionId, switched, isCurrent }) => {
          if (!hit.messageId) return
          if (hit.parentSessionId) {
            deps.panels.setMessageNavigation({
              sessionId: targetSessionId,
              navigationId: crypto.randomUUID(),
              messageId: hit.messageId,
              startOffset: 0,
              endOffset: 0,
              textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
            })
            return
          }
          deps.panels.navigateMainMessageTarget(
            targetSessionId,
            {
              messageId: hit.messageId,
              startOffset: 0,
              endOffset: 0,
              textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
            },
            { expectSessionSwitch: switched, dismissPanels: true, isCurrent },
          )
        },
      )
      return
    }

    if (hit.kind === 'comment') {
      if (!hit.sessionId) return
      const commentId = hit.id.startsWith('comment:') ? hit.id.slice('comment:'.length) : undefined
      openSessionForSearch(
        hit.sessionId,
        Boolean(hit.parentSessionId),
        seq,
        hit.projectId,
        ({ targetSessionId, parentSessionId, switched, isCurrent, archived }) => {
          if (commentId) {
            deps.panels.openCommentById(targetSessionId, commentId, {
              expectedParentSessionId: parentSessionId,
              expectSessionSwitch: switched,
              dismissPanels: true,
              isCurrent,
              onOpenCutoffSideChat: (sideChatId, onOpened) => {
                openSessionForSearch(
                  sideChatId,
                  true,
                  seq,
                  hit.projectId,
                  ({ targetSessionId: resolvedId }) => {
                    onOpened(resolvedId)
                  },
                )
              },
            })
            return
          }
          if (hit.filePath && !archived) {
            const target = {
              path: hit.filePath,
              ...(hit.line ? { lineStart: hit.line, lineEnd: hit.line, clampLineRange: true } : {}),
            }
            deps.panels.clearInspectionTargets()
            if (hit.parentSessionId) {
              deps.panels.openSideChatProjectFile(target, targetSessionId)
            } else {
              deps.panels.openProjectFile(target, targetSessionId)
            }
            return
          }
          if (hit.messageId) {
            if (hit.parentSessionId) {
              deps.panels.setMessageNavigation({
                sessionId: targetSessionId,
                navigationId: crypto.randomUUID(),
                messageId: hit.messageId,
                startOffset: 0,
                endOffset: 0,
                textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
              })
            } else {
              deps.panels.navigateMainMessageTarget(
                targetSessionId,
                {
                  messageId: hit.messageId,
                  startOffset: 0,
                  endOffset: 0,
                  textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
                },
                { expectSessionSwitch: switched, dismissPanels: true, isCurrent },
              )
            }
          }
        },
      )
      return
    }

    if (hit.kind === 'plan') {
      if (!hit.sessionId) return
      openSessionForSearch(
        hit.sessionId,
        false,
        seq,
        hit.projectId,
        ({ targetSessionId, switched, isCurrent }) => {
          if (!hit.runId) return
          void (async () => {
            const response = await window.pact
              .getConversation({
                scope: 'collaboration',
                projection: 'plan',
                sessionId: targetSessionId,
                runId: hit.runId,
              })
              .catch(() => undefined)
            if (!isCurrent()) return
            const view =
              response?.ok && response.value.scope === 'collaboration'
                ? response.value.view
                : undefined
            if (
              !view?.task?.planReference ||
              !view.planSource ||
              view.planSource.runId !== hit.runId
            ) {
              deps.showToast(t('search.nav.plan_unavailable'))
              return
            }
            if (!switched) {
              deps.bumpInspectorNavigationEpoch()
              deps.clearSessionSettingsState()
              deps.panels.dismissInspectorForMainFocus({
                clearMessageNavigation: false,
                closePlanOverlay: false,
              })
            }
            deps.panels.setMessageNavigation({
              sessionId: targetSessionId,
              navigationId: crypto.randomUUID(),
              messageId: view.planSource.messageId,
              startOffset: 0,
              endOffset: 0,
              textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
              plan: {
                runId: view.planSource.runId,
                version: view.task.planReference.version,
              },
            })
          })()
        },
      )
      return
    }

    if (hit.kind === 'review_finding') {
      if (!hit.sessionId) return
      openSessionForSearch(
        hit.sessionId,
        false,
        seq,
        hit.projectId,
        ({ targetSessionId, switched, isCurrent, archived }) => {
          if (hit.filePath && !archived) {
            deps.panels.clearInspectionTargets()
            deps.panels.openProjectFile(
              {
                path: hit.filePath,
                ...(hit.line
                  ? { lineStart: hit.line, lineEnd: hit.line, clampLineRange: true }
                  : {}),
              },
              targetSessionId,
            )
            return
          }
          if (hit.messageId) {
            deps.panels.navigateMainMessageTarget(
              targetSessionId,
              {
                messageId: hit.messageId,
                startOffset: 0,
                endOffset: 0,
                textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
              },
              { expectSessionSwitch: switched, dismissPanels: true, isCurrent },
            )
            return
          }
          if (!hit.runId) return
          if (!switched) {
            const residentMessage =
              deps.residentMessages?.findLast(
                (message) => message.runId === hit.runId && message.role === 'assistant',
              ) ?? deps.residentMessages?.findLast((message) => message.runId === hit.runId)
            if (residentMessage) {
              deps.panels.navigateMainMessageTarget(
                targetSessionId,
                {
                  messageId: residentMessage.id,
                  startOffset: 0,
                  endOffset: 0,
                  textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
                },
                { expectSessionSwitch: false, dismissPanels: true, isCurrent },
              )
              return
            }
          }
          void (async () => {
            const response = await window.pact
              .getConversation({
                scope: 'collaboration',
                sessionId: targetSessionId,
                runId: hit.runId,
              })
              .catch(() => undefined)
            if (!isCurrent()) return
            const sourceMessageId =
              response?.ok && response.value.scope === 'collaboration'
                ? response.value.view.task?.sourceMessageId
                : undefined
            if (sourceMessageId) {
              deps.panels.navigateMainMessageTarget(
                targetSessionId,
                {
                  messageId: sourceMessageId,
                  startOffset: 0,
                  endOffset: 0,
                  textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
                },
                { expectSessionSwitch: switched, dismissPanels: true, isCurrent },
              )
            }
          })()
        },
      )
      return
    }

    if (hit.kind === 'worktree') {
      if (hit.sessionId) {
        openSessionForSearch(hit.sessionId, false, seq, hit.projectId, ({ switched }) => {
          if (!switched) {
            deps.bumpInspectorNavigationEpoch()
            deps.clearSessionSettingsState()
          }
          deps.panels.dismissInspectorForMainFocus({ clearMessageNavigation: true })
        })
      } else {
        deps.showToast(t('search.nav.preserved_branch', { branch: hit.title }))
      }
      return
    }

    if (hit.kind === 'file' && hit.filePath) {
      const filePath = hit.filePath
      const activeId = deps.selectedSessionIdRef.current ?? deps.selectedSessionId
      const currentSession = deps.catalogSessions.find(
        (session) => session.id === activeId && session.status !== 'archived',
      )
      if (currentSession?.projectId === hit.projectId) {
        deps.beginUserSelection()
        deps.panels.clearInspectionTargets()
        deps.panels.openProjectFile({ path: filePath }, currentSession.id)
        return
      }
      const candidate = deps.catalogSessions
        .filter(
          (session) =>
            session.projectId === hit.projectId &&
            session.status !== 'archived' &&
            !session.parentSessionId,
        )
        .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .at(0)
      if (candidate) {
        deps.selectSession(candidate.id, {
          projectId: hit.projectId,
          sidebarHidden: candidate.sidebarHidden,
        })
        deps.panels.openProjectFile({ path: filePath }, candidate.id)
        return
      }
      if (!window.pact?.getSessionCatalog) {
        deps.showToast(t('search.nav.create_session_for_files'))
        return
      }
      const epoch = deps.beginUserSelection()
      const catalogInspectorEpoch = deps.inspectorNavigationEpochRef?.current
      const isCurrent = (): boolean =>
        epoch === deps.userSelectionEpochRef.current &&
        seq === searchNavigationSeqRef.current &&
        (!deps.inspectorNavigationEpochRef ||
          catalogInspectorEpoch === deps.inspectorNavigationEpochRef.current)
      void (async () => {
        const page = await window.pact.getSessionCatalog(hit.projectId).catch(() => undefined)
        if (!isCurrent()) return
        const fallback = page?.ok
          ? page.value.sessions
              .filter(
                (session) =>
                  session.projectId === hit.projectId &&
                  session.status !== 'archived' &&
                  !session.parentSessionId,
              )
              .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
              .at(0)
          : undefined
        if (!fallback) {
          deps.showToast(t('search.nav.create_session_for_files'))
          return
        }
        openSessionForSearch(
          fallback.id,
          false,
          seq,
          hit.projectId,
          ({ targetSessionId, archived }) => {
            if (!archived) deps.panels.openProjectFile({ path: filePath }, targetSessionId)
          },
        )
      })()
    }
  }
}
