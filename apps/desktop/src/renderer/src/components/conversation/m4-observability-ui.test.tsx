// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  BUILTIN_ADVISOR_ROLE_ID,
  defaultBuiltInAdvisorRole,
  LEAD_ROLE_ID,
  type CollaborationSession,
  type DefaultSessionSettings,
  type DefaultSessionSettingsEditorState,
  type DesktopBridge,
  type LoopBreakerActionInput,
  type SessionUsageSnapshot,
} from '@pact/contracts'

import { DefaultSessionSettingsView } from '../settings/session/DefaultSessionSettingsView'
import { buildComposerRoleSummaries, ComposerRoleStrip } from './ComposerRoleStrip'
import { LoopBreakerBar, useLoopBreakerControl } from './LoopBreakerBar'
import { PermissionMenu } from './PermissionMenu'
import {
  formatCompactDuration,
  formatCompactTokens,
  SessionUsageControl,
} from './SessionUsageControl'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function makeSession(overrides?: Partial<CollaborationSession['settings']>): CollaborationSession {
  const now = '2026-12-08T00:00:00.000Z'
  return {
    id: '11111111-1111-4111-8111-111111111111',
    projectId: '22222222-2222-4222-8222-222222222222',
    title: 'Test session',
    titleSource: 'user',
    status: 'draft',
    activity: { state: 'idle' },
    createdAt: now,
    updatedAt: now,
    settingsRevision: 1,
    hasUnread: false,
    settings: {
      lead: {
        agentId: 'claude',
        model: 'claude-sonnet-4-6',
        effort: 'medium',
        speed: 'native',
        capability: 'write',
        permissionMode: 'auto',
      },
      roles: [
        {
          ...defaultBuiltInAdvisorRole('codex'),
          definitionRevision: 1,
          retiredAt: null,
        },
      ],
      ...overrides,
    },
  }
}

describe('M4-2 UI: 4A usage, 4B breaker, 4D default permission & PermissionMenu, 4E role strip', () => {
  it('4A: formats compact tokens/durations deterministically and renders honest usage tiers', () => {
    expect(formatCompactTokens(840)).toBe('840')
    expect(formatCompactTokens(4_210)).toBe('4.2k')
    expect(formatCompactTokens(148_000)).toBe('148k')
    expect(formatCompactTokens(1_240_000)).toBe('1.2m')
    expect(formatCompactDuration(420)).toBe('420ms')
    expect(formatCompactDuration(6_200)).toBe('6.2s')
    expect(formatCompactDuration(59_960)).toBe('1m')
    expect(formatCompactDuration(72_000)).toBe('1m 12s')
    expect(formatCompactDuration(119_700)).toBe('2m')

    const onForkLatest = vi.fn<() => void>()
    const usage: SessionUsageSnapshot = {
      sessionId: '11111111-1111-4111-8111-111111111111',
      roleContexts: [
        {
          roleId: LEAD_ROLE_ID,
          roleSlug: LEAD_ROLE_ID,
          roleDisplayName: 'Lead',
          agentId: 'claude',
          contextUsedTokens: 170_000,
          contextWindowTokens: 200_000,
          compactedRecently: true,
          updatedAt: '2026-12-08T00:05:00.000Z',
        },
      ],
      roleTotals: [
        {
          roleId: LEAD_ROLE_ID,
          roleSlug: LEAD_ROLE_ID,
          roleDisplayName: 'Lead',
          agentId: 'claude',
          capability: 'write',
          runCount: 2,
          inputTokens: 140_000,
          outputTokens: 12_000,
          cacheReadTokens: 400_000,
          cacheWriteTokens: 0,
          durationMs: 9_000,
        },
        {
          roleId: BUILTIN_ADVISOR_ROLE_ID,
          roleSlug: 'advisor',
          roleDisplayName: 'Chief Advisor',
          agentId: 'codex',
          capability: 'read_only',
          runCount: 1,
          inputTokens: 21_500,
          outputTokens: 2_600,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          durationMs: 6_200,
        },
      ],
    }

    const { rerender } = render(
      <SessionUsageControl
        sessionId={usage.sessionId}
        usage={usage}
        targetRoleId={LEAD_ROLE_ID}
        isSideChat={false}
        onForkLatest={onForkLatest}
      />,
    )

    expect(screen.getByRole('button', { name: /85%/u })).toBeTruthy()
    expect(screen.getByText('170k / 200k · 85%')).toBeTruthy()
    expect(screen.getByText('Context compacted')).toBeTruthy()
    expect(screen.getByText('Near limit')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Fork session', hidden: true }))
    expect(onForkLatest).toHaveBeenCalledTimes(1)

    // Missing denominator stays honest (never fabricates a %)
    rerender(
      <SessionUsageControl
        sessionId={usage.sessionId}
        usage={{
          ...usage,
          roleContexts: [
            {
              roleId: LEAD_ROLE_ID,
              roleSlug: LEAD_ROLE_ID,
              roleDisplayName: 'Lead',
              agentId: 'agy',
              contextUsedTokens: 42_000,
              updatedAt: '2026-12-08T00:05:00.000Z',
            },
          ],
        }}
        targetRoleId={LEAD_ROLE_ID}
        isSideChat={false}
      />,
    )
    expect(screen.getByText('42k used')).toBeTruthy()
    expect(screen.queryByText('Near limit')).toBeNull()

    // Popover viewport maxHeight + scrollable list + aria-expanded reset across conditional unmount
    const popover = document.querySelector('[data-pact-usage-popover]')
    expect(popover instanceof HTMLElement && popover.style.maxHeight).toBe('calc(100dvh - 96px)')
    if (popover) {
      const toggleEvent = new Event('beforetoggle')
      Object.defineProperty(toggleEvent, 'newState', { value: 'open' })
      fireEvent(popover, toggleEvent)
    }
    expect(document.querySelector('[data-pact-usage-capsule]')?.getAttribute('aria-expanded')).toBe(
      'true',
    )
    rerender(
      <SessionUsageControl
        sessionId={usage.sessionId}
        usage={usage}
        targetRoleId="99999999-9999-4999-8999-999999999999"
        isSideChat={false}
      />,
    )
    expect(document.querySelector('[data-pact-usage-capsule]')).toBeNull()
    rerender(
      <SessionUsageControl
        sessionId={usage.sessionId}
        usage={usage}
        targetRoleId={LEAD_ROLE_ID}
        isSideChat={false}
      />,
    )
    expect(document.querySelector('[data-pact-usage-capsule]')?.getAttribute('aria-expanded')).toBe(
      'false',
    )
  })

  it('4B: hides healthy breaker and dispatches warning/paused actions cleanly', async () => {
    const onSteer = vi.fn<() => void>()
    const onStop = vi.fn<() => Promise<boolean>>(async () => true)
    const onRespond = vi.fn<(input: LoopBreakerActionInput) => Promise<boolean>>(async () => true)

    const { container, rerender } = render(
      <LoopBreakerBar
        sessionId="11111111-1111-4111-8111-111111111111"
        state={{ status: 'healthy', autoPauseEnabled: false }}
        responseInProgress={false}
        stopping={false}
        onSteer={onSteer}
        onStop={onStop}
        onRespond={onRespond}
      />,
    )
    expect(container.firstChild).toBeNull()

    rerender(
      <LoopBreakerBar
        sessionId="11111111-1111-4111-8111-111111111111"
        state={{
          status: 'warning',
          autoPauseEnabled: false,
          reason: 'repeat_tool',
          toolName: 'pnpm test',
          repeatCount: 4,
        }}
        responseInProgress
        stopping={false}
        onSteer={onSteer}
        onStop={onStop}
        onRespond={onRespond}
      />,
    )
    expect(screen.getByText('Repeated pnpm test (4x)')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Steer' }))
    expect(onSteer).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(onStop).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Ignore' }))
    await waitFor(() => {
      expect(onRespond).toHaveBeenCalledWith({
        sessionId: '11111111-1111-4111-8111-111111111111',
        action: 'ignore',
      })
    })
    await waitFor(() => {
      const ignoreBtn = screen.getByRole('button', { name: 'Ignore' })
      expect(ignoreBtn instanceof HTMLButtonElement && ignoreBtn.disabled).toBe(false)
    })

    rerender(
      <LoopBreakerBar
        sessionId="11111111-1111-4111-8111-111111111111"
        state={{
          status: 'paused_for_user',
          autoPauseEnabled: true,
          reason: 'repeat_delegation_failure',
          roleSlug: 'frontend',
          repeatCount: 2,
        }}
        responseInProgress={false}
        stopping={false}
        onSteer={onSteer}
        onStop={onStop}
        onRespond={onRespond}
      />,
    )
    expect(screen.getByText('Paused')).toBeTruthy()
    expect(screen.getByText('Repeated @frontend failures (2x)')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => {
      expect(onRespond).toHaveBeenCalledWith({
        sessionId: '11111111-1111-4111-8111-111111111111',
        action: 'continue',
      })
    })

    // Escalated paused_for_user while run is still active (autoPauseEnabled: false) MUST NOT claim Paused or hide Stop
    rerender(
      <LoopBreakerBar
        sessionId="11111111-1111-4111-8111-111111111111"
        state={{
          status: 'paused_for_user',
          autoPauseEnabled: false,
          reason: 'repeat_tool',
          toolName: 'bash',
          repeatCount: 6,
        }}
        responseInProgress
        stopping={false}
        onSteer={onSteer}
        onStop={onStop}
        onRespond={onRespond}
      />,
    )
    expect(screen.queryByText('Paused')).toBeNull()
    expect(document.querySelector('[data-pact-breaker-continue]')).toBeNull()
    const stopBtn = document.querySelector('[data-pact-breaker-stop]')
    expect(stopBtn).toBeTruthy()
    if (stopBtn) fireEvent.click(stopBtn)
    expect(onStop).toHaveBeenCalledTimes(2)
  })

  it('4B: yields optimistic loopBreaker override on same-ms healthy patch and utility restart undefined', async () => {
    const T = '2026-12-08T00:15:00.000Z'
    const respondLoopBreaker = vi.fn<NonNullable<DesktopBridge['respondLoopBreaker']>>(
      async () => ({
        ok: true as const,
        value: {
          sessionId: '11111111-1111-4111-8111-111111111111',
          state: {
            status: 'warning' as const,
            autoPauseEnabled: true,
            reason: 'repeat_tool' as const,
            toolName: 'pnpm test',
            repeatCount: 4,
            updatedAt: T,
          },
        },
      }),
    )
    vi.stubGlobal('pact', { respondLoopBreaker })
    const onNotice = vi.fn<() => void>()

    function Harness({
      snapshotState,
    }: {
      snapshotState: Parameters<typeof useLoopBreakerControl>[0]['snapshotState']
    }) {
      const ctrl = useLoopBreakerControl({
        sessionId: '11111111-1111-4111-8111-111111111111',
        snapshotState,
        onNotice,
      })
      return (
        <LoopBreakerBar
          sessionId="11111111-1111-4111-8111-111111111111"
          state={ctrl.state}
          responseInProgress
          stopping={false}
          onSteer={vi.fn<() => void>()}
          onStop={vi.fn<() => Promise<boolean>>(async () => true)}
          onRespond={ctrl.respond}
        />
      )
    }

    const initialWarning = {
      status: 'warning' as const,
      autoPauseEnabled: false,
      reason: 'repeat_tool' as const,
      toolName: 'pnpm test',
      repeatCount: 4,
      updatedAt: '2026-12-08T00:14:59.000Z',
    }
    const { rerender, container } = render(<Harness snapshotState={initialWarning} />)
    fireEvent.click(screen.getByRole('button', { name: 'Auto-pause' }))
    await waitFor(() => {
      expect(
        document.querySelector('[data-pact-breaker-auto-pause]')?.getAttribute('aria-pressed'),
      ).toBe('true')
    })

    // Same-millisecond authoritative healthy patch immediately hides the bar
    rerender(
      <Harness snapshotState={{ status: 'healthy', autoPauseEnabled: true, updatedAt: T }} />,
    )
    expect(container.firstChild).toBeNull()

    // Re-trigger override, then simulate utility restart/eviction -> snapshotState becomes undefined
    rerender(<Harness snapshotState={initialWarning} />)
    fireEvent.click(screen.getByRole('button', { name: 'Auto-pause' }))
    await waitFor(() => {
      expect(respondLoopBreaker).toHaveBeenCalledTimes(2)
    })
    rerender(<Harness snapshotState={undefined} />)
    expect(container.firstChild).toBeNull()
  })

  it('4D: keeps PermissionMenu interactive when Lead is read-only but a writable specialist exists, and locks only when all roles are read-only', () => {
    const onSave = vi.fn<() => Promise<boolean>>(async () => true)
    const onNotice = vi.fn<() => void>()

    const allReadOnly = makeSession({
      lead: {
        agentId: 'claude',
        model: null,
        effort: null,
        speed: 'native',
        capability: 'read_only',
        permissionMode: 'full',
      },
    })
    const { rerender } = render(
      <PermissionMenu session={allReadOnly} onSave={onSave} onNotice={onNotice} />,
    )
    expect(screen.getByRole('button', { name: /Read-only/iu })).toBeTruthy()

    const readOnlyLeadWithWriter = makeSession({
      lead: {
        agentId: 'claude',
        model: null,
        effort: null,
        speed: 'native',
        capability: 'read_only',
        permissionMode: 'full',
      },
      roles: [
        ...allReadOnly.settings.roles,
        {
          id: '33333333-3333-4333-8333-333333333333',
          slug: 'frontend',
          isBuiltin: false,
          displayName: 'Frontend',
          specialty: 'UI',
          capability: 'write',
          agentId: 'codex',
          model: null,
          effort: null,
          instructions: '',
          position: 1,
          definitionRevision: 1,
          retiredAt: null,
        },
      ],
    })
    rerender(
      <PermissionMenu session={readOnlyLeadWithWriter} onSave={onSave} onNotice={onNotice} />,
    )
    expect(screen.queryByRole('button', { name: /Lead is Read-only/iu })).toBeNull()
    expect(screen.getByRole('button', { name: /Full access/iu })).toBeTruthy()
  })

  it('4D: DefaultSessionSettingsView gates Full access behind explicit confirmation and dims when all roles are read-only', () => {
    const now = '2026-12-08T00:00:00.000Z'
    const baseSettings: DefaultSessionSettings = {
      lead: {
        agentId: 'claude',
        model: null,
        effort: null,
        speed: 'native',
        capability: 'write',
      },
      roles: [defaultBuiltInAdvisorRole('codex')],
    }
    const editorState: DefaultSessionSettingsEditorState = {
      modelCatalogs: {
        claude: { agentId: 'claude', status: 'available', models: [], checkedAt: now },
        codex: { agentId: 'codex', status: 'available', models: [], checkedAt: now },
        agy: { agentId: 'agy', status: 'available', models: [], checkedAt: now },
      },
      current: { settings: baseSettings, updatedAt: now },
    }
    const onSave =
      vi.fn<
        (
          settings: DefaultSessionSettings,
          options?: { confirmedFullAccess?: boolean | undefined },
        ) => void
      >()

    render(
      <DefaultSessionSettingsView
        editorState={editorState}
        loading={false}
        saving={false}
        firstUse={false}
        onRetry={vi.fn<() => void>()}
        onSave={onSave}
      />,
    )

    const select = screen.getByRole('combobox', { name: 'Default permission for new sessions' })
    const saveBtn = screen.getByRole('button', { name: 'Save defaults' })
    if (!(select instanceof HTMLSelectElement) || !(saveBtn instanceof HTMLButtonElement)) {
      throw new Error('Expected select and save button')
    }
    expect(saveBtn.disabled).toBe(true)

    fireEvent.change(select, { target: { value: 'full' } })
    const confirmCheckbox = screen.getByRole('checkbox', {
      name: 'Confirm Full access for new sessions',
    })
    if (!(confirmCheckbox instanceof HTMLInputElement)) {
      throw new Error('Expected confirmation checkbox')
    }
    expect(confirmCheckbox.checked).toBe(false)
    expect(saveBtn.disabled).toBe(true)

    fireEvent.click(confirmCheckbox)
    expect(saveBtn.disabled).toBe(false)

    fireEvent.click(saveBtn)
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ permissionMode: 'full' }), {
      confirmedFullAccess: true,
    })

    // Switching Lead to Read-only when only @advisor (read-only) exists disables the permission select
    fireEvent.click(screen.getByRole('button', { name: 'Read-only' }))
    expect(select.disabled).toBe(true)
    expect(screen.getByText('All roles are read-only')).toBeTruthy()
  })

  it('4E: ComposerRoleStrip lists active roles in order, skips retired roles, and opens Session settings', () => {
    const session = makeSession({
      roles: [
        {
          ...defaultBuiltInAdvisorRole('codex'),
          model: 'gpt-5.4',
          definitionRevision: 1,
          retiredAt: null,
        },
        {
          id: '44444444-4444-4444-8444-444444444444',
          slug: 'retired-bot',
          isBuiltin: false,
          displayName: 'Retired',
          specialty: 'Old',
          capability: 'write',
          agentId: 'agy',
          model: 'gemini-4-neon',
          effort: null,
          instructions: '',
          position: 2,
          definitionRevision: 1,
          retiredAt: '2026-12-07T00:00:00.000Z',
        },
      ],
    })
    const summaries = buildComposerRoleSummaries(session.settings, {
      lead: 'Lead',
      defaultModel: 'Default',
    })
    expect(summaries.map((item) => item.label)).toEqual(['Lead', '@advisor'])

    const onOpenSessionSettings = vi.fn<() => void>()
    render(
      <ComposerRoleStrip
        sessionId={session.id}
        settings={session.settings}
        onOpenSessionSettings={onOpenSessionSettings}
      />,
    )
    expect(screen.getAllByText('Lead').length).toBeGreaterThan(0)
    expect(screen.getAllByText('@advisor').length).toBeGreaterThan(0)
    expect(screen.queryByText('@retired-bot')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Session settings' }))
    expect(onOpenSessionSettings).toHaveBeenCalledTimes(1)
  })

  it('4E: avoids double-deducting overflow reserve after +N mounts and ResizeObserver fires', () => {
    let triggerResize: (() => void) | undefined
    class FakeResizeObserver implements ResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        triggerResize = () => cb([], this)
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)

    const session = makeSession({
      roles: [
        {
          ...defaultBuiltInAdvisorRole('codex'),
          model: 'gpt-5.4',
          definitionRevision: 1,
          retiredAt: null,
        },
        {
          id: '55555555-5555-4555-8555-555555555555',
          slug: 'frontend',
          isBuiltin: false,
          displayName: 'Frontend',
          specialty: 'UI',
          capability: 'write',
          agentId: 'agy',
          model: 'gemini-4-neon',
          effort: null,
          instructions: '',
          position: 1,
          definitionRevision: 1,
          retiredAt: null,
        },
      ],
    })

    const { container } = render(
      <ComposerRoleStrip sessionId={session.id} settings={session.settings} />,
    )
    const strip = container.querySelector('[data-pact-composer-role-strip]')!
    const measureEl = strip.children[0]!
    const listEl = strip.children[1]!

    // Mock 3 items of 160px each (total = 160*3 + 32 = 512px) and initial listEl width = 420px
    for (const child of measureEl.children) {
      Object.defineProperty(child, 'offsetWidth', { configurable: true, value: 160 })
    }
    let currentListWidth = 420
    Object.defineProperty(listEl, 'clientWidth', {
      configurable: true,
      get: () => currentListWidth,
    })

    // First resize pass: 512 > 420, budget = 420 - 56 = 364 -> fits 2 items (160 + 16 + 160 = 336 <= 364)
    act(() => {
      triggerResize?.()
    })
    const afterFirstPass = container.querySelectorAll('[data-pact-role-strip-item]')
    expect(afterFirstPass.length).toBe(2)

    // Now +1 button is mounted (offsetWidth = 40px) and listEl shrinks to 376px
    const moreBtn = container.querySelector('[data-pact-role-strip-more]')!
    Object.defineProperty(moreBtn, 'offsetWidth', { configurable: true, value: 40 })
    currentListWidth = 376
    act(() => {
      triggerResize?.()
    })

    // Must STILL keep 2 items (336 <= 376), NOT double-deduct 56px (376 - 56 = 320 < 336 -> 1)
    expect(container.querySelectorAll('[data-pact-role-strip-item]').length).toBe(2)
  })
})
