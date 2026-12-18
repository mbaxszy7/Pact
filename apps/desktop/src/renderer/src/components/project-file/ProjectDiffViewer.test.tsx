// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react'
import { createRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  ProjectDiffViewer,
  type DiffHunkState,
  type ProjectDiffViewerHandle,
} from './ProjectCodeViewer'

interface FakeModel {
  uri: { toString: () => string }
  value: string
  language: string
  disposed: boolean
  getValue: () => string
  setValue: (next: string) => void
  dispose: () => void
}

interface FakeEditor {
  actions: Array<{ id: string; keybindings?: number[]; run: () => void }>
  position: { lineNumber: number; column: number }
  scrollTop: number
  scrollLeft: number
  revealedLines: number[]
  cursorListeners: Set<(event: { position: { lineNumber: number; column: number } }) => void>
  addAction: (descriptor: { id: string; keybindings?: number[]; run: () => void }) => {
    dispose: () => void
  }
  setPosition: (pos: { lineNumber: number; column: number }) => void
  getPosition: () => { lineNumber: number; column: number }
  setScrollTop: (top: number) => void
  setScrollLeft: (left: number) => void
  revealLineInCenter: (line: number) => void
  revealLineInCenterIfOutsideViewport: (line: number) => void
  onDidChangeCursorPosition: (
    cb: (event: { position: { lineNumber: number; column: number } }) => void,
  ) => { dispose: () => void }
  onDidChangeCursorSelection: () => { dispose: () => void }
  onDidScrollChange: () => { dispose: () => void }
  onDidLayoutChange: () => { dispose: () => void }
  getSelection: () => null
}

const monacoHarness = vi.hoisted(() => {
  const models = new Map<string, FakeModel>()
  let diffListeners = new Set<() => void>()
  let currentModel: { original: FakeModel; modified: FakeModel } | null = null
  let lineChangesByPath = new Map<
    string,
    Array<{
      originalStartLineNumber: number
      originalEndLineNumber: number
      modifiedStartLineNumber: number
      modifiedEndLineNumber: number
    }>
  >()
  let syncEmitOnSetModel = false
  let originalEditor: FakeEditor
  let modifiedEditor: FakeEditor
  let lastSavedViewState: { scrollTop: number; lineNumber: number } | null = null
  let restoredViewStates: Array<{ scrollTop: number; lineNumber: number }> = []

  const makeEditor = (): FakeEditor => {
    const editor: FakeEditor = {
      actions: [],
      position: { lineNumber: 1, column: 1 },
      scrollTop: 0,
      scrollLeft: 0,
      revealedLines: [],
      cursorListeners: new Set(),
      addAction(descriptor) {
        editor.actions.push(descriptor)
        return {
          dispose: () => {
            editor.actions = editor.actions.filter((item) => item !== descriptor)
          },
        }
      },
      setPosition(pos) {
        editor.position = { ...pos }
        for (const cb of editor.cursorListeners) cb({ position: editor.position })
      },
      getPosition() {
        return editor.position
      },
      setScrollTop(top) {
        editor.scrollTop = top
      },
      setScrollLeft(left) {
        editor.scrollLeft = left
      },
      revealLineInCenter(line) {
        editor.revealedLines.push(line)
        editor.scrollTop = line * 20
      },
      revealLineInCenterIfOutsideViewport(line) {
        editor.revealedLines.push(line)
        editor.scrollTop = line * 20
      },
      onDidChangeCursorPosition(cb) {
        editor.cursorListeners.add(cb)
        return { dispose: () => editor.cursorListeners.delete(cb) }
      },
      onDidChangeCursorSelection: () => ({ dispose: () => undefined }),
      onDidScrollChange: () => ({ dispose: () => undefined }),
      onDidLayoutChange: () => ({ dispose: () => undefined }),
      getSelection: () => null,
    }
    return editor
  }

  const reset = () => {
    models.clear()
    diffListeners = new Set()
    currentModel = null
    lineChangesByPath = new Map()
    syncEmitOnSetModel = false
    lastSavedViewState = null
    restoredViewStates = []
    originalEditor = makeEditor()
    modifiedEditor = makeEditor()
  }

  const emitDiffUpdate = () => {
    for (const cb of diffListeners) cb()
  }

  reset()

  return {
    reset,
    emitDiffUpdate,
    setSyncEmitOnSetModel: (value: boolean) => {
      syncEmitOnSetModel = value
    },
    setLineChanges: (
      path: string,
      changes: Array<{
        originalStartLineNumber: number
        originalEndLineNumber: number
        modifiedStartLineNumber: number
        modifiedEndLineNumber: number
      }>,
    ) => {
      lineChangesByPath.set(path, changes)
    },
    getOriginalEditor: () => originalEditor,
    getModifiedEditor: () => modifiedEditor,
    getRestoredViewStates: () => restoredViewStates,
    api: {
      KeyCode: { F7: 65, DownArrow: 18, UpArrow: 16, KeyC: 33 },
      KeyMod: { Alt: 512, Shift: 1024, CtrlCmd: 2048 },
      Uri: {
        from: (parts: { scheme: string; authority?: string; path: string; query?: string }) => ({
          ...parts,
          toString: () =>
            `${parts.scheme}://${parts.authority ?? ''}${parts.path}${parts.query ? `?${parts.query}` : ''}`,
        }),
      },
      editor: {
        ScrollType: { Smooth: 0, Immediate: 1 },
        defineTheme: vi.fn<() => void>(),
        setTheme: vi.fn<() => void>(),
        getModel: (uri: { toString: () => string }) => models.get(uri.toString()) ?? null,
        createModel: (value: string, language: string, uri: { toString: () => string }) => {
          const model: FakeModel = {
            uri,
            value,
            language,
            disposed: false,
            getValue: () => model.value,
            setValue: (next: string) => {
              model.value = next
            },
            dispose: () => {
              model.disposed = true
              models.delete(uri.toString())
            },
          }
          models.set(uri.toString(), model)
          return model
        },
        setModelLanguage: (model: FakeModel, language: string) => {
          model.language = language
        },
        createDiffEditor: () => ({
          getOriginalEditor: () => originalEditor,
          getModifiedEditor: () => modifiedEditor,
          getModel: () => currentModel,
          setModel: (next: { original: FakeModel; modified: FakeModel } | null) => {
            currentModel = next
            if (next && syncEmitOnSetModel) {
              emitDiffUpdate()
            }
          },
          getLineChanges: () => {
            if (!currentModel) return null
            const uriStr = currentModel.modified.uri.toString()
            for (const [key, changes] of lineChangesByPath.entries()) {
              if (uriStr.includes(key)) return changes
            }
            return []
          },
          onDidUpdateDiff: (cb: () => void) => {
            diffListeners.add(cb)
            return { dispose: () => diffListeners.delete(cb) }
          },
          saveViewState: () => {
            lastSavedViewState = {
              scrollTop: modifiedEditor.scrollTop,
              lineNumber: modifiedEditor.position.lineNumber,
            }
            return lastSavedViewState
          },
          restoreViewState: (state: { scrollTop: number; lineNumber: number } | null) => {
            if (!state) return
            restoredViewStates.push(state)
            modifiedEditor.scrollTop = state.scrollTop
            modifiedEditor.position = { lineNumber: state.lineNumber, column: 1 }
          },
          updateOptions: vi.fn<() => void>(),
          dispose: vi.fn<() => void>(),
        }),
      },
    },
  }
})

vi.mock('monaco-editor/editor/editor.api.js', () => monacoHarness.api)
vi.mock('monaco-editor/features/codicon/register.js', () => ({}))
vi.mock('monaco-editor/editor/editor.worker.js?worker', () => ({
  default: class FakeWorker {
    terminate() {}
  },
}))
vi.mock('./project-file-language-loader', () => ({
  loadProjectFileLanguage: vi.fn<() => Promise<undefined>>(async () => undefined),
}))

beforeEach(() => {
  monacoHarness.reset()
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: vi.fn<() => void>(),
    removeEventListener: vi.fn<() => void>(),
  }))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('ProjectDiffViewer Route A lifecycle & hunk sync (High #4, Medium #7)', () => {
  it('registers hunk actions on both originalEditor and modifiedEditor, handles sync onDidUpdateDiff, preserves cursor on re-diff, restores pooled viewState, and resets on dispose', () => {
    monacoHarness.setSyncEmitOnSetModel(true)
    monacoHarness.setLineChanges('file-a.ts', [
      {
        originalStartLineNumber: 20,
        originalEndLineNumber: 22,
        modifiedStartLineNumber: 20,
        modifiedEndLineNumber: 24,
      },
      {
        originalStartLineNumber: 55,
        originalEndLineNumber: 56,
        modifiedStartLineNumber: 57,
        modifiedEndLineNumber: 60,
      },
    ])
    monacoHarness.setLineChanges('file-b.ts', [
      {
        originalStartLineNumber: 10,
        originalEndLineNumber: 11,
        modifiedStartLineNumber: 10,
        modifiedEndLineNumber: 12,
      },
    ])

    const hunkHistory: DiffHunkState[] = []
    const viewerRef = createRef<ProjectDiffViewerHandle>()

    const view = render(
      <ProjectDiffViewer
        path="src/file-a.ts"
        before="before a"
        after="after a"
        beforeContentHash={'a'.repeat(64)}
        afterContentHash={'b'.repeat(64)}
        language="typescript"
        renderSideBySide
        viewerRef={viewerRef}
        onHunkStateChange={(state) => hunkHistory.push(state)}
      />,
    )

    // 1. Both originalEditor AND modifiedEditor register F7/Shift+F7/Alt+Up/Alt+Down hunk actions (High #4).
    expect(monacoHarness.getModifiedEditor().actions.map((action) => action.id)).toEqual(
      expect.arrayContaining(['pact.diff-next-change', 'pact.diff-previous-change']),
    )
    expect(monacoHarness.getOriginalEditor().actions.map((action) => action.id)).toEqual(
      expect.arrayContaining(['pact.diff-next-change', 'pact.diff-previous-change']),
    )

    // 2. Synchronous onDidUpdateDiff during setModel was NOT dropped, auto-jumped to line 20,
    // synced modifiedEditor cursor position to line 20, and did NOT reset scrollTop back to 0 (Medium #7).
    expect(hunkHistory.at(-1)).toEqual({ currentIndex: 0, total: 2, currentLine: 20 })
    expect(monacoHarness.getModifiedEditor().getPosition().lineNumber).toBe(20)
    expect(monacoHarness.getModifiedEditor().scrollTop).toBe(400)

    // 3. Re-running onDidUpdateDiff (simulating language upgrade / option toggle) does NOT drift hunk index.
    act(() => {
      monacoHarness.emitDiffUpdate()
    })
    expect(hunkHistory.at(-1)).toEqual({ currentIndex: 0, total: 2, currentLine: 20 })

    // Step to hunk 2 via originalEditor's next-hunk action -> cursor moves to line 57.
    const originalNextAction = monacoHarness
      .getOriginalEditor()
      .actions.find((action) => action.id === 'pact.diff-next-change')
    act(() => {
      originalNextAction?.run()
    })
    expect(hunkHistory.at(-1)).toEqual({ currentIndex: 1, total: 2, currentLine: 57 })
    expect(monacoHarness.getModifiedEditor().getPosition().lineNumber).toBe(57)

    // 4. Switch to File B with ASYNC diff: hunk state MUST reset to (-1, 0) immediately so File A's count never lingers!
    monacoHarness.setSyncEmitOnSetModel(false)
    view.rerender(
      <ProjectDiffViewer
        path="src/file-b.ts"
        before="before b"
        after="after b"
        beforeContentHash={'c'.repeat(64)}
        afterContentHash={'d'.repeat(64)}
        language="typescript"
        renderSideBySide
        viewerRef={viewerRef}
        onHunkStateChange={(state) => hunkHistory.push(state)}
      />,
    )
    expect(hunkHistory.at(-1)).toEqual({ currentIndex: -1, total: 0 })

    // Async diff arrives for File B -> auto-jumps to line 10 (1/1).
    act(() => {
      monacoHarness.emitDiffUpdate()
    })
    expect(hunkHistory.at(-1)).toEqual({ currentIndex: 0, total: 1, currentLine: 10 })
    expect(monacoHarness.getModifiedEditor().getPosition().lineNumber).toBe(10)

    // 5. Switch back to pooled File A -> restores viewState (line 57, hunk index 1/2) without jumping back to line 20!
    view.rerender(
      <ProjectDiffViewer
        path="src/file-a.ts"
        before="before a"
        after="after a"
        beforeContentHash={'a'.repeat(64)}
        afterContentHash={'b'.repeat(64)}
        language="typescript"
        renderSideBySide
        viewerRef={viewerRef}
        onHunkStateChange={(state) => hunkHistory.push(state)}
      />,
    )
    expect(monacoHarness.getRestoredViewStates().at(-1)).toEqual({
      scrollTop: 1140,
      lineNumber: 57,
    })
    expect(hunkHistory.at(-1)).toEqual({ currentIndex: 1, total: 2, currentLine: 57 })
    expect(monacoHarness.getModifiedEditor().scrollTop).toBe(1140)

    // 6. Unmount / dispose resets hunk state cleanly to (-1, 0).
    view.unmount()
    expect(hunkHistory.at(-1)).toEqual({ currentIndex: -1, total: 0 })
  })
})
