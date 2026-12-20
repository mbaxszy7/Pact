// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query'
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  AgentRun,
  CollaborationSession,
  ConversationMessage,
  ConversationPage,
  ConversationPatch,
  ConversationQueueState,
  DesktopBridge,
  LocaleSnapshot,
  RoleDelegationSummary,
  RpcResult,
  SessionRole,
} from '@pact/contracts'

import { parseComposerCommandPrefix } from '@pact/contracts'

import type { SessionCatalogCache } from '../workspace/session-catalog-cache'
import type { ComposerResidencyTransport } from './composer-residency-store'
import type { ConversationReadTransport } from './conversation-projection-controller'
import type { MentionQuery } from './conversation-view-helpers'
import type { ConversationViewProjection } from './conversation-window'
import type { ProjectFileTarget } from './MessageMarkdown'
import type { ConversationFlow, ConversationHistoryControls } from './useConversation'

import { LocaleProvider, useI18n } from '../../i18n/LocaleProvider'
import { sessionWorkspaceQueryKeys } from '../../query-client'
import { ComposerResidencyStore } from './composer-residency-store'
import {
  ComposerCleanBriefStrip,
  deriveResumableThreadsForRole,
  rewriteDraftForFollowUpRole,
} from './ComposerCleanBriefStrip'
import { ConversationProjectionController } from './conversation-projection-controller'
import { SpecialistDetailPanel } from './SpecialistDetailPanel'
import { useConversationActions } from './useConversationActions'
import {
  useConversationComposerController,
  useScopedCleanBriefState,
} from './useConversationComposerController'
import { useSkillComposer } from './useSkillComposer'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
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

function makeTestRun(overrides: Partial<AgentRun> & { id: string }): AgentRun {
  return {
    contextMode: 'clean_brief',
    sessionId: 'sess-1',
    userMessageId: `msg-${overrides.id}`,
    agentId: 'codex',
    roleId: 'role-security',
    roleSlug: 'security',
    roleCapability: 'read_only',
    rolePersistence: 'ephemeral_cold',
    turnWriteAccess: 'read_only',
    status: 'completed',
    attemptCount: 1,
    settingsRevision: 1,
    model: null,
    effort: null,
    resumable: true,
    createdAt: '2026-12-17T06:00:00.000Z',
    updatedAt: '2026-12-17T06:00:00.000Z',
    ...overrides,
  }
}

describe('ComposerCleanBriefStrip', () => {
  it('renders localized zh-Hans and en toggle states and calls onToggle', async () => {
    stubLocale('zh-Hans')
    const onToggle = vi.fn<() => void>()
    const { rerender } = render(
      <LocaleProvider>
        <ComposerCleanBriefStrip
          roleSlug="advisor"
          showCleanBriefToggle
          enabled={false}
          onToggle={onToggle}
        />
      </LocaleProvider>,
    )

    const toggleOff = await waitFor(() =>
      screen.getByRole('button', { name: '切换是否附带本会话前文' }),
    )
    expect(toggleOff.getAttribute('aria-pressed')).toBe('false')
    expect(toggleOff.textContent).toContain('带前文')
    expect(screen.getByText('会带上本会话前面的聊天记录与代码改动')).toBeTruthy()

    fireEvent.click(toggleOff)
    expect(onToggle).toHaveBeenCalledTimes(1)

    rerender(
      <LocaleProvider>
        <ComposerCleanBriefStrip
          roleSlug="advisor"
          showCleanBriefToggle
          enabled={true}
          onToggle={onToggle}
        />
      </LocaleProvider>,
    )
    const toggleOn = screen.getByRole('button', { name: '切换是否附带本会话前文' })
    expect(toggleOn.getAttribute('aria-pressed')).toBe('true')
    expect(toggleOn.textContent).toContain('不带前文')
    expect(screen.getByText('仅发本条消息，不把前面聊偏的记录灌给 @advisor')).toBeTruthy()

    cleanup()
    stubLocale('en')
    render(
      <LocaleProvider>
        <ComposerCleanBriefStrip
          roleSlug="security"
          showCleanBriefToggle
          enabled={true}
          onToggle={onToggle}
        />
      </LocaleProvider>,
    )
    const toggleEn = await waitFor(() =>
      screen.getByRole('button', {
        name: 'Toggle whether to include earlier chat history',
      }),
    )
    expect(toggleEn.textContent).toContain('No prior chat')
    expect(
      screen.getByText('Sends only this message so prior detours cannot bias @security'),
    ).toBeTruthy()
  })

  it('scopes cleanBriefEnabled strictly to (sessionId, roleId) so session switches and role replacements never leak', () => {
    const initialProps: { sessionId: string; roleId: string | undefined } = {
      sessionId: 'sess-a',
      roleId: 'builtin:advisor',
    }
    const { result, rerender } = renderHook(
      ({ sessionId, roleId }: { sessionId: string; roleId: string | undefined }) =>
        useScopedCleanBriefState(sessionId, roleId),
      { initialProps },
    )

    expect(result.current.enabled).toBe(false)
    act(() => {
      result.current.toggle()
    })
    expect(result.current.enabled).toBe(true)

    // Switching to Session B with an identical @advisor draft MUST NOT inherit Session A's toggle.
    rerender({ sessionId: 'sess-b', roleId: 'builtin:advisor' })
    expect(result.current.enabled).toBe(false)

    // Re-enable on Session B, then replace @advisor directly with @reviewer -> immediately resets.
    act(() => {
      result.current.toggle()
    })
    expect(result.current.enabled).toBe(true)
    rerender({ sessionId: 'sess-b', roleId: 'role-reviewer' })
    expect(result.current.enabled).toBe(false)

    // Clearing targetRoleId disables cleanly.
    rerender({ sessionId: 'sess-b', roleId: undefined })
    expect(result.current.enabled).toBe(false)
  })

  it('derives deduplicated capability-driven resumable threads capped to 5 and ignores write roles', () => {
    const securityRole: Pick<SessionRole, 'id' | 'slug' | 'agentId' | 'capability'> = {
      id: 'role-security',
      slug: 'security',
      agentId: 'codex',
      capability: 'read_only',
    }
    const writeRole: Pick<SessionRole, 'id' | 'slug' | 'agentId' | 'capability'> = {
      id: 'role-backend',
      slug: 'backend',
      agentId: 'codex',
      capability: 'write',
    }
    const runs: AgentRun[] = [
      makeTestRun({ id: 'r1', updatedAt: '2026-12-17T06:01:00.000Z' }),
      makeTestRun({ id: 'r2', resumeFromRunId: 'r1', updatedAt: '2026-12-17T06:05:00.000Z' }),
      makeTestRun({ id: 'r3', updatedAt: '2026-12-17T06:02:00.000Z', delegationId: 'del-3' }),
      makeTestRun({ id: 'r-other-cli', agentId: 'claude', updatedAt: '2026-12-17T06:09:00.000Z' }),
      makeTestRun({
        id: 'r-not-resumable',
        resumable: undefined,
        updatedAt: '2026-12-17T06:10:00.000Z',
      }),
    ]
    const messages: ConversationMessage[] = [
      {
        id: 'msg-r2',
        sessionId: 'sess-1',
        runId: 'r2',
        role: 'user',
        content: '@security Check CLI switch invalidation',
        contentRevision: 1,
        state: 'complete',
        sequence: 2,
        createdAt: '2026-12-17T06:05:00.000Z',
        updatedAt: '2026-12-17T06:05:00.000Z',
      },
    ]
    const delegations: RoleDelegationSummary[] = [
      {
        id: 'del-3',
        sessionId: 'sess-1',
        parentRunId: 'lead-1',
        rootUserMessageId: 'msg-0',
        turnSequenceOrdinal: 1,
        targetRoleId: 'role-security',
        targetRoleSlug: 'security',
        targetRoleDisplayName: 'Security',
        targetRoleRevision: 1,
        targetAgentId: 'codex',
        capability: 'read_only',
        turnWriteAccess: 'read_only',
        goal: 'Sandbox isolation audit',
        doneCriteria: 'Verify bounds',
        status: 'completed',
        specialistRunId: 'r3',
        createdAt: '2026-12-17T06:02:00.000Z',
        updatedAt: '2026-12-17T06:02:00.000Z',
      },
    ]

    const derived = deriveResumableThreadsForRole({
      role: securityRole,
      runs,
      messages,
      delegations,
    })
    expect(derived.map((t) => ({ runId: t.runId, title: t.title }))).toEqual([
      { runId: 'r2', title: 'Check CLI switch invalidation' },
      { runId: 'r3', title: 'Sandbox isolation audit' },
    ])
    expect(deriveResumableThreadsForRole({ role: writeRole, runs, messages, delegations })).toEqual(
      [],
    )

    const fallbackAssistantOnly = deriveResumableThreadsForRole({
      role: securityRole,
      runs: [makeTestRun({ id: 'r-ast', userMessageId: 'missing-user-msg' })],
      messages: [
        {
          id: 'msg-ast',
          sessionId: 'sess-1',
          runId: 'r-ast',
          role: 'assistant',
          content:
            'Audit summary without leaked tags.\n<pact_outcome status="completed">done</pact_outcome>',
          contentRevision: 1,
          state: 'complete',
          sequence: 9,
          createdAt: '2026-12-17T06:06:00.000Z',
          updatedAt: '2026-12-17T06:06:00.000Z',
        },
      ],
      delegations: [],
    })
    expect(fallbackAssistantOnly[0]?.title).toBe('Audit summary without leaked tags.')
  })

  it('renders floating New chat pill with upward menu, binds selection, clears back to New chat, and hides at 0 threads', async () => {
    stubLocale('zh-Hans')
    const onSelect = vi.fn<(runId: string | undefined) => void>()
    const threads = [
      { runId: 'run-a', title: '安全边界核查', updatedAt: new Date().toISOString() },
      {
        runId: 'run-b',
        title: 'SQLite 锁粒度审查',
        updatedAt: new Date(Date.now() - 180_000).toISOString(),
      },
    ]
    const onToggleNoop = vi.fn<() => void>()
    const { rerender, container } = render(
      <LocaleProvider>
        <ComposerCleanBriefStrip
          roleSlug="security"
          enabled={false}
          onToggle={onToggleNoop}
          resumableThreads={threads}
          selectedResumeRunId={undefined}
          onSelectResumeRunId={onSelect}
        />
      </LocaleProvider>,
    )

    const trigger = await waitFor(() =>
      screen.getByRole('button', { name: '选择 @security 的审查线程' }),
    )
    expect(trigger.textContent).toContain('新对话')
    expect(container.querySelector('[data-pact-clean-brief-strip]')).toBeNull()
    expect(container.querySelector('[data-pact-clean-brief-toggle]')).toBeNull()

    fireEvent.click(trigger)
    expect(screen.getByText('开启新线程，自动带入当前主聊天上下文')).toBeTruthy()
    fireEvent.click(screen.getByRole('menuitemradio', { name: /安全边界核查/u }))
    expect(onSelect).toHaveBeenCalledWith('run-a')

    rerender(
      <LocaleProvider>
        <ComposerCleanBriefStrip
          roleSlug="security"
          enabled={false}
          onToggle={onToggleNoop}
          resumableThreads={threads}
          selectedResumeRunId="run-a"
          onSelectResumeRunId={onSelect}
        />
      </LocaleProvider>,
    )
    expect(screen.getByRole('button', { name: '选择 @security 的审查线程' }).textContent).toContain(
      '安全边界核查',
    )
    fireEvent.click(screen.getByRole('button', { name: '切回新对话' }))
    expect(onSelect).toHaveBeenLastCalledWith(undefined)

    rerender(
      <LocaleProvider>
        <ComposerCleanBriefStrip
          roleSlug="security"
          enabled={false}
          onToggle={onToggleNoop}
          resumableThreads={[]}
          selectedResumeRunId={undefined}
          onSelectResumeRunId={onSelect}
        />
      </LocaleProvider>,
    )
    expect(container.querySelector('[data-pact-readonly-thread-picker]')).toBeNull()
  })

  it('deduplicates branched chains by nativeSessionId, caps at 5, excludes superseded clarification runs, keeps ancestor binding out of the menu, preserves /skill on follow-up rewrite, and supports keyboard navigation', async () => {
    const role = {
      id: 'role-security',
      slug: 'security',
      agentId: 'codex' as const,
      capability: 'read_only' as const,
    }
    const makeRun = (overrides: Partial<AgentRun> & { id: string }): AgentRun => ({
      contextMode: 'incremental_handoff',
      sessionId: 'sess-1',
      userMessageId: `msg-${overrides.id}`,
      agentId: role.agentId,
      roleId: role.id,
      roleSlug: role.slug,
      roleCapability: role.capability,
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      status: 'completed',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      resumable: true,
      createdAt: '2026-12-17T06:00:00.000Z',
      updatedAt: '2026-12-17T06:00:00.000Z',
      ...overrides,
    })

    // Branched chain A -> B and A -> C sharing nativeSessionId 't-branch' must collapse to ONLY C!
    // Plus 5 more distinct threads -> total capped at 5 newest.
    // Plus superseded clarification Run X (delegation still running / specialistRunId moved to Y) excluded!
    const runs: AgentRun[] = [
      makeRun({ id: 'a', nativeSessionId: 't-branch', updatedAt: '2026-12-17T06:01:00.000Z' }),
      makeRun({
        id: 'b',
        resumeFromRunId: 'a',
        nativeSessionId: 't-branch',
        updatedAt: '2026-12-17T06:02:00.000Z',
      }),
      makeRun({
        id: 'c',
        resumeFromRunId: 'a',
        nativeSessionId: 't-branch',
        updatedAt: '2026-12-17T06:10:00.000Z',
      }),
      makeRun({
        id: 'clar-old',
        delegationId: 'del-clar',
        nativeSessionId: 't-clar',
        updatedAt: '2026-12-17T06:11:00.000Z',
      }),
      makeRun({ id: 't2', nativeSessionId: 't2', updatedAt: '2026-12-17T06:09:00.000Z' }),
      makeRun({ id: 't3', nativeSessionId: 't3', updatedAt: '2026-12-17T06:08:00.000Z' }),
      makeRun({ id: 't4', nativeSessionId: 't4', updatedAt: '2026-12-17T06:07:00.000Z' }),
      makeRun({ id: 't5', nativeSessionId: 't5', updatedAt: '2026-12-17T06:06:00.000Z' }),
      makeRun({ id: 't6-old', nativeSessionId: 't6', updatedAt: '2026-12-17T06:00:30.000Z' }),
    ]
    const delegations: RoleDelegationSummary[] = [
      {
        id: 'del-clar',
        sessionId: 'sess-1',
        parentRunId: 'lead-1',
        rootUserMessageId: 'msg-0',
        turnSequenceOrdinal: 1,
        targetRoleId: 'role-security',
        targetRoleSlug: 'security',
        targetRoleDisplayName: 'Security',
        targetRoleRevision: 1,
        targetAgentId: 'codex',
        capability: 'read_only',
        turnWriteAccess: 'read_only',
        status: 'running',
        specialistRunId: 'clar-new',
        goal: 'Clarification in progress',
        doneCriteria: 'Done',
        createdAt: '2026-12-17T06:00:00.000Z',
        updatedAt: '2026-12-17T06:11:00.000Z',
      },
    ]
    const derived = deriveResumableThreadsForRole({
      role,
      runs,
      messages: [],
      delegations,
    })
    expect(derived.map((item) => item.runId)).toEqual(['c', 't2', 't3', 't4', 't5'])

    // rewriteDraftForFollowUpRole preserves /lint skill & shifts ranges when switching @alpha -> @beta.
    const lintSkillId = 'b'.repeat(64)
    const alphaWithSkill = rewriteDraftForFollowUpRole(
      {
        text: '@alpha /lint inspect edge cases',
        skills: [{ id: lintSkillId, agentId: 'codex', name: 'lint', start: 7, end: 12 }],
      },
      { slug: 'security', agentId: 'codex' },
    )
    expect(alphaWithSkill.ok).toBe(true)
    if (!alphaWithSkill.ok) throw new Error('expected follow-up rewrite to succeed')
    expect(alphaWithSkill.document.text).toBe('@security /lint inspect edge cases')
    expect(alphaWithSkill.document.skills).toEqual([
      { id: lintSkillId, agentId: 'codex', name: 'lint', start: 10, end: 15 },
    ])
    expect(alphaWithSkill.document.mention).toMatchObject({
      token: '@security',
      start: 0,
      end: 9,
    })
    // Rejects /plan without mutating draft.
    const planBlocked = rewriteDraftForFollowUpRole(
      { text: '/plan draft auth migration', skills: [] },
      { slug: 'security', agentId: 'codex' },
    )
    expect(planBlocked).toEqual({ ok: false, reason: 'incompatible_command' })

    // Ancestor binding renders via selectedResumeThread without duplicating inside menu,
    // and Escape closes menu and restores focus to trigger.
    stubLocale('en')
    const onSelect = vi.fn<(runId: string | undefined) => void>()
    const onToggle = vi.fn<() => void>()
    render(
      <LocaleProvider>
        <ComposerCleanBriefStrip
          roleSlug="security"
          enabled={false}
          onToggle={onToggle}
          resumableThreads={derived}
          selectedResumeRunId="a"
          selectedResumeThread={{
            runId: 'a',
            title: 'Ancestor review A',
            updatedAt: '2026-12-17T06:01:00.000Z',
          }}
          onSelectResumeRunId={onSelect}
        />
      </LocaleProvider>,
    )
    const trigger = await waitFor(() =>
      screen.getByRole('button', { name: 'Choose review thread for @security' }),
    )
    expect(trigger.textContent).toContain('Ancestor review A')
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    const options = screen.getAllByRole('menuitemradio')
    // 1 "New chat" + 5 deduplicated tips (ancestor 'a' is NOT duplicated in the menu!)
    expect(options).toHaveLength(6)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('appends a trailing separator space for same-role, uppercase, and leading-/skill drafts without trailing whitespace, and catches composer capacity errors cleanly', () => {
    const lintSkillId = 'c'.repeat(64)
    const target = { slug: 'security', agentId: 'codex' as const }

    // 1. Same-role draft `@security` without trailing space -> appends `' '` so immediate CJK keeps routing!
    const sameRole = rewriteDraftForFollowUpRole({ text: '@security', skills: [] }, target)
    expect(sameRole.ok).toBe(true)
    if (!sameRole.ok) throw new Error('expected same-role rewrite to succeed')
    expect(sameRole.document.text).toBe('@security ')
    expect(parseComposerCommandPrefix(`${sameRole.document.text}还有问题吗`, []).roleSlug).toBe(
      'security',
    )

    // 2. Uppercase `@SECURITY` without trailing space -> preserves case and appends `' '`!
    const upperRole = rewriteDraftForFollowUpRole({ text: '@SECURITY', skills: [] }, target)
    expect(upperRole.ok).toBe(true)
    if (!upperRole.ok) throw new Error('expected uppercase rewrite to succeed')
    expect(upperRole.document.text).toBe('@SECURITY ')
    expect(parseComposerCommandPrefix(`${upperRole.document.text}还有问题吗`, []).roleSlug).toBe(
      'security',
    )

    // 3. Leading `/lint @security` without trailing space -> preserves skill span and appends `' '`!
    const withSkill = rewriteDraftForFollowUpRole(
      {
        text: '/lint @security',
        skills: [{ id: lintSkillId, agentId: 'codex', name: 'lint', start: 0, end: 5 }],
      },
      target,
    )
    expect(withSkill.ok).toBe(true)
    if (!withSkill.ok) throw new Error('expected leading-skill rewrite to succeed')
    expect(withSkill.document.text).toBe('/lint @security ')
    expect(withSkill.document.skills).toEqual([
      { id: lintSkillId, agentId: 'codex', name: 'lint', start: 0, end: 5 },
    ])
    expect(
      parseComposerCommandPrefix(`${withSkill.document.text}还有问题吗`, withSkill.document.skills)
        .roleSlug,
    ).toBe('security')

    // 4. Oversized draft hitting composer edit capacity returns controlled `{ ok: false, reason: 'capacity' }` instead of throwing!
    const huge = rewriteDraftForFollowUpRole({ text: 'a'.repeat(265_000), skills: [] }, target)
    expect(huge).toMatchObject({ ok: false, reason: 'capacity' })
  })

  it('keeps SpecialistDetailPanel Stop enabled while followUpDisabled disables only Follow-up', async () => {
    stubLocale('en')
    const baseRun: AgentRun = {
      contextMode: 'clean_brief',
      id: 'run-spec-1',
      sessionId: 'sess-panel',
      userMessageId: 'msg-1',
      agentId: 'codex',
      roleId: 'role-security',
      roleSlug: 'security',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      delegationId: 'del-1',
      fanoutBatchId: 'batch-1',
      status: 'running',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      resumable: false,
      createdAt: '2026-12-17T06:00:00.000Z',
      updatedAt: '2026-12-17T06:00:00.000Z',
    }
    const onClose = vi.fn<() => void>()
    const onOpenProjectFile = vi.fn<(target: ProjectFileTarget) => void>()
    const onStopSpecialist = vi.fn<(runId: string) => Promise<boolean>>(async () => true)
    const onFollowUpSpecialistRun = vi.fn<(run: AgentRun) => void>()
    const { rerender } = render(
      <LocaleProvider>
        <SpecialistDetailPanel
          run={baseRun}
          activities={[]}
          disabled={false}
          followUpDisabled
          onClose={onClose}
          onOpenProjectFile={onOpenProjectFile}
          onStopSpecialist={onStopSpecialist}
          onFollowUpSpecialistRun={onFollowUpSpecialistRun}
        />
      </LocaleProvider>,
    )
    const stopBtn = await waitFor(() =>
      screen.getByRole('button', { name: /Stop only @security/u }),
    )
    expect(stopBtn.hasAttribute('disabled')).toBe(false)

    rerender(
      <LocaleProvider>
        <SpecialistDetailPanel
          run={{ ...baseRun, status: 'completed', resumable: true }}
          activities={[]}
          disabled={false}
          followUpDisabled
          onClose={onClose}
          onOpenProjectFile={onOpenProjectFile}
          onStopSpecialist={onStopSpecialist}
          onFollowUpSpecialistRun={onFollowUpSpecialistRun}
        />
      </LocaleProvider>,
    )
    const followUpBtn = await waitFor(() =>
      screen.getByRole('button', { name: /Follow up with @security/u }),
    )
    expect(followUpBtn.hasAttribute('disabled')).toBe(true)
  })

  it('enforces single-flight authoritative thread reads immune to text.delta spam and invalidates stale cache on read failure', async () => {
    const deferredResolvers: Array<(result: RpcResult<ConversationPage>) => void> = []
    const getConversation = vi.fn<DesktopBridge['getConversation']>(
      () =>
        new Promise<RpcResult<ConversationPage>>((resolve) => {
          deferredResolvers.push(resolve)
        }),
    )
    const localeSnapshot: LocaleSnapshot = {
      requested: { preference: 'en', revision: 1 },
      effective: { locale: 'en', systemLocale: 'en', direction: 'ltr', revision: 1 },
    }
    vi.stubGlobal('pact', {
      onLocaleChanged: vi.fn<DesktopBridge['onLocaleChanged']>(() => () => undefined),
      getLocaleSettings: vi.fn<DesktopBridge['getLocaleSettings']>(async () => ({
        ok: true,
        value: localeSnapshot,
      })),
      updateLocaleSettings: vi.fn<DesktopBridge['updateLocaleSettings']>(async () => ({
        ok: true,
        value: localeSnapshot,
      })),
      cancelSkillCatalog: vi.fn<DesktopBridge['cancelSkillCatalog']>(async () => ({
        ok: true,
        value: { ready: true },
      })),
      getConversation,
    })

    const securityRole: SessionRole = {
      id: 'role-security',
      slug: 'security',
      isBuiltin: false,
      displayName: 'Security',
      specialty: 'Audits',
      capability: 'read_only',
      writeScope: null,
      agentId: 'codex',
      model: null,
      effort: null,
      speed: 'native',
      instructions: '',
      position: 1,
      definitionRevision: 1,
      retiredAt: null,
    }
    const session: CollaborationSession = {
      id: 'sess-sf-1',
      projectId: 'proj-1',
      title: 'Single Flight Session',
      titleSource: 'local',
      status: 'discussing',
      activity: { state: 'idle' },
      hasUnread: false,
      settingsRevision: 1,
      settings: {
        lead: {
          agentId: 'claude',
          capability: 'write',
          permissionMode: 'ask',
          model: null,
          effort: null,
          speed: 'native',
        },
        roles: [securityRole],
      },
      createdAt: '2026-12-17T06:00:00.000Z',
      updatedAt: '2026-12-17T06:00:00.000Z',
    }
    const historyStub: ConversationHistoryControls = {
      protectReading: vi.fn<(messageId: string | undefined) => void>(),
      readingPositionLost: false,
      retryRead: vi.fn<() => void>(),
      window: undefined,
      loadingPage: false,
      pageError: undefined,
      gapRecoveryPending: false,
      historyResyncToken: 0,
      loadingActivityKey: undefined,
      draftLimitExceeded: false,
      draftsLoading: false,
      draftError: false,
      retryDrafts: vi.fn<() => void>(),
      retryComments: vi.fn<() => void>(),
      activityError: undefined,
      oversizedActivities: {},
      expandedActivityBody: undefined,
      loadOlder: vi.fn<() => Promise<void>>(async () => undefined),
      loadLatest: vi.fn<() => Promise<void>>(async () => undefined),
      recoverFromGap: vi.fn<(messageId: string) => Promise<void>>(async () => undefined),
      ensureMessage: vi.fn<(messageId: string) => Promise<void>>(async () => undefined),
      loadActivities: vi.fn<() => Promise<void>>(async () => undefined),
      loadRunArtifacts: vi.fn<() => Promise<void>>(async () => undefined),
      closeRunArtifacts: vi.fn<() => void>(),
      loadMoreActivityBody: vi.fn<() => void>(),
    }

    const makeSnapshot = (sequence: number, runs: AgentRun[]): ConversationViewProjection => ({
      sessionId: session.id,
      session,
      observation: { incarnation: 'inc-1', sequence },
      messages: [],
      runs,
      delegations: [],
      activities: [],
      draftComments: [],
      commentsRevision: 0,
      nativeContexts: [],
    })

    const submitStagedReviewFix = vi.fn<() => Promise<void>>(async () => undefined)
    const setMentionQuery = vi.fn<React.Dispatch<React.SetStateAction<MentionQuery | undefined>>>()
    const setActiveMentionIndex = vi.fn<React.Dispatch<React.SetStateAction<number>>>()
    const setAnsweredDecisionKey = vi.fn<React.Dispatch<React.SetStateAction<string | undefined>>>()
    const setCommentEditorUndefined = vi.fn<() => void>()
    const resetScrollForSubmit = vi.fn<() => void>()
    const refreshTaskPlan = vi.fn<() => void>()
    const onComposerChange = vi.fn<(value: string) => void>()
    const onComposerSkillsChange = vi.fn<() => void>()
    const onComposerMentionChange = vi.fn<() => void>()
    const onSend = vi.fn<ConversationFlow['send']>(async () => true)
    const onNotice = vi.fn<(message: string) => void>()

    const { result, rerender } = renderHook(
      ({ snapshot }) => {
        const { t } = useI18n()
        const skillComposer = useSkillComposer({
          session,
          text: '@security check auth',
          selections: [],
          disabled: true,
        })
        return useConversationComposerController({
          session,
          snapshot,
          history: historyStub,
          isSideChat: false,
          activePair: ['claude', 'codex'] as const,
          defaultRecipient: 'claude' as const,
          composer: '@security check auth',
          composerSkills: [],
          composerRevision: 1,
          composerImages: [],
          composerTerminals: [],
          draftComments: [],
          composerDisabled: false,
          disabled: false,
          commonComposerBlocked: false,
          mainSyncComposerBlocked: false,
          sending: false,
          responseInProgress: false,
          queueEnabled: true,
          inputTakeover: false,
          decisionAnswersReady: false,
          questionDisabled: false,
          hasStagedReviewSelection: false,
          submitStagedReviewFix,
          composerRef: { current: null },
          skillComposer,
          mentionQuery: undefined,
          setMentionQuery,
          setActiveMentionIndex,
          setAnsweredDecisionKey,
          setCommentEditorUndefined,
          resetScrollForSubmit,
          refreshTaskPlan,
          onComposerChange,
          onComposerSkillsChange,
          onComposerMentionChange,
          onSend,
          onNotice,
          t,
        })
      },
      {
        initialProps: { snapshot: makeSnapshot(1, []) },
        wrapper: ({ children }) => <LocaleProvider>{children}</LocaleProvider>,
      },
    )

    // Initial authoritative read fires once.
    expect(getConversation).toHaveBeenCalledTimes(1)

    // Simulate 5 consecutive streaming text.delta sequence bumps with unchanged runs -> ZERO extra IPC calls!
    for (let seq = 2; seq <= 6; seq += 1) {
      rerender({ snapshot: makeSnapshot(seq, []) })
    }
    expect(getConversation).toHaveBeenCalledTimes(1)

    // Resolve initial read with empty threads (cached authoritative empty list).
    await act(async () => {
      deferredResolvers.shift()!({
        ok: true,
        value: {
          scope: 'resumable-readonly-threads',
          sessionId: session.id,
          observation: { incarnation: 'inc-1', sequence: 6 },
          threads: [],
        },
      })
    })
    expect(result.current.readOnlyThreadControl?.resumableThreads).toEqual([])

    // Now a new resumable run completes locally AND the authoritative refresh fails ->
    // stale empty cache MUST be invalidated so the fresh local run immediately appears!
    const completedRun: AgentRun = {
      contextMode: 'clean_brief',
      id: 'run-fresh-local',
      sessionId: session.id,
      userMessageId: 'msg-fresh-local',
      agentId: 'codex',
      roleId: securityRole.id,
      roleSlug: securityRole.slug,
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      nativeSessionId: 'th-fresh-local',
      status: 'completed',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      resumable: true,
      createdAt: '2026-12-17T06:05:00.000Z',
      updatedAt: '2026-12-17T06:05:00.000Z',
    }
    rerender({ snapshot: makeSnapshot(7, [completedRun]) })
    expect(getConversation).toHaveBeenCalledTimes(2)
    await act(async () => {
      deferredResolvers.shift()!({
        ok: false,
        error: { code: 'INTERNAL', message: 'Transient bridge error' },
      })
    })
    await waitFor(() =>
      expect(result.current.readOnlyThreadControl?.resumableThreads.map((r) => r.runId)).toEqual([
        'run-fresh-local',
      ]),
    )
  })

  it('localizes follow-up capacity overflow notices and keeps scopedResumeTarget on stale authoritative responses', async () => {
    const securityRole: SessionRole = {
      id: 'role-security-zh',
      slug: 'security',
      isBuiltin: false,
      displayName: 'Security Auditor',
      specialty: 'Audits',
      capability: 'read_only',
      writeScope: null,
      agentId: 'codex',
      model: null,
      effort: null,
      speed: 'native',
      instructions: '',
      position: 1,
      definitionRevision: 1,
      retiredAt: null,
    }
    const baseSession: CollaborationSession = {
      id: 'sess-zh-cap',
      projectId: 'proj-1',
      title: 'Localized capacity test',
      titleSource: 'local',
      status: 'discussing',
      activity: { state: 'idle' },
      hasUnread: false,
      settingsRevision: 1,
      settings: {
        lead: {
          agentId: 'claude',
          capability: 'write',
          permissionMode: 'ask',
          model: null,
          effort: null,
          speed: 'native',
        },
        roles: [securityRole],
      },
      createdAt: '2026-12-17T06:00:00.000Z',
      updatedAt: '2026-12-17T06:00:00.000Z',
    }
    const boundRun: AgentRun = {
      contextMode: 'clean_brief',
      id: 'run-bound-zh',
      sessionId: baseSession.id,
      userMessageId: 'msg-bound-zh',
      agentId: 'codex',
      roleId: securityRole.id,
      roleSlug: securityRole.slug,
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      nativeSessionId: 'th-bound-zh',
      status: 'completed',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      resumable: true,
      createdAt: '2026-12-17T06:00:00.000Z',
      updatedAt: '2026-12-17T06:00:00.000Z',
    }
    const deferredResolvers: Array<(value: RpcResult<ConversationPage>) => void> = []
    const getConversation = vi.fn<DesktopBridge['getConversation']>(
      () =>
        new Promise((resolve) => {
          deferredResolvers.push(resolve)
        }),
    )
    const zhSnapshot: LocaleSnapshot = {
      requested: { preference: 'zh-Hans', revision: 1 },
      effective: { locale: 'zh-Hans', systemLocale: 'zh-Hans', direction: 'ltr', revision: 1 },
    }
    vi.stubGlobal('pact', {
      onLocaleChanged: vi.fn<DesktopBridge['onLocaleChanged']>(() => () => undefined),
      getLocaleSettings: vi.fn<DesktopBridge['getLocaleSettings']>(async () => ({
        ok: true,
        value: zhSnapshot,
      })),
      updateLocaleSettings: vi.fn<DesktopBridge['updateLocaleSettings']>(async () => ({
        ok: true,
        value: zhSnapshot,
      })),
      cancelSkillCatalog: vi.fn<DesktopBridge['cancelSkillCatalog']>(async () => ({
        ok: true,
        value: { ready: true },
      })),
      getConversation,
    })

    const onNotice = vi.fn<(message: string) => void>()
    const onComposerChange = vi.fn<(value: string) => void>()
    const onComposerSkillsChange = vi.fn<() => void>()
    const onComposerMentionChange = vi.fn<() => void>()
    const onSend = vi.fn<ConversationFlow['send']>(async () => true)
    const submitStagedReviewFix = vi.fn<() => Promise<void>>(async () => undefined)
    const setMentionQuery = vi.fn<React.Dispatch<React.SetStateAction<MentionQuery | undefined>>>()
    const setActiveMentionIndex = vi.fn<React.Dispatch<React.SetStateAction<number>>>()
    const setAnsweredDecisionKey = vi.fn<React.Dispatch<React.SetStateAction<string | undefined>>>()
    const setCommentEditorUndefined = vi.fn<() => void>()
    const resetScrollForSubmit = vi.fn<() => void>()
    const refreshTaskPlan = vi.fn<() => void>()
    const historyStub: ConversationHistoryControls = {
      protectReading: vi.fn<(messageId: string | undefined) => void>(),
      readingPositionLost: false,
      retryRead: vi.fn<() => void>(),
      window: undefined,
      loadingPage: false,
      pageError: undefined,
      gapRecoveryPending: false,
      historyResyncToken: 0,
      loadingActivityKey: undefined,
      draftLimitExceeded: false,
      draftsLoading: false,
      draftError: false,
      retryDrafts: vi.fn<() => void>(),
      retryComments: vi.fn<() => void>(),
      activityError: undefined,
      oversizedActivities: {},
      expandedActivityBody: undefined,
      loadOlder: vi.fn<() => Promise<void>>(async () => undefined),
      loadLatest: vi.fn<() => Promise<void>>(async () => undefined),
      recoverFromGap: vi.fn<(messageId: string) => Promise<void>>(async () => undefined),
      ensureMessage: vi.fn<(messageId: string) => Promise<void>>(async () => undefined),
      loadActivities: vi.fn<() => Promise<void>>(async () => undefined),
      loadRunArtifacts: vi.fn<() => Promise<void>>(async () => undefined),
      closeRunArtifacts: vi.fn<() => void>(),
      loadMoreActivityBody: vi.fn<() => void>(),
    }

    const makeSnapshot = (
      activeSession: CollaborationSession,
      sequence: number,
    ): ConversationViewProjection => ({
      sessionId: activeSession.id,
      session: activeSession,
      observation: { incarnation: 'inc-zh', sequence },
      messages: [],
      runs: [boundRun],
      delegations: [],
      activities: [],
      draftComments: [],
      commentsRevision: 0,
      nativeContexts: [],
    })

    const oversizedLinesDraft = '\n'.repeat(262_150)
    const { result, rerender } = renderHook(
      ({
        activeSession,
        composerText,
        sequence,
      }: {
        activeSession: CollaborationSession
        composerText: string
        sequence: number
      }) => {
        const { t } = useI18n()
        const skillComposer = useSkillComposer({
          session: activeSession,
          text: composerText,
          selections: [],
          disabled: true,
        })
        return useConversationComposerController({
          session: activeSession,
          snapshot: makeSnapshot(activeSession, sequence),
          history: historyStub,
          isSideChat: false,
          activePair: ['claude', 'codex'] as const,
          defaultRecipient: 'claude' as const,
          composer: composerText,
          composerSkills: [],
          composerRevision: 1,
          composerImages: [],
          composerTerminals: [],
          draftComments: [],
          composerDisabled: false,
          disabled: false,
          commonComposerBlocked: false,
          mainSyncComposerBlocked: false,
          sending: false,
          responseInProgress: false,
          queueEnabled: true,
          inputTakeover: false,
          decisionAnswersReady: false,
          questionDisabled: false,
          hasStagedReviewSelection: false,
          submitStagedReviewFix,
          composerRef: { current: null },
          skillComposer,
          mentionQuery: undefined,
          setMentionQuery,
          setActiveMentionIndex,
          setAnsweredDecisionKey,
          setCommentEditorUndefined,
          resetScrollForSubmit,
          refreshTaskPlan,
          onComposerChange,
          onComposerSkillsChange,
          onComposerMentionChange,
          onSend,
          onNotice,
          t,
        })
      },
      {
        initialProps: {
          activeSession: baseSession,
          composerText: oversizedLinesDraft,
          sequence: 1,
        },
        wrapper: ({ children }) => <LocaleProvider>{children}</LocaleProvider>,
      },
    )

    await waitFor(() => expect(document.documentElement.lang).toBe('zh-Hans'))

    act(() => {
      result.current.startFollowUpOnRun(boundRun)
    })
    expect(onNotice).toHaveBeenCalledTimes(1)
    expect(onNotice.mock.calls[0]?.[0]).toMatch(/[\u4e00-\u9fff]/)
    expect(onNotice.mock.calls[0]?.[0]).not.toMatch(/cannot exceed|too large/i)

    // Switch to @security draft, bind boundRun, accept sequence 10 with selectedRun,
    // then deliver an older sequence 5 without selectedRun -> scopedResumeTarget MUST remain bound!
    rerender({ activeSession: baseSession, composerText: '@security check', sequence: 2 })
    act(() => {
      result.current.startFollowUpOnRun(boundRun)
    })
    await waitFor(() => expect(deferredResolvers.length).toBeGreaterThanOrEqual(1))
    const boundEntry = {
      runId: boundRun.id,
      roleId: securityRole.id,
      roleSlug: securityRole.slug,
      agentId: 'codex' as const,
      title: 'Security check',
      updatedAt: '2026-12-17T06:00:00.000Z',
      source: 'direct' as const,
    }
    await act(async () => {
      deferredResolvers.pop()!({
        ok: true,
        value: {
          scope: 'resumable-readonly-threads',
          sessionId: baseSession.id,
          observation: { incarnation: 'inc-zh', sequence: 10 },
          threads: [boundEntry],
          selectedRun: boundEntry,
        },
      })
    })
    expect(result.current.readOnlyThreadControl?.selectedResumeRunId).toBe(boundRun.id)

    // Trigger another authoritative read (settingsRevision bump) and reply with stale sequence 5.
    rerender({
      activeSession: { ...baseSession, settingsRevision: 2 },
      composerText: '@security check',
      sequence: 11,
    })
    await waitFor(() => expect(deferredResolvers.length).toBeGreaterThanOrEqual(1))
    await act(async () => {
      deferredResolvers.pop()!({
        ok: true,
        value: {
          scope: 'resumable-readonly-threads',
          sessionId: baseSession.id,
          observation: { incarnation: 'inc-zh', sequence: 5 },
          threads: [],
          selectedRun: undefined,
        },
      })
    })
    expect(result.current.readOnlyThreadControl?.selectedResumeRunId).toBe(boundRun.id)
  })

  it('reconciles a retired-role pending standalone resend on the next send instead of wedging the session', async () => {
    const retiredRole: SessionRole = {
      id: 'role-retired-sec',
      slug: 'security',
      isBuiltin: false,
      displayName: 'Security Auditor',
      specialty: 'Audits',
      capability: 'read_only',
      writeScope: null,
      agentId: 'codex',
      model: null,
      effort: null,
      speed: 'native',
      instructions: '',
      position: 1,
      definitionRevision: 1,
      retiredAt: '2026-12-17T06:05:00.000Z',
    }
    const session: CollaborationSession = {
      id: 'sess-retired-resend',
      projectId: 'proj-1',
      title: 'Retired resend test',
      titleSource: 'local',
      status: 'discussing',
      activity: { state: 'idle' },
      hasUnread: false,
      settingsRevision: 2,
      settings: {
        lead: {
          agentId: 'claude',
          capability: 'write',
          permissionMode: 'ask',
          model: null,
          effort: null,
          speed: 'native',
        },
        roles: [retiredRole],
      },
      createdAt: '2026-12-17T06:00:00.000Z',
      updatedAt: '2026-12-17T06:05:00.000Z',
    }
    const failedRun: AgentRun = {
      contextMode: 'clean_brief',
      id: 'run-failed-sec',
      sessionId: session.id,
      userMessageId: 'msg-failed-sec',
      agentId: 'codex',
      roleId: retiredRole.id,
      roleSlug: retiredRole.slug,
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      status: 'failed',
      failureKind: 'context_resume_failed',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      createdAt: '2026-12-17T06:01:00.000Z',
      updatedAt: '2026-12-17T06:01:00.000Z',
    }
    const sendConversationMessage = vi.fn<DesktopBridge['sendConversationMessage']>()
    const enSnapshot: LocaleSnapshot = {
      requested: { preference: 'en', revision: 1 },
      effective: { locale: 'en', systemLocale: 'en', direction: 'ltr', revision: 1 },
    }
    vi.stubGlobal('pact', {
      onLocaleChanged: vi.fn<DesktopBridge['onLocaleChanged']>(() => () => undefined),
      getLocaleSettings: vi.fn<DesktopBridge['getLocaleSettings']>(async () => ({
        ok: true,
        value: enSnapshot,
      })),
      updateLocaleSettings: vi.fn<DesktopBridge['updateLocaleSettings']>(async () => ({
        ok: true,
        value: enSnapshot,
      })),
      cancelSkillCatalog: vi.fn<DesktopBridge['cancelSkillCatalog']>(async () => ({
        ok: true,
        value: { ready: true },
      })),
      sendConversationMessage,
    })

    const queryClient = new QueryClient()
    queryClient.setQueryData<SessionCatalogCache>(sessionWorkspaceQueryKeys.catalog, {
      sessions: [session],
      projectPages: {},
    })
    const residencyTransport: ComposerResidencyTransport = {
      uploadImage: vi.fn<ComposerResidencyTransport['uploadImage']>(),
      chooseImages: vi.fn<ComposerResidencyTransport['chooseImages']>(),
      releaseImage: vi.fn<(sessionId: string, imageId: string) => void>(),
      releasePreparedInput: vi.fn<(sessionId: string, inputId: string) => void>(),
    }
    const composerStore = new ComposerResidencyStore({
      activeSessionId: session.id,
      onNotice: vi.fn<(message: string) => void>(),
      transport: residencyTransport,
    })
    const listeners = new Set<(patch: ConversationPatch) => void>()
    const readTransport: ConversationReadTransport = {
      getConversation: vi.fn<ConversationReadTransport['getConversation']>(async (input) => {
        if (input.scope === 'messages') {
          return {
            ok: true,
            value: {
              scope: 'messages',
              sessionId: session.id,
              observation: { incarnation: 'inc-1', sequence: 1 },
              header: {
                session,
                commentsRevision: 1,
                nativeContexts: [],
                delegations: [],
              },
              messages: [],
              runs: [failedRun],
              hasOlder: false,
              hasNewer: false,
            },
          }
        }
        return {
          ok: true,
          value: {
            scope: 'drafts',
            sessionId: session.id,
            observation: { incarnation: 'inc-1', sequence: 1 },
            commentsRevision: 1,
            comments: [],
            hasMore: false,
          },
        }
      }),
      setConversationInterest: vi
        .fn<ConversationReadTransport['setConversationInterest']>()
        .mockResolvedValue({ ok: true, value: { ready: true } }),
      onConversationChanged: (listener) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    }
    const projection = new ConversationProjectionController({
      sessionId: session.id,
      visible: true,
      projectionActive: true,
      disableAutoInterest: true,
      onNotice: vi.fn<(message: string) => void>(),
      onErrorNotice: vi.fn<(message: string) => void>(),
      transport: readTransport,
    })
    await projection.loadInitial()
    await waitFor(() => expect(projection.getSnapshot().draftsReadyRevision).toBe(1))

    composerStore.setPendingSubmission(session.id, {
      kind: 'message',
      standalone: true,
      resendFreshFromRunId: failedRun.id,
      resendFreshRoleId: retiredRole.id,
      sourceDocument: { text: '' },
      imageIds: [],
      composerRevision: 0,
      clientMessageId: 'nonce-stale-resend',
      operationId: 'op-stale-resend',
      content: '',
      composerSnapshot: '',
      commentIds: [],
      expectedCommentsRevision: 1,
      route: { type: 'agent', agentId: 'codex' },
      routeIntent: 'explicit',
    })

    // Case 1: Reconciliation returns CONFLICT (resend never committed before retirement) ->
    // pending submission clears and the new message to Lead proceeds immediately!
    sendConversationMessage
      .mockResolvedValueOnce({
        ok: false,
        error: { code: 'CONFLICT', message: 'Role is retired.' },
      })
      .mockResolvedValueOnce({
        ok: true,
        value: {
          version: 'conversation-patch-v1',
          sessionId: session.id,
          observation: { incarnation: 'inc-1', sequence: 2 },
          session,
          messages: [],
          activities: [],
          activityStates: [],
          runs: [failedRun],
        },
      })

    const { result } = renderHook(
      () =>
        useConversationActions({
          sessionId: session.id,
          visible: true,
          onNotice: vi.fn<(message: string) => void>(),
          onErrorNotice: vi.fn<(message: string) => void>(),
          onInfoNotice: vi.fn<(message: string) => void>(),
          queryClient,
          composerStore,
          projection,
          refetchConversation: vi.fn<() => Promise<{ isError: boolean }>>(async () => ({
            isError: false,
          })),
        }),
      {
        wrapper: ({ children }) => <LocaleProvider>{children}</LocaleProvider>,
      },
    )

    let ok = false
    await act(async () => {
      ok = await result.current.send('Continue with Lead', [])
    })
    expect(ok).toBe(true)
    expect(sendConversationMessage).toHaveBeenCalledTimes(2)
    expect(sendConversationMessage.mock.calls[0]?.[0]).toMatchObject({
      clientMessageId: 'nonce-stale-resend',
      resendFreshFromRunId: failedRun.id,
    })
    expect(sendConversationMessage.mock.calls[1]?.[0]).toMatchObject({
      content: 'Continue with Lead',
    })
    expect(composerStore.getPendingSubmission(session.id)).toBeUndefined()

    // Case 2: Reconciliation returns ok (previous resend HAD committed before ACK loss) ->
    // pending settles and caches patch WITHOUT firing a duplicate send!
    composerStore.setPendingSubmission(session.id, {
      kind: 'message',
      standalone: true,
      resendFreshFromRunId: failedRun.id,
      resendFreshRoleId: retiredRole.id,
      sourceDocument: { text: '' },
      imageIds: [],
      composerRevision: 0,
      clientMessageId: 'nonce-committed-resend',
      operationId: 'op-committed-resend',
      content: '',
      composerSnapshot: '',
      commentIds: [],
      expectedCommentsRevision: 1,
      route: { type: 'agent', agentId: 'codex' },
      routeIntent: 'explicit',
    })
    sendConversationMessage.mockResolvedValueOnce({
      ok: true,
      value: {
        version: 'conversation-patch-v1',
        sessionId: session.id,
        observation: { incarnation: 'inc-1', sequence: 3 },
        session,
        messages: [],
        activities: [],
        activityStates: [],
        runs: [failedRun],
      },
    })
    let ok2 = true
    await act(async () => {
      ok2 = await result.current.send('Another message', [])
    })
    expect(ok2).toBe(false)
    expect(sendConversationMessage).toHaveBeenCalledTimes(3)
    expect(sendConversationMessage.mock.calls[2]?.[0]).toMatchObject({
      clientMessageId: 'nonce-committed-resend',
      resendFreshFromRunId: failedRun.id,
    })
    expect(composerStore.getPendingSubmission(session.id)).toBeUndefined()
  })

  it('M3A: disables unavailable read-only threads in the picker with a generic Unavailable badge', () => {
    const onSelect = vi.fn<(runId: string | undefined) => void>()
    const { container } = render(
      <LocaleProvider>
        <ComposerCleanBriefStrip
          roleSlug="advisor"
          enabled={false}
          onToggle={vi.fn<() => void>()}
          resumableThreads={[
            {
              runId: 'run-busy',
              title: 'Audit merge commit a3ccf5f1',
              updatedAt: new Date(Date.now() - 120_000).toISOString(),
              unavailable: true,
            },
            {
              runId: 'run-ready',
              title: 'Check playwright shard config',
              updatedAt: new Date(Date.now() - 600_000).toISOString(),
            },
          ]}
          onSelectResumeRunId={onSelect}
        />
      </LocaleProvider>,
    )
    fireEvent.click(container.querySelector('[data-pact-readonly-thread-trigger]')!)
    const busyOption = container.querySelector<HTMLButtonElement>(
      '[data-pact-readonly-thread-option="run-busy"]',
    )
    const readyOption = container.querySelector<HTMLButtonElement>(
      '[data-pact-readonly-thread-option="run-ready"]',
    )
    expect(busyOption?.disabled).toBe(true)
    expect(busyOption?.getAttribute('data-pact-readonly-thread-unavailable')).toBe('true')
    expect(
      busyOption?.querySelector('[data-pact-readonly-thread-unavailable-badge]')?.textContent,
    ).toBe('Unavailable')
    fireEvent.click(busyOption!)
    expect(onSelect).not.toHaveBeenCalled()
    expect(readyOption?.disabled).toBe(false)
    fireEvent.click(readyOption!)
    expect(onSelect).toHaveBeenCalledWith('run-ready')
  })

  it('M3A B6: unbinds selectedResumeRunId when authoritative selectedRun becomes unavailable and refuses selecting an unavailable thread', async () => {
    const securityRole: SessionRole = {
      id: 'role-sec-unavail',
      slug: 'security',
      isBuiltin: false,
      displayName: 'Security Auditor',
      specialty: 'Audits',
      capability: 'read_only',
      writeScope: null,
      agentId: 'codex',
      model: null,
      effort: null,
      speed: 'native',
      instructions: '',
      position: 1,
      definitionRevision: 1,
      retiredAt: null,
    }
    const baseSession: CollaborationSession = {
      id: 'sess-unavail-unbind',
      projectId: 'proj-1',
      title: 'Unavailable unbind test',
      titleSource: 'local',
      status: 'discussing',
      activity: { state: 'idle' },
      hasUnread: false,
      settingsRevision: 1,
      settings: {
        lead: {
          agentId: 'claude',
          capability: 'write',
          permissionMode: 'ask',
          model: null,
          effort: null,
          speed: 'native',
        },
        roles: [securityRole],
      },
      createdAt: '2026-12-18T00:00:00.000Z',
      updatedAt: '2026-12-18T00:00:00.000Z',
    }
    const boundRun: AgentRun = {
      id: 'run-bound-ro-1',
      sessionId: baseSession.id,
      userMessageId: 'msg-bound-ro-1',
      agentId: 'codex',
      roleId: securityRole.id,
      roleSlug: securityRole.slug,
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      contextMode: 'clean_brief',
      status: 'completed',
      resumable: true,
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      createdAt: '2026-12-18T00:00:00.000Z',
      updatedAt: '2026-12-18T00:00:00.000Z',
    }
    let nextUnavailable = false
    let obsSeq = 1
    const enSnapshot: LocaleSnapshot = {
      requested: { preference: 'en', revision: 1 },
      effective: { locale: 'en', systemLocale: 'en', direction: 'ltr', revision: 1 },
    }
    vi.stubGlobal('pact', {
      onLocaleChanged: vi.fn<DesktopBridge['onLocaleChanged']>(() => () => undefined),
      getLocaleSettings: vi.fn<DesktopBridge['getLocaleSettings']>(async () => ({
        ok: true,
        value: enSnapshot,
      })),
      updateLocaleSettings: vi.fn<DesktopBridge['updateLocaleSettings']>(async () => ({
        ok: true,
        value: enSnapshot,
      })),
      cancelSkillCatalog: vi.fn<DesktopBridge['cancelSkillCatalog']>(async () => ({
        ok: true,
        value: { ready: true },
      })),
      getConversation: vi.fn<DesktopBridge['getConversation']>(async () => {
        obsSeq += 1
        const entry = {
          runId: boundRun.id,
          roleId: securityRole.id,
          roleSlug: securityRole.slug,
          agentId: 'codex' as const,
          title: 'Security audit',
          updatedAt: '2026-12-18T00:00:00.000Z',
          source: 'direct' as const,
          ...(nextUnavailable ? { unavailable: true as const } : {}),
        }
        return {
          ok: true,
          value: {
            scope: 'resumable-readonly-threads',
            sessionId: baseSession.id,
            observation: { incarnation: 'inc-unavail', sequence: obsSeq },
            threads: [entry],
            selectedRun: entry,
          },
        }
      }),
    })
    const historyStub = {
      protectReading: vi.fn<() => void>(),
      readingPositionLost: false,
      retryRead: vi.fn<() => void>(),
      loadingPage: false,
      gapRecoveryPending: false,
      draftLimitExceeded: false,
      draftsLoading: false,
      draftError: false,
      retryDrafts: vi.fn<() => void>(),
      retryComments: vi.fn<() => void>(),
      oversizedActivities: {},
      loadOlder: vi.fn<() => Promise<void>>(async () => undefined),
      loadLatest: vi.fn<() => Promise<void>>(async () => undefined),
      recoverFromGap: vi.fn<() => Promise<void>>(async () => undefined),
      historyResyncToken: 0,
      ensureMessage: vi.fn<() => Promise<void>>(async () => undefined),
      loadActivities: vi.fn<() => Promise<void>>(async () => undefined),
      loadRunArtifacts: vi.fn<() => Promise<void>>(async () => undefined),
      closeRunArtifacts: vi.fn<() => void>(),
      loadMoreActivityBody: vi.fn<() => void>(),
    }
    const { result, rerender } = renderHook(
      ({
        activeSession,
        runs,
        queue,
      }: {
        activeSession: CollaborationSession
        runs: AgentRun[]
        queue?: ConversationQueueState | undefined
      }) => {
        const { t } = useI18n()
        const skillComposer = useSkillComposer({
          session: activeSession,
          text: '@security follow up',
          selections: [],
          disabled: true,
        })
        return useConversationComposerController({
          session: activeSession,
          snapshot: {
            sessionId: activeSession.id,
            session: activeSession,
            observation: { incarnation: 'inc-unavail', sequence: obsSeq },
            messages: [],
            runs,
            delegations: [],
            activities: [],
            draftComments: [],
            commentsRevision: 0,
            nativeContexts: [],
            ...(queue ? { queue } : {}),
          },
          history: historyStub,
          isSideChat: false,
          activePair: ['claude', 'codex'] as const,
          defaultRecipient: 'claude' as const,
          composer: '@security follow up',
          composerSkills: [],
          composerRevision: 1,
          composerImages: [],
          composerTerminals: [],
          draftComments: [],
          composerDisabled: false,
          disabled: false,
          commonComposerBlocked: false,
          mainSyncComposerBlocked: false,
          sending: false,
          responseInProgress: false,
          queueEnabled: true,
          inputTakeover: false,
          decisionAnswersReady: false,
          questionDisabled: false,
          hasStagedReviewSelection: false,
          submitStagedReviewFix: vi.fn<() => Promise<boolean>>(async () => true),
          composerRef: { current: null },
          skillComposer,
          mentionQuery: undefined,
          setMentionQuery: vi.fn<() => void>(),
          setActiveMentionIndex: vi.fn<() => void>(),
          setAnsweredDecisionKey: vi.fn<() => void>(),
          setCommentEditorUndefined: vi.fn<() => void>(),
          resetScrollForSubmit: vi.fn<() => void>(),
          refreshTaskPlan: vi.fn<() => void>(),
          onComposerChange: vi.fn<() => void>(),
          onComposerSkillsChange: vi.fn<() => void>(),
          onComposerMentionChange: vi.fn<() => void>(),
          onSend: vi.fn<() => Promise<boolean>>(async () => true),
          onNotice: vi.fn<() => void>(),
          t,
        })
      },
      {
        initialProps: {
          activeSession: baseSession,
          runs: [boundRun],
          queue: undefined as ConversationQueueState | undefined,
        },
        wrapper: ({ children }) => <LocaleProvider>{children}</LocaleProvider>,
      },
    )

    await waitFor(() =>
      expect(result.current.readOnlyThreadControl?.resumableThreads).toHaveLength(1),
    )
    act(() => {
      result.current.readOnlyThreadControl?.onSelectResumeRunId(boundRun.id)
    })
    await waitFor(() =>
      expect(result.current.readOnlyThreadControl?.selectedResumeRunId).toBe(boundRun.id),
    )

    // Thread becomes occupied/unavailable -> failureKind change triggers re-fetch -> controller must unbind!
    nextUnavailable = true
    const failedFollowUp: AgentRun = {
      ...boundRun,
      id: 'run-occ-follow',
      status: 'failed',
      failureKind: 'native_session_occupied',
      nativeEffectsState: 'not_dispatched',
      resumable: undefined,
    }
    rerender({ activeSession: baseSession, runs: [boundRun, failedFollowUp], queue: undefined })
    await waitFor(() =>
      expect(result.current.readOnlyThreadControl?.selectedResumeRunId).toBeUndefined(),
    )
    // Attempting to manually select the unavailable thread must be ignored.
    act(() => {
      result.current.readOnlyThreadControl?.onSelectResumeRunId(boundRun.id)
    })
    expect(result.current.readOnlyThreadControl?.selectedResumeRunId).toBeUndefined()

    // Queue change (with runs unchanged): queuing a follow-up makes the thread unavailable and
    // auto-unbinds; removing the queued item re-fetches and restores availability.
    nextUnavailable = false
    obsSeq += 1
    rerender({
      activeSession: baseSession,
      runs: [boundRun],
      queue: { enabled: true, revision: 1, input: null },
    })
    await waitFor(() =>
      expect(
        result.current.readOnlyThreadControl?.resumableThreads[0]?.unavailable,
      ).toBeUndefined(),
    )
    act(() => {
      result.current.readOnlyThreadControl?.onSelectResumeRunId(boundRun.id)
    })
    await waitFor(() =>
      expect(result.current.readOnlyThreadControl?.selectedResumeRunId).toBe(boundRun.id),
    )

    nextUnavailable = true
    obsSeq += 1
    rerender({
      activeSession: baseSession,
      runs: [boundRun],
      queue: {
        enabled: true,
        revision: 2,
        input: {
          id: '00000000-0000-4000-8000-000000000101',
          revision: 1,
          recipient: 'codex',
          preview: '@security queued check',
          workflowCommand: false,
          state: 'queued',
          imageCount: 0,
          commentCount: 0,
          skillCount: 0,
        },
      },
    })
    await waitFor(() =>
      expect(result.current.readOnlyThreadControl?.selectedResumeRunId).toBeUndefined(),
    )
    expect(result.current.readOnlyThreadControl?.resumableThreads[0]?.unavailable).toBe(true)

    // Removing the queued message (runs unchanged) must refresh and restore selectability.
    nextUnavailable = false
    obsSeq += 1
    rerender({
      activeSession: baseSession,
      runs: [boundRun],
      queue: { enabled: true, revision: 3, input: null },
    })
    await waitFor(() =>
      expect(
        result.current.readOnlyThreadControl?.resumableThreads[0]?.unavailable,
      ).toBeUndefined(),
    )
    act(() => {
      result.current.readOnlyThreadControl?.onSelectResumeRunId(boundRun.id)
    })
    expect(result.current.readOnlyThreadControl?.selectedResumeRunId).toBe(boundRun.id)
  })
})
