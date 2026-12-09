// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { DesktopBridge, LocaleSnapshot } from '@pact/contracts'

import { LocaleProvider } from '../../i18n/LocaleProvider'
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
