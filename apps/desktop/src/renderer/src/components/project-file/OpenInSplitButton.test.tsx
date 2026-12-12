// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  externalEditorOpenInputSchema,
  type DesktopBridge,
  type ExternalEditorListResult,
  type ExternalEditorOpenInput,
  type ExternalEditorOpenResult,
} from '@pact/contracts'

import { WorkspaceHostScope } from '../../app/remote-host-scope'
import { OpenInSplitButton } from './OpenInSplitButton'

type ListInstalledEditorsFn = NonNullable<DesktopBridge['listInstalledEditors']>
type OpenInEditorFn = NonNullable<DesktopBridge['openInEditor']>

const PROJECT_ID = '00000000-0000-4000-8000-000000000010'
const SESSION_ID = '00000000-0000-4000-8000-000000000020'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('OpenInSplitButton', () => {
  it('syncs preferred IDE across sibling instances on selection and stays silent on normal success', async () => {
    const snapshot: ExternalEditorListResult = {
      platform: 'darwin',
      preferredEditor: 'vscode',
      preferenceStatus: 'known',
      editors: [
        { id: 'vscode', name: 'VS Code', available: true },
        { id: 'antigravity', name: 'Antigravity', available: true },
        { id: 'cursor', name: 'Cursor', available: false },
        { id: 'file-manager', name: 'Finder', available: true },
      ],
    }
    const listInstalledEditors = vi.fn<ListInstalledEditorsFn>(async () => ({
      ok: true as const,
      value: snapshot,
    }))
    const openInEditor = vi.fn<OpenInEditorFn>(async (rawInput: ExternalEditorOpenInput) => {
      const parsed = externalEditorOpenInputSchema.parse(rawInput)
      const value: ExternalEditorOpenResult = {
        opened: true,
        editorId: parsed.editorId,
        preferredEditor:
          parsed.editorId === 'file-manager' ? snapshot.preferredEditor : parsed.editorId,
        preferenceStatus: parsed.persistPreference ? 'persisted' : 'unchanged',
      }
      return { ok: true as const, value }
    })
    vi.stubGlobal('pact', { listInstalledEditors, openInEditor })

    const onNotice = vi.fn<(message: string) => void>()
    render(
      <div>
        <OpenInSplitButton
          projectId={PROJECT_ID}
          sessionId={SESSION_ID}
          targetKind="file"
          relativePath="src/auth/token-store.ts"
          line={14}
          copyText="src/auth/token-store.ts"
          onNotice={onNotice}
        />
        <OpenInSplitButton
          projectId={PROJECT_ID}
          sessionId={SESSION_ID}
          targetKind="file"
          relativePath="src/index.ts"
          onNotice={onNotice}
        />
      </div>,
    )

    const primaryButtons = await screen.findAllByRole('button', { name: 'Open in VS Code' })
    expect(primaryButtons).toHaveLength(2)

    const triggers = screen.getAllByRole('button', { name: 'Choose editor' })
    fireEvent.click(triggers[0]!)
    expect(screen.getByRole('menuitem', { name: 'VS Code' })).toBeDefined()
    expect(screen.getByRole('menuitem', { name: 'Reveal in Finder' })).toBeDefined()
    expect(screen.getByRole('menuitem', { name: 'Copy path' })).toBeDefined()
    expect(screen.queryByRole('menuitem', { name: 'Cursor' })).toBeNull()

    fireEvent.click(screen.getByRole('menuitem', { name: 'Antigravity' }))

    await waitFor(() =>
      expect(screen.getAllByRole('button', { name: 'Open in Antigravity' })).toHaveLength(2),
    )
    expect(openInEditor).toHaveBeenCalledExactlyOnceWith({
      editorId: 'antigravity',
      projectId: PROJECT_ID,
      sessionId: SESSION_ID,
      targetKind: 'file',
      relativePath: 'src/auth/token-store.ts',
      line: 14,
      persistPreference: true,
    })
    expect(onNotice).not.toHaveBeenCalled()
  })

  it('degrades cleanly to localized file manager with zero duplicate menu item when no IDE is installed', async () => {
    const listInstalledEditors = vi.fn<ListInstalledEditorsFn>(async () => ({
      ok: true as const,
      value: {
        platform: 'win32',
        preferredEditor: null,
        preferenceStatus: 'known' as const,
        editors: [{ id: 'file-manager' as const, name: 'File Explorer', available: true }],
      },
    }))
    const openInEditor = vi.fn<OpenInEditorFn>(async (rawInput: ExternalEditorOpenInput) => {
      externalEditorOpenInputSchema.parse(rawInput)
      return {
        ok: true as const,
        value: {
          opened: true as const,
          editorId: 'file-manager' as const,
          preferredEditor: null,
          preferenceStatus: 'unchanged' as const,
        },
      }
    })
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => undefined)
    vi.stubGlobal('pact', { listInstalledEditors, openInEditor })
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })

    const onNotice = vi.fn<(message: string) => void>()
    render(
      <OpenInSplitButton
        projectId={PROJECT_ID}
        targetKind="directory"
        copyText={'C:\\repo'}
        onNotice={onNotice}
      />,
    )

    const primary = await screen.findByRole('button', { name: 'Open in File Explorer' })
    fireEvent.click(primary)
    await waitFor(() => expect(openInEditor).toHaveBeenCalledTimes(1))
    expect(openInEditor).toHaveBeenCalledWith({
      editorId: 'file-manager',
      projectId: PROJECT_ID,
      targetKind: 'directory',
      persistPreference: false,
    })

    // Dropdown only exposes Copy path (no duplicate File Explorer row).
    fireEvent.click(screen.getByRole('button', { name: 'Choose editor' }))
    expect(screen.queryByRole('menuitem', { name: 'Open in File Explorer' })).toBeNull()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy path' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith('C:\\repo'))
    expect(onNotice).not.toHaveBeenCalled()
  })

  it('supports keyboard ArrowDown/Escape navigation and surfaces notices only on degraded location or open error', async () => {
    const listInstalledEditors = vi.fn<ListInstalledEditorsFn>(async () => ({
      ok: true as const,
      value: {
        platform: 'darwin',
        preferredEditor: 'vscode' as const,
        preferenceStatus: 'known' as const,
        editors: [
          { id: 'vscode' as const, name: 'VS Code', available: true },
          { id: 'zed' as const, name: 'Zed', available: true },
        ],
      },
    }))
    const openInEditor = vi
      .fn<OpenInEditorFn>()
      .mockResolvedValueOnce({
        ok: true as const,
        value: {
          opened: true as const,
          editorId: 'vscode' as const,
          preferredEditor: 'vscode' as const,
          preferenceStatus: 'unchanged' as const,
          locationDegraded: true,
        },
      })
      .mockResolvedValueOnce({
        ok: false as const,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Zed binary not found.' },
      })
    vi.stubGlobal('pact', { listInstalledEditors, openInEditor })

    const onNotice = vi.fn<(message: string) => void>()
    render(
      <OpenInSplitButton
        projectId={PROJECT_ID}
        targetKind="file"
        relativePath="src/a.ts"
        line={20}
        onNotice={onNotice}
      />,
    )

    const primary = await screen.findByRole('button', { name: 'Open in VS Code' })
    const trigger = screen.getByRole('button', { name: 'Choose editor' })

    // Keyboard navigation inside dropdown menu + Escape restores trigger focus.
    fireEvent.click(trigger)
    fireEvent.keyDown(window, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'VS Code' }))
    fireEvent.keyDown(window, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Zed' }))
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)

    // Degraded line location notifies the user.
    fireEvent.click(primary)
    await waitFor(() =>
      expect(onNotice).toHaveBeenCalledWith('Opened in VS Code (line jump unavailable).'),
    )

    // Open failure surfaces the error message.
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Zed' }))
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith('Zed binary not found.'))
  })

  it('hides local external editor controls and skips editor detection on remote hosts', () => {
    const listInstalledEditors = vi.fn<ListInstalledEditorsFn>()
    const openInEditor = vi.fn<OpenInEditorFn>()
    vi.stubGlobal('pact', { listInstalledEditors, openInEditor })

    const { container } = render(
      <WorkspaceHostScope hostKey="remote:host-mac-studio">
        <OpenInSplitButton projectId={PROJECT_ID} targetKind="file" relativePath="src/a.ts" />
      </WorkspaceHostScope>,
    )

    expect(container.querySelector('button')).toBeNull()
    expect(listInstalledEditors).not.toHaveBeenCalled()
  })
})
