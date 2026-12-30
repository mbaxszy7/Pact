// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { DesktopBridge, LocaleSnapshot, SessionSettings } from '@pact/contracts'

import { defaultBuiltInAdvisorRole } from '@pact/contracts'

import { LocaleProvider } from '../../i18n/LocaleProvider'
import { resolveComposerIdlePlaceholder } from './conversation-view-helpers'
import { QueueMessageBar } from './QueueMessageBar'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('QueueMessageBar cross-session pause localization and resume', () => {
  it('renders zh-Hans localized cross-session privilege reason and enables Resume even when queue.enabled is false', async () => {
    const zhLocaleSnapshot: LocaleSnapshot = {
      requested: { preference: 'zh-Hans', revision: 1 },
      effective: { locale: 'zh-Hans', systemLocale: 'zh-Hans', direction: 'ltr', revision: 1 },
    }
    vi.stubGlobal('pact', {
      onLocaleChanged: vi.fn<DesktopBridge['onLocaleChanged']>(() => () => undefined),
      getLocaleSettings: vi.fn<DesktopBridge['getLocaleSettings']>(async () => ({
        ok: true,
        value: zhLocaleSnapshot,
      })),
      updateLocaleSettings: vi.fn<DesktopBridge['updateLocaleSettings']>(async () => ({
        ok: true,
        value: zhLocaleSnapshot,
      })),
    })

    const onResume = vi.fn<() => Promise<boolean>>(async () => true)
    render(
      <LocaleProvider>
        <QueueMessageBar
          queue={{
            enabled: false,
            revision: 3,
            input: {
              id: '11111111-1111-4111-8111-111111111111',
              revision: 3,
              recipient: 'claude',
              preview: 'Run database migration check',
              workflowCommand: false,
              state: 'paused',
              reason:
                'Received from a lower-permission session. Resume in this session when ready.',
              pauseReasonCode: 'cross_session_permission',
              originCrossSession: {
                kind: 'sent',
                sourceSessionId: '22222222-2222-4222-8222-222222222222',
                sourceProjectId: '33333333-3333-4333-8333-333333333333',
                sourceProjectName: 'Core',
                sourceSessionTitle: 'Triage Session',
                sourceRunId: '44444444-4444-4444-8444-444444444444',
                actionId: '55555555-5555-4555-8555-555555555555',
                crossProject: false,
                hopDepth: 1,
              },
              imageCount: 0,
              commentCount: 0,
              skillCount: 0,
            },
          }}
          pending={false}
          disabled={false}
          showSteer={false}
          canSteer={false}
          canResume
          steerUnavailableReason=""
          onSteer={async () => true}
          onEdit={async () => true}
          onRemove={async () => true}
          onResume={onResume}
          onSetEnabled={async () => true}
        />
      </LocaleProvider>,
    )

    await waitFor(() =>
      expect(screen.getByText(/来自低权限会话的消息，确认后点击恢复即可执行。/u)).toBeTruthy(),
    )
    expect(screen.queryByText(/Received from a lower-permission session/u)).toBeNull()

    const resumeButton = screen.getByRole('button', { name: '恢复队列' })
    expect(resumeButton.hasAttribute('disabled')).toBe(false)
    fireEvent.click(resumeButton)
    expect(onResume).toHaveBeenCalledOnce()
  })

  it('displays queued terminal attachment count badge alongside images and comments', async () => {
    const enLocaleSnapshot: LocaleSnapshot = {
      requested: { preference: 'en', revision: 1 },
      effective: { locale: 'en', systemLocale: 'en', direction: 'ltr', revision: 1 },
    }
    vi.stubGlobal('pact', {
      onLocaleChanged: vi.fn<DesktopBridge['onLocaleChanged']>(() => () => undefined),
      getLocaleSettings: vi.fn<DesktopBridge['getLocaleSettings']>(async () => ({
        ok: true,
        value: enLocaleSnapshot,
      })),
      updateLocaleSettings: vi.fn<DesktopBridge['updateLocaleSettings']>(async () => ({
        ok: true,
        value: enLocaleSnapshot,
      })),
    })

    render(
      <LocaleProvider>
        <QueueMessageBar
          queue={{
            enabled: true,
            revision: 1,
            input: {
              id: '11111111-1111-4111-8111-111111111111',
              revision: 1,
              recipient: 'claude',
              preview: '',
              workflowCommand: false,
              state: 'queued',
              imageCount: 0,
              commentCount: 0,
              skillCount: 0,
              terminalCount: 2,
            },
          }}
          pending={false}
          disabled={false}
          showSteer={false}
          canSteer={false}
          canResume={false}
          steerUnavailableReason=""
          onSteer={async () => true}
          onEdit={async () => true}
          onRemove={async () => true}
          onResume={async () => true}
          onSetEnabled={async () => true}
        />
      </LocaleProvider>,
    )

    await waitFor(() => expect(screen.getByText(/2 terminals/u)).toBeTruthy())
  })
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

const sessionSettingsFixture: Pick<SessionSettings, 'lead' | 'roles'> = {
  lead: { agentId: 'codex', model: null, effort: null },
  roles: [
    { ...defaultBuiltInAdvisorRole('agy'), definitionRevision: 1 },
    {
      id: 'role-triage',
      slug: 'triage',
      isBuiltin: false,
      displayName: 'Triage Agent',
      specialty: 'Analyze traces',
      capability: 'read_only',
      writeScope: null,
      agentId: 'claude',
      model: null,
      effort: null,
      speed: 'native',
      instructions: '',
      position: 1,
      definitionRevision: 1,
    },
  ],
}

describe('QueueMessageBar compact floating tray states', () => {
  it('renders dispatching as a single-row inline pill without ghost Steer/Remove buttons and preserves removableDelivery', async () => {
    stubLocale('en')
    const onRemove = vi.fn<() => Promise<boolean>>(async () => true)
    const baseInput = {
      id: '11111111-1111-4111-8111-111111111111',
      revision: 2,
      recipient: 'codex' as const,
      preview: 'Why not delegate trace analysis to @triage?',
      workflowCommand: false,
      state: 'dispatching' as const,
      imageCount: 0,
      commentCount: 0,
      skillCount: 0,
    }

    const { rerender, container } = render(
      <LocaleProvider>
        <QueueMessageBar
          queue={{ enabled: true, revision: 2, input: baseInput }}
          sessionSettings={sessionSettingsFixture}
          pending={false}
          disabled={false}
          showSteer
          canSteer={false}
          steerUnavailableReason=""
          onSteer={async () => true}
          onEdit={async () => true}
          onRemove={onRemove}
          onResume={async () => true}
          onSetEnabled={async () => true}
        />
      </LocaleProvider>,
    )

    await waitFor(() => expect(screen.getByText('Sending message…')).toBeTruthy())
    expect(container.querySelector('[data-pact-surface]')).toBeNull()
    expect(container.querySelector('[data-pact-queue-bar="dispatching"]')).not.toBeNull()
    expect(screen.getByText('Lead')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Steer' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Remove queued message' })).toBeNull()

    rerender(
      <LocaleProvider>
        <QueueMessageBar
          queue={{
            enabled: true,
            revision: 3,
            input: {
              ...baseInput,
              revision: 3,
              delivery: { runId: '22222222-2222-4222-8222-222222222222', canRemove: true },
            },
          }}
          sessionSettings={sessionSettingsFixture}
          pending={false}
          disabled={false}
          showSteer
          canSteer={false}
          steerUnavailableReason=""
          onSteer={async () => true}
          onEdit={async () => true}
          onRemove={onRemove}
          onResume={async () => true}
          onSetEnabled={async () => true}
        />
      </LocaleProvider>,
    )

    const removeButton = screen.getByRole('button', { name: 'Remove queued message' })
    expect(removeButton.hasAttribute('disabled')).toBe(false)
    expect(
      screen.getByText(
        /^The original execution ended with unconfirmed delivery\. You can remove this item from the queue\./u,
      ),
    ).toBeTruthy()
    fireEvent.click(removeButton)
    expect(onRemove).toHaveBeenCalledOnce()
  })

  it('shows @role badge with mismatch sub-row instead of a disabled Steer ghost button, and preserves unknown Check status', async () => {
    stubLocale('en')
    const onCheckStatus = vi.fn<() => Promise<boolean>>(async () => true)

    const { rerender } = render(
      <LocaleProvider>
        <QueueMessageBar
          queue={{
            enabled: true,
            revision: 1,
            input: {
              id: '11111111-1111-4111-8111-111111111111',
              revision: 1,
              recipient: 'claude',
              preview: 'Inspect Jenkins trace logs',
              workflowCommand: false,
              state: 'queued',
              imageCount: 0,
              commentCount: 0,
              skillCount: 0,
            },
          }}
          sessionSettings={sessionSettingsFixture}
          pending={false}
          disabled={false}
          showSteer
          canSteer={false}
          respondingAgentId="codex"
          respondingRoleLabel="Lead"
          steerUnavailableReason="Steer is available only for the Agent currently responding."
          onSteer={async () => true}
          onEdit={async () => true}
          onRemove={async () => true}
          onResume={async () => true}
          onSetEnabled={async () => true}
        />
      </LocaleProvider>,
    )

    await waitFor(() => expect(screen.getByText('@triage')).toBeTruthy())
    expect(screen.getByText('Queued')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Steer' })).toBeNull()
    expect(
      screen.getByText('Lead is replying right now, so this message for @triage can’t be steered.'),
    ).toBeTruthy()

    rerender(
      <LocaleProvider>
        <QueueMessageBar
          queue={{
            enabled: true,
            revision: 2,
            input: {
              id: '11111111-1111-4111-8111-111111111111',
              revision: 2,
              recipient: 'codex',
              preview: 'Inspect Jenkins trace logs',
              workflowCommand: false,
              state: 'unknown',
              imageCount: 0,
              commentCount: 0,
              skillCount: 0,
            },
          }}
          sessionSettings={sessionSettingsFixture}
          pending={false}
          disabled={false}
          showSteer
          canSteer={false}
          steerUnavailableReason=""
          onSteer={async () => true}
          onEdit={async () => true}
          onRemove={async () => true}
          onResume={async () => true}
          onSetEnabled={async () => true}
        />
      </LocaleProvider>,
    )

    expect(screen.getByText('Delivery unconfirmed')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Remove queued message' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Check status' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Queued message actions' })).toBeTruthy()
    expect(onCheckStatus).not.toHaveBeenCalled()
  })

  it('renders unified Waiting to edit / 等待写入 copy when queued direct @write-role waits for workspace write lease', async () => {
    stubLocale('en')
    const onRemove = vi.fn<() => Promise<boolean>>(async () => true)
    const writeLeaseQueueInput = {
      id: '99999999-9999-4999-8999-999999999999',
      revision: 1,
      recipient: 'claude' as const,
      preview: '@coder update the auth middleware timeout',
      workflowCommand: false,
      state: 'queued' as const,
      waitingForWriteLease: true,
      imageCount: 0,
      commentCount: 0,
      skillCount: 0,
    }

    const { container, unmount } = render(
      <LocaleProvider>
        <QueueMessageBar
          queue={{ enabled: true, revision: 1, input: writeLeaseQueueInput }}
          sessionSettings={{
            ...sessionSettingsFixture,
            roles: [
              ...sessionSettingsFixture.roles,
              {
                id: 'role-coder',
                slug: 'coder',
                isBuiltin: false,
                displayName: 'Coder',
                specialty: 'Implement code changes',
                capability: 'write',
                writeScope: null,
                agentId: 'claude',
                model: null,
                effort: null,
                speed: 'native',
                instructions: '',
                position: 2,
                definitionRevision: 1,
              },
            ],
          }}
          pending={false}
          disabled={false}
          showSteer={false}
          canSteer={false}
          steerUnavailableReason=""
          onSteer={async () => true}
          onEdit={async () => true}
          onRemove={onRemove}
          onResume={async () => true}
          onSetEnabled={async () => true}
        />
      </LocaleProvider>,
    )

    await waitFor(() => expect(screen.getByText('Waiting to edit')).toBeTruthy())
    expect(screen.getByText('@coder')).toBeTruthy()
    expect(screen.queryByText('@advisor')).toBeNull()
    expect(screen.getByText('Waiting for current file edits to finish…')).toBeTruthy()
    expect(screen.queryByText(/Waiting for background work/u)).toBeNull()
    expect(container.querySelector('[data-pact-queue-wait="write_lease"]')).not.toBeNull()
    const removeButton = screen.getByRole('button', { name: 'Remove queued message' })
    expect(removeButton.hasAttribute('disabled')).toBe(false)
    fireEvent.click(removeButton)
    expect(onRemove).toHaveBeenCalledOnce()

    unmount()
    stubLocale('zh-Hans')
    render(
      <LocaleProvider>
        <QueueMessageBar
          queue={{ enabled: true, revision: 1, input: writeLeaseQueueInput }}
          sessionSettings={sessionSettingsFixture}
          pending={false}
          disabled={false}
          showSteer={false}
          canSteer={false}
          steerUnavailableReason=""
          onSteer={async () => true}
          onEdit={async () => true}
          onRemove={async () => true}
          onResume={async () => true}
          onSetEnabled={async () => true}
        />
      </LocaleProvider>,
    )

    await waitFor(() => expect(screen.getByText('等待写入')).toBeTruthy())
    expect(screen.getByText('正在等待当前文件修改完成…')).toBeTruthy()
    expect(screen.queryByText(/等待后台工作/u)).toBeNull()
  })

  it('M1: suppresses stale Waiting for background work when liveBackgroundClear is true and keeps Composer placeholder consistent across providers', async () => {
    stubLocale('en')
    const staleBgQueueInput = {
      id: '88888888-8888-4888-8888-888888888888',
      revision: 2,
      recipient: 'claude' as const,
      preview: 'Continue after background check',
      workflowCommand: false,
      state: 'queued' as const,
      waitingForBackground: true,
      imageCount: 0,
      commentCount: 0,
      skillCount: 0,
    }
    const view = render(
      <LocaleProvider>
        <QueueMessageBar
          queue={{ enabled: true, revision: 2, input: staleBgQueueInput }}
          sessionSettings={sessionSettingsFixture}
          pending={false}
          disabled={false}
          showSteer={false}
          canSteer={false}
          steerUnavailableReason=""
          liveBackgroundClear={false}
          onSteer={async () => true}
          onEdit={async () => true}
          onRemove={async () => true}
          onResume={async () => true}
          onSetEnabled={async () => true}
        />
      </LocaleProvider>,
    )
    await waitFor(() => expect(screen.getByText('Waiting for background work')).toBeTruthy())

    view.rerender(
      <LocaleProvider>
        <QueueMessageBar
          queue={{ enabled: true, revision: 2, input: staleBgQueueInput }}
          sessionSettings={sessionSettingsFixture}
          pending={false}
          disabled={false}
          showSteer={false}
          canSteer={false}
          steerUnavailableReason=""
          liveBackgroundClear
          onSteer={async () => true}
          onEdit={async () => true}
          onRemove={async () => true}
          onResume={async () => true}
          onSetEnabled={async () => true}
        />
      </LocaleProvider>,
    )
    await waitFor(() => expect(screen.getByText('Queued')).toBeTruthy())
    expect(screen.queryByText('Waiting for background work')).toBeNull()

    // resolveComposerIdlePlaceholder must suppress optimistic writer/worker copy whenever leadDelivery
    // is queue/checking/blocked or a queued message is waiting, across Claude, Codex, and Antigravity.
    const t = ((key: string) => key) as Parameters<typeof resolveComposerIdlePlaceholder>[2]
    for (const agentId of ['claude', 'codex', 'agy'] as const) {
      for (const leadDelivery of ['queue', 'checking', 'blocked'] as const) {
        expect(
          resolveComposerIdlePlaceholder(
            {
              runs: [],
              delegations: [],
              writerActiveReadOnly: true,
              sessionIssues: {
                sessionId: '11111111-1111-4111-8111-111111111111',
                inputGate: leadDelivery === 'blocked' ? 'send_blocked' : 'open',
                leadDelivery,
                agents: [
                  {
                    agentId,
                    generation: 1,
                    phase: 'background_working',
                    title: 'Working in background',
                    reason: '',
                    inputDisposition: 'submitted',
                    resultDisposition: 'pending',
                    action: 'none',
                  },
                ],
              },
              queue: { enabled: true, revision: 1, input: null },
            },
            false,
            t,
          ),
        ).toBe('conversation.composer.placeholder_default')
      }
      expect(
        resolveComposerIdlePlaceholder(
          {
            runs: [],
            delegations: [],
            writerActiveReadOnly: true,
            sessionIssues: {
              sessionId: '11111111-1111-4111-8111-111111111111',
              inputGate: 'read_only',
              leadDelivery: 'coordinate_read_only',
              agents: [],
            },
            queue: { enabled: true, revision: 1, input: null },
          },
          false,
          t,
        ),
      ).toBe('conversation.composer.placeholder_writer_active')
    }
  })
})
