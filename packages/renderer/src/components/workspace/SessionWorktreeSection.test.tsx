// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { Project, ProjectWorktreeOverview } from '@pact/contracts'

import {
  resolveSessionCreateWorktreeInput,
  SessionWorktreeSection,
  type SessionWorktreeDraft,
} from './SessionWorktreeSection'
import { formatWorktreeEnvSkipNotice } from './worktree-ui-helpers'

afterEach(cleanup)

const project: Project = {
  id: '00000000-0000-4000-8000-000000000001',
  name: 'pact-demo',
  directoryPath: '/workspace/pact-demo',
  kind: 'git',
  createdAt: '2026-11-30T00:00:00.000Z',
}

const preservedId = '00000000-0000-4000-8000-000000000101'
const activeId = '00000000-0000-4000-8000-000000000102'
const activeSessionId = '00000000-0000-4000-8000-000000000202'

const overview: ProjectWorktreeOverview = {
  projectId: project.id,
  isGitRepo: true,
  currentBranch: 'dev',
  detachedCommit: null,
  branches: ['dev', 'main'],
  worktrees: [
    {
      id: preservedId,
      projectId: project.id,
      branchName: 'feat/preserved-cache',
      baseRef: 'dev',
      canonicalPath: '/storage/worktrees/pact-demo/wt-1',
      status: 'preserved',
      activeSessionId: null,
      activeSessionTitle: null,
      dirtyFileCount: 2,
      updatedAt: '2026-11-30T00:00:00.000Z',
    },
    {
      id: activeId,
      projectId: project.id,
      branchName: 'feat/oauth-callback',
      baseRef: 'dev',
      canonicalPath: '/storage/worktrees/pact-demo/wt-2',
      status: 'active',
      activeSessionId,
      activeSessionTitle: 'OAuth callback fix',
      updatedAt: '2026-11-30T00:00:00.000Z',
    },
  ],
}

describe('SessionWorktreeSection & worktree UI helpers', () => {
  it('renders nothing for non-Git projects', () => {
    const { container } = render(
      <SessionWorktreeSection
        project={{ ...project, kind: 'directory' }}
        overview={{ ...overview, isGitRepo: false, worktrees: [], branches: [] }}
        draft={{ mode: 'main', subMode: 'new', baseRef: '', branchName: '', reuseWorktreeId: '' }}
        disabled={false}
        onChange={vi.fn<(next: SessionWorktreeDraft) => void>()}
      />,
    )
    expect(container.firstChild).toBeNull()
  })

  it('displays dynamic Main directory branch, preserved reuse selection, and Jump to session without jargon', () => {
    const onChange = vi.fn<(next: SessionWorktreeDraft) => void>()
    const onJump = vi.fn<(sessionId: string) => void>()

    const view = render(
      <SessionWorktreeSection
        project={project}
        overview={overview}
        draft={{
          mode: 'main',
          subMode: 'new',
          baseRef: 'dev',
          branchName: '',
          reuseWorktreeId: '',
        }}
        disabled={false}
        onChange={onChange}
        onJumpToSession={onJump}
      />,
    )

    expect(screen.getByText('Main directory')).not.toBeNull()
    expect(screen.getByText('dev')).not.toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Isolated worktree/i }))
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'worktree',
        baseRef: 'dev',
        reuseWorktreeId: preservedId,
      }),
    )

    view.rerender(
      <SessionWorktreeSection
        project={project}
        overview={overview}
        draft={{
          mode: 'worktree',
          subMode: 'reuse',
          baseRef: 'dev',
          branchName: '',
          reuseWorktreeId: preservedId,
        }}
        disabled={false}
        onChange={onChange}
        onJumpToSession={onJump}
      />,
    )

    expect(screen.getByText('In use by active sessions')).not.toBeNull()
    expect(screen.queryByText(/1:1 exclusive/i)).toBeNull()
    expect(screen.getByText('2 uncommitted files')).not.toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Jump to session/i }))
    expect(onJump).toHaveBeenCalledExactlyOnceWith(activeSessionId)
  })

  it('resolves create input cleanly and suppresses routine worktree creation toasts', () => {
    expect(
      resolveSessionCreateWorktreeInput(overview, {
        mode: 'main',
        subMode: 'new',
        baseRef: 'dev',
        branchName: 'ignored',
        reuseWorktreeId: '',
      }),
    ).toBeUndefined()

    expect(
      resolveSessionCreateWorktreeInput(overview, {
        mode: 'worktree',
        subMode: 'new',
        baseRef: 'dev',
        branchName: '  feat/clean  ',
        reuseWorktreeId: '',
      }),
    ).toEqual({ mode: 'new', baseRef: 'dev', branchName: 'feat/clean' })

    expect(
      resolveSessionCreateWorktreeInput(overview, {
        mode: 'worktree',
        subMode: 'reuse',
        baseRef: 'dev',
        branchName: '',
        reuseWorktreeId: preservedId,
      }),
    ).toEqual({ mode: 'reuse', worktreeId: preservedId })

    expect(formatWorktreeEnvSkipNotice(undefined)).toBeUndefined()
    expect(formatWorktreeEnvSkipNotice([])).toBeUndefined()
    expect(formatWorktreeEnvSkipNotice(['.env.local'])).toBe(
      'Skipped symlink .env.local (not copied into worktree)',
    )
    expect(formatWorktreeEnvSkipNotice(['.env', '.env.local'])).toBe(
      'Skipped symlinks .env, .env.local (not copied into worktree)',
    )
  })
})
