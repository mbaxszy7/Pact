// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  defaultBuiltInSessionAdvisorRole,
  type CollaborationSession,
  type DesktopBridge,
  type LocaleSnapshot,
  type SessionDeletePreview,
} from '@pact/contracts'

import { LocaleProvider } from '../../i18n/LocaleProvider'
import { sessionWorkspaceQueryKeys } from '../../query-client'
import { DeleteSessionConfirmation } from './DeleteSessionConfirmation'
import { removeDeletedSession, type SessionCatalogCache } from './session-catalog-cache'

beforeEach(() => {
  // jsdom lacks HTMLDialogElement.prototype.showModal / close
  HTMLDialogElement.prototype.showModal = vi.fn<() => void>(
    function showModal(this: HTMLDialogElement) {
      this.setAttribute('open', '')
    },
  )
  HTMLDialogElement.prototype.close = vi.fn<() => void>(function close(this: HTMLDialogElement) {
    this.removeAttribute('open')
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function stubLocale(locale: 'en' | 'zh-Hans'): void {
  const snapshot: LocaleSnapshot = {
    requested: { preference: locale, revision: 1 },
    effective: { locale, systemLocale: locale, direction: 'ltr', revision: 1 },
  }
  vi.stubGlobal('pact', {
    onLocaleChanged: vi.fn<DesktopBridge['onLocaleChanged']>(() => () => undefined),
    getLocaleSettings: vi.fn<DesktopBridge['getLocaleSettings']>(async () => ({
      ok: true,
      value: snapshot,
    })),
    updateLocaleSettings: vi.fn<DesktopBridge['updateLocaleSettings']>(async () => ({
      ok: true,
      value: snapshot,
    })),
  })
}

const basePreview: SessionDeletePreview = {
  operationId: '11111111-1111-4111-8111-111111111111',
  sessionId: '22222222-2222-4222-8222-222222222222',
  projectId: '33333333-3333-4333-8333-333333333333',
  title: 'Billing Migration',
  sideChatCount: 2,
  tasks: [],
  worktree: {
    id: '44444444-4444-4444-8444-444444444444',
    branchName: 'pact/feat-billing-v2',
    baseRef: 'main',
    canonicalPath: '/tmp/pact-billing-wt',
    status: 'active',
    dirtyFileCount: 2,
    aheadCommitCount: 1,
  },
  expiresAt: '2099-01-01T00:00:00.000Z',
}

describe('DeleteSessionConfirmation', () => {
  it('focuses Cancel by default, defaults worktree disposition to keep, and passes chosen disposition on confirm', async () => {
    stubLocale('en')
    const onCancel = vi.fn<() => void>()
    const onConfirm = vi.fn<(disposition?: 'keep' | 'remove') => void>()

    render(
      <LocaleProvider>
        <DeleteSessionConfirmation
          preview={basePreview}
          busy={false}
          onCancel={onCancel}
          onConfirm={onConfirm}
        />
      </LocaleProvider>,
    )

    await waitFor(() => {
      expect(screen.getByText('Delete session permanently?')).toBeTruthy()
    })

    const cancelBtn = screen.getByRole('button', { name: 'Cancel' })
    expect(document.activeElement).toBe(cancelBtn)
    expect(screen.getByText(/2 side chats/u)).toBeTruthy()
    expect(screen.getByText(/External CLI files on disk are not modified/u)).toBeTruthy()

    // Default confirm passes 'keep'
    fireEvent.click(screen.getByRole('button', { name: 'Delete permanently' }))
    expect(onConfirm).toHaveBeenLastCalledWith('keep')

    // Selecting remove radio switches CTA and passes 'remove'
    const removeRadio = screen.getByDisplayValue('remove')
    fireEvent.click(removeRadio)
    fireEvent.click(screen.getByRole('button', { name: 'Delete & remove worktree' }))
    expect(onConfirm).toHaveBeenLastCalledWith('remove')
  })

  it('renders localized zh-Hans warning and locks Cancel/Escape while busy', async () => {
    stubLocale('zh-Hans')
    const onCancel = vi.fn<() => void>()
    const onConfirm = vi.fn<(disposition?: 'keep' | 'remove') => void>()

    render(
      <LocaleProvider>
        <DeleteSessionConfirmation
          preview={basePreview}
          busy={true}
          onCancel={onCancel}
          onConfirm={onConfirm}
        />
      </LocaleProvider>,
    )

    await waitFor(() => {
      expect(screen.getByText('正在永久删除会话…')).toBeTruthy()
    })
    const cancelBtn = screen.getByRole<HTMLButtonElement>('button', { name: '取消' })
    expect(cancelBtn.disabled).toBe(true)
    const dialog = document.querySelector('dialog')!
    fireEvent(dialog, new Event('cancel', { cancelable: true }))
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('hides confirm CTA when blockedReason is present', async () => {
    stubLocale('en')
    render(
      <LocaleProvider>
        <DeleteSessionConfirmation
          preview={{
            ...basePreview,
            blockedReason: 'Wait for active fork to finish.',
          }}
          busy={false}
          onCancel={vi.fn<() => void>()}
          onConfirm={vi.fn<(disposition?: 'keep' | 'remove') => void>()}
        />
      </LocaleProvider>,
    )

    await waitFor(() => {
      expect(screen.getByText('Can’t delete right now')).toBeTruthy()
    })
    expect(screen.getByText('Wait for active fork to finish.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Delete/u })).toBeNull()
  })
})

describe('removeDeletedSession catalog cache helper', () => {
  it('removes deleted session from sessions and all navigation windows, clears hasPinned, and dissolves empty groups', () => {
    const queryClient = new QueryClient()
    const projectId = '33333333-3333-4333-8333-333333333333'
    const sessionId = '22222222-2222-4222-8222-222222222222'
    const otherId = '55555555-5555-4555-8555-555555555555'
    const groupId = '66666666-6666-4666-8666-666666666666'
    const now = '2026-12-08T12:00:00.000Z'

    const makeSession = (id: string, pinned: boolean, grp?: string): CollaborationSession => ({
      id,
      projectId,
      title: id,
      titleSource: 'user',
      status: 'idle',
      activity: { state: 'idle' },
      hasUnread: false,
      settingsRevision: 1,
      settings: {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInSessionAdvisorRole('codex')],
      },
      ...(pinned ? { pinnedAt: now } : {}),
      ...(grp ? { groupId: grp } : {}),
      createdAt: now,
      updatedAt: now,
    })

    const initial: SessionCatalogCache = {
      sessions: [makeSession(sessionId, true, groupId), makeSession(otherId, false)],
      projectPages: {},
      navigation: {
        selectedId: sessionId,
        recentId: sessionId,
        projects: {
          [projectId]: {
            hasGroups: true,
            hasPinned: true,
            revision: 1,
            groups: {
              kind: 'groups',
              projectId,
              revision: 1,
              groups: [
                {
                  id: groupId,
                  projectId,
                  name: 'Solo Group',
                  color: 'blue',
                  creationOrdinal: 1,
                  position: 0,
                  collapsed: false,
                  createdAt: now,
                  updatedAt: now,
                },
              ],
              touched: 1,
            },
            windows: {
              pinned: {
                kind: 'page',
                projectId,
                scope: { kind: 'pinned' },
                revision: 1,
                groupRevision: 1,
                hasGroups: true,
                hasPinned: true,
                ids: [sessionId],
                touched: 1,
              },
              [groupId]: {
                kind: 'page',
                projectId,
                scope: { kind: 'group', groupId },
                revision: 1,
                groupRevision: 1,
                hasGroups: true,
                ids: [sessionId],
                touched: 1,
              },
              ungrouped: {
                kind: 'page',
                projectId,
                scope: { kind: 'ungrouped' },
                revision: 1,
                groupRevision: 1,
                hasGroups: true,
                ids: [otherId],
                touched: 1,
              },
            },
          },
        },
      },
    }

    queryClient.setQueryData(sessionWorkspaceQueryKeys.catalog, initial)
    removeDeletedSession(queryClient, {
      sessionId,
      projectId,
      groupId,
      dissolvedGroupId: groupId,
      groupRevision: 2,
      revision: 3,
    })

    const updated = queryClient.getQueryData<SessionCatalogCache>(
      sessionWorkspaceQueryKeys.catalog,
    )!
    expect(updated.sessions.map((s) => s.id)).toEqual([otherId])
    expect(updated.navigation?.selectedId).toBeUndefined()
    expect(updated.navigation?.recentId).toBeUndefined()
    const navProject = updated.navigation?.projects[projectId]
    expect(navProject?.hasPinned).toBe(false)
    expect(navProject?.hasGroups).toBe(false)
    expect(navProject?.revision).toBe(2)
    expect(navProject?.windows.pinned?.ids).toEqual([])
    expect(navProject?.windows[groupId]).toBeUndefined()
    expect(navProject?.windows.ungrouped?.ids).toEqual([otherId])
  })
})
