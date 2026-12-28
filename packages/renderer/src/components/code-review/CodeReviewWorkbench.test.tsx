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
import { Component, StrictMode, useRef, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AnchoredComment } from '@pact/contracts'

import { WorkspaceHostKeyProvider } from '../../app/remote-host-scope'
import {
  useCodeReviewWorkbench,
  type CodeReviewWorkbenchState,
} from '../../app/useCodeReviewWorkbench'
import { LocaleProvider } from '../../i18n/LocaleProvider'
import { PreviewTabStrip } from '../project-file/PreviewTabStrip'
import { isDiffPanelShortcutBlocked } from '../project-file/WholeSessionDiffView'
import {
  CodeReviewEditorOverlay,
  MAX_INLINE_HUNK_ZONES,
  type CodeReviewOverlayEditorLike,
} from './CodeReviewEditorOverlay'
import { CodeReviewExplorerRail } from './CodeReviewExplorerRail'
import { CodeReviewQuickOpenModal } from './CodeReviewQuickOpenModal'
import { CodeReviewWalkthroughBar } from './CodeReviewWalkthroughBar'
import { CodeReviewWorkbench, type CodeReviewWorkbenchProps } from './CodeReviewWorkbench'
import {
  estimateInlineCommentZoneHeight,
  extractImportHintsFromText,
  extractModuleSpecifierAtPosition,
  normalizeMonacoLineChanges,
  useMonacoCodeReviewInteractions,
  useMonacoEditorPaneBounds,
  useMonacoPlaceholderZones,
  type CodeReviewSymbolJumpTrigger,
  type MonacoBoundsEditorLike,
  type MonacoInteractionsEditorLike,
  type MonacoMouseEventLike,
} from './project-code-review-addons'

function makeRect(left: number, width: number): DOMRect {
  return {
    x: left,
    y: 0,
    left,
    top: 0,
    width,
    height: 600,
    right: left + width,
    bottom: 600,
    toJSON: () => ({}),
  }
}

function renderOverlayScenario(sideBySide: boolean, editorLeft: number, contentLeft: number) {
  const diffRoot = document.createElement('div')
  diffRoot.className = sideBySide ? 'monaco-diff-editor side-by-side' : 'monaco-diff-editor'
  const host = document.createElement('div')
  const editorDom = document.createElement('div')
  diffRoot.append(editorDom)
  host.append(diffRoot)
  document.body.append(host)

  host.getBoundingClientRect = () => makeRect(0, 390)
  editorDom.getBoundingClientRect = () => makeRect(editorLeft, 340)

  let mouseMoveCb: ((event: MonacoMouseEventLike) => void) | undefined
  const fakeEditor: CodeReviewOverlayEditorLike = {
    getDomNode: () => editorDom,
    getLayoutInfo: () => ({
      height: 600,
      contentLeft,
      verticalScrollbarWidth: 12,
      minimap: { minimapWidth: 0 },
    }),
    onDidLayoutChange: () => ({ dispose: () => undefined }),
    onDidChangeModel: () => ({ dispose: () => undefined }),
    getScrollTop: () => 0,
    getTopForLineNumber: (lineNumber) => lineNumber * 20,
    getModel: () => null,
    changeViewZones: (callback) => {
      callback({
        addZone: (zone) => {
          zone.onDomNodeTop?.(40)
          zone.onComputedHeight?.(34)
          return 'z1'
        },
        removeZone: () => undefined,
      })
    },
    onDidScrollChange: () => ({ dispose: () => undefined }),
    onMouseMove: (cb) => {
      mouseMoveCb = cb
      return { dispose: () => undefined }
    },
    onMouseLeave: () => ({ dispose: () => undefined }),
    onMouseDown: () => ({ dispose: () => undefined }),
    getTargetAtClientPoint: () => null,
  }

  const rendered = render(
    <LocaleProvider>
      <CodeReviewEditorOverlay
        editor={fakeEditor}
        activePath="src/app.ts"
        effectiveMode="diff"
        changeKind="modified"
        isChangedFile
        isRetainedLoading={false}
        compactMobileLayout
        canComment
        rejecting={false}
        rejectDisabledForFile={false}
        hunks={[
          {
            index: 0,
            hunkKey: 'h1',
            occurrenceOrdinal: 0,
            origStartLine: 1,
            origLineCount: 1,
            modStartLine: 1,
            modLineCount: 2,
            anchorLine: 1,
            hunkBeforeSha256: 'a'.repeat(64),
            hunkAfterSha256: 'b'.repeat(64),
          },
        ]}
        activeFileDecisions={undefined}
        isWholeFileAccepted={false}
        activeFileDraftComments={[]}
        inlineComposer={undefined}
        onOpenLineComposer={vi.fn<() => void>()}
        onComposerDraftChange={vi.fn<() => void>()}
        onSaveInlineComment={vi.fn<() => Promise<void>>(async () => undefined)}
        onCancelInlineComposer={vi.fn<() => void>()}
        onRemoveCommentDraft={vi.fn<() => void>()}
        onAcceptHunk={vi.fn<() => void>()}
        onRejectHunk={vi.fn<() => void>()}
        onSymbolJump={vi.fn<() => void>()}
      />
    </LocaleProvider>,
    { container: host },
  )

  act(() => {
    mouseMoveCb?.({
      event: {
        browserEvent: new MouseEvent('mousemove'),
        preventDefault: () => undefined,
        stopPropagation: () => undefined,
      },
      target: { type: 2, position: { lineNumber: 2, column: 1 } },
    })
  })

  return {
    overlay: host.querySelector<HTMLElement>('[data-pact-code-review-overlay]'),
    hunkBar: host.querySelector<HTMLElement>('[data-pact-cr-hunk-bar="h1"]'),
    gutterBtn: host.querySelector<HTMLElement>('[data-pact-cr-gutter-add="2"]'),
    cleanup: () => {
      rendered.unmount()
      host.remove()
    },
  }
}

function makeBoundsEditor(dom: HTMLElement, contentLeft: number): MonacoBoundsEditorLike {
  return {
    getDomNode: () => dom,
    getLayoutInfo: () => ({
      contentLeft,
      verticalScrollbarWidth: 14,
      minimap: { minimapWidth: 0 },
    }),
    onDidLayoutChange: () => ({ dispose: () => {} }),
  }
}

function LocaleTestWrapper({ children }: { children: React.ReactNode }): React.JSX.Element {
  return <LocaleProvider>{children}</LocaleProvider>
}

function StrictLocaleTestWrapper({ children }: { children: ReactNode }): React.JSX.Element {
  return (
    <StrictMode>
      <LocaleProvider>{children}</LocaleProvider>
    </StrictMode>
  )
}

function makeStrictFileReadWorkbench(activePath: string): CodeReviewWorkbenchState {
  return {
    open: true,
    scope: 'session',
    scopeKey: `baseline:${'a'.repeat(36)}`,
    noBaselineFallback: false,
    changedFiles: [],
    changedLoading: true,
    changedError: undefined,
    totalChangedCount: 0,
    hasMoreChanged: false,
    loadingMoreChanged: false,
    loadMoreChangedError: undefined,
    loadMoreChanged: vi.fn<CodeReviewWorkbenchState['loadMoreChanged']>(async () => undefined),
    decisionsByFile: new Map(),
    reviewedFilePaths: new Set(),
    activePath,
    activeLocation: undefined,
    openPaths: [{ path: activePath, pinned: true }],
    canGoBack: false,
    canGoForward: false,
    refreshNonce: 1,
    rejecting: false,
    sendingFeedback: false,
    pendingOverlapReject: undefined,
    openWorkbench: vi.fn<CodeReviewWorkbenchState['openWorkbench']>(),
    closeWorkbench: vi.fn<CodeReviewWorkbenchState['closeWorkbench']>(),
    setScope: vi.fn<CodeReviewWorkbenchState['setScope']>(),
    refresh: vi.fn<CodeReviewWorkbenchState['refresh']>(),
    openFile: vi.fn<CodeReviewWorkbenchState['openFile']>(),
    pinTab: vi.fn<CodeReviewWorkbenchState['pinTab']>(),
    closeTab: vi.fn<CodeReviewWorkbenchState['closeTab']>(),
    closeOtherTabs: vi.fn<CodeReviewWorkbenchState['closeOtherTabs']>(),
    closeTabsToRight: vi.fn<CodeReviewWorkbenchState['closeTabsToRight']>(),
    goBack: vi.fn<CodeReviewWorkbenchState['goBack']>(),
    goForward: vi.fn<CodeReviewWorkbenchState['goForward']>(),
    setHunkDecision: vi.fn<CodeReviewWorkbenchState['setHunkDecision']>(async () => true),
    rejectChange: vi.fn<CodeReviewWorkbenchState['rejectChange']>(async () => true),
    confirmOverlapReject: vi.fn<CodeReviewWorkbenchState['confirmOverlapReject']>(async () => true),
    cancelOverlapReject: vi.fn<CodeReviewWorkbenchState['cancelOverlapReject']>(),
    sendReviewFeedback: vi.fn<CodeReviewWorkbenchState['sendReviewFeedback']>(async () => true),
  }
}

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('CodeReviewWorkbench helpers & UI', () => {
  it('blocks shortcuts in user textareas inside .monaco-editor while allowing Monaco .inputarea', () => {
    const panel = document.createElement('div')
    const monacoHost = document.createElement('div')
    monacoHost.className = 'monaco-editor'
    const overlayTextarea = document.createElement('textarea')
    const monacoInput = document.createElement('textarea')
    monacoInput.className = 'inputarea'
    monacoHost.append(overlayTextarea, monacoInput)
    panel.append(monacoHost)
    document.body.append(panel)

    const userEvent = new KeyboardEvent('keydown', { key: ']', altKey: true })
    Object.defineProperty(userEvent, 'target', { value: overlayTextarea })
    expect(isDiffPanelShortcutBlocked(panel, userEvent)).toBe(true)

    const monacoEvent = new KeyboardEvent('keydown', { key: ']', altKey: true })
    Object.defineProperty(monacoEvent, 'target', { value: monacoInput })
    expect(isDiffPanelShortcutBlocked(panel, monacoEvent)).toBe(false)

    panel.remove()
  })

  it('normalizes Monaco 0-sentinels and disambiguates identical hunks by occurrenceOrdinal', async () => {
    const before = 'a\nold\nb\nold\nc\n'
    const after = 'a\nnew\nb\nnew\nc\nadded\n'
    const hunks = await normalizeMonacoLineChanges(
      [
        {
          originalStartLineNumber: 2,
          originalEndLineNumber: 2,
          modifiedStartLineNumber: 2,
          modifiedEndLineNumber: 2,
          charChanges: undefined,
        },
        {
          originalStartLineNumber: 4,
          originalEndLineNumber: 4,
          modifiedStartLineNumber: 4,
          modifiedEndLineNumber: 4,
          charChanges: undefined,
        },
        {
          originalStartLineNumber: 5,
          originalEndLineNumber: 0,
          modifiedStartLineNumber: 6,
          modifiedEndLineNumber: 6,
          charChanges: undefined,
        },
      ],
      before,
      after,
    )

    expect(hunks).toHaveLength(3)
    expect(hunks[0]?.occurrenceOrdinal).toBe(0)
    expect(hunks[1]?.occurrenceOrdinal).toBe(1)
    expect(hunks[0]?.hunkKey).not.toBe(hunks[1]?.hunkKey)
    expect(hunks[2]?.origStartLine).toBe(6)
    expect(hunks[2]?.origLineCount).toBe(0)
    expect(hunks[2]?.modStartLine).toBe(6)
    expect(hunks[2]?.modLineCount).toBe(1)

    // Verify JS/TS relative imports keep leading dots while Python dotted imports convert to slashes.
    const hints = extractImportHintsFromText(
      [
        "import { foo } from './utils/math'",
        "import bar from '../shared/bar.ts'",
        'from pkg.sub.mod import helper',
      ].join('\n'),
    )
    expect(hints).toContain('./utils/math')
    expect(hints).toContain('../shared/bar.ts')
    expect(hints).toContain('pkg/sub/mod')
  })

  it('renders file-centric progress, mixed comment disclosure, and sends decoupled feedback without pre-filling note', async () => {
    const sendReviewFeedback = vi.fn<CodeReviewWorkbenchState['sendReviewFeedback']>(
      async () => true,
    )
    const closeWorkbench = vi.fn<CodeReviewWorkbenchState['closeWorkbench']>()
    const workbench: CodeReviewWorkbenchState = {
      open: true,
      scope: 'uncommitted',
      scopeKey: `uncommitted:${'a'.repeat(40)}`,
      noBaselineFallback: false,
      changedFiles: [
        {
          path: 'src/app.ts',
          previousPath: null,
          kind: 'modified',
          before: { hash: 'b'.repeat(64), bytes: 20, mode: 0o644 },
          after: { hash: 'c'.repeat(64), bytes: 24, mode: 0o644 },
          additions: 2,
          deletions: 1,
          hidden: false,
          reason: null,
        },
      ],
      changedLoading: false,
      changedError: undefined,
      totalChangedCount: 1,
      hasMoreChanged: false,
      loadingMoreChanged: false,
      loadMoreChangedError: undefined,
      loadMoreChanged: vi.fn<CodeReviewWorkbenchState['loadMoreChanged']>(async () => undefined),
      decisionsByFile: new Map(),
      reviewedFilePaths: new Set(),
      activePath: undefined,
      activeLocation: undefined,
      openPaths: [],
      canGoBack: false,
      canGoForward: false,
      refreshNonce: 1,
      rejecting: false,
      sendingFeedback: false,
      pendingOverlapReject: undefined,
      openWorkbench: vi.fn<CodeReviewWorkbenchState['openWorkbench']>(),
      closeWorkbench,
      setScope: vi.fn<CodeReviewWorkbenchState['setScope']>(),
      refresh: vi.fn<CodeReviewWorkbenchState['refresh']>(),
      openFile: vi.fn<CodeReviewWorkbenchState['openFile']>(),
      pinTab: vi.fn<CodeReviewWorkbenchState['pinTab']>(),
      closeTab: vi.fn<CodeReviewWorkbenchState['closeTab']>(),
      closeOtherTabs: vi.fn<CodeReviewWorkbenchState['closeOtherTabs']>(),
      closeTabsToRight: vi.fn<CodeReviewWorkbenchState['closeTabsToRight']>(),
      goBack: vi.fn<CodeReviewWorkbenchState['goBack']>(),
      goForward: vi.fn<CodeReviewWorkbenchState['goForward']>(),
      setHunkDecision: vi.fn<CodeReviewWorkbenchState['setHunkDecision']>(async () => true),
      rejectChange: vi.fn<CodeReviewWorkbenchState['rejectChange']>(async () => true),
      confirmOverlapReject: vi.fn<CodeReviewWorkbenchState['confirmOverlapReject']>(
        async () => true,
      ),
      cancelOverlapReject: vi.fn<CodeReviewWorkbenchState['cancelOverlapReject']>(),
      sendReviewFeedback,
    }

    const sessionId = '11111111-1111-4111-8111-111111111111'
    const draftComments: AnchoredComment[] = [
      {
        id: '22222222-2222-4222-8222-222222222222',
        sessionId,
        body: 'Check edge case',
        anchor: {
          type: 'file',
          path: 'src/app.ts',
          startLine: 1,
          startColumn: 1,
          endLine: 1,
          endColumn: 19,
          quote: 'export const x = 1',
          contentHash: 'c'.repeat(64),
        },
        status: 'draft',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        position: 0,
      },
      {
        id: '33333333-3333-4333-8333-333333333333',
        sessionId,
        body: 'Chat note',
        anchor: {
          type: 'message',
          messageId: '44444444-4444-4444-8444-444444444444',
          contentHash: 'd'.repeat(64),
          textBasis: 'markdown-visible-v2',
          startOffset: 0,
          endOffset: 5,
          quote: 'Hello',
        },
        status: 'draft',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        position: 1,
      },
    ]

    window.pact = {
      ...window.pact,
      listProjectDirectory: vi.fn<NonNullable<typeof window.pact.listProjectDirectory>>(
        async () => ({
          ok: true as const,
          value: {
            sessionId,
            scopeRootLabel: 'demo-app',
            relativePath: '',
            entries: [],
            nextCursor: null,
            truncated: false,
          },
        }),
      ),
    }

    render(
      <LocaleProvider>
        <CodeReviewWorkbench
          workbench={workbench}
          sessionId={sessionId}
          sessionTitle="Demo Session"
          projectId="55555555-5555-4555-8555-555555555555"
          projectName="demo-app"
          draftComments={draftComments}
          nativeInputBlocked={false}
          recoveryBlocked={false}
          onCreateFileComment={vi.fn<CodeReviewWorkbenchProps['onCreateFileComment']>(
            async () => true,
          )}
          onRemoveCommentDraft={vi.fn<CodeReviewWorkbenchProps['onRemoveCommentDraft']>(
            async () => true,
          )}
          onNotice={vi.fn<CodeReviewWorkbenchProps['onNotice']>()}
          onToast={vi.fn<CodeReviewWorkbenchProps['onToast']>()}
        />
      </LocaleProvider>,
    )

    expect(screen.getByText('0 / 1')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Send feedback \(2\)/i }))
    expect(
      screen.getByText(/1 file comments \+ 1 chat comments will be sent together/i),
    ).toBeTruthy()

    const noteTextarea = document.querySelector<HTMLTextAreaElement>(
      '[data-pact-cr-feedback-note]',
    )!
    expect(noteTextarea.value).toBe('')
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-pact-cr-feedback-submit]')!)
    await waitFor(() => expect(sendReviewFeedback).toHaveBeenCalledWith({ note: '' }))
  })

  it('disables session scope with tooltip on baseline fallback and exposes Display options popover with Escape dismissal', () => {
    const refresh = vi.fn<CodeReviewWorkbenchState['refresh']>()
    const workbench: CodeReviewWorkbenchState = {
      open: true,
      scope: 'uncommitted',
      scopeKey: `uncommitted:${'a'.repeat(40)}`,
      noBaselineFallback: true,
      changedFiles: [
        {
          path: 'src/app.ts',
          previousPath: null,
          kind: 'added',
          before: { hash: null, bytes: 0, mode: 0 },
          after: { hash: 'c'.repeat(64), bytes: 24, mode: 0o100644 },
          additions: 1,
          deletions: 0,
          hidden: false,
          reason: null,
        },
      ],
      changedLoading: false,
      changedError: undefined,
      totalChangedCount: 1,
      hasMoreChanged: false,
      loadingMoreChanged: false,
      loadMoreChangedError: undefined,
      loadMoreChanged: vi.fn<CodeReviewWorkbenchState['loadMoreChanged']>(async () => undefined),
      decisionsByFile: new Map(),
      reviewedFilePaths: new Set(),
      activePath: 'src/app.ts',
      activeLocation: undefined,
      openPaths: [{ path: 'src/app.ts', pinned: false }],
      canGoBack: false,
      canGoForward: false,
      refreshNonce: 1,
      rejecting: false,
      sendingFeedback: false,
      pendingOverlapReject: undefined,
      openWorkbench: vi.fn<CodeReviewWorkbenchState['openWorkbench']>(),
      closeWorkbench: vi.fn<CodeReviewWorkbenchState['closeWorkbench']>(),
      setScope: vi.fn<CodeReviewWorkbenchState['setScope']>(),
      refresh,
      openFile: vi.fn<CodeReviewWorkbenchState['openFile']>(),
      pinTab: vi.fn<CodeReviewWorkbenchState['pinTab']>(),
      closeTab: vi.fn<CodeReviewWorkbenchState['closeTab']>(),
      closeOtherTabs: vi.fn<CodeReviewWorkbenchState['closeOtherTabs']>(),
      closeTabsToRight: vi.fn<CodeReviewWorkbenchState['closeTabsToRight']>(),
      goBack: vi.fn<CodeReviewWorkbenchState['goBack']>(),
      goForward: vi.fn<CodeReviewWorkbenchState['goForward']>(),
      setHunkDecision: vi.fn<CodeReviewWorkbenchState['setHunkDecision']>(async () => true),
      rejectChange: vi.fn<CodeReviewWorkbenchState['rejectChange']>(async () => true),
      confirmOverlapReject: vi.fn<CodeReviewWorkbenchState['confirmOverlapReject']>(
        async () => true,
      ),
      cancelOverlapReject: vi.fn<CodeReviewWorkbenchState['cancelOverlapReject']>(),
      sendReviewFeedback: vi.fn<CodeReviewWorkbenchState['sendReviewFeedback']>(async () => true),
    }

    const sessionId = '11111111-1111-4111-8111-111111111111'
    window.pact = {
      ...window.pact,
      readWorkingTreeDiffFile: vi.fn<NonNullable<typeof window.pact.readWorkingTreeDiffFile>>(
        async () => ({
          ok: true as const,
          value: {
            status: 'unavailable' as const,
            changeSetId: '66666666-6666-4666-8666-666666666666',
            side: 'after' as const,
            sessionId,
            relativePath: 'src/app.ts',
            reason: 'not_recorded' as const,
            patchCount: 0,
          },
        }),
      ),
    }

    render(
      <LocaleProvider>
        <CodeReviewWorkbench
          workbench={workbench}
          sessionId={sessionId}
          sessionTitle="Demo Session"
          projectId="55555555-5555-4555-8555-555555555555"
          projectName="demo-app"
          draftComments={[]}
          nativeInputBlocked={false}
          recoveryBlocked={false}
          onCreateFileComment={vi.fn<CodeReviewWorkbenchProps['onCreateFileComment']>(
            async () => true,
          )}
          onRemoveCommentDraft={vi.fn<CodeReviewWorkbenchProps['onRemoveCommentDraft']>(
            async () => true,
          )}
          onNotice={vi.fn<CodeReviewWorkbenchProps['onNotice']>()}
          onToast={vi.fn<CodeReviewWorkbenchProps['onToast']>()}
        />
      </LocaleProvider>,
    )

    // R03: Session scope button is disabled with explanatory tooltip; no separate blue banner row.
    const sessionScopeBtn = document.querySelector<HTMLButtonElement>(
      '[data-pact-cr-scope="session"]',
    )!
    expect(sessionScopeBtn.disabled).toBe(true)
    expect(sessionScopeBtn.title).toContain('No session baseline yet')
    expect(screen.queryByText(/No session baseline yet/i)).toBeNull()

    // Inline added-file badge sits next to active path instead of a full-width banner row.
    expect(document.querySelector('[data-pact-cr-file-kind-badge="added"]')).not.toBeNull()
    expect(document.querySelector('[data-pact-cr-active-path]')?.textContent).toBe('src/app.ts')

    // R02: Display options popover opens, exposes split/fold/refresh & symbol tip, and closes on Escape.
    const trigger = document.querySelector<HTMLButtonElement>('[data-pact-cr-view-options-btn]')!
    fireEvent.click(trigger)
    const popover = document.querySelector('[data-pact-cr-view-options-popover]')
    expect(popover).not.toBeNull()
    expect(document.querySelector('[data-pact-cr-toggle-split]')).not.toBeNull()
    expect(document.querySelector('[data-pact-cr-toggle-fold]')).not.toBeNull()
    expect(popover?.textContent).toContain('Ctrl/⌘+Click symbol to jump to definition')

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(document.querySelector('[data-pact-cr-view-options-popover]')).toBeNull()

    fireEvent.click(trigger)
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-pact-cr-refresh]')!)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[data-pact-cr-view-options-popover]')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('tracks Monaco pane bounds across narrow Split Diff panes without gutter overlap or stale carry-over', async () => {
    const hostEl = document.createElement('div')
    const overlayEl = document.createElement('div')
    const diffEditorDom = document.createElement('div')
    const codeEditorDom = document.createElement('div')
    hostEl.append(overlayEl)
    document.body.append(hostEl)

    vi.spyOn(hostEl, 'getBoundingClientRect').mockReturnValue({
      left: 200,
      top: 0,
      right: 800,
      bottom: 600,
      width: 600,
      height: 600,
      x: 200,
      y: 0,
      toJSON: () => ({}),
    })
    vi.spyOn(diffEditorDom, 'getBoundingClientRect').mockReturnValue({
      left: 490,
      top: 0,
      right: 770,
      bottom: 600,
      width: 280,
      height: 600,
      x: 490,
      y: 0,
      toJSON: () => ({}),
    })
    vi.spyOn(codeEditorDom, 'getBoundingClientRect').mockReturnValue({
      left: 200,
      top: 0,
      right: 800,
      bottom: 600,
      width: 600,
      height: 600,
      x: 200,
      y: 0,
      toJSON: () => ({}),
    })

    const diffEditor = makeBoundsEditor(diffEditorDom, 74)
    const codeEditor = makeBoundsEditor(codeEditorDom, 62)

    const { result, rerender } = renderHook(
      ({ editor }: { editor: MonacoBoundsEditorLike | undefined }) => {
        const ref = useRef<HTMLDivElement | null>(overlayEl)
        return useMonacoEditorPaneBounds(editor, ref)
      },
      { initialProps: { editor: diffEditor } },
    )

    await waitFor(() => expect(result.current).toBeDefined())
    expect(result.current).toEqual({
      left: 290,
      width: 280,
      contentLeft: 74,
      rightInset: 22,
      isSideBySide: false,
    })

    // Switching to another editor immediately drops stale Split Diff bounds until measured.
    rerender({ editor: codeEditor })
    expect(result.current).toBeUndefined()
    await waitFor(() =>
      expect(result.current).toEqual({
        left: 0,
        width: 600,
        contentLeft: 62,
        rightInset: 22,
        isSideBySide: false,
      }),
    )

    hostEl.remove()
  })

  it('estimates inline comment zone heights accurately for CJK text and narrow split panes', () => {
    const shortLatin = estimateInlineCommentZoneHeight('Short review comment.', 614)
    const narrowCjk = estimateInlineCommentZoneHeight(
      '这里建议把奖励阈值提取为可配置参数，并在边界输入时补充单元测试覆盖。',
      280,
    )
    const veryLong = estimateInlineCommentZoneHeight('a\n'.repeat(30), 614)

    expect(shortLatin).toBe(58 + 22)
    expect(narrowCjk).toBeGreaterThan(shortLatin)
    expect(veryLong).toBe(58 + 8 * 22)
  })

  it('handles WalkthroughBar hunk stepper clamping, Escape modal guard, blur/outside-click dismissal, and remote-host suppression', () => {
    const onPrevHunk = vi.fn<() => void>()
    const onNextHunk = vi.fn<() => void>()
    const onRefresh = vi.fn<() => void>()
    const sessionId = '11111111-1111-4111-8111-111111111111'

    window.pact = {
      ...window.pact,
      listInstalledEditors: vi.fn<NonNullable<typeof window.pact.listInstalledEditors>>(
        async () => ({
          ok: true as const,
          value: {
            platform: 'darwin' as const,
            preferredEditor: 'vscode' as const,
            preferenceStatus: 'known' as const,
            editors: [{ id: 'vscode' as const, name: 'VS Code', available: true }],
          },
        }),
      ),
      openInEditor: vi.fn<NonNullable<typeof window.pact.openInEditor>>(async () => ({
        ok: true as const,
        value: {
          opened: true as const,
          editorId: 'vscode' as const,
          preferredEditor: 'vscode' as const,
          preferenceStatus: 'unchanged' as const,
          locationDegraded: false,
        },
      })),
    }

    const { rerender } = render(
      <LocaleProvider>
        <div>
          <button type="button" data-outside-target>
            Outside
          </button>
          <CodeReviewWalkthroughBar
            activePath="src/service.ts"
            changeKind="modified"
            isChangedFile
            fileAccepted={false}
            currentHunkIndex={-1}
            totalHunks={3}
            viewMode="diff"
            renderSideBySide={false}
            foldUnchanged={false}
            rejecting={false}
            projectId="55555555-5555-4555-8555-555555555555"
            sessionId={sessionId}
            onPrevHunk={onPrevHunk}
            onNextHunk={onNextHunk}
            onAcceptFile={vi.fn<() => void>()}
            onRejectFile={vi.fn<() => void>()}
            onViewModeChange={vi.fn<() => void>()}
            onToggleSplit={vi.fn<() => void>()}
            onToggleFold={vi.fn<() => void>()}
            onRefresh={onRefresh}
          />
        </div>
      </LocaleProvider>,
    )

    // Hunk stepper clamps `-1` to `1 / 3` and invokes prev/next callbacks.
    expect(document.querySelector('[data-pact-cr-hunk-counter]')?.textContent).toBe('1 / 3')
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-pact-cr-prev-hunk]')!)
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-pact-cr-next-hunk]')!)
    expect(onPrevHunk).toHaveBeenCalledTimes(1)
    expect(onNextHunk).toHaveBeenCalledTimes(1)

    // Escape inside an open aria-modal dialog must NOT close Display options or steal focus.
    const trigger = document.querySelector<HTMLButtonElement>('[data-pact-cr-view-options-btn]')!
    fireEvent.click(trigger)
    expect(document.querySelector('[data-pact-cr-view-options-popover]')).not.toBeNull()
    const modal = document.createElement('dialog')
    modal.setAttribute('open', '')
    modal.setAttribute('aria-modal', 'true')
    document.body.append(modal)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(document.querySelector('[data-pact-cr-view-options-popover]')).not.toBeNull()
    modal.remove()

    // Escape without a blocking modal closes Display options and returns focus to trigger.
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(document.querySelector('[data-pact-cr-view-options-popover]')).toBeNull()
    expect(document.activeElement).toBe(trigger)

    // Outside mousedown dismisses popover.
    fireEvent.click(trigger)
    expect(document.querySelector('[data-pact-cr-view-options-popover]')).not.toBeNull()
    const outsideBtn = document.querySelector<HTMLButtonElement>('[data-outside-target]')!
    fireEvent.mouseDown(outsideBtn)
    expect(document.querySelector('[data-pact-cr-view-options-popover]')).toBeNull()

    // Tab-out blur dismisses popover.
    fireEvent.click(trigger)
    fireEvent.blur(trigger, { relatedTarget: outsideBtn })
    expect(document.querySelector('[data-pact-cr-view-options-popover]')).toBeNull()

    // Remote host hides external editor items, and out-of-range hunk index clamps to totalHunks.
    rerender(
      <LocaleProvider>
        <WorkspaceHostKeyProvider hostKey="remote:host-1">
          <CodeReviewWalkthroughBar
            activePath="src/service.ts"
            changeKind="modified"
            isChangedFile
            fileAccepted={false}
            currentHunkIndex={9}
            totalHunks={3}
            viewMode="diff"
            renderSideBySide={false}
            foldUnchanged={false}
            rejecting={false}
            projectId="55555555-5555-4555-8555-555555555555"
            sessionId={sessionId}
            onPrevHunk={onPrevHunk}
            onNextHunk={onNextHunk}
            onAcceptFile={vi.fn<() => void>()}
            onRejectFile={vi.fn<() => void>()}
            onViewModeChange={vi.fn<() => void>()}
            onToggleSplit={vi.fn<() => void>()}
            onToggleFold={vi.fn<() => void>()}
            onRefresh={onRefresh}
          />
        </WorkspaceHostKeyProvider>
      </LocaleProvider>,
    )
    expect(document.querySelector('[data-pact-cr-hunk-counter]')?.textContent).toBe('3 / 3')
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-pact-cr-view-options-btn]')!)
    expect(document.querySelector('[data-pact-cr-open-editor]')).toBeNull()
  })

  it('renders PreviewTabStrip leadingSlot even when tabs are empty and alongside open tabs', () => {
    const { rerender } = render(
      <LocaleProvider>
        <PreviewTabStrip
          tabs={[]}
          activeTabId={undefined}
          leadingSlot={
            <button type="button" data-test-leading>
              Back
            </button>
          }
          onSelectTab={vi.fn<() => void>()}
          onPinTab={vi.fn<() => void>()}
          onCloseTab={vi.fn<() => void>()}
          onCloseOtherTabs={vi.fn<() => void>()}
          onCloseTabsToRight={vi.fn<() => void>()}
        />
      </LocaleProvider>,
    )
    expect(document.querySelector('[data-test-leading]')).not.toBeNull()

    rerender(
      <LocaleProvider>
        <PreviewTabStrip
          tabs={[
            {
              id: 'src/a.ts',
              sessionId: '11111111-1111-4111-8111-111111111111',
              kind: 'file',
              title: 'a.ts',
              subtitle: 'src/a.ts',
              pinned: true,
              lastAccessedAt: 0,
              loading: false,
              htmlViewport: 'desktop',
              dirtyOnDisk: false,
              reloadNonce: 0,
            },
          ]}
          activeTabId="src/a.ts"
          leadingSlot={
            <button type="button" data-test-leading>
              Back
            </button>
          }
          onSelectTab={vi.fn<() => void>()}
          onPinTab={vi.fn<() => void>()}
          onCloseTab={vi.fn<() => void>()}
          onCloseOtherTabs={vi.fn<() => void>()}
          onCloseTabsToRight={vi.fn<() => void>()}
        />
      </LocaleProvider>,
    )
    expect(document.querySelector('[data-test-leading]')).not.toBeNull()
    expect(document.querySelector('[data-pact-preview-tab="src/a.ts"]')).not.toBeNull()
  })

  it('recovers noBaselineFallback on refresh once baseline exists, ignores no-op scope click, and resets scope on session switch', async () => {
    let baselineId: string | null = null
    const readSessionDiff = vi.fn<NonNullable<typeof window.pact.readSessionDiff>>(
      async (input) => ({
        ok: true as const,
        value: {
          sessionId: input.sessionId,
          baselineCheckpointId: baselineId,
          headCheckpointId: null,
          fromCheckpointId: null,
          toCheckpointId: null,
          target: 'working_tree' as const,
          fileCount: 0,
          additions: 0,
          deletions: 0,
          files: [],
          nextPath: null,
          unavailableReason: null,
        },
      }),
    )
    const readWorkingTreeDiff = vi.fn<NonNullable<typeof window.pact.readWorkingTreeDiff>>(
      async (input) => ({
        ok: true as const,
        value: {
          sessionId: input.sessionId,
          gitSupported: true,
          branchName: 'main',
          headCommitOid: 'a'.repeat(40),
          fileCount: 0,
          additions: 0,
          deletions: 0,
          files: [],
          nextPath: null,
          unavailableReason: null,
        },
      }),
    )
    window.pact = {
      ...window.pact,
      readSessionDiff,
      readWorkingTreeDiff,
      listCodeReviewDecisions: vi.fn<NonNullable<typeof window.pact.listCodeReviewDecisions>>(
        async (input) => ({
          ok: true as const,
          value: { sessionId: input.sessionId, scopeKey: input.scopeKey, decisions: [] },
        }),
      ),
    }

    const { result, rerender } = renderHook(
      ({ sessionId }: { sessionId: string }) =>
        useCodeReviewWorkbench({
          sessionId,
          projectId: '55555555-5555-4555-8555-555555555555',
          enabled: true,
          draftComments: [],
          commentsRevision: 0,
          onNotice: vi.fn<() => void>(),
          onToast: vi.fn<() => void>(),
        }),
      {
        wrapper: LocaleTestWrapper,
        initialProps: { sessionId: '11111111-1111-4111-8111-111111111111' },
      },
    )

    act(() => {
      result.current.openWorkbench()
    })
    await waitFor(() => {
      expect(result.current.scope).toBe('uncommitted')
      expect(result.current.noBaselineFallback).toBe(true)
    })

    // Clicking already-active `uncommitted` must NOT clear `noBaselineFallback`.
    act(() => {
      result.current.setScope('uncommitted')
    })
    expect(result.current.noBaselineFallback).toBe(true)

    // Once a baseline checkpoint is created, `refresh()` probes and clears `noBaselineFallback`.
    baselineId = '77777777-7777-4777-8777-777777777777'
    act(() => {
      result.current.refresh()
    })
    await waitFor(() => {
      expect(result.current.noBaselineFallback).toBe(false)
    })

    // Switching to another session resets scope back to `'session'`.
    rerender({ sessionId: '88888888-8888-4888-8888-888888888888' })
    act(() => {
      result.current.openWorkbench()
    })
    await waitFor(() => {
      expect(result.current.scope).toBe('session')
    })
  })

  it('R01: renders macOS/Windows titlebar safe-area wrapper and marks interactive header controls no-drag', () => {
    const workbench: CodeReviewWorkbenchState = {
      open: true,
      scope: 'uncommitted',
      scopeKey: `uncommitted:${'a'.repeat(40)}`,
      noBaselineFallback: false,
      changedFiles: [],
      changedLoading: false,
      changedError: undefined,
      totalChangedCount: 1,
      hasMoreChanged: false,
      loadingMoreChanged: false,
      loadMoreChangedError: undefined,
      loadMoreChanged: vi.fn<CodeReviewWorkbenchState['loadMoreChanged']>(async () => undefined),
      decisionsByFile: new Map(),
      reviewedFilePaths: new Set(),
      activePath: undefined,
      activeLocation: undefined,
      openPaths: [],
      canGoBack: false,
      canGoForward: false,
      refreshNonce: 1,
      rejecting: false,
      sendingFeedback: false,
      pendingOverlapReject: undefined,
      openWorkbench: vi.fn<CodeReviewWorkbenchState['openWorkbench']>(),
      closeWorkbench: vi.fn<CodeReviewWorkbenchState['closeWorkbench']>(),
      setScope: vi.fn<CodeReviewWorkbenchState['setScope']>(),
      refresh: vi.fn<CodeReviewWorkbenchState['refresh']>(),
      openFile: vi.fn<CodeReviewWorkbenchState['openFile']>(),
      pinTab: vi.fn<CodeReviewWorkbenchState['pinTab']>(),
      closeTab: vi.fn<CodeReviewWorkbenchState['closeTab']>(),
      closeOtherTabs: vi.fn<CodeReviewWorkbenchState['closeOtherTabs']>(),
      closeTabsToRight: vi.fn<CodeReviewWorkbenchState['closeTabsToRight']>(),
      goBack: vi.fn<CodeReviewWorkbenchState['goBack']>(),
      goForward: vi.fn<CodeReviewWorkbenchState['goForward']>(),
      setHunkDecision: vi.fn<CodeReviewWorkbenchState['setHunkDecision']>(async () => true),
      rejectChange: vi.fn<CodeReviewWorkbenchState['rejectChange']>(async () => true),
      confirmOverlapReject: vi.fn<CodeReviewWorkbenchState['confirmOverlapReject']>(
        async () => true,
      ),
      cancelOverlapReject: vi.fn<CodeReviewWorkbenchState['cancelOverlapReject']>(),
      sendReviewFeedback: vi.fn<CodeReviewWorkbenchState['sendReviewFeedback']>(async () => true),
    }

    const sessionId = '11111111-1111-4111-8111-111111111111'
    window.pact = {
      ...window.pact,
      listProjectDirectory: vi.fn<NonNullable<typeof window.pact.listProjectDirectory>>(
        async () => ({
          ok: true as const,
          value: {
            sessionId,
            scopeRootLabel: 'demo-app',
            relativePath: '',
            entries: [],
            nextCursor: null,
            truncated: false,
          },
        }),
      ),
    }

    render(
      <LocaleProvider>
        <CodeReviewWorkbench
          workbench={workbench}
          sessionId={sessionId}
          sessionTitle="Demo Session"
          projectId="55555555-5555-4555-8555-555555555555"
          projectName="demo-app"
          draftComments={[]}
          nativeInputBlocked={false}
          recoveryBlocked={false}
          onCreateFileComment={vi.fn<CodeReviewWorkbenchProps['onCreateFileComment']>(
            async () => true,
          )}
          onRemoveCommentDraft={vi.fn<CodeReviewWorkbenchProps['onRemoveCommentDraft']>(
            async () => true,
          )}
          onNotice={vi.fn<CodeReviewWorkbenchProps['onNotice']>()}
          onToast={vi.fn<CodeReviewWorkbenchProps['onToast']>()}
        />
      </LocaleProvider>,
    )

    const header = document.querySelector<HTMLElement>('[data-pact-code-review-workbench] > header')
    expect(header?.classList.contains('pact-titlebar')).toBe(true)
    const titlebarContent = header?.querySelector<HTMLElement>('.pact-titlebar-content')
    expect(titlebarContent).not.toBeNull()
    expect(titlebarContent?.querySelector('[data-pact-cr-back-to-chat]')).not.toBeNull()

    const scopeFieldset = header?.querySelector<HTMLElement>('fieldset')
    expect(scopeFieldset?.hasAttribute('data-titlebar-interactive')).toBe(true)

    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-pact-cr-send-feedback-btn]')!)
    const feedbackPopover = document.querySelector<HTMLElement>('[data-pact-cr-feedback-popover]')
    expect(feedbackPopover?.closest('[data-titlebar-interactive]')).not.toBeNull()
    expect(feedbackPopover?.classList.contains('select-text')).toBe(true)
  })

  it('R02 & R04: serializes 1-slot readProjectFile under StrictMode/rapid clicks, renders Retry & BinaryFallback, and isolates viewer crashes inside SavedCodeBoundary', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111'
    let activeSlot: { requestId?: string | undefined; cancel: () => void } | null = null
    const cancelledRequestIds: string[] = []
    let failNextWithIoError = false
    let returnBinary = false
    let busyErrorCount = 0

    const readProjectFile = vi.fn<typeof window.pact.readProjectFile>(async (input) => {
      if (activeSlot !== null) {
        busyErrorCount += 1
        return {
          ok: false as const,
          error: {
            code: 'RUNTIME_UNAVAILABLE' as const,
            message: 'File preview is busy or closing. Try again.',
          },
        }
      }
      return await new Promise((resolve) => {
        let settled = false
        const finish = (cancelled: boolean): void => {
          if (settled) return
          settled = true
          if (activeSlot === slot) activeSlot = null
          if (cancelled) {
            resolve({
              ok: false as const,
              error: { code: 'TIMEOUT' as const, message: 'File preview was cancelled.' },
            })
            return
          }
          if (failNextWithIoError) {
            failNextWithIoError = false
            resolve({
              ok: false as const,
              error: { code: 'INTERNAL' as const, message: 'Disk read failed temporarily.' },
            })
            return
          }
          if (returnBinary) {
            resolve({
              ok: true as const,
              value: {
                sessionId: input.sessionId,
                relativePath: input.path,
                content: '',
                contentHash: '0'.repeat(64),
                lineCount: 0,
                updatedAt: new Date().toISOString(),
                binaryFallback: { byteLength: 2048, extension: '.png' },
              },
            })
            return
          }
          resolve({
            ok: true as const,
            value: {
              sessionId: input.sessionId,
              relativePath: input.path,
              content: `// content of ${input.path}\n`,
              contentHash: 'a'.repeat(64),
              lineCount: 1,
              updatedAt: new Date().toISOString(),
            },
          })
        }
        const timer = window.setTimeout(() => finish(false), 20)
        const slot = {
          requestId: input.requestId,
          cancel: () => {
            window.clearTimeout(timer)
            window.setTimeout(() => finish(true), 2)
          },
        }
        activeSlot = slot
      })
    })

    const cancelProjectPreviewRead = vi.fn<
      NonNullable<typeof window.pact.cancelProjectPreviewRead>
    >(async (requestId) => {
      cancelledRequestIds.push(requestId)
      if (activeSlot?.requestId === requestId) {
        activeSlot.cancel()
      }
      return { ok: true as const, value: { ready: true as const } }
    })

    window.pact = {
      ...window.pact,
      readProjectFile,
      cancelProjectPreviewRead,
      listProjectDirectory: vi.fn<NonNullable<typeof window.pact.listProjectDirectory>>(
        async () => ({
          ok: true as const,
          value: {
            sessionId,
            scopeRootLabel: 'demo-app',
            relativePath: '',
            entries: [],
            nextCursor: null,
            truncated: false,
          },
        }),
      ),
    }

    let outerBoundaryTripped = false
    class OuterSentinelBoundary extends Component<{ children: ReactNode }, { crashed: boolean }> {
      override state = { crashed: false }
      static getDerivedStateFromError(): { crashed: boolean } {
        outerBoundaryTripped = true
        return { crashed: true }
      }
      override render(): ReactNode {
        return this.state.crashed ? <div data-outer-crash>Crashed</div> : this.props.children
      }
    }

    const renderView = (activePath: string) => (
      <StrictMode>
        <LocaleProvider>
          <OuterSentinelBoundary>
            <CodeReviewWorkbench
              workbench={makeStrictFileReadWorkbench(activePath)}
              sessionId={sessionId}
              sessionTitle="Demo Session"
              projectId="55555555-5555-4555-8555-555555555555"
              projectName="demo-app"
              draftComments={[]}
              nativeInputBlocked={false}
              recoveryBlocked={false}
              onCreateFileComment={vi.fn<CodeReviewWorkbenchProps['onCreateFileComment']>(
                async () => true,
              )}
              onRemoveCommentDraft={vi.fn<CodeReviewWorkbenchProps['onRemoveCommentDraft']>(
                async () => true,
              )}
              onNotice={vi.fn<CodeReviewWorkbenchProps['onNotice']>()}
              onToast={vi.fn<CodeReviewWorkbenchProps['onToast']>()}
            />
          </OuterSentinelBoundary>
        </LocaleProvider>
      </StrictMode>
    )

    const { rerender } = render(renderView('docs/technical-foundation.md'))

    await waitFor(() => {
      expect(readProjectFile).toHaveBeenCalled()
      expect(screen.queryByText('File preview is busy or closing. Try again.')).toBeNull()
    })
    expect(busyErrorCount).toBe(0)
    // In jsdom Monaco viewer throws during init; local SavedCodeBoundary must keep outer workbench alive.
    expect(outerBoundaryTripped).toBe(false)
    expect(document.querySelector('[data-pact-code-review-workbench]')).not.toBeNull()

    // Rapidly switch across 4 files while 1-slot reader is still busy.
    rerender(renderView('src/one.ts'))
    rerender(renderView('src/two.ts'))
    rerender(renderView('src/three.ts'))
    rerender(renderView('src/four.ts'))

    await waitFor(() => {
      expect(readProjectFile.mock.calls.some(([arg]) => arg.path === 'src/four.ts')).toBe(true)
    })
    await new Promise((resolve) => window.setTimeout(resolve, 40))
    expect(busyErrorCount).toBe(0)
    expect(screen.queryByText('File preview is busy or closing. Try again.')).toBeNull()
    expect(cancelledRequestIds.length).toBeGreaterThan(0)

    // Genuine error renders Retry button and recovers when clicked.
    failNextWithIoError = true
    rerender(renderView('src/retry-target.ts'))
    await waitFor(() => {
      expect(screen.getByText('Disk read failed temporarily.')).toBeTruthy()
      expect(document.querySelector('[data-pact-cr-file-retry]')).not.toBeNull()
    })
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-pact-cr-file-retry]')!)
    await waitFor(() => {
      expect(screen.queryByText('Disk read failed temporarily.')).toBeNull()
    })

    // Binary file renders ProjectBinaryFallback instead of empty Monaco editor.
    returnBinary = true
    rerender(renderView('assets/logo.png'))
    await waitFor(() => {
      expect(document.querySelector('[data-pact-binary-fallback]')).not.toBeNull()
    })
    expect(outerBoundaryTripped).toBe(false)
  })

  it('R03: loads only Page 1 under StrictMode, reports total fileCount, and appends via loadMoreChanged', async () => {
    const allFiles = Array.from({ length: 45 }, (_, idx) => ({
      path: `src/file-${String(idx).padStart(2, '0')}.ts`,
      previousPath: null,
      kind: 'modified' as const,
      before: { hash: 'b'.repeat(64), bytes: 10, mode: 0o100644 },
      after: { hash: 'c'.repeat(64), bytes: 12, mode: 0o100644 },
      additions: 1,
      deletions: 0,
      hidden: false,
      reason: null,
    }))

    const readWorkingTreeDiff = vi.fn<NonNullable<typeof window.pact.readWorkingTreeDiff>>(
      async (input) => {
        await new Promise((resolve) => window.setTimeout(resolve, 15))
        const start = input.afterPath
          ? allFiles.findIndex((f) => f.path === input.afterPath) + 1
          : 0
        const pageFiles = allFiles.slice(start, start + 20)
        const nextPath = start + 20 < allFiles.length ? (pageFiles.at(-1)?.path ?? null) : null
        return {
          ok: true as const,
          value: {
            sessionId: input.sessionId,
            gitSupported: true,
            branchName: 'main',
            headCommitOid: 'a'.repeat(40),
            fileCount: allFiles.length,
            additions: 45,
            deletions: 0,
            files: pageFiles,
            nextPath,
            unavailableReason: null,
          },
        }
      },
    )

    window.pact = {
      ...window.pact,
      readWorkingTreeDiff,
      listCodeReviewDecisions: vi.fn<NonNullable<typeof window.pact.listCodeReviewDecisions>>(
        async (input) => ({
          ok: true as const,
          value: { sessionId: input.sessionId, scopeKey: input.scopeKey, decisions: [] },
        }),
      ),
    }

    const { result } = renderHook(
      () =>
        useCodeReviewWorkbench({
          sessionId: '11111111-1111-4111-8111-111111111111',
          projectId: '55555555-5555-4555-8555-555555555555',
          enabled: true,
          draftComments: [],
          commentsRevision: 0,
          onNotice: vi.fn<() => void>(),
          onToast: vi.fn<() => void>(),
        }),
      { wrapper: StrictLocaleTestWrapper },
    )

    act(() => {
      result.current.openWorkbench({ initialScope: 'uncommitted' })
    })

    await waitFor(() => {
      expect(result.current.changedLoading).toBe(false)
      expect(result.current.changedFiles).toHaveLength(20)
    })

    expect(readWorkingTreeDiff).toHaveBeenCalledTimes(1)
    expect(result.current.totalChangedCount).toBe(45)
    expect(result.current.hasMoreChanged).toBe(true)

    await act(async () => {
      await result.current.loadMoreChanged()
    })

    expect(result.current.changedFiles).toHaveLength(40)
    expect(readWorkingTreeDiff).toHaveBeenCalledTimes(2)
    expect(readWorkingTreeDiff).toHaveBeenLastCalledWith(
      expect.objectContaining({ afterPath: 'src/file-19.ts' }),
    )
  })

  it('F3: handles rejected readProjectFile without unhandled rejection, recovers via Retry, and drains superseded reads without exhausting busy retries', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111'
    let mode: 'throw' | 'busy-twice' | 'ok' = 'throw'
    let busyAttempts = 0
    const readProjectFile = vi.fn<typeof window.pact.readProjectFile>(async (input) => {
      if (mode === 'throw') {
        mode = 'ok'
        throw new Error('IPC transport rejected')
      }
      if (mode === 'busy-twice' && busyAttempts < 2) {
        busyAttempts += 1
        return {
          ok: false as const,
          error: {
            code: 'RUNTIME_UNAVAILABLE' as const,
            message: 'File preview is busy or closing. Try again.',
          },
        }
      }
      return {
        ok: true as const,
        value: {
          sessionId: input.sessionId,
          relativePath: input.path,
          content: `// ok ${input.path}\n`,
          contentHash: 'b'.repeat(64),
          lineCount: 1,
          updatedAt: new Date().toISOString(),
        },
      }
    })
    window.pact = {
      ...window.pact,
      readProjectFile,
      cancelProjectPreviewRead: vi.fn<NonNullable<typeof window.pact.cancelProjectPreviewRead>>(
        async () => ({ ok: true as const, value: { ready: true as const } }),
      ),
      listProjectDirectory: vi.fn<NonNullable<typeof window.pact.listProjectDirectory>>(
        async () => ({
          ok: true as const,
          value: {
            sessionId,
            scopeRootLabel: 'demo-app',
            relativePath: '',
            entries: [],
            nextCursor: null,
            truncated: false,
          },
        }),
      ),
    }

    const { rerender } = render(
      <LocaleProvider>
        <CodeReviewWorkbench
          workbench={makeStrictFileReadWorkbench('src/reject.ts')}
          sessionId={sessionId}
          sessionTitle="Demo"
          projectId="55555555-5555-4555-8555-555555555555"
          projectName="demo-app"
          draftComments={[]}
          nativeInputBlocked={false}
          recoveryBlocked={false}
          onCreateFileComment={vi.fn<CodeReviewWorkbenchProps['onCreateFileComment']>(
            async () => true,
          )}
          onRemoveCommentDraft={vi.fn<CodeReviewWorkbenchProps['onRemoveCommentDraft']>(
            async () => true,
          )}
          onNotice={vi.fn<CodeReviewWorkbenchProps['onNotice']>()}
          onToast={vi.fn<CodeReviewWorkbenchProps['onToast']>()}
        />
      </LocaleProvider>,
    )

    await waitFor(() => {
      expect(screen.getByText('IPC transport rejected')).toBeTruthy()
      expect(document.querySelector('[data-pact-cr-file-retry]')).not.toBeNull()
    })

    // Retrying after a rejected promise must succeed (slot was cleared via `.then(clear, clear)`).
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-pact-cr-file-retry]')!)
    await waitFor(() => {
      expect(screen.queryByText('IPC transport rejected')).toBeNull()
    })

    // Switching to a new file encountering 2 transient RUNTIME_UNAVAILABLE errors recovers via backoff retry.
    mode = 'busy-twice'
    rerender(
      <LocaleProvider>
        <CodeReviewWorkbench
          workbench={makeStrictFileReadWorkbench('src/after-busy.ts')}
          sessionId={sessionId}
          sessionTitle="Demo"
          projectId="55555555-5555-4555-8555-555555555555"
          projectName="demo-app"
          draftComments={[]}
          nativeInputBlocked={false}
          recoveryBlocked={false}
          onCreateFileComment={vi.fn<CodeReviewWorkbenchProps['onCreateFileComment']>(
            async () => true,
          )}
          onRemoveCommentDraft={vi.fn<CodeReviewWorkbenchProps['onRemoveCommentDraft']>(
            async () => true,
          )}
          onNotice={vi.fn<CodeReviewWorkbenchProps['onNotice']>()}
          onToast={vi.fn<CodeReviewWorkbenchProps['onToast']>()}
        />
      </LocaleProvider>,
    )
    await waitFor(() => {
      expect(busyAttempts).toBe(2)
      expect(screen.queryByText('File preview is busy or closing. Try again.')).toBeNull()
    })
  })

  it('F4: scopes Load more strictly to Changed tab (including 0-hit filters) and hides it on Files search results', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111'
    const onLoadMoreChanged = vi.fn<() => void>()
    window.pact = {
      ...window.pact,
      listProjectDirectory: vi.fn<NonNullable<typeof window.pact.listProjectDirectory>>(
        async () => ({
          ok: true as const,
          value: {
            sessionId,
            scopeRootLabel: 'demo-app',
            relativePath: '',
            entries: [],
            nextCursor: null,
            truncated: false,
          },
        }),
      ),
      searchWorkspaceFiles: vi.fn<NonNullable<typeof window.pact.searchWorkspaceFiles>>(
        async (input) => ({
          ok: true as const,
          value: {
            projectId: '55555555-5555-4555-8555-555555555555',
            query: input.query,
            hits: [{ path: 'src/page2-match.ts', name: 'page2-match.ts', parentDir: 'src' }],
            truncated: false,
          },
        }),
      ),
    }

    render(
      <LocaleProvider>
        <CodeReviewExplorerRail
          sessionId={sessionId}
          projectId="55555555-5555-4555-8555-555555555555"
          scopeRootLabel="demo-app"
          changedFiles={[
            {
              path: 'src/page1.ts',
              previousPath: null,
              kind: 'modified',
              before: { hash: 'a'.repeat(64), bytes: 10, mode: 0o100644 },
              after: { hash: 'b'.repeat(64), bytes: 12, mode: 0o100644 },
              additions: 1,
              deletions: 0,
              hidden: false,
              reason: null,
            },
          ]}
          totalChangedCount={45}
          hasMoreChanged
          changedLoading={false}
          reviewedFilePaths={new Set()}
          activePath="src/page1.ts"
          commentCountByPath={new Map()}
          onSelectChangedFile={vi.fn<() => void>()}
          onSelectProjectFile={vi.fn<() => void>()}
          onLoadMoreChanged={onLoadMoreChanged}
        />
      </LocaleProvider>,
    )

    // Filter with 0 Page-1 hits on Changed tab MUST still show Load more button.
    const filterInput = document.querySelector<HTMLInputElement>('[data-pact-cr-explorer-filter]')!
    fireEvent.change(filterInput, { target: { value: 'page2-match' } })
    const loadMoreBtn = document.querySelector<HTMLButtonElement>(
      '[data-pact-cr-load-more-changed]',
    )
    expect(loadMoreBtn).not.toBeNull()
    fireEvent.click(loadMoreBtn!)
    expect(onLoadMoreChanged).toHaveBeenCalledTimes(1)

    // Switching to Files tab with search hits MUST NOT render Load more changed button.
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-pact-cr-rail-tab="files"]')!)
    await waitFor(() => {
      expect(
        document.querySelector('[data-pact-cr-filter-hit="src/page2-match.ts"]'),
      ).not.toBeNull()
    })
    expect(document.querySelector('[data-pact-cr-load-more-changed]')).toBeNull()
  })

  it('F6: calls loadMoreChanged instead of all_reviewed toast when more pages exist, and clears stale pagination cursor on failed reload', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111'
    const onToast = vi.fn<(message: string) => void>()
    const loadMoreChanged = vi.fn<CodeReviewWorkbenchState['loadMoreChanged']>(
      async () => undefined,
    )
    const setHunkDecision = vi.fn<CodeReviewWorkbenchState['setHunkDecision']>(async () => true)
    const workbench: CodeReviewWorkbenchState = {
      ...makeStrictFileReadWorkbench('src/only-loaded.ts'),
      scope: 'uncommitted',
      scopeKey: `uncommitted:${'a'.repeat(40)}`,
      changedFiles: [
        {
          path: 'src/only-loaded.ts',
          previousPath: null,
          kind: 'added',
          before: { hash: null, bytes: 0, mode: 0 },
          after: { hash: 'c'.repeat(64), bytes: 12, mode: 0o100644 },
          additions: 1,
          deletions: 0,
          hidden: false,
          reason: null,
        },
      ],
      changedLoading: false,
      totalChangedCount: 45,
      hasMoreChanged: true,
      loadMoreChanged,
      setHunkDecision,
    }

    window.pact = {
      ...window.pact,
      readWorkingTreeDiffFile: vi.fn<NonNullable<typeof window.pact.readWorkingTreeDiffFile>>(
        async () => ({
          ok: true as const,
          value: {
            status: 'unavailable' as const,
            changeSetId: sessionId,
            side: 'after' as const,
            sessionId,
            relativePath: 'src/only-loaded.ts',
            reason: 'not_recorded' as const,
            patchCount: 0,
          },
        }),
      ),
      listProjectDirectory: vi.fn<NonNullable<typeof window.pact.listProjectDirectory>>(
        async () => ({
          ok: true as const,
          value: {
            sessionId,
            scopeRootLabel: 'demo-app',
            relativePath: '',
            entries: [],
            nextCursor: null,
            truncated: false,
          },
        }),
      ),
    }

    render(
      <LocaleProvider>
        <CodeReviewWorkbench
          workbench={workbench}
          sessionId={sessionId}
          sessionTitle="Demo"
          projectId="55555555-5555-4555-8555-555555555555"
          projectName="demo-app"
          draftComments={[]}
          nativeInputBlocked={false}
          recoveryBlocked={false}
          onCreateFileComment={vi.fn<CodeReviewWorkbenchProps['onCreateFileComment']>(
            async () => true,
          )}
          onRemoveCommentDraft={vi.fn<CodeReviewWorkbenchProps['onRemoveCommentDraft']>(
            async () => true,
          )}
          onNotice={vi.fn<CodeReviewWorkbenchProps['onNotice']>()}
          onToast={onToast}
        />
      </LocaleProvider>,
    )

    // Wait for file load to settle, then accept the last loaded file while hasMoreChanged === true.
    await waitFor(() => {
      expect(screen.getByText(/Diff preview is unavailable/i)).toBeTruthy()
    })
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-pact-cr-accept-file]')!)
    await waitFor(() => {
      expect(setHunkDecision).toHaveBeenCalledTimes(1)
      expect(loadMoreChanged).toHaveBeenCalledTimes(1)
    })
    expect(onToast).not.toHaveBeenCalled()

    // Failed Page-1 reload on useCodeReviewWorkbench must clear hasMoreChanged.
    let failRead = false
    window.pact = {
      ...window.pact,
      readWorkingTreeDiff: vi.fn<NonNullable<typeof window.pact.readWorkingTreeDiff>>(
        async (input) => {
          if (failRead) {
            return {
              ok: false as const,
              error: { code: 'INTERNAL' as const, message: 'Git failed' },
            }
          }
          return {
            ok: true as const,
            value: {
              sessionId: input.sessionId,
              gitSupported: true,
              branchName: 'main',
              headCommitOid: 'a'.repeat(40),
              fileCount: 45,
              additions: 45,
              deletions: 0,
              files: [
                {
                  path: 'src/f0.ts',
                  previousPath: null,
                  kind: 'modified' as const,
                  before: { hash: 'a'.repeat(64), bytes: 10, mode: 0o100644 },
                  after: { hash: 'b'.repeat(64), bytes: 12, mode: 0o100644 },
                  additions: 1,
                  deletions: 0,
                  hidden: false,
                  reason: null,
                },
              ],
              nextPath: 'src/f0.ts',
              unavailableReason: null,
            },
          }
        },
      ),
      listCodeReviewDecisions: vi.fn<NonNullable<typeof window.pact.listCodeReviewDecisions>>(
        async (input) => ({
          ok: true as const,
          value: { sessionId: input.sessionId, scopeKey: input.scopeKey, decisions: [] },
        }),
      ),
    }

    const { result } = renderHook(
      () =>
        useCodeReviewWorkbench({
          sessionId,
          projectId: '55555555-5555-4555-8555-555555555555',
          enabled: true,
          draftComments: [],
          commentsRevision: 0,
          onNotice: vi.fn<() => void>(),
          onToast: vi.fn<() => void>(),
        }),
      { wrapper: LocaleTestWrapper },
    )

    act(() => {
      result.current.openWorkbench({ initialScope: 'uncommitted' })
    })
    await waitFor(() => {
      expect(result.current.hasMoreChanged).toBe(true)
    })

    failRead = true
    act(() => {
      result.current.refresh()
    })
    await waitFor(() => {
      expect(result.current.changedError).toBe('Git failed')
      expect(result.current.hasMoreChanged).toBe(false)
    })
  })

  it('F5: clears retainedFileState on binary fallback so subsequent loads do not resurrect prior file, and blocks accept during retained diff loading', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111'
    let resolvePendingC: (() => void) | undefined
    const readProjectFile = vi.fn<typeof window.pact.readProjectFile>(async (input) => {
      if (input.path === 'assets/logo.png') {
        return {
          ok: true as const,
          value: {
            sessionId: input.sessionId,
            relativePath: input.path,
            content: '',
            contentHash: '0'.repeat(64),
            lineCount: 0,
            updatedAt: new Date().toISOString(),
            binaryFallback: { byteLength: 1024, extension: '.png' },
          },
        }
      }
      if (input.path === 'src/c.ts') {
        await new Promise<void>((resolve) => {
          resolvePendingC = resolve
        })
      }
      return {
        ok: true as const,
        value: {
          sessionId: input.sessionId,
          relativePath: input.path,
          content: `// ${input.path}\n`,
          contentHash: 'a'.repeat(64),
          lineCount: 1,
          updatedAt: new Date().toISOString(),
        },
      }
    })

    let resolvePendingDiffB: (() => void) | undefined
    const readWorkingTreeDiffFile = vi.fn<NonNullable<typeof window.pact.readWorkingTreeDiffFile>>(
      async (input) => {
        if (input.path === 'src/b.ts') {
          await new Promise<void>((resolve) => {
            resolvePendingDiffB = resolve
          })
        }
        return {
          ok: true as const,
          value: {
            status: 'available' as const,
            changeSetId: sessionId,
            side: input.side,
            file: {
              sessionId,
              relativePath: input.path,
              content: `// ${input.path} ${input.side}\n`,
              contentHash: (input.side === 'before' ? '1' : '2').repeat(64),
              lineCount: 1,
              updatedAt: new Date().toISOString(),
            },
            patchCount: 1,
          },
        }
      },
    )

    window.pact = {
      ...window.pact,
      readProjectFile,
      readWorkingTreeDiffFile,
      cancelProjectPreviewRead: vi.fn<NonNullable<typeof window.pact.cancelProjectPreviewRead>>(
        async () => ({ ok: true as const, value: { ready: true as const } }),
      ),
      listProjectDirectory: vi.fn<NonNullable<typeof window.pact.listProjectDirectory>>(
        async () => ({
          ok: true as const,
          value: {
            sessionId,
            scopeRootLabel: 'demo-app',
            relativePath: '',
            entries: [],
            nextCursor: null,
            truncated: false,
          },
        }),
      ),
    }

    const renderFileView = (path: string) => (
      <LocaleProvider>
        <CodeReviewWorkbench
          workbench={makeStrictFileReadWorkbench(path)}
          sessionId={sessionId}
          sessionTitle="Demo"
          projectId="55555555-5555-4555-8555-555555555555"
          projectName="demo-app"
          draftComments={[]}
          nativeInputBlocked={false}
          recoveryBlocked={false}
          onCreateFileComment={vi.fn<CodeReviewWorkbenchProps['onCreateFileComment']>(
            async () => true,
          )}
          onRemoveCommentDraft={vi.fn<CodeReviewWorkbenchProps['onRemoveCommentDraft']>(
            async () => true,
          )}
          onNotice={vi.fn<CodeReviewWorkbenchProps['onNotice']>()}
          onToast={vi.fn<CodeReviewWorkbenchProps['onToast']>()}
        />
      </LocaleProvider>
    )

    const { rerender, unmount } = render(renderFileView('src/a.ts'))
    await waitFor(() => {
      expect(readProjectFile).toHaveBeenCalledWith(expect.objectContaining({ path: 'src/a.ts' }))
      expect(screen.queryByText('Loading file preview')).toBeNull()
    })

    // Switch to binary file: clears retainedFileState.
    rerender(renderFileView('assets/logo.png'))
    await waitFor(() => {
      expect(document.querySelector('[data-pact-binary-fallback]')).not.toBeNull()
    })

    // Switch to slow C.ts: MUST show initial loading instead of resurrecting A.ts.
    rerender(renderFileView('src/c.ts'))
    expect(screen.getByText('Loading file preview')).toBeTruthy()
    expect(document.querySelector('[data-pact-cr-viewer-fallback]')).toBeNull()
    resolvePendingC?.()
    await waitFor(() => {
      expect(screen.queryByText('Loading file preview')).toBeNull()
    })
    unmount()

    // Now verify diff mode blocks handleAcceptFile while B.ts is loading over retained A.ts.
    const setHunkDecision = vi.fn<CodeReviewWorkbenchState['setHunkDecision']>(async () => true)
    const changedFiles = ['src/a.ts', 'src/b.ts'].map((p) => ({
      path: p,
      previousPath: null,
      kind: 'modified' as const,
      before: { hash: '1'.repeat(64), bytes: 10, mode: 0o100644 },
      after: { hash: '2'.repeat(64), bytes: 12, mode: 0o100644 },
      additions: 1,
      deletions: 0,
      hidden: false,
      reason: null,
    }))
    const makeDiffWb = (path: string): CodeReviewWorkbenchState => ({
      ...makeStrictFileReadWorkbench(path),
      scope: 'uncommitted',
      scopeKey: `uncommitted:${'a'.repeat(40)}`,
      changedFiles,
      totalChangedCount: 2,
      setHunkDecision,
    })

    const renderDiffView = (path: string) => (
      <LocaleProvider>
        <CodeReviewWorkbench
          workbench={makeDiffWb(path)}
          sessionId={sessionId}
          sessionTitle="Demo"
          projectId="55555555-5555-4555-8555-555555555555"
          projectName="demo-app"
          draftComments={[]}
          nativeInputBlocked={false}
          recoveryBlocked={false}
          onCreateFileComment={vi.fn<CodeReviewWorkbenchProps['onCreateFileComment']>(
            async () => true,
          )}
          onRemoveCommentDraft={vi.fn<CodeReviewWorkbenchProps['onRemoveCommentDraft']>(
            async () => true,
          )}
          onNotice={vi.fn<CodeReviewWorkbenchProps['onNotice']>()}
          onToast={vi.fn<CodeReviewWorkbenchProps['onToast']>()}
        />
      </LocaleProvider>
    )

    const diffRendered = render(renderDiffView('src/a.ts'))
    await waitFor(() => {
      expect(readWorkingTreeDiffFile).toHaveBeenCalledWith(
        expect.objectContaining({ path: 'src/a.ts', side: 'after' }),
      )
      expect(screen.queryByText('Loading file preview')).toBeNull()
    })

    // Switch to pending B.ts: A.ts stays retained visually, and Accept/Reject buttons stay disabled until B.ts loads.
    diffRendered.rerender(renderDiffView('src/b.ts'))
    await waitFor(() => {
      expect(readWorkingTreeDiffFile).toHaveBeenCalledWith(
        expect.objectContaining({ path: 'src/b.ts', side: 'after' }),
      )
    })
    const acceptFileBtn = document.querySelector<HTMLButtonElement>('[data-pact-cr-accept-file]')!
    const rejectFileBtn = document.querySelector<HTMLButtonElement>('[data-pact-cr-reject-file]')!
    expect(acceptFileBtn.disabled).toBe(true)
    expect(rejectFileBtn.disabled).toBe(true)
    fireEvent.click(acceptFileBtn)
    await new Promise((resolve) => window.setTimeout(resolve, 20))
    expect(setHunkDecision).not.toHaveBeenCalled()
    resolvePendingDiffB?.()
  })

  it('R07: virtualizes off-screen view zones with zero redundant churn, preserves inline draft across scroll, filters stale-hash comments, supports >80 compact mode, lazy Files tab, QuickOpen Enter guard, and multi-page Send feedback', async () => {
    // 1. useMonacoPlaceholderZones off-screen virtualization & zero redundant scroll churn
    let scrollTop = 0
    const registeredZones = new Map<
      string,
      {
        afterLineNumber: number
        heightInPx: number
        onDomNodeTop?: (top: number) => void
        onComputedHeight?: (height: number) => void
      }
    >()
    let nextZoneId = 0
    const emitScroll = (nextScrollTop: number): void => {
      scrollTop = nextScrollTop
      for (const zone of registeredZones.values()) {
        zone.onDomNodeTop?.(zone.afterLineNumber * 20 - scrollTop)
      }
    }
    const domNode = document.createElement('div')
    document.body.append(domNode)
    const fakeEditor: CodeReviewOverlayEditorLike = {
      getDomNode: () => domNode,
      getModel: () => null,
      getScrollTop: () => scrollTop,
      getTopForLineNumber: (line: number) => line * 20,
      getTargetAtClientPoint: () => null,
      getLayoutInfo: () => ({
        height: 400,
        contentLeft: 68,
        verticalScrollbarWidth: 14,
        minimap: { minimapWidth: 0 },
      }),
      changeViewZones: (cb) => {
        cb({
          addZone: (zone) => {
            const id = `z-${++nextZoneId}`
            registeredZones.set(id, zone)
            zone.onComputedHeight?.(zone.heightInPx)
            zone.onDomNodeTop?.(zone.afterLineNumber * 20 - scrollTop)
            return id
          },
          removeZone: (id) => {
            registeredZones.delete(id)
          },
        })
      },
      onDidLayoutChange: () => ({ dispose: () => undefined }),
      onDidChangeModel: () => ({ dispose: () => undefined }),
      onMouseMove: () => ({ dispose: () => undefined }),
      onMouseLeave: () => ({ dispose: () => undefined }),
      onMouseDown: () => ({ dispose: () => undefined }),
      onDidScrollChange: () => ({ dispose: () => undefined }),
    }
    const specs = [
      { id: 'near', afterLineNumber: 2, heightInPx: 34 },
      { id: 'far', afterLineNumber: 120, heightInPx: 34 },
    ]
    let renderCount = 0
    const { result, unmount: unmountZones } = renderHook(() => {
      renderCount += 1
      return useMonacoPlaceholderZones(fakeEditor, specs)
    })
    await waitFor(() => {
      expect(result.current.near?.visible).toBe(true)
      expect(result.current.far?.visible).toBe(false)
    })
    const rendersBeforeNoopScroll = renderCount
    // Scrolling with identical scrollTop must not trigger any React state update.
    act(() => {
      emitScroll(0)
    })
    await new Promise((resolve) => window.setTimeout(resolve, 30))
    expect(renderCount).toBe(rendersBeforeNoopScroll)
    // Scrolling down near line 120 makes `far` visible and `near` hidden.
    act(() => {
      emitScroll(2_300)
    })
    await waitFor(() => {
      expect(result.current.far?.visible).toBe(true)
      expect(result.current.near?.visible).toBe(false)
    })
    unmountZones()

    // 1b. Inline comment composer draftBody survives scrolling off-screen & back (controlled parent state)
    scrollTop = 0
    let composerDraft = 'Unsaved inline review comment'
    const noop = vi.fn<() => void>()
    const noopAsyncVoid = vi.fn<() => Promise<void>>(async () => undefined)
    const noopAsyncBool = vi.fn<() => Promise<boolean>>(async () => true)
    const makeOverlay = (draft: string) => (
      <LocaleProvider>
        <CodeReviewEditorOverlay
          editor={fakeEditor}
          activePath="src/app.ts"
          effectiveMode="file"
          changeKind={undefined}
          isChangedFile={false}
          isRetainedLoading={false}
          canComment
          rejecting={false}
          rejectDisabledForFile={false}
          hunks={[]}
          activeFileDecisions={undefined}
          isWholeFileAccepted={false}
          activeFileDraftComments={[]}
          inlineComposer={{
            path: 'src/app.ts',
            sourceContentHash: 'a'.repeat(64),
            startLine: 2,
            endLine: 2,
            openNonce: 1,
            draftBody: draft,
            submitting: false,
          }}
          onOpenLineComposer={noop}
          onComposerDraftChange={(v) => {
            composerDraft = v
          }}
          onSaveInlineComment={noopAsyncVoid}
          onCancelInlineComposer={noop}
          onRemoveCommentDraft={noop}
          onAcceptHunk={noop}
          onRejectHunk={noop}
          onSymbolJump={noop}
        />
      </LocaleProvider>
    )
    const composerOverlay = render(makeOverlay(composerDraft))
    await waitFor(() => {
      expect(document.querySelector('[data-pact-inline-comment-textarea]')).not.toBeNull()
    })
    const textarea = document.querySelector<HTMLTextAreaElement>(
      '[data-pact-inline-comment-textarea]',
    )!
    expect(textarea.value).toBe('Unsaved inline review comment')
    fireEvent.change(textarea, { target: { value: 'Edited draft before scrolling away' } })
    composerOverlay.rerender(makeOverlay(composerDraft))
    // Scroll composer far off-screen -> unmounts DOM textarea cleanly.
    act(() => {
      emitScroll(5_000)
    })
    await waitFor(() => {
      expect(document.querySelector('[data-pact-inline-comment-textarea]')).toBeNull()
    })
    // Scroll back to top -> textarea remounts with the exact preserved draftBody!
    act(() => {
      emitScroll(0)
    })
    await waitFor(() => {
      expect(
        document.querySelector<HTMLTextAreaElement>('[data-pact-inline-comment-textarea]')?.value,
      ).toBe('Edited draft before scrolling away')
    })
    composerOverlay.unmount()
    domNode.remove()

    // 2. CodeReviewEditorOverlay: >80 hunks switches to compact mode (no inline hunk pills)
    const manyHunks = Array.from({ length: MAX_INLINE_HUNK_ZONES + 5 }, (_, idx) => ({
      index: idx,
      hunkKey: `h-${idx}`,
      origStartLine: idx + 1,
      origLineCount: 1,
      modStartLine: idx + 1,
      modLineCount: 1,
      anchorLine: idx + 1,
      occurrenceOrdinal: 0,
      hunkBeforeSha256: 'a'.repeat(64),
      hunkAfterSha256: 'b'.repeat(64),
    }))
    const compactRender = render(
      <LocaleProvider>
        <CodeReviewEditorOverlay
          editor={undefined}
          activePath="src/huge.ts"
          effectiveMode="diff"
          changeKind="modified"
          isChangedFile
          isRetainedLoading={false}
          canComment
          rejecting={false}
          rejectDisabledForFile={false}
          hunks={manyHunks}
          activeFileDecisions={undefined}
          isWholeFileAccepted={false}
          activeFileDraftComments={[]}
          inlineComposer={undefined}
          onOpenLineComposer={noop}
          onComposerDraftChange={noop}
          onSaveInlineComment={noopAsyncVoid}
          onCancelInlineComposer={noop}
          onRemoveCommentDraft={noop}
          onAcceptHunk={noop}
          onRejectHunk={noop}
          onSymbolJump={noop}
        />
      </LocaleProvider>,
    )
    expect(document.querySelectorAll('[data-pact-cr-hunk-pill]').length).toBe(0)
    compactRender.unmount()

    // 3. WalkthroughBar compact mode exposes active-hunk Accept/Reject controls
    const onAcceptCurrentHunk = vi.fn<() => void>()
    const onRejectCurrentHunk = vi.fn<() => void>()
    const barRender = render(
      <LocaleProvider>
        <CodeReviewWalkthroughBar
          activePath="src/huge.ts"
          changeKind="modified"
          isChangedFile
          fileAccepted={false}
          currentHunkIndex={0}
          totalHunks={MAX_INLINE_HUNK_ZONES + 5}
          viewMode="diff"
          renderSideBySide={false}
          foldUnchanged={false}
          compactHunkMode
          maxInlineHunks={MAX_INLINE_HUNK_ZONES}
          currentHunkAccepted={false}
          rejecting={false}
          onPrevHunk={noop}
          onNextHunk={noop}
          onAcceptCurrentHunk={onAcceptCurrentHunk}
          onRejectCurrentHunk={onRejectCurrentHunk}
          onAcceptFile={noop}
          onRejectFile={noop}
          onViewModeChange={noop}
          onToggleSplit={noop}
          onToggleFold={noop}
          onRefresh={noop}
        />
      </LocaleProvider>,
    )
    expect(document.querySelector('[data-pact-cr-compact-mode-badge]')).not.toBeNull()
    fireEvent.click(document.querySelector('[data-pact-cr-compact-accept-hunk]')!)
    fireEvent.click(document.querySelector('[data-pact-cr-compact-reject-hunk]')!)
    expect(onAcceptCurrentHunk).toHaveBeenCalledTimes(1)
    expect(onRejectCurrentHunk).toHaveBeenCalledTimes(1)
    barRender.unmount()

    // 4. ExplorerRail: lazy Files tab does NOT call listProjectDirectory until user opens Files tab
    const listProjectDirectory = vi.fn<() => Promise<unknown>>(async () => ({
      ok: true as const,
      value: {
        sessionId: '11111111-1111-4111-8111-111111111111',
        scopeRootLabel: 'demo-app',
        relativePath: '',
        entries: [],
        nextCursor: null,
        totalReturned: 0,
      },
    }))
    Object.assign(window, {
      pact: {
        ...window.pact,
        listProjectDirectory,
      },
    })
    const railRender = render(
      <LocaleProvider>
        <CodeReviewExplorerRail
          sessionId="11111111-1111-4111-8111-111111111111"
          projectId="55555555-5555-4555-8555-555555555555"
          scopeRootLabel="demo-app"
          changedFiles={[]}
          changedLoading={false}
          reviewedFilePaths={new Set()}
          activePath={undefined}
          commentCountByPath={new Map()}
          onSelectChangedFile={noop}
          onSelectProjectFile={noop}
        />
      </LocaleProvider>,
    )
    expect(listProjectDirectory).not.toHaveBeenCalled()
    fireEvent.click(document.querySelector('[data-pact-cr-rail-tab="files"]')!)
    await waitFor(() => {
      expect(listProjectDirectory).toHaveBeenCalledTimes(1)
    })
    railRender.unmount()

    // 5. CodeReviewQuickOpenModal: Enter while new query results are still pending does NOT open stale hit
    let resolveSecondSearch: (() => void) | undefined
    let searchCall = 0
    const searchWorkspaceFiles = vi.fn<(input: { query: string }) => Promise<unknown>>(
      async (input) => {
        searchCall += 1
        if (searchCall === 1) {
          return {
            ok: true as const,
            value: {
              query: input.query,
              hits: [
                {
                  path: 'src/old-hit.ts',
                  name: 'old-hit.ts',
                  parentDir: 'src',
                },
              ],
            },
          }
        }
        await new Promise<void>((resolve) => {
          resolveSecondSearch = resolve
        })
        return {
          ok: true as const,
          value: {
            query: input.query,
            hits: [
              {
                path: 'src/fresh-hit.ts',
                name: 'fresh-hit.ts',
                parentDir: 'src',
              },
            ],
          },
        }
      },
    )
    Object.assign(window, {
      pact: {
        ...window.pact,
        searchWorkspaceFiles,
      },
    })
    const onSelectFile = vi.fn<(path: string) => void>()
    const quickOpenRender = render(
      <LocaleProvider>
        <CodeReviewQuickOpenModal
          open
          projectId="55555555-5555-4555-8555-555555555555"
          sessionId="11111111-1111-4111-8111-111111111111"
          onClose={noop}
          onSelectFile={onSelectFile}
        />
      </LocaleProvider>,
    )
    const qoInput = document.querySelector<HTMLInputElement>(
      '[data-pact-code-review-quick-open-input]',
    )!
    fireEvent.change(qoInput, { target: { value: 'old' } })
    await waitFor(() => {
      expect(screen.getByText('old-hit.ts')).toBeTruthy()
    })
    // Type a new query and immediately press Enter while results are stale -> must NOT open old-hit.ts!
    fireEvent.change(qoInput, { target: { value: 'fresh' } })
    fireEvent.keyDown(qoInput, { key: 'Enter' })
    expect(onSelectFile).not.toHaveBeenCalled()
    await waitFor(() => {
      expect(searchWorkspaceFiles).toHaveBeenCalledTimes(2)
    })
    resolveSecondSearch?.()
    await waitFor(() => {
      expect(screen.getByText('fresh-hit.ts')).toBeTruthy()
    })
    fireEvent.keyDown(qoInput, { key: 'Enter' })
    expect(onSelectFile).toHaveBeenCalledWith('src/fresh-hit.ts')
    quickOpenRender.unmount()

    // 6. Send feedback: multi-page >24 unqueuedDraftCounts never blocks, and concurrent typing is preserved (B6)
    let resolveSendFeedback: ((ok: boolean) => void) | undefined
    const sendReviewFeedback = vi.fn<CodeReviewWorkbenchState['sendReviewFeedback']>(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSendFeedback = resolve
        }),
    )
    const wbFeedback: CodeReviewWorkbenchState = {
      ...makeStrictFileReadWorkbench('src/app.ts'),
      scope: 'uncommitted',
      scopeKey: `uncommitted:${'a'.repeat(40)}`,
      unqueuedDraftCounts: { total: 30, file: 26, chat: 4 },
      sendReviewFeedback,
    }
    Object.assign(window, {
      pact: {
        ...window.pact,
        readProjectFile: vi.fn<() => Promise<unknown>>(async () => ({
          ok: true as const,
          value: {
            sessionId: '11111111-1111-4111-8111-111111111111',
            relativePath: 'src/app.ts',
            anchorPath: 'src/app.ts',
            content: 'export const x = 1\n',
            contentHash: 'a'.repeat(64),
            lineCount: 1,
            updatedAt: new Date().toISOString(),
          },
        })),
      },
    })
    const staleComment: AnchoredComment = {
      id: '22222222-2222-4222-8222-222222222299',
      sessionId: '11111111-1111-4111-8111-111111111111',
      body: 'Old revision comment',
      status: 'draft',
      position: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      anchor: {
        type: 'file',
        path: 'src/app.ts',
        startLine: 1,
        startColumn: 1,
        endLine: 1,
        endColumn: 19,
        contentHash: '0'.repeat(64),
        quote: 'export const x = 1',
      },
    }
    const fbRender = render(
      <LocaleProvider>
        <CodeReviewWorkbench
          workbench={wbFeedback}
          sessionId="11111111-1111-4111-8111-111111111111"
          sessionTitle="Demo"
          projectId="55555555-5555-4555-8555-555555555555"
          projectName="demo-app"
          draftComments={[staleComment]}
          nativeInputBlocked={false}
          recoveryBlocked={false}
          onCreateFileComment={noopAsyncBool}
          onRemoveCommentDraft={noopAsyncBool}
          onNotice={noop}
          onToast={noop}
        />
      </LocaleProvider>,
    )
    // Stale-hash comment must NOT be rendered inline in the overlay (B2).
    expect(screen.queryByText('Old revision comment')).toBeNull()
    // Send feedback button shows 30 (> 24) and is NOT disabled (B6).
    const sendTrigger = document.querySelector<HTMLButtonElement>(
      '[data-pact-cr-send-feedback-btn]',
    )!
    expect(sendTrigger.textContent).toContain('30')
    fireEvent.click(sendTrigger)
    const noteInput = document.querySelector<HTMLTextAreaElement>('[data-pact-cr-feedback-note]')!
    const submitBtn = document.querySelector<HTMLButtonElement>('[data-pact-cr-feedback-submit]')!
    expect(submitBtn.disabled).toBe(false)
    fireEvent.change(noteInput, { target: { value: 'Initial summary' } })
    fireEvent.click(submitBtn)
    expect(sendReviewFeedback).toHaveBeenCalledWith({ note: 'Initial summary' })
    // User keeps typing while send is in flight -> note must NOT be wiped!
    fireEvent.change(noteInput, { target: { value: 'Initial summary + follow-up' } })
    resolveSendFeedback?.(true)
    await waitFor(() => {
      expect(document.querySelector('[data-pact-cr-feedback-popover]')).toBeNull()
    })
    // Re-open popover and verify concurrent typing survived!
    fireEvent.click(sendTrigger)
    expect(document.querySelector<HTMLTextAreaElement>('[data-pact-cr-feedback-note]')?.value).toBe(
      'Initial summary + follow-up',
    )
    fbRender.unmount()

    // 7. Round 2 regressions: Files filter uses limit <= 20 and `constructor` dir name never crashes Map-backed dirNodes;
    //    added-file Accept sends baseHash: null (never EMPTY_SHA256) and standalone `\r` line-break parity matches Monaco.
    const filterSearch = vi.fn<(input: { query: string; limit?: number }) => Promise<unknown>>(
      async (input) => ({
        ok: true as const,
        value: {
          query: input.query,
          hits: [{ path: 'constructor/index.ts', name: 'index.ts', parentDir: 'constructor' }],
        },
      }),
    )
    const dirListWithProtoNames = vi.fn<(input: { relativePath: string }) => Promise<unknown>>(
      async (input) => ({
        ok: true as const,
        value: {
          sessionId: '11111111-1111-4111-8111-111111111111',
          scopeRootLabel: 'demo-app',
          relativePath: input.relativePath,
          entries:
            input.relativePath === ''
              ? [{ name: 'constructor', relativePath: 'constructor', kind: 'directory' }]
              : [{ name: 'index.ts', relativePath: 'constructor/index.ts', kind: 'file' }],
          nextCursor: null,
          totalReturned: 1,
        },
      }),
    )
    Object.assign(window, {
      pact: {
        ...window.pact,
        listProjectDirectory: dirListWithProtoNames,
        searchWorkspaceFiles: filterSearch,
      },
    })
    const protoRail = render(
      <LocaleProvider>
        <CodeReviewExplorerRail
          sessionId="11111111-1111-4111-8111-111111111111"
          projectId="55555555-5555-4555-8555-555555555555"
          scopeRootLabel="demo-app"
          changedFiles={[]}
          changedLoading={false}
          reviewedFilePaths={new Set()}
          activePath={undefined}
          commentCountByPath={new Map()}
          onSelectChangedFile={noop}
          onSelectProjectFile={noop}
        />
      </LocaleProvider>,
    )
    fireEvent.click(document.querySelector('[data-pact-cr-rail-tab="files"]')!)
    await waitFor(() => {
      expect(document.querySelector('[data-pact-cr-tree-item="constructor"]')).not.toBeNull()
    })
    fireEvent.click(document.querySelector('[data-pact-cr-tree-item="constructor"]')!)
    await waitFor(() => {
      expect(
        document.querySelector('[data-pact-cr-tree-item="constructor/index.ts"]'),
      ).not.toBeNull()
    })
    const railFilterInput = document.querySelector<HTMLInputElement>(
      '[data-pact-cr-explorer-filter]',
    )!
    fireEvent.change(railFilterInput, { target: { value: 'index' } })
    await waitFor(() => {
      expect(filterSearch).toHaveBeenCalledWith(expect.objectContaining({ limit: 20 }))
    })
    protoRail.unmount()

    // Mixed CR (\r) + LF (\n) hunk normalization matches Monaco & Utility line boundaries.
    const mixedHunks = await normalizeMonacoLineChanges(
      [
        {
          originalStartLineNumber: 3,
          originalEndLineNumber: 3,
          modifiedStartLineNumber: 3,
          modifiedEndLineNumber: 3,
          charChanges: undefined,
        },
      ],
      'h1\rh2\rold1\nkeep\nold2\n',
      'h1\rh2\rnew1\nkeep\nnew2\n',
    )
    expect(mixedHunks).toHaveLength(1)
    expect(mixedHunks[0]?.origStartLine).toBe(3)
    expect(mixedHunks[0]?.modStartLine).toBe(3)
  })

  it('R02/R03/R05: extracts relative module specifiers, toggles Cmd/Ctrl hover underline, jumps from split secondaryEditor, and omits redundant reject toasts', async () => {
    expect(
      extractModuleSpecifierAtPosition("import { calc } from './utils/math.js'", 28),
    ).toMatchObject({ specifier: './utils/math.js' })
    expect(extractModuleSpecifierAtPosition('#include "engine/core.h"', 15)).toMatchObject({
      specifier: './engine/core.h',
    })
    expect(extractModuleSpecifierAtPosition('from ..shared.auth import verify', 12)).toMatchObject({
      specifier: '../shared/auth',
    })
    expect(extractImportHintsFromText('from ..shared.auth import verify\n')).toContain(
      '../shared/auth',
    )
    expect(extractModuleSpecifierAtPosition("import React from 'react'", 22)).toBeUndefined()

    const primaryDom = document.createElement('div')
    const secondaryDom = document.createElement('div')
    const createdDecorations: Array<{
      clear: ReturnType<typeof vi.fn>
      set: ReturnType<typeof vi.fn>
      initial: unknown
    }> = []
    let primaryMouseMove: ((e: MonacoMouseEventLike) => void) | undefined
    let secondaryMouseDown: ((e: MonacoMouseEventLike) => void) | undefined
    const makeInteractiveEditor = (
      dom: HTMLElement,
      isPrimary: boolean,
    ): MonacoInteractionsEditorLike => ({
      getDomNode: () => dom,
      getModel: () => ({
        getLineContent: (line: number) =>
          line === 1
            ? "import { calculateScore } from './utils/math'"
            : 'const total = calculateScore(10)',
        getLineCount: () => 2,
        getValue: () =>
          "import { calculateScore } from './utils/math'\nconst total = calculateScore(10)\n",
        getWordAtPosition: () => ({
          word: 'calculateScore',
          startColumn: 15,
          endColumn: 29,
        }),
      }),
      createDecorationsCollection: (initial) => {
        const entry = { clear: vi.fn<() => void>(), set: vi.fn<() => void>(), initial }
        createdDecorations.push(entry)
        return entry
      },
      getTopForLineNumber: () => 20,
      getScrollTop: () => 0,
      getTargetAtClientPoint: () => null,
      onMouseMove: (listener) => {
        if (isPrimary) primaryMouseMove = listener
        return { dispose: vi.fn<() => void>() }
      },
      onMouseLeave: () => ({ dispose: vi.fn<() => void>() }),
      onMouseDown: (listener) => {
        if (!isPrimary) secondaryMouseDown = listener
        return { dispose: vi.fn<() => void>() }
      },
      onDidScrollChange: () => ({ dispose: vi.fn<() => void>() }),
    })

    const onSymbolJump = vi.fn<(trigger: CodeReviewSymbolJumpTrigger) => void>()
    const primaryEditor = makeInteractiveEditor(primaryDom, true)
    const secondaryEditor = makeInteractiveEditor(secondaryDom, false)
    const hook = renderHook(() =>
      useMonacoCodeReviewInteractions({
        editor: primaryEditor,
        secondaryEditor,
        filePath: 'src/service.ts',
        canComment: true,
        onSymbolJump,
      }),
    )

    // Hover with Meta pressed -> adds underline link decoration; keyup Meta clears it.
    act(() => {
      primaryMouseMove?.({
        target: { type: 6, position: { lineNumber: 2, column: 18 } },
        event: {
          browserEvent: { metaKey: true, ctrlKey: false, button: 0, clientX: 0, clientY: 0 },
          preventDefault: vi.fn<() => void>(),
          stopPropagation: vi.fn<() => void>(),
        },
      })
    })
    expect(createdDecorations).toHaveLength(1)
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Meta' }))
    })
    expect(createdDecorations[0]?.clear).toHaveBeenCalledTimes(1)

    // Cmd+Click on Split-Diff secondary (original) editor triggers symbol jump on import specifier.
    const preventDefault = vi.fn<() => void>()
    const stopPropagation = vi.fn<() => void>()
    act(() => {
      secondaryMouseDown?.({
        target: { type: 6, position: { lineNumber: 1, column: 36 } },
        event: {
          browserEvent: { metaKey: true, ctrlKey: false, button: 0, clientX: 120, clientY: 60 },
          preventDefault,
          stopPropagation,
        },
      })
    })
    expect(onSymbolJump).toHaveBeenCalledWith(
      expect.objectContaining({ moduleSpecifier: './utils/math' }),
    )
    expect(preventDefault).toHaveBeenCalledTimes(1)
    hook.unmount()

    // R05: Rejecting a file invokes rejectChange without emitting a redundant info toast.
    const onToast = vi.fn<(message: string) => void>()
    const rejectChange = vi.fn<CodeReviewWorkbenchState['rejectChange']>(async () => true)
    const noop = vi.fn<() => void>()
    const rejectWorkbench: CodeReviewWorkbenchState = {
      open: true,
      scope: 'uncommitted',
      scopeKey: 'uncommitted:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      changedFiles: [
        {
          path: 'src/notes.ts',
          previousPath: null,
          kind: 'added',
          before: { hash: null, bytes: 0, mode: 0 },
          after: { hash: 'c'.repeat(64), bytes: 12, mode: 0o100644 },
          additions: 1,
          deletions: 0,
          hidden: false,
          reason: null,
        },
      ],
      totalChangedCount: 1,
      hasMoreChanged: false,
      loadingMoreChanged: false,
      loadMoreChangedError: undefined,
      completeness: 'complete',
      unavailableReason: undefined,
      changedLoading: false,
      changedError: undefined,
      noBaselineFallback: true,
      decisionsByFile: new Map(),
      reviewedFilePaths: new Set(),
      openPaths: [{ path: 'src/notes.ts', pinned: true, transient: false }],
      activePath: 'src/notes.ts',
      activeLocation: undefined,
      canGoBack: false,
      canGoForward: false,
      refreshNonce: 1,
      rejecting: false,
      pendingOverlapReject: undefined,
      sendingFeedback: false,
      openWorkbench: noop,
      closeWorkbench: noop,
      setScope: noop,
      openFile: noop,
      closeTab: noop,
      closeOtherTabs: noop,
      closeTabsToRight: noop,
      pinTab: noop,
      goBack: noop,
      goForward: noop,
      refresh: noop,
      loadMoreChanged: async () => undefined,
      setHunkDecision: async () => true,
      rejectChange,
      confirmOverlapReject: async () => true,
      cancelOverlapReject: noop,
      sendReviewFeedback: async () => true,
    }
    const rejectRender = render(
      <LocaleProvider>
        <CodeReviewWorkbench
          workbench={rejectWorkbench}
          sessionId="11111111-1111-4111-8111-111111111111"
          sessionTitle="Demo"
          projectId="55555555-5555-4555-8555-555555555555"
          projectName="demo-app"
          draftComments={[]}
          nativeInputBlocked={false}
          recoveryBlocked={false}
          onCreateFileComment={async () => true}
          onRemoveCommentDraft={noop}
          onNotice={noop}
          onToast={onToast}
        />
      </LocaleProvider>,
    )
    await waitFor(() => {
      expect(document.querySelector('[data-pact-cr-reject-file]')).not.toBeNull()
    })
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-pact-cr-reject-file]')!)
    await waitFor(() => {
      expect(rejectChange).toHaveBeenCalledTimes(1)
    })
    expect(onToast).not.toHaveBeenCalled()
    rejectRender.unmount()
  })

  it('mobile (< 700px): collapses single-tab strip, shows explorer count badge, and relocates unique scope switcher into Explorer drawer', async () => {
    const originalMatchMedia = window.matchMedia
    window.matchMedia = vi.fn<typeof window.matchMedia>((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn<() => void>(),
      removeListener: vi.fn<() => void>(),
      addEventListener: vi.fn<() => void>(),
      removeEventListener: vi.fn<() => void>(),
      dispatchEvent: vi.fn<() => boolean>(() => false),
    }))

    const setScope = vi.fn<CodeReviewWorkbenchState['setScope']>()
    const noop = vi.fn<() => void>()
    const makeMobileWorkbench = (openCount: 1 | 2): CodeReviewWorkbenchState => ({
      open: true,
      scope: 'session',
      scopeKey: 'session:base-1',
      changedFiles: [
        {
          path: 'src/app.ts',
          previousPath: null,
          kind: 'modified',
          before: { hash: 'a'.repeat(64), bytes: 12, mode: 0o100644 },
          after: { hash: 'b'.repeat(64), bytes: 14, mode: 0o100644 },
          additions: 1,
          deletions: 1,
          hidden: false,
          reason: null,
        },
        {
          path: 'src/helper.ts',
          previousPath: null,
          kind: 'modified',
          before: { hash: 'c'.repeat(64), bytes: 10, mode: 0o100644 },
          after: { hash: 'd'.repeat(64), bytes: 12, mode: 0o100644 },
          additions: 1,
          deletions: 0,
          hidden: false,
          reason: null,
        },
      ],
      totalChangedCount: 2,
      hasMoreChanged: false,
      loadingMoreChanged: false,
      loadMoreChangedError: undefined,
      completeness: 'complete',
      unavailableReason: undefined,
      changedLoading: false,
      changedError: undefined,
      noBaselineFallback: false,
      decisionsByFile: new Map(),
      reviewedFilePaths: new Set(),
      openPaths:
        openCount === 1
          ? [{ path: 'src/app.ts', pinned: false, transient: false }]
          : [
              { path: 'src/app.ts', pinned: false, transient: false },
              { path: 'src/helper.ts', pinned: false, transient: false },
            ],
      activePath: 'src/app.ts',
      activeLocation: undefined,
      canGoBack: true,
      canGoForward: false,
      refreshNonce: 1,
      rejecting: false,
      pendingOverlapReject: undefined,
      sendingFeedback: false,
      openWorkbench: noop,
      closeWorkbench: noop,
      setScope,
      openFile: noop,
      closeTab: noop,
      closeOtherTabs: noop,
      closeTabsToRight: noop,
      pinTab: noop,
      goBack: noop,
      goForward: noop,
      refresh: noop,
      loadMoreChanged: async () => undefined,
      setHunkDecision: async () => true,
      rejectChange: async () => true,
      confirmOverlapReject: async () => true,
      cancelOverlapReject: noop,
      sendReviewFeedback: async () => true,
    })

    try {
      const rendered = render(
        <LocaleProvider>
          <CodeReviewWorkbench
            workbench={makeMobileWorkbench(1)}
            sessionId="11111111-1111-4111-8111-111111111111"
            sessionTitle="Mobile Session"
            projectId="55555555-5555-4555-8555-555555555555"
            projectName="demo-app"
            draftComments={[]}
            nativeInputBlocked={false}
            recoveryBlocked={false}
            onCreateFileComment={async () => true}
            onRemoveCommentDraft={noop}
            onNotice={noop}
            onToast={noop}
          />
        </LocaleProvider>,
      )

      const header = document.querySelector<HTMLElement>(
        '[data-pact-code-review-workbench] > header',
      )
      expect(header?.querySelectorAll('[data-pact-cr-scope]').length).toBe(0)
      expect(document.querySelector('[data-pact-cr-explorer-badge]')?.textContent).toBe('2')
      expect(document.querySelector('[data-pact-cr-history-back]')).toBeNull()

      // Opening mobile Explorer drawer renders the unique scope switcher at top of drawer.
      fireEvent.click(document.querySelector<HTMLButtonElement>('[data-pact-cr-explorer-toggle]')!)
      await waitFor(() => {
        expect(document.querySelector('[data-pact-cr-explorer-drawer]')).not.toBeNull()
      })
      expect(document.querySelectorAll('[data-pact-cr-scope="session"]').length).toBe(1)
      expect(document.querySelectorAll('[data-pact-cr-scope="uncommitted"]').length).toBe(1)
      const uncommittedBtn = document.querySelector<HTMLButtonElement>(
        '[data-pact-cr-explorer-drawer] [data-pact-cr-scope="uncommitted"]',
      )
      expect(uncommittedBtn).not.toBeNull()
      fireEvent.click(uncommittedBtn!)
      expect(setScope).toHaveBeenCalledWith('uncommitted')

      // Opening a second tab restores the PreviewTabStrip on mobile.
      rendered.rerender(
        <LocaleProvider>
          <CodeReviewWorkbench
            workbench={makeMobileWorkbench(2)}
            sessionId="11111111-1111-4111-8111-111111111111"
            sessionTitle="Mobile Session"
            projectId="55555555-5555-4555-8555-555555555555"
            projectName="demo-app"
            draftComments={[]}
            nativeInputBlocked={false}
            recoveryBlocked={false}
            onCreateFileComment={async () => true}
            onRemoveCommentDraft={noop}
            onNotice={noop}
            onToast={noop}
          />
        </LocaleProvider>,
      )
      expect(document.querySelector('[data-pact-cr-history-back]')).not.toBeNull()
      rendered.unmount()

      // Intermediate narrow viewport [700px, 859px]: min-width: 700px matches, min-width: 860px does not.
      window.matchMedia = vi.fn<typeof window.matchMedia>((query: string) => ({
        matches: query.includes('700px'),
        media: query,
        onchange: null,
        addListener: vi.fn<() => void>(),
        removeListener: vi.fn<() => void>(),
        addEventListener: vi.fn<() => void>(),
        removeEventListener: vi.fn<() => void>(),
        dispatchEvent: vi.fn<() => boolean>(() => false),
      }))
      const tabletRendered = render(
        <LocaleProvider>
          <CodeReviewWorkbench
            workbench={makeMobileWorkbench(1)}
            sessionId="11111111-1111-4111-8111-111111111111"
            sessionTitle="Tablet Session"
            projectId="55555555-5555-4555-8555-555555555555"
            projectName="demo-app"
            draftComments={[]}
            nativeInputBlocked={false}
            recoveryBlocked={false}
            onCreateFileComment={async () => true}
            onRemoveCommentDraft={noop}
            onNotice={noop}
            onToast={noop}
          />
        </LocaleProvider>,
      )
      expect(
        document.querySelectorAll(
          '[data-pact-code-review-workbench] > header [data-pact-cr-scope="uncommitted"]',
        ).length,
      ).toBe(1)
      expect(document.querySelectorAll('[data-pact-cr-scope="uncommitted"]').length).toBe(1)
      expect(document.querySelector('[data-pact-cr-explorer-badge]')).toBeNull()
      tabletRendered.unmount()
    } finally {
      window.matchMedia = originalMatchMedia
    }
  })

  it('CodeReviewEditorOverlay: keeps gutter + aligned in compact inline diff and disables compact override in side-by-side split diff', async () => {
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb: FrameRequestCallback) => {
        cb(0)
        return 1
      })

    try {
      // (a) Inline diff under compactMobileLayout: left=0 overlay, 12px card padding, gutter + at editorLeft+4 (52px).
      const inlineView = renderOverlayScenario(false, 48, 64)
      await waitFor(() => {
        expect(inlineView.overlay?.style.left).toBe('0px')
      })
      expect(inlineView.hunkBar?.style.paddingLeft).toBe('12px')
      expect(inlineView.hunkBar?.style.paddingRight).toBe('12px')
      expect(inlineView.gutterBtn?.style.left).toBe('52px')
      inlineView.cleanup()

      // (b) Side-by-side split diff under compactMobileLayout: falls back to editorLeft (260px) and contentLeft (64px).
      const splitView = renderOverlayScenario(true, 260, 64)
      await waitFor(() => {
        expect(splitView.overlay?.style.left).toBe('260px')
      })
      expect(splitView.hunkBar?.style.paddingLeft).toBe('64px')
      expect(splitView.gutterBtn?.style.left).toBe('4px')
      splitView.cleanup()
    } finally {
      rafSpy.mockRestore()
    }
  })
})
