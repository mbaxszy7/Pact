// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import type { DesktopBridge, WorkspaceChangeFilePreview } from '@pact/contracts'

import { WorkspaceChangesPanel, type WorkspaceChangesPanelState } from './WorkspaceChangesPanel'

vi.mock('./ProjectCodeViewer', () => ({
  ProjectCodeViewer: ({ content }: { content: string }) => <pre>{content}</pre>,
  ProjectDiffViewer: ({ before, after }: { before: string; after: string }) => (
    <pre>
      {before} → {after}
    </pre>
  ),
}))
vi.mock('./RecordedPatchViewer', () => ({
  RecordedPatchViewer: ({ contents }: { contents: string[] }) => <pre>{contents.join('\n')}</pre>,
}))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function fixture() {
  const state: WorkspaceChangesPanelState = {
    sessionId: crypto.randomUUID(),
    changeSetId: crypto.randomUUID(),
    path: 'src/main.ts',
    revision: 1,
  }
  const onExpandedChange = vi.fn<(expanded: boolean) => void>()
  const props = { state, expanded: true, onClose: vi.fn<() => void>(), onExpandedChange }
  const preview = (
    side: WorkspaceChangeFilePreview['side'],
    content: string,
    patchIndex?: number,
  ): WorkspaceChangeFilePreview => ({
    status: 'available',
    changeSetId: state.changeSetId,
    side,
    ...(patchIndex !== undefined ? { patchIndex } : {}),
    patchCount: side === 'patch' ? 1 : 0,
    file: {
      sessionId: state.sessionId,
      relativePath: state.path,
      absolutePath: `/fixture/${state.path}`,
      content,
      contentHash: 'a'.repeat(64),
      lineCount: 1,
      updatedAt: new Date().toISOString(),
    },
  })
  const missing = (side: 'before' | 'after'): WorkspaceChangeFilePreview => ({
    status: 'unavailable',
    changeSetId: state.changeSetId,
    sessionId: state.sessionId,
    relativePath: state.path,
    side,
    patchCount: 1,
    reason: side === 'after' ? 'not_final' : 'not_recorded',
  })
  return { props, preview, missing }
}

it('refreshes unchanged path/counts A to B, preserves After/expanded, and refreshes again when recording becomes ready', async () => {
  const f = fixture()
  let version = 'A'
  const read = vi.fn<DesktopBridge['readWorkspaceChangeFile']>(async (input) => ({
    ok: true,
    value: f.preview(input.side, `${input.side} ${version}`),
  }))
  vi.stubGlobal('pact', { readWorkspaceChangeFile: read })
  const rendered = render(<WorkspaceChangesPanel {...f.props} />)
  await screen.findByText('before A → after A')
  fireEvent.click(screen.getByRole('button', { name: 'After' }))
  await screen.findByText('after A')
  version = 'B'
  rendered.rerender(
    <WorkspaceChangesPanel {...f.props} state={{ ...f.props.state, revision: 2 }} />,
  )
  expect(screen.queryByText('after A')).toBeNull()
  await screen.findByText('after B')
  expect(screen.getByRole('button', { name: 'After' }).getAttribute('aria-pressed')).toBe('true')
  expect(screen.getByRole('button', { name: 'Restore changes preview' })).toBeDefined()
  expect(f.props.onExpandedChange).not.toHaveBeenCalled()
  // Native recording finalization increments the same authoritative set revision.
  version = 'Final B'
  rendered.rerender(
    <WorkspaceChangesPanel {...f.props} state={{ ...f.props.state, revision: 3 }} />,
  )
  await screen.findByText('after Final B')
  expect(screen.getByRole('button', { name: 'After' }).getAttribute('aria-pressed')).toBe('true')
  expect(read).toHaveBeenCalledTimes(6)
  expect(read.mock.calls.every(([input]) => input.path === f.props.state.path)).toBe(true)
})

it('retires delayed before/after replies from an older revision without showing A after B', async () => {
  const f = fixture()
  const old = {
    before: Promise.withResolvers<Awaited<ReturnType<DesktopBridge['readWorkspaceChangeFile']>>>(),
    after: Promise.withResolvers<Awaited<ReturnType<DesktopBridge['readWorkspaceChangeFile']>>>(),
  }
  let version = 1
  const read = vi.fn<DesktopBridge['readWorkspaceChangeFile']>((input) =>
    version === 1 && input.side !== 'patch'
      ? old[input.side].promise
      : Promise.resolve({ ok: true, value: f.preview(input.side, `${input.side} B`) }),
  )
  vi.stubGlobal('pact', { readWorkspaceChangeFile: read })
  const rendered = render(<WorkspaceChangesPanel {...f.props} />)
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
  version = 2
  rendered.rerender(
    <WorkspaceChangesPanel {...f.props} state={{ ...f.props.state, revision: 2 }} />,
  )
  await screen.findByText('before B → after B')
  await act(async () => {
    old.before.resolve({ ok: true, value: f.preview('before', 'before A') })
    old.after.resolve({ ok: true, value: f.preview('after', 'after A') })
  })
  expect(screen.queryByText(/before A|after A/u)).toBeNull()
  expect(screen.getByText('before B → after B')).toBeDefined()
  fireEvent.click(screen.getByRole('button', { name: 'After' }))
  expect(screen.getByText('after B')).toBeDefined()
  expect(read).toHaveBeenCalledTimes(4)
})

it('retires delayed recorded-patch replies and upgrades to final versions without resetting Diff mode', async () => {
  const f = fixture()
  const oldPatch =
    Promise.withResolvers<Awaited<ReturnType<DesktopBridge['readWorkspaceChangeFile']>>>()
  let version = 1
  const read = vi.fn<DesktopBridge['readWorkspaceChangeFile']>(async (input) => {
    if (version < 3) {
      if (input.side !== 'patch') return { ok: true, value: f.missing(input.side) }
      if (version === 1) return oldPatch.promise
      return { ok: true, value: f.preview('patch', 'recorded patch B', input.patchIndex) }
    }
    return { ok: true, value: f.preview(input.side, `${input.side} Final B`, input.patchIndex) }
  })
  vi.stubGlobal('pact', { readWorkspaceChangeFile: read })
  const rendered = render(<WorkspaceChangesPanel {...f.props} />)
  await waitFor(() => expect(read).toHaveBeenCalledTimes(3))
  version = 2
  rendered.rerender(
    <WorkspaceChangesPanel {...f.props} state={{ ...f.props.state, revision: 2 }} />,
  )
  await screen.findByText('recorded patch B')
  await act(async () =>
    oldPatch.resolve({ ok: true, value: f.preview('patch', 'recorded patch A', 0) }),
  )
  expect(screen.queryByText('recorded patch A')).toBeNull()
  version = 3
  rendered.rerender(
    <WorkspaceChangesPanel {...f.props} state={{ ...f.props.state, revision: 3 }} />,
  )
  await screen.findByText('before Final B → after Final B')
  expect(screen.getByRole('button', { name: 'Diff' }).getAttribute('aria-pressed')).toBe('true')
  expect(screen.queryByText('recorded patch B')).toBeNull()
})

it('refetches readWorkspaceChanges and hides Undo file immediately when sessionWorkspaceGeneration increments', async () => {
  const f = fixture()
  const readFile = vi.fn<DesktopBridge['readWorkspaceChangeFile']>(async (input) => ({
    ok: true,
    value: f.preview(input.side, `${input.side} content`),
  }))
  const readChanges = vi.fn<DesktopBridge['readWorkspaceChanges']>(async () => ({
    ok: true,
    value: {
      changeSet: {
        id: f.props.state.changeSetId,
        runId: f.props.state.changeSetId,
        sessionId: f.props.state.sessionId,
        projectId: crypto.randomUUID(),
        agentId: 'codex',
        state: 'ready',
        revision: 1,
        workspaceGeneration: 0,
        preCheckpointId: null,
        postCheckpointId: null,
        fileCount: 1,
        undoableFileCount: 1,
        additions: 1,
        deletions: 0,
        countsAvailable: true,
        undoUnavailableReason: null,
        createdAt: '2026-12-26T00:00:00.000Z',
        finalizedAt: '2026-12-26T00:00:01.000Z',
      },
      files: [
        {
          path: f.props.state.path,
          previousPath: null,
          kind: 'modified',
          before: { hash: 'a'.repeat(64), bytes: 14, mode: 0o644 },
          after: { hash: 'a'.repeat(64), bytes: 13, mode: 0o644 },
          additions: 1,
          deletions: 0,
          hidden: false,
          reason: null,
          undoStrategy: 'three_way',
        },
      ],
      nextPath: null,
    },
  }))
  vi.stubGlobal('pact', {
    readWorkspaceChangeFile: readFile,
    readWorkspaceChanges: readChanges,
  })
  const onUndoFile = vi.fn<() => Promise<boolean>>(async () => true)
  const rendered = render(
    <WorkspaceChangesPanel {...f.props} sessionWorkspaceGeneration={0} onUndoFile={onUndoFile} />,
  )
  await waitFor(() => expect(readChanges).toHaveBeenCalledTimes(1))
  await screen.findByRole('button', { name: 'Undo this file' })

  // Promote session to workspaceGeneration = 1 -> Undo file must disappear immediately & refetch
  rendered.rerender(
    <WorkspaceChangesPanel {...f.props} sessionWorkspaceGeneration={1} onUndoFile={onUndoFile} />,
  )
  await waitFor(() => expect(readChanges).toHaveBeenCalledTimes(2))
  expect(screen.queryByRole('button', { name: 'Undo this file' })).toBeNull()
})

it('disables Undo this file with a busy tooltip while workspaceMutationBlocked is true, and respects mixed partial vs overlap codes', async () => {
  const f = fixture()
  let currentChangeSet = {
    id: f.props.state.changeSetId,
    runId: f.props.state.changeSetId,
    sessionId: f.props.state.sessionId,
    projectId: crypto.randomUUID(),
    agentId: 'codex' as const,
    state: 'ready' as 'ready' | 'mixed',
    revision: 1,
    workspaceGeneration: 0,
    preCheckpointId: null,
    postCheckpointId: null,
    fileCount: 1,
    undoableFileCount: 1,
    additions: 1,
    deletions: 0,
    countsAvailable: true,
    undoUnavailableReason: null as string | null,
    undoUnavailableCode: null as 'snapshot_unavailable' | 'concurrent_write_overlap' | null,
    createdAt: '2026-12-26T00:00:00.000Z',
    finalizedAt: '2026-12-26T00:00:01.000Z',
  }
  const readFile = vi.fn<DesktopBridge['readWorkspaceChangeFile']>(async (input) => ({
    ok: true,
    value: f.preview(input.side, `${input.side} content`),
  }))
  const readChanges = vi.fn<DesktopBridge['readWorkspaceChanges']>(async () => ({
    ok: true,
    value: {
      changeSet: currentChangeSet,
      files: [
        {
          path: f.props.state.path,
          previousPath: null,
          kind: 'modified',
          before: { hash: 'a'.repeat(64), bytes: 14, mode: 0o644 },
          after: { hash: 'a'.repeat(64), bytes: 13, mode: 0o644 },
          additions: 1,
          deletions: 0,
          hidden: false,
          reason: null,
          undoStrategy: 'three_way',
        },
      ],
      nextPath: null,
    },
  }))
  vi.stubGlobal('pact', {
    readWorkspaceChangeFile: readFile,
    readWorkspaceChanges: readChanges,
  })
  const onUndoFile = vi.fn<() => Promise<boolean>>(async () => true)
  const rendered = render(
    <WorkspaceChangesPanel
      {...f.props}
      sessionWorkspaceGeneration={0}
      workspaceMutationBlocked
      onUndoFile={onUndoFile}
    />,
  )
  const blockedBtn = await screen.findByRole<HTMLButtonElement>('button', {
    name: 'Undo this file',
  })
  expect(blockedBtn.disabled).toBe(true)
  expect(screen.getByRole('tooltip').textContent).toBe(
    'The workspace is busy. Try Undo again shortly.',
  )
  fireEvent.click(blockedBtn)
  expect(onUndoFile).not.toHaveBeenCalled()

  // Peer exits -> workspaceMutationBlocked clears -> Undo this file becomes enabled!
  rendered.rerender(
    <WorkspaceChangesPanel
      {...f.props}
      sessionWorkspaceGeneration={0}
      workspaceMutationBlocked={false}
      onUndoFile={onUndoFile}
    />,
  )
  await waitFor(() =>
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Undo this file' }).disabled).toBe(
      false,
    ),
  )
  expect(screen.queryByRole('tooltip')).toBeNull()

  // Mixed partial set (snapshot_unavailable with undoableFileCount=1) keeps Undo this file visible & enabled!
  currentChangeSet = {
    ...currentChangeSet,
    state: 'mixed',
    revision: 2,
    fileCount: 2,
    undoableFileCount: 1,
    undoUnavailableReason: 'One binary file cannot be undone.',
    undoUnavailableCode: 'snapshot_unavailable',
  }
  rendered.rerender(
    <WorkspaceChangesPanel
      {...f.props}
      state={{ ...f.props.state, revision: 2 }}
      sessionWorkspaceGeneration={0}
      workspaceMutationBlocked={false}
      onUndoFile={onUndoFile}
    />,
  )
  await waitFor(() => expect(readChanges).toHaveBeenCalledTimes(2))
  const partialBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'Undo this file' })
  expect(partialBtn.disabled).toBe(false)
  fireEvent.click(partialBtn)
  await waitFor(() => expect(onUndoFile).toHaveBeenCalledTimes(1))

  // Overlapped set (concurrent_write_overlap with undoableFileCount=0) hides Undo this file completely!
  const callsBeforeOverlap = readChanges.mock.calls.length
  currentChangeSet = {
    ...currentChangeSet,
    state: 'mixed',
    revision: 3,
    undoableFileCount: 0,
    undoUnavailableReason: 'Another Session or Run overlapped in this Project concurrently.',
    undoUnavailableCode: 'concurrent_write_overlap',
  }
  rendered.rerender(
    <WorkspaceChangesPanel
      {...f.props}
      state={{ ...f.props.state, revision: 3 }}
      sessionWorkspaceGeneration={0}
      workspaceMutationBlocked={false}
      onUndoFile={onUndoFile}
    />,
  )
  await waitFor(() => {
    expect(readChanges.mock.calls.length).toBeGreaterThan(callsBeforeOverlap)
    expect(screen.queryByRole('button', { name: 'Undo this file' })).toBeNull()
  })
})
