// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  DesktopBridge,
  NativePermissionDecision,
  SessionControlActionSummary,
} from '@pact/contracts'

import { LocaleProvider } from '../../i18n/LocaleProvider'
import { LinkedChildPermissionDock } from './LinkedChildPermissionDock'
import { LinkedWorktreeDetailPanel } from './LinkedWorktreeDetailPanel'
import { SessionControlReceiptList } from './SessionControlReceiptRow'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function makeLinkedAction(
  overrides: Partial<SessionControlActionSummary> = {},
): SessionControlActionSummary {
  const now = '2026-12-09T09:30:00.000Z'
  return {
    id: '11111111-1111-4111-8111-111111111111',
    sourceSessionId: '22222222-2222-4222-8222-222222222222',
    sourceRunId: '33333333-3333-4333-8333-333333333333',
    sourceMessageId: '44444444-4444-4444-8444-444444444444',
    kind: 'create_session',
    status: 'completed',
    targetProjectId: '55555555-5555-4555-8555-555555555555',
    targetProjectName: 'Pact Core',
    targetSessionId: '66666666-6666-4666-8666-666666666666',
    targetSessionTitle: 'OAuth Token Rotation',
    crossProject: false,
    summary: {
      messagePreview: 'Implement refresh token generation rotation.',
      worktreeAttached: true,
      worktreeBranch: 'feat/oauth-refresh',
    },
    hopDepth: 1,
    deliveredMessageId: null,
    replyToCaller: true,
    liveTarget: {
      status: 'idle',
      activity: { state: 'idle' },
      leadAgentId: 'claude',
      leadModel: 'claude-sonnet-4-5',
      worktreeBranch: 'feat/oauth-refresh',
      worktreeBaseRef: 'main',
      latestRunStatus: 'completed',
      diffStats: { additions: 13, deletions: 2, filesChanged: 1 },
      latestSummary: 'Updated src/auth/token-store.ts with family revocation.',
      canSteer: false,
    },
    createdAt: now,
    ...overrides,
  }
}

describe('Phase 3 Linked Worktree & Child Approval UI', () => {
  it('renders live worktree cards with branch pill, diff stats, status badge, and opens right-pane inspection on click', () => {
    const onInspect = vi.fn<(action: SessionControlActionSummary) => void>()
    const completedAction = makeLinkedAction()
    const approvalAction = makeLinkedAction({
      id: '77777777-7777-4777-8777-777777777777',
      targetSessionId: '88888888-8888-4888-8888-888888888888',
      targetSessionTitle: 'Billing Retry Worker',
      summary: { worktreeAttached: true, worktreeBranch: 'feat/billing-retry' },
      liveTarget: {
        status: 'building',
        activity: { state: 'agent_working', agentId: 'codex' },
        leadAgentId: 'codex',
        worktreeBranch: 'feat/billing-retry',
        latestRunStatus: 'running',
        pendingPermission: {
          permissionId: '99999999-9999-4999-8999-999999999999',
          operationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          agentId: 'codex',
          kind: 'approval',
          title: 'Run billing test command',
          detail: 'pnpm test billing',
        },
        canSteer: true,
      },
    })

    const view = render(
      <LocaleProvider>
        <SessionControlReceiptList
          actions={[completedAction, approvalAction]}
          selectedActionId={completedAction.id}
          onInspectWorktree={onInspect}
        />
      </LocaleProvider>,
    )

    expect(view.getByText('OAuth Token Rotation')).toBeTruthy()
    expect(view.getByText('feat/oauth-refresh')).toBeTruthy()
    expect(view.getByText('+13')).toBeTruthy()
    expect(view.getByText('-2')).toBeTruthy()
    expect(view.getByText('Done')).toBeTruthy()
    expect(view.getByText('Needs approval')).toBeTruthy()

    const billingCard = view.container.querySelector(
      '[data-pact-linked-worktree-card="88888888-8888-4888-8888-888888888888"]',
    )
    expect(billingCard).toBeTruthy()
    fireEvent.click(billingCard!)
    expect(onInspect).toHaveBeenCalledWith(approvalAction)
  })

  it('approves and denies pending child permissions from LinkedChildPermissionDock above the Composer', async () => {
    const onRespond = vi
      .fn<
        (
          operationId: string,
          permissionId: string,
          decision: NativePermissionDecision,
        ) => Promise<boolean>
      >()
      .mockResolvedValue(true)
    const onInspect = vi.fn<(action: SessionControlActionSummary) => void>()

    const action = makeLinkedAction({
      targetSessionTitle: 'Billing Retry Worker',
      liveTarget: {
        status: 'building',
        activity: { state: 'agent_working', agentId: 'codex' },
        leadAgentId: 'codex',
        worktreeBranch: 'feat/billing-retry',
        pendingPermission: {
          permissionId: '99999999-9999-4999-8999-999999999999',
          operationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          agentId: 'codex',
          kind: 'approval',
          title: 'Run billing test command',
          detail: 'pnpm --filter @pact/billing test',
          actions: [
            { id: 'allow', label: 'Approve once', kind: 'allow' },
            { id: 'deny', label: 'Deny', kind: 'decline' },
          ],
        },
        canSteer: true,
      },
    })

    const view = render(
      <LocaleProvider>
        <LinkedChildPermissionDock
          action={action}
          pendingPermission={action.liveTarget!.pendingPermission!}
          onRespond={onRespond}
          onInspect={onInspect}
        />
      </LocaleProvider>,
    )

    expect(view.getByText('pnpm --filter @pact/billing test')).toBeTruthy()
    fireEvent.click(view.container.querySelector('[data-pact-linked-child-approve]')!)
    await waitFor(() =>
      expect(onRespond).toHaveBeenCalledWith(
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        '99999999-9999-4999-8999-999999999999',
        'allow',
      ),
    )

    fireEvent.click(view.container.querySelector('[data-pact-linked-child-deny]')!)
    await waitFor(() =>
      expect(onRespond).toHaveBeenCalledWith(
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        '99999999-9999-4999-8999-999999999999',
        'deny',
      ),
    )
  })

  it('requires two-step confirmation for rule/confirmation-gated actions in LinkedChildPermissionDock', async () => {
    const onRespond = vi
      .fn<
        (
          operationId: string,
          permissionId: string,
          decision: NativePermissionDecision,
        ) => Promise<boolean>
      >()
      .mockResolvedValue(true)

    const action = makeLinkedAction({
      targetSessionTitle: 'Billing Retry Worker',
      liveTarget: {
        status: 'building',
        activity: { state: 'agent_working', agentId: 'codex' },
        leadAgentId: 'codex',
        worktreeBranch: 'feat/billing-retry',
        pendingPermission: {
          permissionId: '99999999-9999-4999-8999-999999999998',
          operationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab',
          agentId: 'codex',
          kind: 'approval',
          title: 'Allow persistent rule',
          detail: 'pnpm test',
          actions: [
            {
              id: 'allow_rule',
              label: 'Always allow',
              kind: 'rule',
              confirmation: 'Grant persistent command rule for this workspace?',
            },
            { id: 'deny', label: 'Deny', kind: 'decline' },
          ],
        },
        canSteer: true,
      },
    })

    const view = render(
      <LocaleProvider>
        <LinkedChildPermissionDock
          action={action}
          pendingPermission={action.liveTarget!.pendingPermission!}
          onRespond={onRespond}
        />
      </LocaleProvider>,
    )

    fireEvent.click(view.container.querySelector('[data-pact-linked-child-approve]')!)
    expect(onRespond).not.toHaveBeenCalled()
    expect(view.getByText('Grant persistent command rule for this workspace?')).toBeTruthy()
    fireEvent.click(view.container.querySelector('[data-pact-linked-child-confirm]')!)
    await waitFor(() =>
      expect(onRespond).toHaveBeenCalledWith(
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab',
        '99999999-9999-4999-8999-999999999998',
        'allow_rule',
      ),
    )
  })

  it('loads diff preview and submits mid-run Steer instructions from LinkedWorktreeDetailPanel', async () => {
    const basePatch = {
      sessionId: '66666666-6666-4666-8666-666666666666',
      version: 'conversation-patch-v1' as const,
      observation: { incarnation: '11111111-1111-4111-8111-111111111112', sequence: 1 },
      session: {
        id: '66666666-6666-4666-8666-666666666666',
        title: 'Billing Retry Worker',
        titleSource: 'user' as const,
        hasUnread: false,
        updatedAt: '2026-12-09T09:31:00.000Z',
        status: 'building' as const,
        activity: { state: 'agent_working' as const, agentId: 'codex' as const },
        settingsRevision: 1,
      },
      messages: [],
      runs: [],
      activities: [],
      activityStates: [],
    }
    const sendConversationMessage = vi
      .fn<DesktopBridge['sendConversationMessage']>()
      .mockResolvedValue({
        ok: true,
        value: {
          ...basePatch,
          queue: {
            enabled: true,
            revision: 4,
            input: {
              id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
              revision: 4,
              recipient: 'codex',
              workflowCommand: false,
              state: 'queued',
              preview: 'Add jitter to retry backoff',
              imageCount: 0,
              commentCount: 0,
              skillCount: 0,
            },
          },
        },
      })
    const steerQueuedConversationMessage = vi
      .fn<DesktopBridge['steerQueuedConversationMessage']>()
      .mockResolvedValue({
        ok: true,
        value: basePatch,
      })
    const readWorkingTreeDiff = vi
      .fn<NonNullable<DesktopBridge['readWorkingTreeDiff']>>()
      .mockResolvedValue({
        ok: true,
        value: {
          sessionId: '66666666-6666-4666-8666-666666666666',
          gitSupported: true,
          branchName: 'feat/billing-retry',
          headCommitOid: 'a'.repeat(40),
          fileCount: 1,
          additions: 4,
          deletions: 1,
          files: [
            {
              path: 'src/api/billing.ts',
              previousPath: null,
              kind: 'modified',
              before: { hash: 'b'.repeat(64), bytes: 20, mode: 0o100644 },
              after: { hash: 'c'.repeat(64), bytes: 40, mode: 0o100644 },
              additions: 4,
              deletions: 1,
              hidden: false,
              reason: null,
            },
          ],
          nextPath: null,
          unavailableReason: null,
        },
      })
    const readWorkingTreeDiffFile = vi
      .fn<NonNullable<DesktopBridge['readWorkingTreeDiffFile']>>()
      .mockImplementation(async (input) => ({
        ok: true,
        value: {
          status: 'available',
          changeSetId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
          side: input.side,
          patchCount: 0,
          file: {
            sessionId: input.sessionId,
            relativePath: input.path,
            absolutePath: `/tmp/pact-core/${input.path}`,
            content:
              input.side === 'before'
                ? 'export const retries = 1\n'
                : 'export const retries = 3\nexport const jitter = true\n',
            contentHash: 'd'.repeat(64),
            lineCount: 2,
            updatedAt: '2026-12-09T09:31:00.000Z',
          },
        },
      }))

    vi.stubGlobal('pact', {
      readWorkingTreeDiff,
      readWorkingTreeDiffFile,
      sendConversationMessage,
      steerQueuedConversationMessage,
      inspectWorktreeDelivery: vi
        .fn<NonNullable<DesktopBridge['inspectWorktreeDelivery']>>()
        .mockResolvedValue({ ok: false, error: { code: 'CONFLICT', message: 'busy' } }),
    })

    const onClose = vi.fn<() => void>()
    const onNotice = vi.fn<(message: string) => void>()
    const runningAction = makeLinkedAction({
      targetSessionTitle: 'Billing Retry Worker',
      liveTarget: {
        status: 'building',
        activity: { state: 'agent_working', agentId: 'codex' },
        leadAgentId: 'codex',
        worktreeBranch: 'feat/billing-retry',
        latestRunStatus: 'running',
        canSteer: true,
      },
    })

    const view = render(
      <LocaleProvider>
        <LinkedWorktreeDetailPanel action={runningAction} onClose={onClose} onNotice={onNotice} />
      </LocaleProvider>,
    )

    await waitFor(() => expect(view.getByText('src/api/billing.ts')).toBeTruthy())
    await waitFor(() => expect(view.getByText('+ export const jitter = true')).toBeTruthy())

    const input = view.container.querySelector<HTMLInputElement>(
      '[data-pact-linked-worktree-steer-input]',
    )!
    fireEvent.change(input, { target: { value: 'Add jitter to retry backoff' } })
    fireEvent.click(view.container.querySelector('[data-pact-linked-worktree-steer-submit]')!)

    await waitFor(() => expect(sendConversationMessage).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(steerQueuedConversationMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: '66666666-6666-4666-8666-666666666666',
          inputId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          expectedRevision: 4,
        }),
      ),
    )
    // M4: closed-loop steer success no longer triggers a redundant global toast.
    expect(onNotice).not.toHaveBeenCalled()
  })

  it('renders inline enter_worktree receipt collapsed and expanded without any auto-continued badge or open-session link', () => {
    const enterWorktreeAction: SessionControlActionSummary = {
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      sourceSessionId: '22222222-2222-4222-8222-222222222222',
      sourceRunId: '33333333-3333-4333-8333-333333333333',
      sourceMessageId: null,
      kind: 'enter_worktree',
      status: 'completed',
      targetProjectId: '55555555-5555-4555-8555-555555555555',
      targetProjectName: 'Pact Core',
      targetSessionId: null,
      targetSessionTitle: 'feat/post-qa-branch',
      crossProject: false,
      summary: {
        worktreeId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        worktreeAttached: true,
        worktreeBranch: 'feat/post-qa-branch',
        worktreeBaseRef: 'dev',
        copiedDirtyFileCount: 3,
        promotionSource: 'user',
      },
      hopDepth: 0,
      deliveredMessageId: null,
      createdAt: '2026-12-26T00:00:00.000Z',
    }

    const view = render(
      <LocaleProvider>
        <SessionControlReceiptList actions={[enterWorktreeAction]} />
      </LocaleProvider>,
    )

    expect(view.getByText('Switched to worktree')).toBeTruthy()
    expect(view.getByText('feat/post-qa-branch')).toBeTruthy()
    expect(view.getByText('from dev · 3 changes carried over')).toBeTruthy()
    expect(view.queryByText(/auto-continued|已自动续跑/i)).toBeNull()

    // Expand row
    fireEvent.click(view.getByText('Switched to worktree'))
    expect(view.getByText('Conversation context carries over automatically.')).toBeTruthy()
    expect(view.getByText('· 3 changes carried over')).toBeTruthy()
    expect(view.queryByText('Open session')).toBeNull()
  })

  it('renders inline exit_worktree receipt collapsed by default with zero status badge and expands cleanly', () => {
    const exitWorktreeAction: SessionControlActionSummary = {
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      sourceSessionId: '22222222-2222-4222-8222-222222222222',
      sourceRunId: '33333333-3333-4333-8333-333333333333',
      sourceMessageId: null,
      kind: 'exit_worktree',
      status: 'completed',
      targetProjectId: '55555555-5555-4555-8555-555555555555',
      targetProjectName: 'Pact Core',
      targetSessionId: null,
      targetSessionTitle: 'feature/worktree-handoff',
      crossProject: false,
      summary: {
        worktreeId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        worktreeAttached: false,
        worktreeBranch: 'pact/wt-20261226-8fe2f4',
        worktreeBaseRef: 'feature/worktree-handoff',
        mainBranch: 'feature/worktree-handoff',
        worktreeExitDisposition: 'removed',
        promotionSource: 'user',
      },
      hopDepth: 0,
      deliveredMessageId: null,
      createdAt: '2026-12-26T00:00:00.000Z',
    }

    const view = render(
      <LocaleProvider>
        <SessionControlReceiptList actions={[exitWorktreeAction]} />
      </LocaleProvider>,
    )

    expect(view.getByText('Switched back to Main')).toBeTruthy()
    expect(view.getByText('feature/worktree-handoff')).toBeTruthy()
    expect(view.getByText('Worktree folder removed · from pact/wt-20261226-8fe2f4')).toBeTruthy()
    // Collapsed by default and zero status badge
    expect(
      view.queryByText('Conversation context carries over automatically to the Main directory.'),
    ).toBeNull()
    expect(view.queryByText(/auto-continued|已自动续跑/i)).toBeNull()

    fireEvent.click(view.getByText('Switched back to Main'))
    expect(
      view.getByText('Conversation context carries over automatically to the Main directory.'),
    ).toBeTruthy()
    expect(view.getByText('Worktree · pact/wt-20261226-8fe2f4')).toBeTruthy()
  })
})
