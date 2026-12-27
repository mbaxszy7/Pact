// @vitest-environment jsdom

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

import {
  defaultBuiltInAdvisorRole,
  type CollaborationSession,
  type DesktopBridge,
  type UniversalSkill,
  type UniversalSkillDocument,
  type UniversalSkillSelection,
} from '@pact/contracts'

import { SkillDocumentPanel } from './SkillDocumentPanel'
import { useSkillComposer } from './useSkillComposer'

const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)

const session: CollaborationSession = {
  id: '11111111-1111-4111-8111-111111111111',
  projectId: '22222222-2222-4222-8222-222222222222',
  title: 'Universal Skill Composer',
  titleSource: 'local',
  status: 'idle',
  createdAt: '2026-12-27T00:00:00.000Z',
  updatedAt: '2026-12-27T00:00:00.000Z',
  settingsRevision: 1,
  settings: {
    lead: { agentId: 'codex', model: null, effort: null, speed: 'native' },
    roles: [{ ...defaultBuiltInAdvisorRole('claude'), definitionRevision: 1 }],
  },
  activity: { state: 'idle' },
  hasUnread: false,
}

const projectSkill: UniversalSkill = {
  origin: 'universal',
  id: HASH_A,
  scope: 'project',
  name: 'browser-check',
  description: 'Verify responsive layout.',
  enabled: true,
  approved: true,
  contentHash: HASH_A,
  hasScripts: true,
  overridesGlobal: true,
  files: ['SKILL.md', 'references/breakpoints.md', 'scripts/check.mjs'],
}

const shadowedGlobal: UniversalSkill = {
  origin: 'universal',
  id: HASH_B,
  scope: 'global',
  name: 'browser-check',
  description: 'Shadowed global copy.',
  enabled: true,
  approved: true,
  contentHash: HASH_B,
  hasScripts: false,
  shadowedByProject: true,
  files: ['SKILL.md'],
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('M3 Universal Skills in useSkillComposer & SkillDocumentPanel', () => {
  it('lists eligible universal skills (hiding shadowed global), emits universal chip, avoids wrong_agent on @role switch, and triggers zero native catalog probes on pure universal verify', async () => {
    const readSkillCatalog = vi.fn<DesktopBridge['readSkillCatalog']>(async (input) => ({
      ok: true as const,
      value: {
        agentId: input.agentId,
        generation: '33333333-3333-4333-8333-333333333333',
        checkedAt: '2026-12-27T00:00:00.000Z',
        skills: [],
        total: 0,
        nextOffset: null,
      },
    }))
    const listUniversalSkills = vi.fn<DesktopBridge['listUniversalSkills']>(async () => ({
      ok: true as const,
      value: {
        skills: [projectSkill, shadowedGlobal],
        nextOffset: null,
        totalCount: 2,
        generation: 'gen-1',
      },
    }))
    const cancelSkillCatalog = vi.fn<DesktopBridge['cancelSkillCatalog']>(async () => ({
      ok: true as const,
      value: { ready: true as const },
    }))
    vi.stubGlobal('pact', { readSkillCatalog, listUniversalSkills, cancelSkillCatalog })

    // 1. Opening '/' loads universal options without shadowed global duplicate
    const { result, unmount } = renderHook(() =>
      useSkillComposer({
        session,
        text: '/bro',
        selections: [],
        disabled: false,
      }),
    )
    act(() => {
      result.current.update('/bro', 4, [])
    })
    await waitFor(() => expect(result.current.universalOptions).toHaveLength(1))
    expect(result.current.universalOptions[0]?.scope).toBe('project')

    let chosen: ReturnType<typeof result.current.choose>
    act(() => {
      chosen = result.current.choose(result.current.universalOptions[0]!)
    })
    expect(chosen!.skill).toEqual({
      origin: 'universal',
      id: HASH_A,
      scope: 'project',
      name: 'browser-check',
      start: 0,
      end: 14,
    })

    // 2. Pure universal selection targeted at @advisor (claude, different CLI from codex lead)
    // MUST NOT show wrong_agent warning AND MUST NOT call native readSkillCatalog during verify()!
    unmount()
    readSkillCatalog.mockClear()
    const selection: UniversalSkillSelection = {
      origin: 'universal',
      id: HASH_A,
      scope: 'project',
      name: 'browser-check',
      start: 9,
      end: 23,
    }
    const { result: verifyHook } = renderHook(() =>
      useSkillComposer({
        session,
        text: '@advisor /browser-check audit',
        selections: [selection],
        disabled: false,
      }),
    )
    await waitFor(() => expect(verifyHook.current.checking).toBe(false))
    expect(verifyHook.current.warning).toBeUndefined()
    expect(readSkillCatalog).not.toHaveBeenCalled()
  })

  it('renders universal SkillDocumentPanel with file tabs, scripts notice, and Back to side chat', () => {
    const onSelectFile = vi.fn<(path: string) => void>()
    const onBackToSideChat = vi.fn<() => void>()
    const doc: UniversalSkillDocument = {
      status: 'available',
      origin: 'universal',
      scope: 'project',
      name: 'browser-check',
      skillId: HASH_A,
      content: '# Breakpoints',
      contentHash: HASH_A,
      updatedAt: '2026-12-27T00:00:00.000Z',
      hasScripts: true,
      approved: true,
      files: ['SKILL.md', 'references/breakpoints.md', 'scripts/check.mjs'],
      activeFile: 'SKILL.md',
      findings: [],
    }
    render(
      <SkillDocumentPanel
        state={{
          sessionId: session.id,
          skill: { origin: 'universal', id: HASH_A, scope: 'project', name: 'browser-check' },
          activeFile: 'SKILL.md',
          loading: false,
          document: doc,
        }}
        expanded={false}
        onExpandedChange={() => undefined}
        onClose={() => undefined}
        onBackToSideChat={onBackToSideChat}
        onRetry={() => undefined}
        onSelectFile={onSelectFile}
      />,
    )
    expect(screen.getByText(/executable scripts/i)).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: 'references/breakpoints.md' }))
    expect(onSelectFile).toHaveBeenCalledWith('references/breakpoints.md')
    fireEvent.click(screen.getByRole('button', { name: /back to side chat/i }))
    expect(onBackToSideChat).toHaveBeenCalledTimes(1)
  })

  it('coalesces concurrent universal catalog reads on bare /name and keeps SkillDocumentPanel file tabs clickable on secondary-tab error (M3 Review F1/F2)', async () => {
    const readSkillCatalog = vi.fn<DesktopBridge['readSkillCatalog']>(async (input) => ({
      ok: true as const,
      value: {
        agentId: input.agentId,
        generation: '33333333-3333-4333-8333-333333333333',
        checkedAt: '2026-12-27T00:00:00.000Z',
        skills: [],
        total: 0,
        nextOffset: null,
      },
    }))
    const deferredList =
      Promise.withResolvers<Awaited<ReturnType<DesktopBridge['listUniversalSkills']>>>()
    const listUniversalSkills = vi.fn<DesktopBridge['listUniversalSkills']>(
      () => deferredList.promise,
    )
    const cancelSkillCatalog = vi.fn<DesktopBridge['cancelSkillCatalog']>(async () => ({
      ok: true as const,
      value: { ready: true as const },
    }))
    vi.stubGlobal('pact', { readSkillCatalog, listUniversalSkills, cancelSkillCatalog })

    const { result, unmount } = renderHook(() =>
      useSkillComposer({
        session,
        text: '/browser-check',
        selections: [],
        disabled: false,
      }),
    )
    act(() => {
      result.current.update('/browser-check', 14, [])
    })
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 120))
    expect(listUniversalSkills.mock.calls.length).toBeGreaterThanOrEqual(1)
    deferredList.resolve({
      ok: true,
      value: {
        skills: [projectSkill],
        nextOffset: null,
        totalCount: 1,
        generation: 'gen-1',
      },
    })
    await waitFor(() => expect(result.current.checking).toBe(false))
    expect(result.current.warning).toBeUndefined()
    expect(result.current.universalOptions).toHaveLength(1)
    expect(
      readSkillCatalog.mock.calls.some((call) => call[0].names?.includes('browser-check')),
    ).toBe(false)
    unmount()

    // F2: Preserved files allow returning to SKILL.md even when secondary tab fails
    const onSelectFile = vi.fn<(path: string) => void>()
    render(
      <SkillDocumentPanel
        state={{
          sessionId: session.id,
          skill: { origin: 'universal', id: HASH_A, scope: 'project', name: 'browser-check' },
          activeFile: 'scripts/check.mjs',
          files: ['SKILL.md', 'references/breakpoints.md', 'scripts/check.mjs'],
          hasScripts: true,
          loading: false,
          error: 'Failed to read scripts/check.mjs',
        }}
        expanded={false}
        onExpandedChange={() => undefined}
        onClose={() => undefined}
        onRetry={() => undefined}
        onSelectFile={onSelectFile}
      />,
    )
    expect(screen.getByRole('alert').textContent).toContain('Failed to read scripts/check.mjs')
    fireEvent.click(screen.getByRole('tab', { name: 'SKILL.md' }))
    expect(onSelectFile).toHaveBeenCalledWith('SKILL.md')
  })

  it('clears in-flight universal fetch handle on close() so reopening / immediately fetches fresh catalog (M3 Round 2 regression)', async () => {
    const readSkillCatalog = vi.fn<DesktopBridge['readSkillCatalog']>(async (input) => ({
      ok: true as const,
      value: {
        agentId: input.agentId,
        generation: '33333333-3333-4333-8333-333333333333',
        checkedAt: '2026-12-27T00:00:00.000Z',
        skills: [],
        total: 0,
        nextOffset: null,
      },
    }))
    const firstList =
      Promise.withResolvers<Awaited<ReturnType<DesktopBridge['listUniversalSkills']>>>()
    const listUniversalSkills = vi
      .fn<DesktopBridge['listUniversalSkills']>()
      .mockImplementationOnce(() => firstList.promise)
      .mockResolvedValue({
        ok: true,
        value: {
          skills: [projectSkill],
          nextOffset: null,
          totalCount: 1,
          generation: 'gen-2',
        },
      })
    const cancelSkillCatalog = vi.fn<DesktopBridge['cancelSkillCatalog']>(async () => ({
      ok: true as const,
      value: { ready: true as const },
    }))
    vi.stubGlobal('pact', { readSkillCatalog, listUniversalSkills, cancelSkillCatalog })

    const { result } = renderHook(() =>
      useSkillComposer({
        session,
        text: '/bro',
        selections: [],
        disabled: false,
      }),
    )
    act(() => {
      result.current.update('/bro', 4, [])
    })
    await waitFor(() => expect(listUniversalSkills.mock.calls.length).toBeGreaterThanOrEqual(1))
    const callsBeforeClose = listUniversalSkills.mock.calls.length
    // Dismiss popover while first fetch is still pending, then reopen with next keystroke
    act(() => {
      result.current.close()
    })
    act(() => {
      result.current.update('/brow', 5, [])
    })
    await waitFor(() =>
      expect(listUniversalSkills.mock.calls.length).toBeGreaterThan(callsBeforeClose),
    )
    await waitFor(() => expect(result.current.universalOptions).toHaveLength(1))
    firstList.resolve({
      ok: true,
      value: { skills: [], nextOffset: null, totalCount: 0, generation: 'gen-1' },
    })
  })

  it('skips Universal names lookup for non-universal Native commands like /plugin:skill-name and validates via Native catalog', async () => {
    const readSkillCatalog = vi.fn<DesktopBridge['readSkillCatalog']>(async (input) => ({
      ok: true as const,
      value: {
        agentId: input.agentId,
        generation: '44444444-4444-4444-8444-444444444444',
        checkedAt: '2026-12-27T00:00:00.000Z',
        skills: [
          {
            id: 'native-plugin-skill',
            agentId: input.agentId,
            name: 'plugin:skill-name',
            description: 'Native plugin skill',
            argumentHint: '',
            source: 'plugin' as const,
            hasDocument: false,
          },
        ],
        total: 1,
        nextOffset: null,
      },
    }))
    const listUniversalSkills = vi.fn<DesktopBridge['listUniversalSkills']>(async () => ({
      ok: true as const,
      value: { skills: [], nextOffset: null, totalCount: 0, generation: 'gen-1' },
    }))
    const cancelSkillCatalog = vi.fn<DesktopBridge['cancelSkillCatalog']>(async () => ({
      ok: true as const,
      value: { ready: true as const },
    }))
    vi.stubGlobal('pact', { readSkillCatalog, listUniversalSkills, cancelSkillCatalog })

    const { result, unmount } = renderHook(() =>
      useSkillComposer({
        session,
        text: '/plugin:skill-name check this',
        selections: [],
        disabled: false,
      }),
    )

    await waitFor(() => expect(result.current.checking).toBe(false))
    expect(result.current.warning).toBeUndefined()
    expect(listUniversalSkills).not.toHaveBeenCalled()
    expect(
      readSkillCatalog.mock.calls.some((call) => call[0].names?.includes('plugin:skill-name')),
    ).toBe(true)
    unmount()
  })
})
