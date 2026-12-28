// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { DesktopBridge, ProjectFile } from '@pact/contracts'

import { ProjectFilePanel } from './ProjectFilePanel'

vi.mock('./ProjectCodeViewer', () => ({
  ProjectCodeViewer: () => {
    throw new Error('Code view unavailable in this fixture.')
  },
}))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('Project File Panel', () => {
  it('keeps a small plain file selectable and offers wrapping without a navigation toolbar', () => {
    const file = projectFile(
      'notes.unknown',
      'First paragraph is long enough to wrap.\nSecond line.',
    )
    const { container } = renderPanel(file)
    const source = screen.getByRole('textbox', { name: 'notes.unknown source' })
    if (!(source instanceof HTMLTextAreaElement)) throw new Error('Plain source is not a textarea.')

    expect(source.value).toBe(file.content)
    expect(container.querySelectorAll('[data-pact-plain-line]')).toHaveLength(2)
    expect(screen.queryByRole('navigation', { name: 'File pages' })).toBeNull()
    expect(screen.queryByRole('form', { name: 'Go to file location' })).toBeNull()

    source.setSelectionRange(0, 5)
    fireEvent.click(screen.getByRole('button', { name: 'Wrap lines and hide line numbers' }))
    expect(source.wrap).toBe('soft')
    expect(container.querySelectorAll('[data-pact-plain-line]')).toHaveLength(0)
    expect(source.value.slice(source.selectionStart, source.selectionEnd)).toBe('First')

    fireEvent.click(screen.getByRole('button', { name: 'Show line numbers and stop wrapping' }))
    expect(source.wrap).toBe('off')
    expect(container.querySelectorAll('[data-pact-plain-line]')).toHaveLength(2)
  })

  it('paginates a large file after Monaco fails and preserves a cross-page linked range', async () => {
    const content = Array.from({ length: 250 }, (_, index) => `line ${index + 1}`).join('\n')
    const file = projectFile('source.unknown', content, { lineStart: 95, lineEnd: 105 })
    const { container } = renderPanel(file)
    const pages = await screen.findByRole('navigation', { name: 'File pages' })
    const source = screen.getByRole('textbox', { name: 'source.unknown source' })
    if (!(source instanceof HTMLTextAreaElement)) throw new Error('Fallback is not a textarea.')

    expect(pages.textContent).toContain('Lines 1–100 of 250')
    expect(container.querySelectorAll('[data-pact-plain-line]')).toHaveLength(0)
    expect(source.value).toContain('line 100')
    expect(source.value).not.toContain('line 101')
    expect(source.value.slice(source.selectionStart, source.selectionEnd)).toContain('line 95')

    fireEvent.click(screen.getByRole('button', { name: 'Next 100 lines' }))
    expect(pages.textContent).toContain('Lines 101–200 of 250')
    expect(source.value.startsWith('line 101')).toBe(true)
    expect(source.value.slice(source.selectionStart, source.selectionEnd)).toContain('line 105')
    expect(container.querySelectorAll('[data-pact-plain-line]')).toHaveLength(0)

    fireEvent.click(screen.getByRole('button', { name: 'Next 100 lines' }))
    expect(pages.textContent).toContain('Lines 201–250 of 250')
    expect(source.value.startsWith('line 201')).toBe(true)
    expect(source.value.includes('line 250')).toBe(true)
  })

  it('opens an empty auto-focused comment editor for autoComment and clamps out-of-range finding lines on both changed and unchanged files', async () => {
    const content = Array.from(
      { length: 10 },
      (_, index) => `const line${index + 1} = ${index + 1}`,
    ).join('\n')
    const file = projectFile('cookie-parser.ts', content)
    const created: Array<{
      anchor: { path: string; startLine: number; endLine: number }
      body: string
    }> = []

    const view = render(
      <ProjectFilePanel
        state={{
          target: {
            path: file.relativePath,
            autoComment: {
              findingId: 'f2',
              startLine: 80,
              endLine: 95,
              changedAfterReview: false,
            },
          },
          file,
          loading: false,
        }}
        expanded={false}
        onClose={() => undefined}
        onExpandedChange={() => undefined}
        onRetry={() => undefined}
        onCreateComment={async (anchor, body) => {
          created.push({
            anchor: { path: anchor.path, startLine: anchor.startLine, endLine: anchor.endLine },
            body,
          })
          return true
        }}
      />,
    )

    // Auto-comment opens empty (zero untrusted finding prose prefill), clamped to line 10 of 10!
    const commentBox = await screen.findByPlaceholderText('What should the Agent notice?')
    if (!(commentBox instanceof HTMLTextAreaElement)) throw new Error('Expected comment textarea')
    expect(commentBox.value).toBe('')
    expect(screen.getByText('f2 · L10')).toBeTruthy()

    fireEvent.change(commentBox, { target: { value: 'Handle URIError safely.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save comment' }))
    await waitFor(() =>
      expect(screen.queryByPlaceholderText('What should the Agent notice?')).toBeNull(),
    )
    expect(created).toEqual([
      {
        anchor: { path: 'cookie-parser.ts', startLine: 10, endLine: 10 },
        body: 'Handle URIError safely.',
      },
    ])

    // Modified file finding opens at live clamped range with Modified badge and empty editor.
    view.rerender(
      <ProjectFilePanel
        state={{
          target: {
            path: file.relativePath,
            autoComment: {
              findingId: 'f3',
              startLine: 40,
              endLine: 50,
              changedAfterReview: true,
            },
          },
          file,
          loading: false,
        }}
        expanded={false}
        onClose={() => undefined}
        onExpandedChange={() => undefined}
        onRetry={() => undefined}
        onCreateComment={async () => true}
      />,
    )
    const modifiedBox = await screen.findByPlaceholderText('What should the Agent notice?')
    if (!(modifiedBox instanceof HTMLTextAreaElement)) throw new Error('Expected comment textarea')
    expect(modifiedBox.value).toBe('')
    expect(
      screen.getByText(
        'File changed since review — verify the highlighted live lines before saving.',
      ),
    ).toBeTruthy()
    expect(screen.getByText('f3 · L10')).toBeTruthy()
  })

  it('clamps out-of-range clampLineRange jumps to file.lineCount on initial render', async () => {
    const content = Array.from({ length: 12 }, (_, index) => `row ${index + 1}`).join('\n')
    const file = projectFile('short.unknown', content)
    render(
      <ProjectFilePanel
        state={{
          target: {
            path: file.relativePath,
            lineStart: 80,
            lineEnd: 95,
            clampLineRange: true,
          },
          file,
          loading: false,
        }}
        expanded={false}
        onClose={() => undefined}
        onExpandedChange={() => undefined}
        onRetry={() => undefined}
        onCreateComment={async () => true}
      />,
    )

    const source = await screen.findByRole('textbox', { name: 'short.unknown source' })
    if (!(source instanceof HTMLTextAreaElement)) throw new Error('Expected textarea')
    expect(source.value.slice(source.selectionStart, source.selectionEnd)).toBe('row 12')
  })

  it('hides OpenInSplitButton for external files and shows it with normalized path for project files', async () => {
    const projectId = '00000000-0000-4000-8000-000000000010'
    const sessionId = '00000000-0000-4000-8000-000000000020'
    const openInEditor = vi.fn<NonNullable<DesktopBridge['openInEditor']>>(async () => ({
      ok: true as const,
      value: {
        opened: true as const,
        editorId: 'vscode' as const,
        preferredEditor: 'vscode' as const,
        preferenceStatus: 'unchanged' as const,
      },
    }))
    vi.stubGlobal('pact', {
      listInstalledEditors: vi.fn<NonNullable<DesktopBridge['listInstalledEditors']>>(async () => ({
        ok: true as const,
        value: {
          platform: 'darwin',
          preferredEditor: 'vscode' as const,
          preferenceStatus: 'known' as const,
          editors: [{ id: 'vscode' as const, name: 'VS Code', available: true }],
        },
      })),
      openInEditor,
    })

    const externalFile: ProjectFile = {
      ...projectFile('../../plan.md', '# External Plan'),
      isExternal: true,
    }
    const view = render(
      <ProjectFilePanel
        state={{ target: { path: externalFile.relativePath }, file: externalFile, loading: false }}
        projectId={projectId}
        sessionId={sessionId}
        expanded={false}
        onClose={() => undefined}
        onExpandedChange={() => undefined}
        onRetry={() => undefined}
        onCreateComment={async () => true}
      />,
    )

    expect(screen.queryByRole('button', { name: /Open in /u })).toBeNull()
    expect(screen.queryByRole('button', { name: /Reveal in/u })).toBeNull()

    const internalFile = projectFile('src/auth/token-store.ts', 'export const ok = true\n')
    view.rerender(
      <ProjectFilePanel
        state={{ target: { path: internalFile.relativePath }, file: internalFile, loading: false }}
        projectId={projectId}
        sessionId={sessionId}
        expanded={false}
        onClose={() => undefined}
        onExpandedChange={() => undefined}
        onRetry={() => undefined}
        onCreateComment={async () => true}
      />,
    )

    const openButton = await screen.findByRole('button', { name: 'Open in VS Code' })
    fireEvent.click(openButton)
    await waitFor(() =>
      expect(openInEditor).toHaveBeenCalledExactlyOnceWith({
        editorId: 'vscode',
        projectId,
        sessionId,
        targetKind: 'file',
        relativePath: 'src/auth/token-store.ts',
        persistPreference: true,
      }),
    )
  })
})

function projectFile(
  relativePath: string,
  content: string,
  range?: { lineStart: number; lineEnd: number },
): ProjectFile {
  return {
    sessionId: '00000000-0000-4000-8000-000000000001',
    relativePath,
    anchorPath: relativePath,
    absolutePath: `/project/${relativePath}`,
    content,
    contentHash: 'a'.repeat(64),
    lineCount: content.split('\n').length,
    lineStart: range?.lineStart,
    lineEnd: range?.lineEnd,
    updatedAt: '2026-09-24T00:00:00.000Z',
  }
}

function renderPanel(file: ProjectFile): ReturnType<typeof render> {
  return render(
    <ProjectFilePanel
      state={{
        target: {
          path: file.relativePath,
          ...(file.lineStart === undefined ? {} : { lineStart: file.lineStart }),
          ...(file.lineEnd === undefined ? {} : { lineEnd: file.lineEnd }),
        },
        file,
        loading: false,
      }}
      expanded={false}
      onClose={() => undefined}
      onExpandedChange={() => undefined}
      onRetry={() => undefined}
      onCreateComment={async () => true}
    />,
  )
}
