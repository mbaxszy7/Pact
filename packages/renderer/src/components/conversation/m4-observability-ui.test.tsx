// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  BUILTIN_ADVISOR_ROLE_ID,
  defaultBuiltInAdvisorRole,
  LEAD_ROLE_ID,
  type AgentRun,
  type CollaborationSession,
  type ConversationMessage,
  type DefaultSessionSettings,
  type DefaultSessionSettingsEditorState,
  type DesktopBridge,
  type LoopBreakerActionInput,
  type SessionUsageSnapshot,
} from '@pact/contracts'

import { DefaultSessionSettingsView } from '../settings/session/DefaultSessionSettingsView'
import { ComposerRoleStrip, buildComposerRoleSummaries } from './ComposerRoleStrip'
import { findLatestForkableMessageId } from './conversation-view-helpers'
import { LoopBreakerBar, useLoopBreakerControl } from './LoopBreakerBar'
import { PermissionMenu } from './PermissionMenu'
import {
  formatCompactDuration,
  formatCompactTokens,
  SessionUsageControl,
  useSessionUsage,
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
      <SessionUsageControl sessionId={usage.sessionId} usage={undefined} isSideChat={false} />,
    )
    expect(document.querySelector('[data-pact-usage-capsule]')).toBeNull()
    rerender(<SessionUsageControl sessionId={usage.sessionId} usage={usage} isSideChat={false} />)
    expect(document.querySelector('[data-pact-usage-capsule]')?.getAttribute('aria-expanded')).toBe(
      'false',
    )
  })

  it('4B: renders lightweight mild strip, escalated loop alert, and auto-paused bar with focus return', async () => {
    const onReturnFocus = vi.fn<() => void>()
    const onStop = vi.fn<() => Promise<boolean>>(async () => true)
    const onRespond = vi.fn<(input: LoopBreakerActionInput) => Promise<boolean>>(async () => true)

    const { container, rerender } = render(
      <LoopBreakerBar
        sessionId="11111111-1111-4111-8111-111111111111"
        state={{ status: 'healthy', autoPauseEnabled: false }}
        responseInProgress={false}
        stopping={false}
        onReturnFocus={onReturnFocus}
        onStop={onStop}
        onRespond={onRespond}
      />,
    )
    expect(container.firstChild).toBeNull()

    // Tier 1 (mild): neutral strip with ONLY one dismiss (×) button; no Auto-pause/Steer/Stop.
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
        onReturnFocus={onReturnFocus}
        onStop={onStop}
        onRespond={onRespond}
      />,
    )
    expect(
      document
        .querySelector('[data-pact-loop-breaker]')
        ?.getAttribute('data-pact-loop-breaker-tier'),
    ).toBe('mild')
    expect(screen.getByText('Repeated pnpm test (4x)')).toBeTruthy()
    expect(document.querySelectorAll('[data-pact-loop-breaker] button')).toHaveLength(1)
    expect(document.querySelector('[data-pact-breaker-auto-pause]')).toBeNull()
    expect(document.querySelector('[data-pact-breaker-stop]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Ignore for 10 minutes' }))
    await waitFor(() => {
      expect(onRespond).toHaveBeenCalledWith({
        sessionId: '11111111-1111-4111-8111-111111111111',
        action: 'ignore',
      })
      expect(onReturnFocus).toHaveBeenCalledTimes(1)
    })

    // Tier 1 same-command & heterogeneous error copy with specialist role prefix (omitting @lead).
    rerender(
      <LoopBreakerBar
        sessionId="11111111-1111-4111-8111-111111111111"
        state={{
          status: 'warning',
          autoPauseEnabled: false,
          reason: 'repeat_error',
          roleSlug: 'aide',
          repeatCount: 3,
          sameCommandError: true,
        }}
        responseInProgress
        stopping={false}
        onReturnFocus={onReturnFocus}
        onStop={onStop}
        onRespond={onRespond}
      />,
    )
    expect(screen.getByText('@aide · Same action failed 3x, still trying…')).toBeTruthy()

    rerender(
      <LoopBreakerBar
        sessionId="11111111-1111-4111-8111-111111111111"
        state={{
          status: 'warning',
          autoPauseEnabled: false,
          reason: 'repeat_error',
          roleSlug: 'lead',
          repeatCount: 5,
        }}
        responseInProgress
        stopping={false}
        onReturnFocus={onReturnFocus}
        onStop={onStop}
        onRespond={onRespond}
      />,
    )
    expect(screen.getByText('5 consecutive actions failed, still trying…')).toBeTruthy()
    expect(screen.queryByText(/@lead/u)).toBeNull()

    // Tier 2A (escalated, unpaused): Auto-pause toggle + Stop (while running) + Ignore (×); no Steer.
    rerender(
      <LoopBreakerBar
        sessionId="11111111-1111-4111-8111-111111111111"
        state={{
          status: 'warning',
          escalated: true,
          autoPauseEnabled: false,
          reason: 'repeat_error',
          roleSlug: 'aide',
          repeatCount: 5,
          sameCommandError: true,
        }}
        responseInProgress
        stopping={false}
        onReturnFocus={onReturnFocus}
        onStop={onStop}
        onRespond={onRespond}
      />,
    )
    expect(
      document
        .querySelector('[data-pact-loop-breaker]')
        ?.getAttribute('data-pact-loop-breaker-tier'),
    ).toBe('escalated')
    expect(screen.getByText('@aide · Possible loop: same action failed 5x')).toBeTruthy()
    expect(document.querySelector('[data-pact-breaker-steer]')).toBeNull()
    expect(document.querySelector('[data-pact-breaker-auto-pause]')).toBeTruthy()
    const stopBtn = document.querySelector('[data-pact-breaker-stop]')
    expect(stopBtn).toBeTruthy()
    if (stopBtn) fireEvent.click(stopBtn)
    expect(onStop).toHaveBeenCalledTimes(1)

    // Tier 2B (paused_for_user): renders Auto-paused badge immediately (even while responseInProgress settles)
    // with Auto-pause toggle + Dismiss (×) only (no redundant Continue/Steer/Stop).
    rerender(
      <LoopBreakerBar
        sessionId="11111111-1111-4111-8111-111111111111"
        state={{
          status: 'paused_for_user',
          escalated: true,
          autoPauseEnabled: true,
          reason: 'repeat_delegation_failure',
          roleSlug: 'frontend',
          repeatCount: 2,
        }}
        responseInProgress
        stopping={false}
        onReturnFocus={onReturnFocus}
        onStop={onStop}
        onRespond={onRespond}
      />,
    )
    expect(
      document
        .querySelector('[data-pact-loop-breaker]')
        ?.getAttribute('data-pact-loop-breaker-tier'),
    ).toBe('paused')
    expect(screen.getByText('Auto-paused')).toBeTruthy()
    expect(screen.getByText('Repeated @frontend failures (2x)')).toBeTruthy()
    expect(document.querySelector('[data-pact-breaker-stop]')).toBeNull()
    expect(document.querySelector('[data-pact-breaker-continue]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss alert' }))
    await waitFor(() => {
      expect(onRespond).toHaveBeenCalledWith({
        sessionId: '11111111-1111-4111-8111-111111111111',
        action: 'dismiss',
      })
      expect(onReturnFocus).toHaveBeenCalledTimes(2)
    })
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
            escalated: true,
            autoPauseEnabled: true,
            reason: 'repeat_tool' as const,
            toolName: 'pnpm test',
            repeatCount: 6,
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
          onReturnFocus={vi.fn<() => void>()}
          onStop={vi.fn<() => Promise<boolean>>(async () => true)}
          onRespond={ctrl.respond}
        />
      )
    }

    const initialEscalated = {
      status: 'warning' as const,
      escalated: true,
      autoPauseEnabled: false,
      reason: 'repeat_tool' as const,
      toolName: 'pnpm test',
      repeatCount: 6,
      updatedAt: '2026-12-08T00:14:59.000Z',
    }
    const { rerender, container } = render(<Harness snapshotState={initialEscalated} />)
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
    rerender(<Harness snapshotState={initialEscalated} />)
    fireEvent.click(screen.getByRole('button', { name: 'Auto-pause' }))
    await waitFor(() => {
      expect(respondLoopBreaker).toHaveBeenCalledTimes(2)
    })
    rerender(<Harness snapshotState={undefined} />)
    expect(container.firstChild).toBeNull()
  })

  it('4D: keeps PermissionMenu interactive on both all-read-only main sessions and sessions with writable specialists', () => {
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
    expect(
      screen.getByRole('button', { name: 'Session permissions for the next task: Full access' }),
    ).toBeTruthy()
    expect(
      screen.getByText(
        'All roles are read-only. Changing permissions does not enable direct file-editing tools.',
      ),
    ).toBeTruthy()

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
    expect(
      screen.queryByText(
        'All roles are read-only. Changing permissions does not enable direct file-editing tools.',
      ),
    ).toBeNull()
    expect(screen.getByRole('button', { name: /Full access/iu })).toBeTruthy()
  })

  it('4D: DefaultSessionSettingsView gates Full access behind explicit confirmation and keeps permission selectable when all roles are read-only', () => {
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

    // Switching Lead to Read-only when only @advisor (read-only) exists keeps the permission select enabled with an honest notice
    fireEvent.click(screen.getByRole('button', { name: 'Read-only' }))
    expect(select.disabled).toBe(false)
    expect(screen.getByText('All roles are read-only.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Default permission details' })).toBeTruthy()
    expect(
      document.querySelector('[data-pact-default-permission-info-tooltip]')?.textContent,
    ).toContain(
      'All configured roles are read-only. Changing permissions does not enable direct file-editing tools;',
    )
  })

  it('4E: ComposerRoleStrip renders compact Lead trigger, skips retired roles, inserts @role on click, and opens Session settings', () => {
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
    expect(summaries[1]?.slug).toBe('advisor')
    expect(summaries[1]?.capability).toBe('read_only')

    const onOpenSessionSettings = vi.fn<() => void>()
    const onInsertRoleMention = vi.fn<(slug: string) => void>()
    const { container } = render(
      <ComposerRoleStrip
        sessionId={session.id}
        settings={session.settings}
        onOpenSessionSettings={onOpenSessionSettings}
        onInsertRoleMention={onInsertRoleMention}
      />,
    )
    const trigger = container.querySelector('[data-pact-role-strip-trigger]')
    expect(trigger?.textContent).toContain('Lead')
    expect(trigger?.textContent).toContain('+1 role')
    expect(screen.getAllByText('@advisor').length).toBeGreaterThan(0)
    expect(screen.queryByText('@retired-bot')).toBeNull()

    fireEvent.click(container.querySelector('[data-pact-role-roster-insert="advisor"]')!)
    expect(onInsertRoleMention).toHaveBeenCalledWith('advisor')

    fireEvent.click(screen.getByRole('button', { name: 'Session settings', hidden: true }))
    expect(onOpenSessionSettings).toHaveBeenCalledTimes(1)
  })

  it('4E: ComposerRoleStrip omits specialist count/hint when Lead-only and shows capability badges when multiple roles exist', () => {
    const leadOnly = makeSession({ roles: [] })
    const { container, rerender } = render(
      <ComposerRoleStrip
        sessionId={leadOnly.id}
        settings={leadOnly.settings}
        onInsertRoleMention={vi.fn<(slug: string) => void>()}
      />,
    )
    expect(container.querySelector('[data-pact-role-strip-more]')).toBeNull()
    expect(screen.queryByText('Click any @role to insert into input')).toBeNull()

    const multiRole = makeSession({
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
    rerender(
      <ComposerRoleStrip
        sessionId={multiRole.id}
        settings={multiRole.settings}
        onInsertRoleMention={vi.fn<(slug: string) => void>()}
      />,
    )
    expect(container.querySelector('[data-pact-role-strip-more]')?.textContent).toBe('+2 roles')
    expect(screen.getByText('Read-only')).toBeTruthy()
    expect(screen.getByText('Can edit')).toBeTruthy()
    expect(screen.getByText('Click any @role to insert into input')).toBeTruthy()
  })

  it('4D: PermissionMenu Full access confirmation covers writable specialist roles alongside writable Lead', () => {
    const session = makeSession({
      lead: {
        agentId: 'claude',
        model: null,
        effort: null,
        speed: 'native',
        capability: 'write',
        permissionMode: 'ask',
      },
      roles: [
        {
          id: '55555555-5555-4555-8555-555555555555',
          slug: 'frontend',
          isBuiltin: false,
          displayName: 'Frontend',
          specialty: 'UI',
          capability: 'write',
          agentId: 'codex',
          model: null,
          effort: null,
          instructions: '',
          position: 0,
          definitionRevision: 1,
          retiredAt: null,
        },
      ],
    })
    render(
      <PermissionMenu
        session={session}
        onSave={vi.fn<() => Promise<boolean>>(async () => true)}
        onNotice={vi.fn<(msg: string) => void>()}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /Full access/, hidden: true }))
    expect(screen.getByText(/Applies to this session and its side chats\./)).toBeTruthy()
  })

  it('4D: DefaultSessionSettingsView keeps Full access confirmation gated even when switched all-readonly', () => {
    const now = '2026-12-08T00:00:00.000Z'
    const onSave =
      vi.fn<
        (
          settings: DefaultSessionSettings,
          options?: { confirmedFullAccess?: boolean | undefined },
        ) => void
      >()
    const baseSettings: DefaultSessionSettings = {
      lead: {
        agentId: 'claude',
        model: null,
        effort: null,
        speed: 'native',
        capability: 'write',
      },
      roles: [],
      permissionMode: 'full',
    }
    const editorState: DefaultSessionSettingsEditorState = {
      current: {
        settings: baseSettings,
        updatedAt: now,
      },
      modelCatalogs: {
        claude: { agentId: 'claude', status: 'available', models: [], checkedAt: now },
        codex: { agentId: 'codex', status: 'available', models: [], checkedAt: now },
        agy: { agentId: 'agy', status: 'available', models: [], checkedAt: now },
      },
    }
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
    // Unchecking Full access confirmation keeps Save disabled even after switching Lead to read-only.
    const checkbox = screen.getByRole('checkbox')
    const saveBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'Save defaults' })
    fireEvent.click(checkbox)
    fireEvent.click(screen.getByRole('button', { name: 'Read-only' }))
    expect(saveBtn.disabled).toBe(true)
    // Re-confirming allows saving read-only Lead while preserving existing Full access permission without forging confirmation.
    fireEvent.click(checkbox)
    expect(saveBtn.disabled).toBe(false)
    fireEvent.click(saveBtn)
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(onSave.mock.calls[0]?.[0].permissionMode).toBeUndefined()
    expect(onSave.mock.calls[0]?.[1]).toBeUndefined()
  })

  it('4A: popover root omits flex display override, single-flights usage reads, overlays live ticks, and follows typed @role', async () => {
    const getSessionUsage = vi.fn<NonNullable<DesktopBridge['getSessionUsage']>>(async () => ({
      ok: true as const,
      value: {
        sessionId: '11111111-1111-4111-8111-111111111111',
        roleContexts: [
          {
            roleId: LEAD_ROLE_ID,
            roleSlug: LEAD_ROLE_ID,
            roleDisplayName: 'Lead',
            agentId: 'claude',
            contextUsedTokens: 40_000,
            contextWindowTokens: 200_000,
            updatedAt: '2026-12-08T00:00:00.000Z',
          },
        ],
        roleTotals: [],
      },
    }))
    Reflect.set(window, 'pact', { getSessionUsage })
    const session = makeSession({
      roles: [
        {
          id: '55555555-5555-4555-8555-555555555555',
          slug: 'frontend',
          isBuiltin: false,
          displayName: 'Frontend',
          specialty: 'UI',
          capability: 'write',
          agentId: 'codex',
          model: null,
          effort: null,
          instructions: '',
          position: 0,
          definitionRevision: 1,
          retiredAt: null,
        },
      ],
    })
    const baseRun: AgentRun = {
      contextMode: 'incremental_handoff',
      id: 'run-1',
      sessionId: session.id,
      userMessageId: 'msg-1',
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      status: 'running',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      createdAt: '2026-12-08T00:00:00.000Z',
      updatedAt: '2026-12-08T00:00:01.000Z',
      usage: { contextUsedTokens: 60_000, contextWindowTokens: 200_000 },
    }
    const view = render(
      <SessionUsageProbe session={session} latestRun={baseRun} activeRun={baseRun} />,
    )
    await waitFor(() => {
      expect(getSessionUsage).toHaveBeenCalledTimes(1)
    })
    // Streaming usage ticks on the same running run must NOT trigger additional DB snapshot fetches.
    view.rerender(
      <SessionUsageProbe
        session={session}
        latestRun={{ ...baseRun, updatedAt: '2026-12-08T00:00:02.000Z' }}
        activeRun={{
          ...baseRun,
          updatedAt: '2026-12-08T00:00:02.000Z',
          usage: { contextUsedTokens: 100_000, contextWindowTokens: 200_000 },
        }}
      />,
    )
    expect(getSessionUsage).toHaveBeenCalledTimes(1)
    expect(view.container.querySelector('[data-probe-used]')?.getAttribute('data-probe-used')).toBe(
      '100000',
    )

    // Popover root itself must NOT have Tailwind `flex` class so `[popover]:not(:popover-open)` keeps `display: none`.
    const usageView = render(
      <SessionUsageControl
        sessionId={session.id}
        usage={{
          sessionId: session.id,
          roleContexts: [
            {
              roleId: LEAD_ROLE_ID,
              roleSlug: LEAD_ROLE_ID,
              roleDisplayName: 'Lead',
              agentId: 'claude',
              contextUsedTokens: 160_000,
              contextWindowTokens: 200_000,
              updatedAt: '2026-12-08T00:00:00.000Z',
            },
          ],
          roleTotals: [],
        }}
        isSideChat={false}
      />,
    )
    const popoverEl = usageView.container.querySelector('[data-pact-usage-popover]')
    expect(popoverEl?.className.split(/\s+/u)).not.toContain('flex')
  })

  it('4A: findLatestForkableMessageId excludes background reports, non-canonical snapshots, and blocked sessions', () => {
    const now = '2026-12-08T00:00:00.000Z'
    const canonical: ConversationMessage = {
      id: 'msg-canonical',
      sessionId: '11111111-1111-4111-8111-111111111111',
      role: 'assistant',
      agentId: 'claude',
      content: 'ok',
      contentRevision: 1,
      sequence: 1,
      state: 'complete',
      createdAt: now,
      updatedAt: now,
    }
    const bgReport: ConversationMessage = {
      ...canonical,
      id: 'msg-bg',
      sequence: 2,
      sourceMessageId: 'msg-user-1',
    }
    const frozenSegment: ConversationMessage = {
      ...canonical,
      id: 'msg-frozen-segment',
      sequence: 3,
      segmentOrdinal: 0,
      segmentFrozen: true,
    }
    expect(
      findLatestForkableMessageId({
        isSideChat: false,
        canFork: true,
        forkBlocked: false,
        busy: false,
        hasNewer: false,
        messages: [canonical, bgReport, frozenSegment],
      }),
    ).toBe('msg-canonical')
    expect(
      findLatestForkableMessageId({
        isSideChat: false,
        canFork: true,
        forkBlocked: true,
        busy: false,
        hasNewer: false,
        messages: [canonical],
      }),
    ).toBeUndefined()
  })

  it('4A: findLatestForkableMessageId skips delegated specialist replies (via message or runsById) while keeping direct @role replies', () => {
    const now = '2026-12-08T00:00:00.000Z'
    const sessionId = '11111111-1111-4111-8111-111111111111'
    const roleId = '55555555-5555-4555-8555-555555555555'
    const leadReply: ConversationMessage = {
      id: 'msg-lead',
      sessionId,
      role: 'assistant',
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      content: 'Lead reply',
      contentRevision: 1,
      sequence: 1,
      state: 'complete',
      createdAt: now,
      updatedAt: now,
    }
    const directRoleReply: ConversationMessage = {
      ...leadReply,
      id: 'msg-direct-role',
      roleId,
      roleSlug: 'frontend',
      sequence: 2,
    }
    const delegatedByMessage: ConversationMessage = {
      ...leadReply,
      id: 'msg-delegated-msg',
      roleId,
      delegationId: 'del-1',
      sequence: 3,
    }
    const delegatedByRun: ConversationMessage = {
      ...leadReply,
      id: 'msg-delegated-run',
      roleId: undefined,
      runId: 'run-delegated',
      sequence: 4,
    }
    const runsById = new Map<string, AgentRun>([
      [
        'run-delegated',
        {
          id: 'run-delegated',
          sessionId,
          userMessageId: 'msg-user',
          agentId: 'codex',
          roleId,
          delegationId: 'del-2',
          contextMode: 'clean_brief',
          status: 'completed',
          attemptCount: 1,
          settingsRevision: 1,
          model: null,
          effort: null,
          createdAt: now,
          updatedAt: now,
        },
      ],
    ])
    expect(
      findLatestForkableMessageId({
        isSideChat: false,
        canFork: true,
        forkBlocked: false,
        busy: false,
        hasNewer: false,
        messages: [leadReply, directRoleReply, delegatedByMessage, delegatedByRun],
        runsById,
      }),
    ).toBe('msg-direct-role')
  })

  it('4A: single-flights session usage across view remounts (A -> B -> A) and avoids unmounted follow-up reads', async () => {
    type UsageRes = Awaited<ReturnType<NonNullable<DesktopBridge['getSessionUsage']>>>
    const resolvers: Array<(value: UsageRes) => void> = []
    const getSessionUsage = vi.fn<NonNullable<DesktopBridge['getSessionUsage']>>(
      () =>
        new Promise<UsageRes>((resolve) => {
          resolvers.push(resolve)
        }),
    )
    Reflect.set(window, 'pact', { getSessionUsage })
    const sessionA = { ...makeSession(), id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }
    const sessionB = { ...makeSession(), id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }
    const runA: AgentRun = {
      contextMode: 'incremental_handoff',
      id: 'run-a',
      sessionId: sessionA.id,
      userMessageId: 'u1',
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      status: 'completed',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      createdAt: '2026-12-08T00:00:00.000Z',
      updatedAt: '2026-12-08T00:00:00.000Z',
    }
    const runB: AgentRun = { ...runA, id: 'run-b', sessionId: sessionB.id }

    const firstA = render(
      <SessionUsageProbe session={sessionA} latestRun={runA} activeRun={undefined} />,
    )
    await waitFor(() => expect(getSessionUsage).toHaveBeenCalledTimes(1))
    // Unmount A (switch to B) and remount fresh A while A's first RPC is still in flight.
    firstA.unmount()
    const mountB = render(
      <SessionUsageProbe session={sessionB} latestRun={runB} activeRun={undefined} />,
    )
    await waitFor(() => expect(getSessionUsage).toHaveBeenCalledTimes(2))
    mountB.unmount()
    const secondA = render(
      <SessionUsageProbe session={sessionA} latestRun={runA} activeRun={undefined} />,
    )
    // Must reuse in-flight A request instead of issuing a second concurrent A read.
    expect(
      getSessionUsage.mock.calls.filter(([input]) => input.sessionId === sessionA.id),
    ).toHaveLength(1)

    // Unmount secondA BEFORE resolving A's first RPC -> no follow-up read should fire after unmount.
    secondA.unmount()
    await act(async () => {
      resolvers[0]?.({
        ok: true,
        value: { sessionId: sessionA.id, roleContexts: [], roleTotals: [] },
      })
      resolvers[1]?.({
        ok: true,
        value: { sessionId: sessionB.id, roleContexts: [], roleTotals: [] },
      })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(
      getSessionUsage.mock.calls.filter(([input]) => input.sessionId === sessionA.id),
    ).toHaveLength(1)
  })

  it('4A: overlayLiveRunUsage omits stale window, preserves newer compacted snapshot, ignores ephemeral roles, and renders 0%/100% cache boundaries', async () => {
    const session = {
      ...makeSession({
        roles: [
          {
            ...defaultBuiltInAdvisorRole('codex'),
            model: 'gpt-5.4',
            definitionRevision: 1,
            retiredAt: null,
          },
        ],
      }),
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    }
    const getSessionUsage = vi.fn<NonNullable<DesktopBridge['getSessionUsage']>>(async () => ({
      ok: true as const,
      value: {
        sessionId: session.id,
        roleContexts: [
          {
            roleId: LEAD_ROLE_ID,
            roleSlug: LEAD_ROLE_ID,
            roleDisplayName: 'Lead',
            agentId: 'claude',
            contextUsedTokens: 45_000,
            contextWindowTokens: 200_000,
            updatedAt: '2026-12-08T00:00:05.000Z',
          },
        ],
        roleTotals: [],
      },
    }))
    Reflect.set(window, 'pact', { getSessionUsage })

    // 1. Older live run sample (00:00:03) must NOT overwrite newer compacted snapshot (00:00:05).
    const olderLive: AgentRun = {
      contextMode: 'incremental_handoff',
      id: 'run-live',
      sessionId: session.id,
      userMessageId: 'u1',
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      status: 'running',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      createdAt: '2026-12-08T00:00:00.000Z',
      updatedAt: '2026-12-08T00:00:03.000Z',
      usage: { contextUsedTokens: 150_000, contextWindowTokens: 200_000 },
    }
    const view = render(
      <SessionUsageProbe session={session} latestRun={olderLive} activeRun={olderLive} />,
    )
    await waitFor(() =>
      expect(
        view.container.querySelector('[data-probe-used]')?.getAttribute('data-probe-used'),
      ).toBe('45000'),
    )

    // 2. Newer live run without contextWindowTokens must NOT borrow stale 200k window.
    const newerUnknownWindow: AgentRun = {
      ...olderLive,
      updatedAt: '2026-12-08T00:00:06.000Z',
      usage: { contextUsedTokens: 80_000 },
    }
    view.rerender(
      <SessionUsageProbe
        session={session}
        latestRun={newerUnknownWindow}
        activeRun={newerUnknownWindow}
      />,
    )
    expect(view.container.querySelector('[data-probe-used]')?.getAttribute('data-probe-used')).toBe(
      '80000',
    )
    expect(
      view.container.querySelector('[data-probe-window]')?.getAttribute('data-probe-window'),
    ).toBe('')

    // 3. Ephemeral cold specialist live run must NOT enter roleContexts.
    const ephemeralRun: AgentRun = {
      ...olderLive,
      id: 'run-ephemeral',
      roleId: 'builtin:advisor',
      roleSlug: 'advisor',
      rolePersistence: 'ephemeral_cold',
      updatedAt: '2026-12-08T00:00:07.000Z',
      usage: { contextUsedTokens: 12_000, contextWindowTokens: 128_000 },
    }
    view.rerender(
      <SessionUsageProbe session={session} latestRun={olderLive} activeRun={ephemeralRun} />,
    )
    expect(
      view.container.querySelector('[data-probe-contexts]')?.getAttribute('data-probe-contexts'),
    ).toBe(LEAD_ROLE_ID)

    // 4. Cache hit percent boundaries: exact 0%, rounded 0%, 100%, and zero-denominator omitted.
    const boundaries = render(
      <SessionUsageControl
        sessionId={session.id}
        isSideChat={false}
        usage={{
          sessionId: session.id,
          roleContexts: [],
          roleTotals: [
            {
              roleId: LEAD_ROLE_ID,
              roleSlug: LEAD_ROLE_ID,
              roleDisplayName: 'ExactZero',
              agentId: 'claude',
              capability: 'write',
              runCount: 1,
              inputTokens: 100,
              outputTokens: 50,
              cacheReadTokens: 0,
              cacheWriteTokens: 20,
              durationMs: 500,
            },
            {
              roleId: 'role-round-zero',
              roleSlug: 'round-zero',
              roleDisplayName: 'RoundZero',
              agentId: 'codex',
              capability: 'read_only',
              runCount: 1,
              inputTokens: 10_000,
              outputTokens: 10,
              cacheReadTokens: 1,
              cacheWriteTokens: 0,
              durationMs: 500,
            },
            {
              roleId: 'role-full',
              roleSlug: 'full',
              roleDisplayName: 'FullCache',
              agentId: 'agy',
              capability: 'read_only',
              runCount: 1,
              inputTokens: 0,
              outputTokens: 10,
              cacheReadTokens: 500,
              cacheWriteTokens: 0,
              durationMs: 500,
            },
            {
              roleId: 'role-empty',
              roleSlug: 'empty',
              roleDisplayName: 'NoDenom',
              agentId: 'claude',
              capability: 'read_only',
              runCount: 1,
              inputTokens: 0,
              outputTokens: 25,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              durationMs: 500,
            },
          ],
        }}
      />,
    )
    expect(boundaries.queryByText('0% cache hit')).toBeNull()
    expect(boundaries.getByText('100% cache hit')).toBeTruthy()
    expect(boundaries.getByText('10.2k tokens')).toBeTruthy()
    const zeroRow = boundaries.container.querySelector('[data-pact-usage-role-row="lead"]')
    expect(zeroRow?.textContent).not.toContain('cache hit')
    const noDenomRow = boundaries.container.querySelector('[data-pact-usage-role-row="role-empty"]')
    expect(noDenomRow?.textContent).not.toContain('cache hit')
    boundaries.unmount()

    // 5. Unreported token breakdown: hide "By role" when no role reported tokens; show "—" for unreported role alongside a reported role.
    const contextOnly = render(
      <SessionUsageControl
        sessionId={session.id}
        isSideChat={false}
        usage={{
          sessionId: session.id,
          roleContexts: [
            {
              roleId: LEAD_ROLE_ID,
              roleSlug: LEAD_ROLE_ID,
              roleDisplayName: 'Lead',
              agentId: 'agy',
              contextUsedTokens: 19_700,
              contextWindowTokens: 1_000_000,
              updatedAt: '2026-12-08T00:00:00.000Z',
            },
          ],
          roleTotals: [
            {
              roleId: LEAD_ROLE_ID,
              roleSlug: LEAD_ROLE_ID,
              roleDisplayName: 'Lead',
              agentId: 'agy',
              capability: 'write',
              runCount: 1,
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              durationMs: 0,
            },
          ],
        }}
      />,
    )
    expect(contextOnly.queryByText('Session total')).toBeNull()
    expect(contextOnly.getByText('19.7k / 1m · 2%')).toBeTruthy()
    contextOnly.unmount()

    const mixedReported = render(
      <SessionUsageControl
        sessionId={session.id}
        isSideChat={false}
        usage={{
          sessionId: session.id,
          roleContexts: [],
          roleTotals: [
            {
              roleId: LEAD_ROLE_ID,
              roleSlug: LEAD_ROLE_ID,
              roleDisplayName: 'Lead',
              agentId: 'agy',
              capability: 'write',
              runCount: 1,
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              durationMs: 0,
            },
            {
              roleId: 'builtin:advisor',
              roleSlug: 'advisor',
              roleDisplayName: 'Advisor',
              agentId: 'codex',
              capability: 'read_only',
              runCount: 1,
              inputTokens: 5_000,
              outputTokens: 400,
              cacheReadTokens: 2_000,
              cacheWriteTokens: 0,
              durationMs: 1_200,
            },
          ],
        }}
      />,
    )
    const leadRow = mixedReported.container.querySelector('[data-pact-usage-role-row="lead"]')
    expect(leadRow?.textContent).toContain('—')
    expect(leadRow?.textContent).not.toContain('0')
  })
})

function SessionUsageProbe({
  session,
  latestRun,
  activeRun,
}: {
  session: CollaborationSession
  latestRun: AgentRun
  activeRun: AgentRun | undefined
}): React.JSX.Element {
  const result = useSessionUsage({
    session,
    latestRun,
    activeRun,
  })
  const leadCtx = result.usage?.roleContexts.find((item) => item.roleId === LEAD_ROLE_ID)
  return (
    <div
      data-probe-used={String(leadCtx?.contextUsedTokens ?? '')}
      data-probe-window={String(leadCtx?.contextWindowTokens ?? '')}
      data-probe-contexts={(result.usage?.roleContexts ?? []).map((c) => c.roleId).join(',')}
    />
  )
}
