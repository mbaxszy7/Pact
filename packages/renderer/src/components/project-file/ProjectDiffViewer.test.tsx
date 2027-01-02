// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { createRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  ProjectDiffViewer,
  type CodeCommentSelection,
  type DiffHunkState,
  type ProjectDiffViewerHandle,
} from './ProjectCodeViewer'

interface FakeSelection {
  startLineNumber: number
  startColumn: number
  endLineNumber: number
  endColumn: number
  isEmpty: () => boolean
  getEndPosition: () => { lineNumber: number; column: number }
}

interface FakeModel {
  uri: { toString: () => string }
  value: string
  language: string
  disposed: boolean
  getValue: () => string
  getLineCount: () => number
  getLineMaxColumn: (lineNumber: number) => number
  getValueInRange: (range: {
    startLineNumber: number
    startColumn: number
    endLineNumber: number
    endColumn: number
  }) => string
  getValueLengthInRange: (range: {
    startLineNumber: number
    startColumn: number
    endLineNumber: number
    endColumn: number
  }) => number
  setValue: (next: string) => void
  dispose: () => void
}

interface FakeEditor {
  actions: Array<{ id: string; keybindings?: number[]; run: () => void }>
  position: { lineNumber: number; column: number }
  selection: FakeSelection | null
  scrollTop: number
  scrollLeft: number
  revealedLines: number[]
  cursorListeners: Set<(event: { position: { lineNumber: number; column: number } }) => void>
  selectionListeners: Set<() => void>
  scrollListeners: Set<() => void>
  layoutListeners: Set<() => void>
  addAction: (descriptor: { id: string; keybindings?: number[]; run: () => void }) => {
    dispose: () => void
  }
  setPosition: (pos: { lineNumber: number; column: number }) => void
  getPosition: () => { lineNumber: number; column: number }
  setSelection: (selection: FakeSelection) => void
  getSelection: () => FakeSelection | null
  setScrollTop: (top: number) => void
  setScrollLeft: (left: number) => void
  revealLineInCenter: (line: number) => void
  revealLineInCenterIfOutsideViewport: (line: number) => void
  revealRangeInCenter: (range: { startLineNumber: number }) => void
  decorations: Array<{ range: unknown; options: Record<string, unknown> }>
  decorationClearCount: number
  createDecorationsCollection: (
    entries?: Array<{ range: unknown; options: Record<string, unknown> }>,
  ) => { clear: () => void }
  getDomNode: () => HTMLElement | null
  getScrolledVisiblePosition: () => { left: number; top: number; height: number }
  onDidChangeCursorPosition: (
    cb: (event: { position: { lineNumber: number; column: number } }) => void,
  ) => { dispose: () => void }
  onDidChangeCursorSelection: (cb: () => void) => { dispose: () => void }
  onDidScrollChange: (cb: () => void) => { dispose: () => void }
  onDidLayoutChange: (cb: () => void) => { dispose: () => void }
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
  let lastDiffEditorOptions: Record<string, unknown> | undefined
  let diffUpdateOptionsCalls: Array<Record<string, unknown>> = []
  let lastSavedViewState: { scrollTop: number; lineNumber: number } | null = null
  let restoredViewStates: Array<{ scrollTop: number; lineNumber: number }> = []

  const makeEditor = (): FakeEditor => {
    const editor: FakeEditor = {
      actions: [],
      position: { lineNumber: 1, column: 1 },
      selection: null,
      scrollTop: 0,
      scrollLeft: 0,
      revealedLines: [],
      decorations: [],
      decorationClearCount: 0,
      cursorListeners: new Set(),
      selectionListeners: new Set(),
      scrollListeners: new Set(),
      layoutListeners: new Set(),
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
      setSelection(selection) {
        editor.selection = selection
        for (const cb of editor.selectionListeners) cb()
      },
      getSelection() {
        return editor.selection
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
      revealRangeInCenter(range) {
        editor.revealedLines.push(range.startLineNumber)
        editor.scrollTop = range.startLineNumber * 20
      },
      createDecorationsCollection(entries = []) {
        editor.decorations = [...entries]
        return {
          clear: () => {
            editor.decorations = []
            editor.decorationClearCount += 1
          },
        }
      },
      getDomNode: () => null,
      getScrolledVisiblePosition: () => ({ left: 80, top: 60, height: 20 }),
      onDidChangeCursorPosition(cb) {
        editor.cursorListeners.add(cb)
        return { dispose: () => editor.cursorListeners.delete(cb) }
      },
      onDidChangeCursorSelection(cb) {
        editor.selectionListeners.add(cb)
        return { dispose: () => editor.selectionListeners.delete(cb) }
      },
      onDidScrollChange(cb) {
        editor.scrollListeners.add(cb)
        return { dispose: () => editor.scrollListeners.delete(cb) }
      },
      onDidLayoutChange(cb) {
        editor.layoutListeners.add(cb)
        return { dispose: () => editor.layoutListeners.delete(cb) }
      },
    }
    return editor
  }

  const reset = () => {
    models.clear()
    diffListeners = new Set()
    currentModel = null
    lineChangesByPath = new Map()
    syncEmitOnSetModel = false
    lastDiffEditorOptions = undefined
    diffUpdateOptionsCalls = []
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
    makeSelection(
      startLineNumber: number,
      startColumn: number,
      endLineNumber: number,
      endColumn: number,
    ): FakeSelection {
      return {
        startLineNumber,
        startColumn,
        endLineNumber,
        endColumn,
        isEmpty: () => startLineNumber === endLineNumber && startColumn === endColumn,
        getEndPosition: () => ({ lineNumber: endLineNumber, column: endColumn }),
      }
    },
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
    getLastDiffEditorOptions: () => lastDiffEditorOptions,
    getDiffUpdateOptionsCalls: () => diffUpdateOptionsCalls,
    getRestoredViewStates: () => restoredViewStates,
    api: {
      KeyCode: { F7: 65, DownArrow: 18, UpArrow: 16, KeyC: 33 },
      KeyMod: { Alt: 512, Shift: 1024, CtrlCmd: 2048 },
      Range: class FakeRange {
        startLineNumber: number
        startColumn: number
        endLineNumber: number
        endColumn: number
        constructor(
          startLineNumber: number,
          startColumn: number,
          endLineNumber: number,
          endColumn: number,
        ) {
          this.startLineNumber = startLineNumber
          this.startColumn = startColumn
          this.endLineNumber = endLineNumber
          this.endColumn = endColumn
        }
        isEmpty(): boolean {
          return this.startLineNumber === this.endLineNumber && this.startColumn === this.endColumn
        }
      },
      Selection: class FakeSelectionClass {
        startLineNumber: number
        startColumn: number
        endLineNumber: number
        endColumn: number
        constructor(
          startLineNumber: number,
          startColumn: number,
          endLineNumber: number,
          endColumn: number,
        ) {
          this.startLineNumber = startLineNumber
          this.startColumn = startColumn
          this.endLineNumber = endLineNumber
          this.endColumn = endColumn
        }
        isEmpty(): boolean {
          return this.startLineNumber === this.endLineNumber && this.startColumn === this.endColumn
        }
        getEndPosition(): { lineNumber: number; column: number } {
          return { lineNumber: this.endLineNumber, column: this.endColumn }
        }
      },
      Uri: {
        from: (parts: { scheme: string; authority?: string; path: string; query?: string }) => ({
          ...parts,
          toString: () =>
            `${parts.scheme}://${parts.authority ?? ''}${parts.path}${parts.query ? `?${parts.query}` : ''}`,
        }),
      },
      editor: {
        EndOfLinePreference: { LF: 1 },
        ScrollType: { Smooth: 0, Immediate: 1 },
        defineTheme: vi.fn<() => void>(),
        setTheme: vi.fn<() => void>(),
        getModel: (uri: { toString: () => string }) => models.get(uri.toString()) ?? null,
        createModel: (value: string, language: string, uri: { toString: () => string }) => {
          const sliceRange = (range: {
            startLineNumber: number
            startColumn: number
            endLineNumber: number
            endColumn: number
          }): string => {
            const lines = model.value.split('\n')
            const selected = lines.slice(range.startLineNumber - 1, range.endLineNumber)
            return selected.join('\n')
          }
          const model: FakeModel = {
            uri,
            value,
            language,
            disposed: false,
            getValue: () => model.value,
            getLineCount: () => Math.max(1, model.value.split('\n').length),
            getLineMaxColumn: (lineNumber: number) =>
              (model.value.split('\n')[lineNumber - 1]?.length ?? 0) + 1,
            getValueInRange: sliceRange,
            getValueLengthInRange: (range) => sliceRange(range).length,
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
        createDiffEditor: (_host: unknown, options?: Record<string, unknown>) => {
          lastDiffEditorOptions = options
          return {
            getOriginalEditor: () => originalEditor,
            getModifiedEditor: () => modifiedEditor,
            getModel: () => currentModel,
            setModel: (next: { original: FakeModel; modified: FakeModel } | null) => {
              currentModel = next
              if (next && syncEmitOnSetModel) {
                emitDiffUpdate()
                // Simulate Monaco firing an additional cursor selection event after sync diff update inside setModel.
                modifiedEditor.setSelection({
                  startLineNumber: 1,
                  startColumn: 1,
                  endLineNumber: 1,
                  endColumn: 8,
                  isEmpty: () => false,
                  getEndPosition: () => ({ lineNumber: 1, column: 8 }),
                })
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
            updateOptions: vi.fn<(next: Record<string, unknown>) => void>((next) => {
              diffUpdateOptionsCalls.push(next)
            }),
            dispose: vi.fn<() => void>(),
          }
        },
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

  it('R04: suppresses SelectionCommentPill on programmatic setModel/nested diff/reveal/goToHunk, shows on user selection, and disarms on commit & shortcut', () => {
    monacoHarness.setSyncEmitOnSetModel(true)
    monacoHarness.setLineChanges('src/app.ts', [
      {
        originalStartLineNumber: 1,
        originalEndLineNumber: 2,
        modifiedStartLineNumber: 1,
        modifiedEndLineNumber: 3,
      },
    ])

    const comments: CodeCommentSelection[] = []
    const viewerRef = createRef<ProjectDiffViewerHandle>()
    const view = render(
      <ProjectDiffViewer
        path="src/app.ts"
        before={'export function greet() {\n  return "hi"\n}\n'}
        after={'export function greet(name: string) {\n  return `hi ${name}`\n}\n'}
        beforeContentHash={'a'.repeat(64)}
        afterContentHash={'b'.repeat(64)}
        language="typescript"
        location={{ lineStart: 1, lineEnd: 3 }}
        openRequest={1}
        viewerRef={viewerRef}
        onCreateComment={(selection) => comments.push(selection)}
      />,
    )

    const mod = monacoHarness.getModifiedEditor()
    const queryPill = () =>
      Array.from(view.container.querySelectorAll('button')).find((btn) =>
        btn.textContent?.includes('Add comment'),
      )

    // 1. Programmatic setModel + nested sync onDidUpdateDiff + revealFileLocation must NOT show pill,
    // even when followed by scroll/layout notifications.
    expect(queryPill()).toBeUndefined()
    act(() => {
      for (const cb of mod.scrollListeners) cb()
      for (const cb of mod.layoutListeners) cb()
      viewerRef.current?.goToHunk(1)
    })
    expect(queryPill()).toBeUndefined()

    // 2. Real user selection arms and displays SelectionCommentPill; clicking commits & disarms so
    // subsequent scroll/layout (e.g., opening inline composer view zone) NEVER resurrects the pill.
    act(() => {
      mod.setSelection(monacoHarness.makeSelection(1, 1, 2, 18))
    })
    const pill = queryPill()
    expect(pill).toBeDefined()
    fireEvent.click(pill!)
    expect(comments).toHaveLength(1)
    expect(comments[0]).toMatchObject({ startLine: 1, endLine: 2 })
    expect(queryPill()).toBeUndefined()
    act(() => {
      for (const cb of mod.scrollListeners) cb()
      for (const cb of mod.layoutListeners) cb()
    })
    expect(queryPill()).toBeUndefined()

    // 3. Re-selecting text re-arms the pill; triggering Cmd/Ctrl+Alt+C shortcut commits & disarms cleanly.
    act(() => {
      mod.setSelection(monacoHarness.makeSelection(2, 1, 3, 2))
    })
    expect(queryPill()).toBeDefined()
    const commentAction = mod.actions.find((action) => action.id === 'pact.create-diff-comment')
    expect(commentAction).toBeDefined()
    act(() => {
      commentAction!.run()
    })
    expect(comments).toHaveLength(2)
    expect(queryPill()).toBeUndefined()
    act(() => {
      for (const cb of mod.scrollListeners) cb()
      for (const cb of mod.layoutListeners) cb()
    })
    expect(queryPill()).toBeUndefined()

    view.unmount()
  })

  it('R10 & R11: enables fixedOverflowWidgets, renders single overlay className without inlineClassName, collapses caret, and clears highlight on manual cursor move', () => {
    monacoHarness.setSyncEmitOnSetModel(true)
    const view = render(
      <ProjectDiffViewer
        path="src/link.ts"
        before={'import type { Foo } from "pkg"\nexport const a = 1\n'}
        after={'import type { Foo } from "pkg"\nexport const a = 2\n'}
        beforeContentHash={'a'.repeat(64)}
        afterContentHash={'b'.repeat(64)}
        language="typescript"
        location={{ lineStart: 1, lineEnd: 1, startColumn: 15, endColumn: 18 }}
        openRequest={1}
      />,
    )

    expect(monacoHarness.getLastDiffEditorOptions()?.fixedOverflowWidgets).toBe(true)
    const mod = monacoHarness.getModifiedEditor()
    expect(mod.decorations).toHaveLength(1)
    expect(mod.decorations[0]?.options).toEqual({ className: 'pact-monaco-linked-range' })
    expect(mod.getSelection()?.isEmpty()).toBe(true)
    expect(mod.getSelection()?.startColumn).toBe(15)

    // Manual cursor change clears the transient linked-range decoration
    act(() => {
      mod.setSelection(monacoHarness.makeSelection(2, 1, 2, 1))
    })
    expect(mod.decorations).toHaveLength(0)

    // Single-point jump (startColumn without endColumn) collapses to caret with NO range decoration
    view.rerender(
      <ProjectDiffViewer
        path="src/link.ts"
        before={'import type { Foo } from "pkg"\nexport const a = 1\n'}
        after={'import type { Foo } from "pkg"\nexport const a = 2\n'}
        beforeContentHash={'a'.repeat(64)}
        afterContentHash={'b'.repeat(64)}
        language="typescript"
        location={{ lineStart: 1, lineEnd: 1, startColumn: 15 }}
        openRequest={2}
      />,
    )
    expect(mod.decorations).toHaveLength(0)
    expect(mod.getSelection()?.isEmpty()).toBe(true)
    expect(mod.getSelection()?.startColumn).toBe(15)
    view.unmount()
  })

  it('dynamically widens lineNumbersMinChars to keep left breathing space on multi-digit files', () => {
    const longBefore = Array.from({ length: 1200 }, (_, i) => `const line${i + 1} = ${i + 1}`).join(
      '\n',
    )
    const longAfter = `${longBefore}\nconst extra = true`
    const view = render(
      <ProjectDiffViewer
        path="src/large.ts"
        before={longBefore}
        after={longAfter}
        beforeContentHash={'1'.repeat(64)}
        afterContentHash={'2'.repeat(64)}
        language="typescript"
      />,
    )

    expect(monacoHarness.getLastDiffEditorOptions()?.lineNumbersMinChars).toBe(4)
    expect(monacoHarness.getDiffUpdateOptionsCalls()).toContainEqual({ lineNumbersMinChars: 6 })
    view.unmount()
  })
})
