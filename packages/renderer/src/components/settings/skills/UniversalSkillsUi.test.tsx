// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  DesktopBridge,
  UniversalSkill,
  UniversalSkillDocument,
  UniversalSkillRef,
} from '@pact/contracts'

import { PinnedSkillsField } from './PinnedSkillsField'
import { ProjectSkillsCard } from './ProjectSkillsCard'
import { SkillsSettingsView } from './SkillsSettingsView'

const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)

const globalSkill: UniversalSkill = {
  origin: 'universal',
  id: HASH_A,
  scope: 'global',
  name: 'ui-atelier',
  description: 'Audit layout density and contrast.',
  enabled: true,
  approved: true,
  contentHash: HASH_A,
  hasScripts: false,
  files: ['SKILL.md'],
}

const unapprovedProjectSkill: UniversalSkill = {
  origin: 'universal',
  id: HASH_B,
  scope: 'project',
  name: 'browser-check',
  description: 'Verify responsive layout and console logs.',
  enabled: false,
  approved: false,
  contentHash: HASH_B,
  hasScripts: true,
  overridesGlobal: true,
  files: ['SKILL.md', 'scripts/check.mjs'],
}

const projectDoc: UniversalSkillDocument = {
  status: 'available',
  origin: 'universal',
  scope: 'project',
  name: 'browser-check',
  skillId: HASH_B,
  content: '---\nname: browser-check\ndescription: Verify layout.\n---\n# Body\n',
  contentHash: HASH_B,
  updatedAt: '2026-12-27T00:00:00.000Z',
  hasScripts: true,
  approved: false,
  files: ['SKILL.md', 'scripts/check.mjs'],
  activeFile: 'SKILL.md',
  findings: [
    {
      severity: 'info',
      code: 'scripts',
      message: 'Includes executable scripts.',
      file: 'scripts/check.mjs',
    },
  ],
}

function stubBridge(overrides: Partial<DesktopBridge> = {}) {
  const bridge = {
    listUniversalSkills: vi.fn<DesktopBridge['listUniversalSkills']>(async () => ({
      ok: true as const,
      value: {
        skills: [globalSkill],
        nextOffset: null,
        totalCount: 1,
        generation: 'gen-global',
      },
    })),
    readUniversalSkillPreview: vi.fn<DesktopBridge['readUniversalSkillPreview']>(async () => ({
      ok: true as const,
      value: projectDoc,
    })),
    cancelSkillDocument: vi.fn<DesktopBridge['cancelSkillDocument']>(async () => ({
      ok: true as const,
      value: { ready: true as const },
    })),
    setUniversalSkillEnabled: vi.fn<DesktopBridge['setUniversalSkillEnabled']>(async (input) => ({
      ok: true as const,
      value: { ...globalSkill, enabled: input.enabled },
    })),
    approveUniversalSkill: vi.fn<DesktopBridge['approveUniversalSkill']>(async () => ({
      ok: true as const,
      value: { ...unapprovedProjectSkill, approved: true, enabled: true },
    })),
    deleteUniversalSkill: vi.fn<DesktopBridge['deleteUniversalSkill']>(async () => ({
      ok: true as const,
      value: { deleted: true as const },
    })),
    createBlankUniversalSkill: vi.fn<DesktopBridge['createBlankUniversalSkill']>(async (input) => ({
      ok: true as const,
      value: {
        ...globalSkill,
        name: input.name,
        description: input.description,
      },
    })),
    pickAndInspectLocalSkillDirectory: vi.fn<DesktopBridge['pickAndInspectLocalSkillDirectory']>(
      async () => ({
        ok: true as const,
        value: {
          canceled: false as const,
          reviewId: '11111111-1111-4111-8111-111111111111',
          sourceKind: 'local' as const,
          name: 'imported-skill',
          description: 'Imported local skill.',
          contentHash: HASH_A,
          hasScripts: false,
          files: ['SKILL.md'],
          skillMarkdown: '---\nname: imported-skill\ndescription: Imported local skill.\n---\nHi\n',
          findings: [],
          conflictExists: false,
          expiresAt: '2026-12-27T01:00:00.000Z',
        },
      }),
    ),
    readSkillImportReviewFile: vi.fn<DesktopBridge['readSkillImportReviewFile']>(async () => ({
      ok: true as const,
      value: {
        reviewId: '11111111-1111-4111-8111-111111111111',
        relativePath: 'SKILL.md',
        content: 'Hi',
        isText: true,
        sizeBytes: 2,
      },
    })),
    installReviewedSkill: vi.fn<DesktopBridge['installReviewedSkill']>(async () => ({
      ok: true as const,
      value: { ...globalSkill, name: 'imported-skill', description: 'Imported local skill.' },
    })),
    discardSkillImportReview: vi.fn<DesktopBridge['discardSkillImportReview']>(async () => ({
      ok: true as const,
      value: { discarded: true as const },
    })),
    openGlobalSkillsFolder: vi.fn<DesktopBridge['openGlobalSkillsFolder']>(async () => ({
      ok: true as const,
      value: { opened: true as const },
    })),
    ...overrides,
  }
  vi.stubGlobal('pact', bridge)
  return bridge
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('M2 Universal Skills UI components', () => {
  it('renders App Settings -> Skills (global only, zero hardcoded CLI names), toggles switch, and imports via centered modal', async () => {
    const bridge = stubBridge()
    render(<SkillsSettingsView />)

    await waitFor(() => expect(screen.getByText('ui-atelier')).toBeTruthy())
    expect(document.body.textContent).not.toMatch(/Claude Code.*Codex.*Antigravity/u)

    const toggle = screen.getByRole('switch', { name: 'Enable skill ui-atelier' })
    fireEvent.click(toggle)
    await waitFor(() =>
      expect(bridge.setUniversalSkillEnabled).toHaveBeenCalledWith({
        scope: 'global',
        name: 'ui-atelier',
        enabled: false,
      }),
    )

    fireEvent.click(screen.getByRole('button', { name: 'Add skill' }))
    expect(screen.getByRole('dialog')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Choose local folder…' }))
    await waitFor(() => expect(screen.getByText('imported-skill')).toBeTruthy())

    const installBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'Install skill' })
    expect(installBtn.disabled).toBe(true)

    fireEvent.click(screen.getByRole('checkbox'))
    expect(installBtn.disabled).toBe(false)
    fireEvent.click(installBtn)
    await waitFor(() =>
      expect(bridge.installReviewedSkill).toHaveBeenCalledWith({
        reviewId: '11111111-1111-4111-8111-111111111111',
        targetScope: 'global',
      }),
    )
  })

  it('shows local-only notice in SkillsSettingsView when remote host is active', () => {
    stubBridge()
    render(<SkillsSettingsView isRemoteActive />)
    expect(screen.getByText(/managed on the local host computer/i)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Add skill' })).toBeNull()
  })

  it('renders ProjectSkillsCard with Overrides global + Review approval flow via centered modal', async () => {
    const bridge = stubBridge({
      listUniversalSkills: vi.fn<DesktopBridge['listUniversalSkills']>(async () => ({
        ok: true as const,
        value: {
          skills: [unapprovedProjectSkill],
          nextOffset: null,
          totalCount: 1,
          generation: 'gen-project',
        },
      })),
    })
    render(<ProjectSkillsCard projectId="22222222-2222-4222-8222-222222222222" />)

    await waitFor(() => expect(screen.getByText('browser-check')).toBeTruthy())
    expect(screen.getByText('Overrides global')).toBeTruthy()
    expect(screen.getByText('Review needed')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Review' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve skill' })).toBeTruthy())
    expect(screen.getByText(/depends on the active Agent CLI/i)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Approve skill' }))
    await waitFor(() =>
      expect(bridge.approveUniversalSkill).toHaveBeenCalledWith({
        scope: 'project',
        projectId: '22222222-2222-4222-8222-222222222222',
        name: 'browser-check',
        expectedContentHash: HASH_B,
      }),
    )
  })

  it('pins and unpins skills in PinnedSkillsField and marks missing refs clearly', () => {
    const onChange = vi.fn<(next: UniversalSkillRef[]) => void>()
    render(
      <PinnedSkillsField
        idPrefix="lead"
        pinnedSkills={[{ scope: 'global', name: 'gone-skill' }]}
        availableSkills={[globalSkill]}
        onChange={onChange}
      />,
    )
    expect(screen.getByText('gone-skill')).toBeTruthy()
    expect(screen.getByText('Missing')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Pin skill' }))
    fireEvent.click(screen.getByRole('button', { name: /ui-atelier/ }))
    expect(onChange).toHaveBeenCalledWith([
      { scope: 'global', name: 'gone-skill' },
      { scope: 'global', name: 'ui-atelier' },
    ])
  })

  it('discards late import reviewId if modal closes mid-inspection and forwards targetHostKey in ProjectSkillsCard (M2 Review F2/F3)', async () => {
    const deferred =
      Promise.withResolvers<
        Awaited<ReturnType<DesktopBridge['pickAndInspectLocalSkillDirectory']>>
      >()
    const bridge = stubBridge({
      pickAndInspectLocalSkillDirectory: vi.fn<DesktopBridge['pickAndInspectLocalSkillDirectory']>(
        () => deferred.promise,
      ),
    })

    const { unmount } = render(<SkillsSettingsView />)
    await waitFor(() => expect(screen.getByText('ui-atelier')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Add skill' }))
    fireEvent.click(screen.getByRole('button', { name: 'Choose local folder…' }))

    // Close modal before native picker resolves
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    deferred.resolve({
      ok: true,
      value: {
        canceled: false,
        reviewId: '33333333-3333-4333-8333-333333333333',
        sourceKind: 'local',
        name: 'late-skill',
        description: 'Late arrival.',
        contentHash: HASH_A,
        hasScripts: false,
        files: ['SKILL.md'],
        skillMarkdown: '---\nname: late-skill\ndescription: Late arrival.\n---\nHi\n',
        findings: [],
        conflictExists: false,
        expiresAt: '2026-12-27T01:00:00.000Z',
      },
    })
    await waitFor(() =>
      expect(bridge.discardSkillImportReview).toHaveBeenCalledWith({
        reviewId: '33333333-3333-4333-8333-333333333333',
      }),
    )
    unmount()

    // ProjectSkillsCard forwards explicit targetHostKey for cross-host routing
    const remoteHostKey = `remote:${'a'.repeat(32)}`
    render(
      <ProjectSkillsCard
        projectId="22222222-2222-4222-8222-222222222222"
        targetHostKey={remoteHostKey}
        readOnly
      />,
    )
    await waitFor(() =>
      expect(bridge.listUniversalSkills).toHaveBeenCalledWith({
        scope: 'project',
        projectId: '22222222-2222-4222-8222-222222222222',
        offset: 0,
        targetHostKey: remoteHostKey,
      }),
    )
  })

  it('fetches, reviews, and installs a GitHub / skills.sh skill inside the centered modal (M5)', async () => {
    const reviewId = '44444444-4444-4444-8444-444444444444'
    const inspectRemoteSkillUrl = vi.fn<DesktopBridge['inspectRemoteSkillUrl']>(async () => ({
      ok: true as const,
      value: {
        canceled: false as const,
        reviewId,
        sourceKind: 'skills_sh' as const,
        sourceRepo: 'acme/skills-kit',
        sourceCommit: '0123456789abcdef0123456789abcdef01234567',
        name: 'remote-kit',
        description: 'Remote imported skill.',
        contentHash: HASH_A,
        hasScripts: false,
        files: ['SKILL.md'],
        skillMarkdown: '---\nname: remote-kit\ndescription: Remote imported skill.\n---\n# Hi\n',
        findings: [],
        conflictExists: false,
        expiresAt: '2026-12-27T01:00:00.000Z',
      },
    }))
    const bridge = stubBridge({ inspectRemoteSkillUrl })

    render(<SkillsSettingsView />)
    await waitFor(() => expect(screen.getByText('ui-atelier')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Add skill' }))
    fireEvent.click(screen.getByRole('tab', { name: 'GitHub / skills.sh' }))

    const urlInput = screen.getByPlaceholderText(/github\.com\/owner\/repo/i)
    fireEvent.change(urlInput, {
      target: { value: 'https://skills.sh/acme/skills-kit/remote-kit' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Fetch & review' }))

    await waitFor(() =>
      expect(inspectRemoteSkillUrl).toHaveBeenCalledWith({
        targetScope: 'global',
        url: 'https://skills.sh/acme/skills-kit/remote-kit',
      }),
    )
    await waitFor(() => expect(screen.getByText('remote-kit')).toBeTruthy())
    expect(screen.getByText(/acme\/skills-kit@0123456/u)).toBeTruthy()

    const checkbox = screen.getByRole('checkbox')
    fireEvent.click(checkbox)
    fireEvent.click(screen.getByRole('button', { name: 'Install skill' }))
    await waitFor(() =>
      expect(bridge.installReviewedSkill).toHaveBeenCalledWith({
        reviewId,
        targetScope: 'global',
      }),
    )
  })

  it('resets inspectingRemote on mid-fetch tab switch and clears importFileLoading on Change URL (M5 Review Trigger #1)', async () => {
    const firstDeferred =
      Promise.withResolvers<Awaited<ReturnType<DesktopBridge['inspectRemoteSkillUrl']>>>()
    const fileDeferred =
      Promise.withResolvers<Awaited<ReturnType<DesktopBridge['readSkillImportReviewFile']>>>()

    const review2Id = '55555555-5555-4555-8555-555555555555'
    const review3Id = '66666666-6666-4666-8666-666666666666'
    const inspectRemoteSkillUrl = vi
      .fn<DesktopBridge['inspectRemoteSkillUrl']>()
      .mockImplementationOnce(() => firstDeferred.promise)
      .mockResolvedValueOnce({
        ok: true as const,
        value: {
          canceled: false as const,
          reviewId: review2Id,
          sourceKind: 'github' as const,
          sourceRepo: 'acme/repo',
          sourceCommit: '0123456789abcdef0123456789abcdef01234567',
          name: 'multi-remote',
          description: 'First settled remote skill.',
          contentHash: HASH_A,
          hasScripts: false,
          files: ['SKILL.md', 'references/guide.md'],
          skillMarkdown: '---\nname: multi-remote\ndescription: First.\n---\n# FIRST_MD\n',
          findings: [],
          conflictExists: false,
          expiresAt: '2026-12-27T01:00:00.000Z',
        },
      })
      .mockResolvedValueOnce({
        ok: true as const,
        value: {
          canceled: false as const,
          reviewId: review3Id,
          sourceKind: 'github' as const,
          sourceRepo: 'acme/repo',
          sourceCommit: '0123456789abcdef0123456789abcdef01234567',
          name: 'second-remote',
          description: 'Second remote skill.',
          contentHash: HASH_B,
          hasScripts: false,
          files: ['SKILL.md'],
          skillMarkdown: '---\nname: second-remote\ndescription: Second.\n---\n# SECOND_MD\n',
          findings: [],
          conflictExists: false,
          expiresAt: '2026-12-27T01:00:00.000Z',
        },
      })
    const readSkillImportReviewFile = vi
      .fn<DesktopBridge['readSkillImportReviewFile']>()
      .mockImplementationOnce(() => fileDeferred.promise)

    const bridge = stubBridge({ inspectRemoteSkillUrl, readSkillImportReviewFile })

    render(<SkillsSettingsView />)
    await waitFor(() => expect(screen.getByText('ui-atelier')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Add skill' }))
    fireEvent.click(screen.getByRole('tab', { name: 'GitHub / skills.sh' }))

    // (a) Start fetch, switch tab away and back, resolve stale fetch -> input/button NOT locked!
    fireEvent.change(screen.getByPlaceholderText(/github\.com\/owner\/repo/i), {
      target: { value: 'https://skills.sh/acme/repo/first' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Fetch & review' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Local folder' }))
    fireEvent.click(screen.getByRole('tab', { name: 'GitHub / skills.sh' }))

    firstDeferred.resolve({
      ok: true,
      value: {
        canceled: false,
        reviewId: '44444444-4444-4444-8444-444444444444',
        sourceKind: 'skills_sh',
        name: 'stale-remote',
        description: 'Stale.',
        contentHash: HASH_A,
        hasScripts: false,
        files: ['SKILL.md'],
        skillMarkdown: '# Stale',
        findings: [],
        conflictExists: false,
        expiresAt: '2026-12-27T01:00:00.000Z',
      },
    })
    await waitFor(() =>
      expect(bridge.discardSkillImportReview).toHaveBeenCalledWith({
        reviewId: '44444444-4444-4444-8444-444444444444',
      }),
    )

    const fetchBtn = screen.getByRole('button', { name: 'Fetch & review' })
    expect(fetchBtn.hasAttribute('disabled')).toBe(false)

    // (b) Fetch review 2, click secondary tab (pending), click Change URL, resolve stale file read, fetch review 3 -> renders SKILL.md immediately (not Loading file…)
    fireEvent.click(fetchBtn)
    await waitFor(() => expect(screen.getByText('multi-remote')).toBeTruthy())
    fireEvent.click(screen.getByRole('tab', { name: 'references/guide.md' }))
    fireEvent.click(screen.getByRole('button', { name: 'Change URL' }))
    fileDeferred.resolve({
      ok: true,
      value: {
        reviewId: review2Id,
        relativePath: 'references/guide.md',
        content: '# Late ref',
        isText: true,
        sizeBytes: 10,
      },
    })

    fireEvent.click(screen.getByRole('button', { name: 'Fetch & review' }))
    await waitFor(() => expect(screen.getByText(/SECOND_MD/u)).toBeTruthy())
    expect(screen.queryByText(/Loading file/i)).toBeNull()
  })

  it('clears stale preview content on secondary import file failure and locks mode tabs while installing', async () => {
    const reviewId = '77777777-7777-4777-8777-777777777777'
    const installDeferred =
      Promise.withResolvers<Awaited<ReturnType<DesktopBridge['installReviewedSkill']>>>()
    const bridge = stubBridge({
      pickAndInspectLocalSkillDirectory: vi.fn<DesktopBridge['pickAndInspectLocalSkillDirectory']>(
        async () => ({
          ok: true as const,
          value: {
            canceled: false as const,
            reviewId,
            sourceKind: 'local' as const,
            name: 'multi-local',
            description: 'Local multi-file skill.',
            contentHash: HASH_A,
            hasScripts: false,
            files: ['SKILL.md', 'references/broken.md'],
            skillMarkdown: '---\nname: multi-local\ndescription: Local.\n---\n# PRIMARY_MD\n',
            findings: [],
            conflictExists: false,
            expiresAt: '2026-12-27T01:00:00.000Z',
          },
        }),
      ),
      readSkillImportReviewFile: vi.fn<DesktopBridge['readSkillImportReviewFile']>(async () => ({
        ok: false as const,
        error: { code: 'VALIDATION', message: 'Cannot read secondary file.' },
      })),
      installReviewedSkill: vi.fn<DesktopBridge['installReviewedSkill']>(
        () => installDeferred.promise,
      ),
    })

    render(<SkillsSettingsView />)
    await waitFor(() => expect(screen.getByText('ui-atelier')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Add skill' }))
    fireEvent.click(screen.getByRole('button', { name: 'Choose local folder…' }))
    await waitFor(() => expect(screen.getByText(/# PRIMARY_MD/u)).toBeTruthy())

    // Failing secondary file read MUST clear previous SKILL.md preview and display the error
    fireEvent.click(screen.getByRole('tab', { name: 'references/broken.md' }))
    await waitFor(() => expect(screen.getByText('Cannot read secondary file.')).toBeTruthy())
    expect(screen.queryByText(/# PRIMARY_MD/u)).toBeNull()

    // While installing is in flight, mode tabs MUST be disabled and cannot discard review
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'Install skill' }))
    const blankTab = screen.getByRole<HTMLButtonElement>('tab', { name: 'Blank template' })
    expect(blankTab.disabled).toBe(true)
    fireEvent.click(blankTab)
    expect(bridge.discardSkillImportReview).not.toHaveBeenCalled()

    installDeferred.resolve({
      ok: true,
      value: { ...globalSkill, name: 'multi-local', description: 'Local multi-file skill.' },
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })
})
