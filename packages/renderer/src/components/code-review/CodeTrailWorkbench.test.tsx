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
import * as monaco from 'monaco-editor/editor/editor.api.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { CodeTrail, CodeTrailThreadItem, DesktopBridge } from '@pact/contracts'

import type { ProjectFileTarget } from '../conversation/MessageMarkdown'

import { WorkspaceHostKeyProvider } from '../../app/remote-host-scope'
import {
  EMPTY_PREVIEW_CACHE,
  lookupPreviewCache,
  MAX_PREVIEW_CACHE_ENTRIES,
  prefetchProjectFileIfIdle,
  readProjectFileSerialized,
  upsertPreviewCache,
  useCodeReviewWorkbench,
  type CodeReviewWorkbenchState,
} from '../../app/useCodeReviewWorkbench'
import {
  resolveCodeTrailDisplayThreads,
  useCodeTrail,
  type CodeTrailDisplayThread,
  type CodeTrailState,
} from '../../app/useCodeTrail'
import { LocaleProvider } from '../../i18n/LocaleProvider'
import { commentSourceLabel } from '../conversation/conversation-view-helpers'
import { SentComments } from '../conversation/SentComments'
import {
  CodeReviewEditorOverlay,
  computeCodeTrailOpticalScrollTop,
  type CodeReviewOverlayEditorLike,
} from './CodeReviewEditorOverlay'
import {
  CodeReviewInlineCommentCard,
  CodeReviewInlineCommentComposer,
} from './CodeReviewInlineComments'
import {
  CodeReviewWorkbench,
  normalizeTrailProjectFilePath,
  type CodeReviewWorkbenchProps,
} from './CodeReviewWorkbench'
import {
  CodeTrailCalloutCard,
  CodeTrailFloatingReturnPill,
  CodeTrailMissingFileStage,
} from './CodeTrailOverlayCards'
import {
  useCodeReviewFileContent,
  useMonacoPlaceholderZones,
  type MonacoPlaceholderZonesEditorLike,
} from './project-code-review-addons'

function LocaleWrapper({ children }: { children: React.ReactNode }): React.JSX.Element {
  return <LocaleProvider>{children}</LocaleProvider>
}

function makeZoneEditorStub(emitTop?: number): MonacoPlaceholderZonesEditorLike {
  return {
    getLayoutInfo: () => ({ height: 800 }),
    onDidChangeModel: () => ({ dispose() {} }),
    onDidLayoutChange: () => ({ dispose() {} }),
    changeViewZones: (cb) => {
      cb({
        addZone: (z) => {
          if (emitTop !== undefined) {
            z.onDomNodeTop?.(emitTop)
            z.onComputedHeight?.(z.heightInPx)
          }
          return 'z-1'
        },
        removeZone: () => {},
      })
    },
  }
}

const TRAIL_A_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TRAIL_B_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const STEP_1_ID = '11111111-1111-4111-8111-111111111111'
const STEP_2_ID = '22222222-2222-4222-8222-222222222222'
const HASH_V1 = 'a'.repeat(64)
const HASH_V2 = 'b'.repeat(64)

function makeTrail(overrides?: Partial<CodeTrail>): CodeTrail {
  return {
    trailId: TRAIL_A_ID,
    segmentOrdinal: 0,
    title: 'Auth Refresh Walkthrough',
    mode: 'explore',
    scope: 'files',
    createdAt: '2026-12-26T12:00:00.000Z',
    steps: [
      {
        stepId: STEP_1_ID,
        title: 'Check expiry threshold',
        body: 'Return cached token before `expiresAt`.',
        filePath: 'src/auth.ts',
        viewMode: 'file',
        startLine: 1,
        endLine: 4,
        contentHash: HASH_V1,
      },
      {
        stepId: STEP_2_ID,
        title: 'Deduplicate refresh promise',
        body: 'Clear `inFlightRefresh` inside `.finally()`.',
        filePath: 'src/guard.ts',
        viewMode: 'file',
        startLine: 2,
        endLine: 6,
        contentHash: HASH_V2,
      },
    ],
    ...overrides,
  }
}

function makeThread(overrides?: Partial<CodeTrailThreadItem>): CodeTrailThreadItem {
  return {
    commentId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    stepId: STEP_1_ID,
    filePath: 'src/auth.ts',
    contentHash: HASH_V1,
    startLine: 1,
    endLine: 4,
    questionBody: 'What happens if the clock skews backwards?',
    sentWithMessageId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    assistantMessageId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    assistantReplyExcerpt: 'The `expiresAt` check simply triggers one refresh.',
    createdAt: '2026-12-26T12:05:00.000Z',
    ...overrides,
  }
}

function makeWorkbenchStub(
  overrides?: Partial<CodeReviewWorkbenchState>,
): CodeReviewWorkbenchState {
  return {
    open: true,
    scope: 'uncommitted',
    scopeKey: undefined,
    noBaselineFallback: false,
    changedFiles: [],
    changedLoading: false,
    changedError: undefined,
    totalChangedCount: 0,
    hasMoreChanged: false,
    loadingMoreChanged: false,
    loadMoreChangedError: undefined,
    loadMoreChanged: vi.fn<CodeReviewWorkbenchState['loadMoreChanged']>(async () => undefined),
    decisionsByFile: new Map(),
    reviewedFilePaths: new Set(),
    activePath: 'src/auth.ts',
    activeLocation: undefined,
    openPaths: [{ path: 'src/auth.ts', pinned: false }],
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
    ...overrides,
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

describe('useCodeTrail & Code Lens Trail UI (R08–R10)', () => {
  it('enforces single-active trail mutex, remembers step progress, and resets cleanly on exitTrail', async () => {
    const trailA = makeTrail()
    const trailB = makeTrail({
      trailId: TRAIL_B_ID,
      title: 'Second Trail',
      steps: [{ ...trailA.steps[0]!, stepId: '33333333-3333-4333-8333-333333333333' }],
    })
    const readCodeTrail = vi.fn<NonNullable<DesktopBridge['readCodeTrail']>>(async (input) => ({
      ok: true as const,
      value: {
        trail: input.trailId === TRAIL_B_ID ? trailB : trailA,
        threads: input.trailId === TRAIL_A_ID ? [makeThread()] : [],
        hasOlder: false,
      },
    }))
    vi.stubGlobal('pact', { readCodeTrail })

    const { result } = renderHook(
      () =>
        useCodeTrail({
          sessionId: 'session-1',
          enabled: true,
          onNotice: vi.fn<(message: string) => void>(),
        }),
      { wrapper: LocaleWrapper },
    )

    await act(async () => {
      await result.current.openTrail({ trailId: TRAIL_A_ID, stepId: STEP_2_ID })
    })
    expect(result.current.activeTrail?.trailId).toBe(TRAIL_A_ID)
    expect(result.current.activeStepIndex).toBe(1)
    expect(result.current.lastStepByTrailId.get(TRAIL_A_ID)).toBe(1)
    expect(result.current.threads).toHaveLength(1)

    // Opening Trail B immediately replaces Trail A (single-active mutex)
    await act(async () => {
      await result.current.openTrail({ trailId: TRAIL_B_ID })
    })
    expect(result.current.activeTrail?.trailId).toBe(TRAIL_B_ID)
    expect(result.current.activeStepIndex).toBe(0)
    expect(result.current.threads).toHaveLength(0)

    // Re-opening Trail A without explicit step resumes at remembered step index 1
    await act(async () => {
      await result.current.openTrail({ trailId: TRAIL_A_ID })
    })
    expect(result.current.activeTrail?.trailId).toBe(TRAIL_A_ID)
    expect(result.current.activeStepIndex).toBe(1)

    // Exiting trail clears active trail and threads cleanly (zero residue)
    act(() => {
      result.current.exitTrail()
    })
    expect(result.current.activeTrail).toBeUndefined()
    expect(result.current.activeStep).toBeUndefined()
    expect(result.current.threads).toHaveLength(0)

    // Astra Finding 11: RPC error always maps to localized Renderer message instead of raw English Utility message
    const onLocalizedNotice = vi.fn<(message: string) => void>()
    vi.stubGlobal('pact', {
      readCodeTrail: vi.fn<NonNullable<DesktopBridge['readCodeTrail']>>(async () => ({
        ok: false as const,
        error: { code: 'NOT_FOUND', message: 'Raw English utility error string' },
      })),
    })
    const { result: errResult } = renderHook(
      () =>
        useCodeTrail({
          sessionId: 'session-1',
          enabled: true,
          onNotice: onLocalizedNotice,
        }),
      { wrapper: LocaleWrapper },
    )
    await act(async () => {
      await errResult.current.openTrail({ trailId: TRAIL_A_ID })
    })
    expect(errResult.current.error).not.toBe('Raw English utility error string')
    expect(onLocalizedNotice).toHaveBeenCalledWith(errResult.current.error)
  })

  it('skips Git diff RPCs cleanly on non-Git directory projects while fetching authoritative SQLite unqueuedDraftCounts', async () => {
    const readSessionDiff = vi.fn<NonNullable<DesktopBridge['readSessionDiff']>>()
    const readWorkingTreeDiff = vi.fn<NonNullable<DesktopBridge['readWorkingTreeDiff']>>()
    const listCodeReviewDecisions = vi.fn<NonNullable<DesktopBridge['listCodeReviewDecisions']>>(
      async () => ({
        ok: true as const,
        value: {
          sessionId: 'session-dir',
          scopeKey: 'uncommitted:unborn',
          decisions: [],
          unqueuedDraftCounts: { total: 80, file: 60, chat: 20 },
        },
      }),
    )
    vi.stubGlobal('pact', { readSessionDiff, readWorkingTreeDiff, listCodeReviewDecisions })

    const { result } = renderHook(
      () =>
        useCodeReviewWorkbench({
          sessionId: 'session-dir',
          projectId: 'project-dir',
          projectKind: 'directory',
          enabled: true,
          draftComments: [],
          commentsRevision: 3,
          onNotice: vi.fn<(message: string) => void>(),
          onToast: vi.fn<(message: string) => void>(),
        }),
      { wrapper: LocaleWrapper },
    )

    act(() => {
      result.current.openWorkbench()
    })
    await waitFor(() => expect(result.current.unqueuedDraftCounts?.total).toBe(80))
    expect(result.current.changedLoading).toBe(false)
    expect(result.current.changedError).toBeUndefined()
    expect(result.current.changedFiles).toHaveLength(0)
    expect(readSessionDiff).not.toHaveBeenCalled()
    expect(readWorkingTreeDiff).not.toHaveBeenCalled()
    expect(listCodeReviewDecisions).toHaveBeenCalledWith({
      sessionId: 'session-dir',
      scopeKey: 'uncommitted:unborn',
    })
  })

  it('R09/R10: renders stale badge, default-collapsed historical Q&A with Locate in chat, and 3-element return pill', () => {
    const trail = makeTrail()
    const thread = makeThread()
    const onLocateInChat = vi.fn<(messageId: string) => void>()
    const onAskHere = vi.fn<() => void>()
    const onNextStep = vi.fn<() => void>()
    const onExitTrail = vi.fn<() => void>()

    const { container } = render(
      <LocaleWrapper>
        <CodeTrailCalloutCard
          trail={trail}
          step={trail.steps[0]!}
          stepIndex={0}
          isStale
          stepThreads={[thread]}
          hasOlderThreads={false}
          onSelectStep={vi.fn<(idx: number) => void>()}
          onPrevStep={vi.fn<() => void>()}
          onNextStep={onNextStep}
          onExitTrail={onExitTrail}
          onAskHere={onAskHere}
          onLocateInChat={onLocateInChat}
        />
        <CodeTrailFloatingReturnPill
          stepIndex={0}
          totalSteps={2}
          stepTitle={trail.steps[0]!.title}
          onReturnToStep={vi.fn<() => void>()}
          onNextStep={onNextStep}
          onExitTrail={onExitTrail}
        />
      </LocaleWrapper>,
    )

    // Stale pill appears when file hash diverged
    expect(container.querySelector('[data-pact-code-trail-stale-badge]')).not.toBeNull()

    // Historical Q&A starts collapsed (zero clutter), expands on click, and locates message in chat
    expect(container.querySelector('[data-pact-code-trail-qa-body]')).toBeNull()
    fireEvent.click(container.querySelector('[data-pact-code-trail-qa-toggle]')!)
    expect(container.querySelector('[data-pact-code-trail-qa-body]')).not.toBeNull()
    expect(screen.getByText(thread.questionBody)).toBeDefined()
    fireEvent.click(
      container.querySelector(`[data-pact-code-trail-locate-chat="${thread.sentWithMessageId}"]`)!,
    )
    expect(onLocateInChat).toHaveBeenCalledWith(thread.assistantMessageId)

    // Ask and Next actions trigger callbacks
    fireEvent.click(container.querySelector('[data-pact-code-trail-ask]')!)
    expect(onAskHere).toHaveBeenCalledTimes(1)
    fireEvent.click(container.querySelector('[data-pact-code-trail-next]')!)
    expect(onNextStep).toHaveBeenCalledTimes(1)

    // Floating return pill renders exact 3 interactive buttons
    const pill = container.querySelector('[data-pact-code-trail-return-pill]')
    expect(pill?.querySelectorAll('button')).toHaveLength(3)
  })

  it('R08/R09/R10: hides Diff chrome in explore mode, supports [/] shortcuts outside inputs, and leaves zero trail residue on exit', async () => {
    const trail = makeTrail()
    const prevStep = vi.fn<CodeTrailState['prevStep']>()
    const nextStep = vi.fn<CodeTrailState['nextStep']>()
    const exitTrail = vi.fn<CodeTrailState['exitTrail']>()
    const openFile = vi.fn<CodeReviewWorkbenchState['openFile']>()
    const onCreateFileComment = vi.fn<CodeReviewWorkbenchProps['onCreateFileComment']>(
      async () => true,
    )
    const onRemoveCommentDraft = vi.fn<CodeReviewWorkbenchProps['onRemoveCommentDraft']>(
      async () => true,
    )
    const onNotice = vi.fn<(message: string) => void>()
    const onToast = vi.fn<(message: string) => void>()

    vi.stubGlobal('pact', {
      readProjectFile: vi.fn<DesktopBridge['readProjectFile']>(async () => ({
        ok: true as const,
        value: {
          sessionId: 'session-1',
          relativePath: 'src/auth.ts',
          absolutePath: '/repo/src/auth.ts',
          content: 'export function auth() {\n  return true\n}\n',
          contentHash: HASH_V1,
          lineCount: 3,
          updatedAt: '2026-12-26T12:00:00.000Z',
        },
      })),
      listProjectDirectory: vi.fn<NonNullable<DesktopBridge['listProjectDirectory']>>(async () => ({
        ok: true as const,
        value: {
          sessionId: 'session-1',
          scopeRootLabel: 'repo',
          relativePath: '',
          entries: [
            {
              name: 'auth.ts',
              relativePath: 'src/auth.ts',
              kind: 'file' as const,
              ignored: false,
            },
          ],
          nextCursor: null,
          truncated: false,
        },
      })),
    })

    const activeTrailState: CodeTrailState = {
      activeTrail: trail,
      activeRunId: 'run-1',
      activeStepIndex: 0,
      activeStep: trail.steps[0],
      threads: [makeThread()],
      hasOlderThreads: false,
      loading: false,
      error: undefined,
      lastStepByTrailId: new Map([[TRAIL_A_ID, 0]]),
      openTrail: vi.fn<CodeTrailState['openTrail']>(async () => trail),
      selectStep: vi.fn<CodeTrailState['selectStep']>(),
      prevStep,
      nextStep,
      exitTrail,
      refreshThreads: vi.fn<CodeTrailState['refreshThreads']>(async () => undefined),
    }

    const workbench = makeWorkbenchStub({ openFile, activePath: 'src/other.ts' })
    const { container, rerender } = render(
      <WorkspaceHostKeyProvider hostKey="local">
        <LocaleWrapper>
          <CodeReviewWorkbench
            sessionId="session-1"
            projectId="project-1"
            projectKind="directory"
            projectName="sync-core"
            sessionTitle="Explore Session"
            platform="darwin"
            workbench={workbench}
            codeTrail={activeTrailState}
            draftComments={[]}
            recoveryBlocked={false}
            nativeInputBlocked={false}
            onCreateFileComment={onCreateFileComment}
            onRemoveCommentDraft={onRemoveCommentDraft}
            onNotice={onNotice}
            onToast={onToast}
          />
        </LocaleWrapper>
      </WorkspaceHostKeyProvider>,
    )

    // R08: Explore chrome hides center scope switcher and reviewed progress counter
    expect(container.querySelector('[data-pact-cr-scope="session"]')).toBeNull()
    expect(container.querySelector('[data-pact-cr-files-progress]')).toBeNull()
    // Off-step activePath ('src/other.ts' !== 'src/auth.ts') renders floating return pill
    expect(container.querySelector('[data-pact-code-trail-return-pill]')).not.toBeNull()

    // R09: `[` and `]` shortcuts navigate trail steps, but NOT when focus is inside an input/textarea
    fireEvent.keyDown(window, { key: ']' })
    expect(nextStep).toHaveBeenCalledTimes(1)
    const textarea = document.createElement('textarea')
    container.appendChild(textarea)
    textarea.focus()
    fireEvent.keyDown(textarea, { key: ']' })
    expect(nextStep).toHaveBeenCalledTimes(1)
    textarea.remove()

    // R10: Exiting trail (activeTrail = undefined) removes return pill and trail UI completely
    const exitedTrailState: CodeTrailState = {
      ...activeTrailState,
      activeTrail: undefined,
      activeStep: undefined,
      threads: [],
    }
    rerender(
      <WorkspaceHostKeyProvider hostKey="local">
        <LocaleWrapper>
          <CodeReviewWorkbench
            sessionId="session-1"
            projectId="project-1"
            projectKind="directory"
            projectName="sync-core"
            sessionTitle="Explore Session"
            platform="darwin"
            workbench={workbench}
            codeTrail={exitedTrailState}
            draftComments={[]}
            recoveryBlocked={false}
            nativeInputBlocked={false}
            onCreateFileComment={onCreateFileComment}
            onRemoveCommentDraft={onRemoveCommentDraft}
            onNotice={onNotice}
            onToast={onToast}
          />
        </LocaleWrapper>
      </WorkspaceHostKeyProvider>,
    )
    expect(container.querySelector('[data-pact-code-trail-return-pill]')).toBeNull()
    expect(container.querySelector('[data-pact-code-trail-callout]')).toBeNull()
    expect(container.querySelector('[data-pact-code-trail-qa-block]')).toBeNull()
  })

  it('R01/R04: bounded LRU preview cache serves cross-mode diff->file hits, evicts past cap, invalidates on scopeKey, and idle prefetch never cancels foreground reads', async () => {
    let cache = EMPTY_PREVIEW_CACHE
    const scopeA = ['local', 'session-1', 'uncommitted', '1', '0'].join('\0')
    for (let i = 0; i < MAX_PREVIEW_CACHE_ENTRIES + 2; i += 1) {
      const path = `src/file-${i}.ts`
      cache = upsertPreviewCache(cache, scopeA, {
        mode: 'file',
        path,
        changeKind: '',
        fullFile: {
          sessionId: 'session-1',
          relativePath: path,
          absolutePath: `/repo/${path}`,
          content: `export const n = ${i}\n`,
          contentHash: `${i}`.padStart(64, 'a'),
          lineCount: 1,
          updatedAt: '2026-12-28T00:00:00.000Z',
        },
        byteLength: 40,
      })
    }
    expect(cache.entries.size).toBe(MAX_PREVIEW_CACHE_ENTRIES)
    expect(lookupPreviewCache(cache, scopeA, 'file', 'src/file-0.ts', '')).toBeUndefined()
    expect(lookupPreviewCache(cache, scopeA, 'file', 'src/file-17.ts', '')).toBeDefined()

    // Cross-mode diff -> file zero-RPC reuse (excludes deleted files)
    cache = upsertPreviewCache(cache, scopeA, {
      mode: 'diff',
      path: 'src/modified.ts',
      changeKind: 'modified',
      beforePreview: {
        status: 'available',
        changeSetId: 'session-1',
        side: 'before',
        file: {
          sessionId: 'session-1',
          relativePath: 'src/modified.ts',
          anchorPath: 'src/modified.ts',
          content: 'before\n',
          contentHash: HASH_V1,
          lineCount: 1,
          updatedAt: '2026-12-28T00:00:00.000Z',
        },
        patchCount: 1,
      },
      afterPreview: {
        status: 'available',
        changeSetId: 'session-1',
        side: 'after',
        file: {
          sessionId: 'session-1',
          relativePath: 'src/modified.ts',
          anchorPath: 'src/modified.ts',
          content: 'after\n',
          contentHash: HASH_V2,
          lineCount: 1,
          updatedAt: '2026-12-28T00:00:00.000Z',
        },
        patchCount: 1,
      },
      byteLength: 26,
    })
    const crossModeHit = lookupPreviewCache(cache, scopeA, 'file', 'src/modified.ts', '')
    expect(crossModeHit?.fullFile?.content).toBe('after\n')

    // Scope/refresh invalidation drops stale scope immediately
    const scopeB = ['local', 'session-1', 'uncommitted', '2', '0'].join('\0')
    expect(lookupPreviewCache(cache, scopeB, 'file', 'src/modified.ts', '')).toBeUndefined()

    // Idle prefetcher must wait for foreground read without cancelling it
    let resolveForeground:
      | ((value: Awaited<ReturnType<DesktopBridge['readProjectFile']>>) => void)
      | undefined
    const requestedPaths: string[] = []
    const cancelProjectPreviewRead = vi.fn<NonNullable<DesktopBridge['cancelProjectPreviewRead']>>(
      async () => ({ ok: true as const, value: { ready: true as const } }),
    )
    const readProjectFile = vi.fn<DesktopBridge['readProjectFile']>((input) => {
      requestedPaths.push(input.path)
      if (input.path === 'src/foreground.ts') {
        return new Promise((resolve) => {
          resolveForeground = resolve
        })
      }
      return Promise.resolve({
        ok: true as const,
        value: {
          sessionId: input.sessionId,
          relativePath: input.path,
          absolutePath: `/repo/${input.path}`,
          content: 'prefetched\n',
          contentHash: HASH_V2,
          lineCount: 1,
          updatedAt: '2026-12-28T00:00:00.000Z',
        },
      })
    })
    vi.stubGlobal('pact', { readProjectFile, cancelProjectPreviewRead })

    const fgPromise = readProjectFileSerialized(
      'local',
      'session-1',
      'src/foreground.ts',
      () => false,
      () => {},
    )
    const prefetchPromise = prefetchProjectFileIfIdle(
      'local',
      'session-1',
      'src/next-step.ts',
      () => false,
      () => {},
    )
    await Promise.resolve()
    // Foreground read is still active: prefetch must NOT have cancelled it or dispatched early.
    expect(cancelProjectPreviewRead).not.toHaveBeenCalled()
    expect(requestedPaths).toEqual(['src/foreground.ts'])

    resolveForeground?.({
      ok: true as const,
      value: {
        sessionId: 'session-1',
        relativePath: 'src/foreground.ts',
        absolutePath: '/repo/src/foreground.ts',
        content: 'foreground\n',
        contentHash: HASH_V1,
        lineCount: 1,
        updatedAt: '2026-12-28T00:00:00.000Z',
      },
    })
    const [fgRes, preRes] = await Promise.all([fgPromise, prefetchPromise])
    expect(fgRes?.ok).toBe(true)
    expect(preRes?.ok).toBe(true)
    expect(cancelProjectPreviewRead).not.toHaveBeenCalled()
    expect(requestedPaths).toEqual(['src/foreground.ts', 'src/next-step.ts'])
  })

  it('R02: computeCodeTrailOpticalScrollTop centers short and tall ranges without clipping the callout card', () => {
    const viewportHeight = 800
    // Short 5-line mid-file block (lines 40-45 -> anchorTop=760, lineBottom=900, zoneHeight=160)
    const midScroll = computeCodeTrailOpticalScrollTop({
      viewportHeight,
      anchorTop: 760,
      lineBottom: 900,
      zoneHeight: 160,
    })
    const midCardTop = 900 - midScroll
    const midCardBottom = midCardTop + 160
    expect(midCardTop).toBeGreaterThanOrEqual(viewportHeight * 0.35)
    expect(midCardBottom).toBeLessThanOrEqual(viewportHeight * 0.78)

    // Top-of-file clamps cleanly to 0
    expect(
      computeCodeTrailOpticalScrollTop({
        viewportHeight,
        anchorTop: 12,
        lineBottom: 112,
        zoneHeight: 160,
      }),
    ).toBe(0)

    // Tall 45-line span (900px of code + 160px card) keeps trailing anchor lines + full card centered
    const tallScroll = computeCodeTrailOpticalScrollTop({
      viewportHeight,
      anchorTop: 600,
      lineBottom: 1500,
      zoneHeight: 160,
    })
    const tallCardTop = 1500 - tallScroll
    const tallCardBottom = tallCardTop + 160
    expect(tallCardTop).toBeGreaterThanOrEqual(viewportHeight * 0.38)
    expect(tallCardBottom).toBeLessThanOrEqual(viewportHeight * 0.78)
  })

  it('R03/R06: CodeReviewEditorOverlay uses smooth scroll on same-file step advance, honors reduced-motion, restores bottom padding on exit, and stops calibrating after user wheel', () => {
    const editorDom = document.createElement('div')
    document.body.appendChild(editorDom)
    const setScrollTop = vi.fn<(top: number, scrollType?: monaco.editor.ScrollType) => void>()
    const updateOptions = vi.fn<(options: monaco.editor.IEditorOptions) => void>()
    const deltaDecorations = vi.fn<
      (oldDecorations: string[], newDecorations: monaco.editor.IModelDeltaDecoration[]) => string[]
    >((_, next) => (next.length > 0 ? ['spotlight-1'] : []))
    const mockModel = {
      uri: { path: '/src/auth.ts' },
      getLineContent: () => '',
      getLineCount: () => 120,
      getValue: () => '',
      getWordAtPosition: () => null,
      deltaDecorations,
    }
    const editorStub: CodeReviewOverlayEditorLike = {
      getDomNode: () => editorDom,
      getModel: () => mockModel,
      getLayoutInfo: () => ({
        height: 800,
        contentLeft: 64,
        verticalScrollbarWidth: 12,
        minimap: { minimapWidth: 0 },
      }),
      getTopForLineNumber: (line) => (line - 1) * 20,
      getBottomForLineNumber: (line) => line * 20,
      getScrollTop: () => 0,
      setScrollTop,
      updateOptions,
      getTargetAtClientPoint: () => null,
      onMouseMove: () => ({ dispose() {} }),
      onMouseLeave: () => ({ dispose() {} }),
      onMouseDown: () => ({ dispose() {} }),
      onDidScrollChange: () => ({ dispose() {} }),
      onDidChangeModel: () => ({ dispose() {} }),
      onDidLayoutChange: () => ({ dispose() {} }),
      changeViewZones: (cb) => {
        cb({
          addZone: () => 'z1',
          removeZone: () => {},
        })
      },
    }

    const sameFileTrail = makeTrail({
      steps: [
        {
          stepId: STEP_1_ID,
          title: 'Step 1',
          body: 'First explanation.',
          filePath: 'src/auth.ts',
          viewMode: 'file',
          startLine: 20,
          endLine: 24,
          contentHash: HASH_V1,
        },
        {
          stepId: STEP_2_ID,
          title: 'Step 2',
          body: 'Second explanation lower down.',
          filePath: 'src/auth.ts',
          viewMode: 'file',
          startLine: 90,
          endLine: 95,
          contentHash: HASH_V1,
        },
      ],
    })

    const baseProps = {
      editor: editorStub,
      activePath: 'src/auth.ts',
      effectiveMode: 'file' as const,
      changeKind: undefined,
      isChangedFile: false,
      isRetainedLoading: false,
      canComment: true,
      rejecting: false,
      rejectDisabledForFile: false,
      hunks: [],
      activeFileDecisions: undefined,
      isWholeFileAccepted: false,
      activeFileDraftComments: [],
      inlineComposer: undefined,
      onOpenLineComposer: vi.fn<(line: number, endLine?: number) => void>(),
      onComposerDraftChange: vi.fn<(v: string) => void>(),
      onSaveInlineComment: vi.fn<(body: string) => Promise<void>>(async () => undefined),
      onCancelInlineComposer: vi.fn<() => void>(),
      onRemoveCommentDraft: vi.fn<(id: string) => void>(),
      onAcceptHunk: vi.fn<() => void>(),
      onRejectHunk: vi.fn<() => void>(),
      onSymbolJump: vi.fn<() => void>(),
    }

    const makeOverlayData = (stepIdx: number) => ({
      trail: sameFileTrail,
      step: sameFileTrail.steps[stepIdx]!,
      stepIndex: stepIdx,
      returnToStepNonce: 0,
      isStepStale: false,
      stepThreads: [],
      standaloneThreadsByLine: new Map(),
      hasOlderThreads: false,
      onSelectStep: vi.fn<(idx: number) => void>(),
      onPrevStep: vi.fn<() => void>(),
      onNextStep: vi.fn<() => void>(),
      onExitTrail: vi.fn<() => void>(),
      onAskStep: vi.fn<() => void>(),
    })

    // Initial mount uses ScrollType.Immediate and expands temporary bottom padding
    const { rerender } = render(
      <LocaleWrapper>
        <CodeReviewEditorOverlay {...baseProps} codeTrailOverlay={makeOverlayData(0)} />
      </LocaleWrapper>,
    )
    expect(setScrollTop).toHaveBeenCalledTimes(1)
    expect(setScrollTop.mock.calls[0]?.[1]).toBe(monaco.editor.ScrollType.Immediate)
    expect(updateOptions).toHaveBeenCalledWith({ padding: { top: 12, bottom: 416 } })
    const initialSpotlightOptions = deltaDecorations.mock.calls.at(-1)?.[1]?.[0]?.options
    expect(initialSpotlightOptions).toMatchObject({
      isWholeLine: true,
      className: 'pact-code-trail-spotlight-line',
      marginClassName: 'pact-code-trail-spotlight-gutter',
      lineNumberClassName: 'pact-code-trail-spotlight-linenum',
    })
    expect(initialSpotlightOptions?.linesDecorationsClassName).toBeUndefined()

    // Re-rendering with a fresh codeTrailOverlay object identity on the same step must not re-apply/flash spotlight
    const spotlightCallsBeforeRerender = deltaDecorations.mock.calls.length
    rerender(
      <LocaleWrapper>
        <CodeReviewEditorOverlay {...baseProps} codeTrailOverlay={makeOverlayData(0)} />
      </LocaleWrapper>,
    )
    expect(deltaDecorations.mock.calls.length).toBe(spotlightCallsBeforeRerender)

    // Marking the step stale clears spotlight decorations cleanly
    rerender(
      <LocaleWrapper>
        <CodeReviewEditorOverlay
          {...baseProps}
          codeTrailOverlay={{ ...makeOverlayData(0), isStepStale: true }}
        />
      </LocaleWrapper>,
    )
    expect(deltaDecorations).toHaveBeenLastCalledWith(['spotlight-1'], [])

    // Same-file step advance uses ScrollType.Smooth
    rerender(
      <LocaleWrapper>
        <CodeReviewEditorOverlay {...baseProps} codeTrailOverlay={makeOverlayData(1)} />
      </LocaleWrapper>,
    )
    expect(setScrollTop).toHaveBeenCalledTimes(2)
    expect(setScrollTop.mock.calls[1]?.[1]).toBe(monaco.editor.ScrollType.Smooth)

    // User wheel scroll disarms further post-measure calibrations
    fireEvent.wheel(editorDom)
    const callsAfterWheel = setScrollTop.mock.calls.length
    rerender(
      <LocaleWrapper>
        <CodeReviewEditorOverlay
          {...baseProps}
          hunks={[
            {
              index: 0,
              hunkKey: 'h1',
              occurrenceOrdinal: 0,
              origStartLine: 1,
              origLineCount: 1,
              modStartLine: 1,
              modLineCount: 1,
              anchorLine: 1,
              hunkBeforeSha256: HASH_V1,
              hunkAfterSha256: HASH_V2,
            },
          ]}
          codeTrailOverlay={makeOverlayData(1)}
        />
      </LocaleWrapper>,
    )
    expect(setScrollTop.mock.calls.length).toBe(callsAfterWheel)

    // Reduced-motion forces ScrollType.Immediate even for same-file step jumps
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      addEventListener: vi.fn<() => void>(),
      removeEventListener: vi.fn<() => void>(),
    }))
    rerender(
      <LocaleWrapper>
        <CodeReviewEditorOverlay {...baseProps} codeTrailOverlay={makeOverlayData(0)} />
      </LocaleWrapper>,
    )
    expect(setScrollTop.mock.calls.at(-1)?.[1]).toBe(monaco.editor.ScrollType.Immediate)

    // Exiting Code Trail restores default 12px bottom padding and clears spotlight decorations (zero residue)
    rerender(
      <LocaleWrapper>
        <CodeReviewEditorOverlay {...baseProps} codeTrailOverlay={undefined} />
      </LocaleWrapper>,
    )
    expect(updateOptions).toHaveBeenLastCalledWith({ padding: { top: 12, bottom: 12 } })
    expect(deltaDecorations).toHaveBeenLastCalledWith(['spotlight-1'], [])
    editorDom.remove()
  })

  it('Review R1 guards: retains active file across A->B(cache)->A->refresh, isolates rejected +1 prefetch so -1 continues, and resets placeholder layouts across editor swaps', async () => {
    // 1. Finding 3 + Finding 4: A (fetched) -> B (prefetched cache hit) -> A (return) -> refreshNonce++ retains A;
    //    and a rejecting +1 prefetch does not cause an unhandled rejection or abort -1 prefetch.
    const requested: string[] = []
    let failStepC = true
    const readProjectFile = vi.fn<DesktopBridge['readProjectFile']>(async (input) => {
      requested.push(input.path)
      if (input.path === 'src/c.ts' && failStepC) {
        throw new Error('transient prefetch transport error')
      }
      return {
        ok: true as const,
        value: {
          sessionId: input.sessionId,
          relativePath: input.path,
          absolutePath: `/repo/${input.path}`,
          content: `// ${input.path}\n`,
          contentHash: input.path.includes('b.ts') ? HASH_V2 : HASH_V1,
          lineCount: 1,
          updatedAt: '2026-12-28T00:00:00.000Z',
        },
      }
    })
    vi.stubGlobal('pact', { readProjectFile })

    const threeStepTrail = makeTrail({
      steps: [
        {
          stepId: STEP_1_ID,
          title: 'Step A',
          body: 'A',
          filePath: 'src/a.ts',
          viewMode: 'file',
          startLine: 1,
          endLine: 1,
          contentHash: HASH_V1,
        },
        {
          stepId: STEP_2_ID,
          title: 'Step B',
          body: 'B',
          filePath: 'src/b.ts',
          viewMode: 'file',
          startLine: 1,
          endLine: 1,
          contentHash: HASH_V2,
        },
        {
          stepId: '33333333-3333-4333-8333-333333333333',
          title: 'Step C',
          body: 'C',
          filePath: 'src/c.ts',
          viewMode: 'file',
          startLine: 1,
          endLine: 1,
          contentHash: HASH_V1,
        },
      ],
    })

    const { result, rerender } = renderHook(
      (props: { activePath: string; stepIndex: number; refreshNonce: number }) =>
        useCodeReviewFileContent({
          hostKey: 'local',
          sessionId: 'session-1',
          scope: 'uncommitted',
          refreshNonce: props.refreshNonce,
          fileRetryNonce: 0,
          offlineBlocked: false,
          activePath: props.activePath,
          effectiveMode: 'file',
          contentKey: `local:session-1:uncommitted:file:${props.activePath}::${props.refreshNonce}:0`,
          activeChangedFile: undefined,
          changedFiles: [],
          lookedUpFilesByPath: undefined,
          activeTrail: threeStepTrail,
          activeTrailStep: threeStepTrail.steps[props.stepIndex],
          activeTrailStepIndex: props.stepIndex,
          unavailableMessage: 'unavailable',
        }),
      { initialProps: { activePath: 'src/a.ts', stepIndex: 0, refreshNonce: 1 } },
    )

    // Step A loads and prefetches Step B (+1)
    await waitFor(() => {
      expect(result.current.fileLoading).toBe(false)
      expect(requested).toContain('src/b.ts')
    })

    // Advance to Step B (cache hit, zero new IPC for b.ts) -> Step C (+1) rejects without aborting Step A (-1) check
    const countBeforeB = requested.filter((p) => p === 'src/b.ts').length
    rerender({ activePath: 'src/b.ts', stepIndex: 1, refreshNonce: 1 })
    expect(result.current.fileLoading).toBe(false)
    expect(result.current.displayedPath).toBe('src/b.ts')
    expect(requested.filter((p) => p === 'src/b.ts').length).toBe(countBeforeB)
    await waitFor(() => expect(requested).toContain('src/c.ts'))
    failStepC = false

    // Return to Step A, then trigger focus refresh (refreshNonce: 2): retained view must stay on A, NOT stale B!
    rerender({ activePath: 'src/a.ts', stepIndex: 0, refreshNonce: 1 })
    expect(result.current.displayedPath).toBe('src/a.ts')
    rerender({ activePath: 'src/a.ts', stepIndex: 0, refreshNonce: 2 })
    expect(result.current.displayedPath).toBe('src/a.ts')
    await waitFor(() => expect(result.current.fileLoading).toBe(false))

    // 2. Finding 5: Swapping editorA -> editorB with identical spec.id must NOT inherit editorA's top/visible
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb: FrameRequestCallback) => {
        cb(0)
        return 1
      })
    try {
      const editorA = makeZoneEditorStub(320)
      const editorB = makeZoneEditorStub(undefined)
      const specs = [{ id: 'trail:step:shared', afterLineNumber: 10, heightInPx: 160 }]
      const initialProps: { editor: MonacoPlaceholderZonesEditorLike | undefined } = {
        editor: editorA,
      }
      const zoneHook = renderHook(
        (props: { editor: MonacoPlaceholderZonesEditorLike | undefined }) =>
          useMonacoPlaceholderZones(props.editor, specs),
        { initialProps },
      )
      expect(zoneHook.result.current['trail:step:shared']?.top).toBe(320)
      expect(zoneHook.result.current['trail:step:shared']?.visible).toBe(true)

      zoneHook.rerender({ editor: undefined })
      expect(zoneHook.result.current['trail:step:shared']).toBeUndefined()

      zoneHook.rerender({ editor: editorB })
      expect(zoneHook.result.current['trail:step:shared']).toBeUndefined()

      const editorC = makeZoneEditorStub(undefined)
      zoneHook.rerender({ editor: editorA })
      expect(zoneHook.result.current['trail:step:shared']?.top).toBe(320)
      zoneHook.rerender({ editor: editorC })
      expect(zoneHook.result.current['trail:step:shared']).toBeUndefined()
    } finally {
      rafSpy.mockRestore()
    }
  })

  it('R05/R06/R07/R08: renders trail step badges on composer/draft/sent comments, clamps shortened-file + Ask, and renders CodeTrailMissingFileStage on deleted files', async () => {
    const trail = makeTrail()
    const step1 = trail.steps[0]!
    const step2 = trail.steps[1]!
    const stampedTrail = {
      trailId: trail.trailId,
      trailTitle: trail.title,
      totalSteps: 2,
      stepId: step2.stepId,
      stepNumber: 2,
      stepTitle: step2.title,
      stepBody: step2.body,
    }
    const baseAnchor = {
      type: 'file' as const,
      path: step2.filePath,
      contentHash: 'c'.repeat(64),
      startLine: 10,
      startColumn: 1,
      endLine: 12,
      endColumn: 5,
      quote: 'const x = 1',
    }

    // 1. Composer shows trail step badge + step placeholder (zero prefill) when trailStepMeta is passed, and hides it for plain line comments.
    const { container: composerContainer, rerender: rerenderComposer } = render(
      <LocaleWrapper>
        <CodeReviewInlineCommentComposer
          startLine={10}
          endLine={12}
          trailStepMeta={{ stepNumber: 2, totalSteps: 2, stepTitle: step2.title }}
          value=""
          openNonce={1}
          submitting={false}
          onChange={vi.fn<(value: string) => void>()}
          onSave={vi.fn<(body: string) => Promise<void>>(async () => undefined)}
          onCancel={vi.fn<() => void>()}
        />
      </LocaleWrapper>,
    )
    expect(
      composerContainer.querySelector('[data-pact-inline-composer-trail-badge]')?.textContent,
    ).toContain('2/2')
    const composerTextarea = composerContainer.querySelector<HTMLTextAreaElement>(
      '[data-pact-inline-comment-textarea]',
    )
    expect(composerTextarea?.value).toBe('')
    expect(composerTextarea?.placeholder).toMatch(/trail step/iu)

    rerenderComposer(
      <LocaleWrapper>
        <CodeReviewInlineCommentComposer
          startLine={10}
          endLine={10}
          value=""
          openNonce={2}
          submitting={false}
          onChange={vi.fn<(value: string) => void>()}
          onSave={vi.fn<(body: string) => Promise<void>>(async () => undefined)}
          onCancel={vi.fn<() => void>()}
        />
      </LocaleWrapper>,
    )
    expect(composerContainer.querySelector('[data-pact-inline-composer-trail-badge]')).toBeNull()

    // 2. Inline draft card, commentSourceLabel, and SentComments render Trail Step badge and fall back cleanly for legacy anchors.
    const stampedComment = {
      id: 'comment-1',
      sessionId: 'session-1',
      status: 'draft' as const,
      draftRevision: 1,
      position: 1,
      body: 'Does this cover timeout?',
      createdAt: '2026-12-28T00:00:00.000Z',
      updatedAt: '2026-12-28T00:00:00.000Z',
      anchor: { ...baseAnchor, trail: stampedTrail },
    }
    const { container: cardContainer } = render(
      <LocaleWrapper>
        <CodeReviewInlineCommentCard comment={stampedComment} />
        <SentComments
          comments={[{ ...stampedComment, status: 'sent', sentWithMessageId: 'msg-1' }]}
          loading={false}
          commentOnly={false}
          onRetry={vi.fn<() => void>()}
          onOpenComment={vi.fn<() => void>()}
        />
      </LocaleWrapper>,
    )
    expect(
      cardContainer.querySelector('[data-pact-inline-comment-trail-badge]')?.textContent,
    ).toContain('2/2')
    expect(
      cardContainer.querySelector('[data-pact-sent-comment-trail-badge]')?.textContent,
    ).toContain(step2.title)
    expect(commentSourceLabel({ ...baseAnchor, trail: stampedTrail })).toBe(
      `Trail 2/2 · ${step2.title}`,
    )
    expect(
      commentSourceLabel({
        ...baseAnchor,
        trail: { trailId: trail.trailId, trailTitle: trail.title, totalSteps: 2 },
      }),
    ).toBe(`Trail · ${trail.title}`)
    expect(
      commentSourceLabel({
        ...baseAnchor,
        trail: { trailId: trail.trailId, stepId: step2.stepId },
      }),
    ).toBe(step2.filePath)

    // 3. CodeTrailMissingFileStage renders unavailable badge, disables + Ask, preserves historical Q&A, and wires Next/Prev/Retry.
    const onNext = vi.fn<() => void>()
    const onRetry = vi.fn<() => void>()
    const { container: missingContainer } = render(
      <LocaleWrapper>
        <CodeTrailMissingFileStage
          trail={trail}
          step={step1}
          stepIndex={0}
          stepThreads={[makeThread()]}
          hasOlderThreads={false}
          message="Pact could not read this local file."
          isError
          onRetry={onRetry}
          onSelectStep={vi.fn<(index: number) => void>()}
          onPrevStep={vi.fn<() => void>()}
          onNextStep={onNext}
          onExitTrail={vi.fn<() => void>()}
          onAskHere={vi.fn<() => void>()}
        />
      </LocaleWrapper>,
    )
    expect(
      missingContainer.querySelector(`[data-pact-code-trail-missing-file-stage="${step1.stepId}"]`),
    ).not.toBeNull()
    expect(
      missingContainer.querySelector('[data-pact-code-trail-unavailable-badge]'),
    ).not.toBeNull()
    expect(
      missingContainer.querySelector<HTMLButtonElement>('[data-pact-code-trail-ask]')?.disabled,
    ).toBe(true)
    fireEvent.click(missingContainer.querySelector('[data-pact-code-trail-next]')!)
    expect(onNext).toHaveBeenCalledTimes(1)
    fireEvent.click(missingContainer.querySelector('[data-pact-cr-file-retry]')!)
    expect(onRetry).toHaveBeenCalledTimes(1)

    // 4. R07 integration inside CodeReviewWorkbench: when active step's file read fails (deleted file),
    // CodeTrailMissingFileStage renders and suppresses duplicate floating return pill.
    vi.stubGlobal('pact', {
      readProjectFile: vi.fn<NonNullable<DesktopBridge['readProjectFile']>>(async () => ({
        ok: false as const,
        error: { code: 'NOT_FOUND', message: 'Pact could not read this local file.' },
      })),
      listProjectDirectory: vi.fn<NonNullable<DesktopBridge['listProjectDirectory']>>(async () => ({
        ok: true as const,
        value: {
          sessionId: 'session-1',
          scopeRootLabel: 'repo',
          relativePath: '',
          entries: [],
          nextCursor: null,
          truncated: false,
        },
      })),
    })
    const wbNextStep = vi.fn<CodeTrailState['nextStep']>()
    const trailState: CodeTrailState = {
      activeTrail: trail,
      activeRunId: 'run-1',
      activeStepIndex: 0,
      activeStep: step1,
      threads: [makeThread()],
      hasOlderThreads: false,
      loading: false,
      error: undefined,
      lastStepByTrailId: new Map([[trail.trailId, 0]]),
      openTrail: vi.fn<CodeTrailState['openTrail']>(async () => trail),
      selectStep: vi.fn<CodeTrailState['selectStep']>(),
      prevStep: vi.fn<CodeTrailState['prevStep']>(),
      nextStep: wbNextStep,
      exitTrail: vi.fn<CodeTrailState['exitTrail']>(),
      refreshThreads: vi.fn<CodeTrailState['refreshThreads']>(async () => undefined),
    }
    const { container: wbContainer } = render(
      <WorkspaceHostKeyProvider hostKey="local">
        <LocaleWrapper>
          <CodeReviewWorkbench
            sessionId="session-1"
            projectId="project-1"
            projectKind="directory"
            projectName="sync-core"
            sessionTitle="Missing File Trail Session"
            platform="darwin"
            workbench={makeWorkbenchStub({ activePath: step1.filePath })}
            codeTrail={trailState}
            draftComments={[]}
            recoveryBlocked={false}
            nativeInputBlocked={false}
            onCreateFileComment={vi.fn<CodeReviewWorkbenchProps['onCreateFileComment']>(
              async () => true,
            )}
            onRemoveCommentDraft={vi.fn<CodeReviewWorkbenchProps['onRemoveCommentDraft']>()}
            onNotice={vi.fn<CodeReviewWorkbenchProps['onNotice']>()}
            onToast={vi.fn<CodeReviewWorkbenchProps['onToast']>()}
          />
        </LocaleWrapper>
      </WorkspaceHostKeyProvider>,
    )
    await waitFor(() => {
      expect(
        wbContainer.querySelector(`[data-pact-code-trail-missing-file-stage="${step1.stepId}"]`),
      ).not.toBeNull()
    })
    expect(wbContainer.querySelector('[data-pact-code-trail-return-pill]')).toBeNull()
    fireEvent.click(wbContainer.querySelector('[data-pact-code-trail-next]')!)
    expect(wbNextStep).toHaveBeenCalledTimes(1)
  })

  it('projects live thinking, streaming, steer isolation, stopped, failed, and historical fallback states cleanly (R02-R03)', () => {
    const tThinking = makeThread({
      commentId: '10000000-0000-4000-8000-000000000001',
      sentWithMessageId: '20000000-0000-4000-8000-000000000001',
      assistantMessageId: undefined,
      assistantReplyExcerpt: undefined,
    })
    const tQueued = makeThread({
      commentId: '10000000-0000-4000-8000-000000000002',
      sentWithMessageId: '20000000-0000-4000-8000-000000000002',
      assistantMessageId: undefined,
      assistantReplyExcerpt: undefined,
    })
    const tSteerDone = makeThread({
      commentId: '10000000-0000-4000-8000-000000000003',
      sentWithMessageId: '20000000-0000-4000-8000-000000000003',
      assistantMessageId: undefined,
      assistantReplyExcerpt: undefined,
    })
    const tSteerStreaming = makeThread({
      commentId: '10000000-0000-4000-8000-000000000004',
      sentWithMessageId: '20000000-0000-4000-8000-000000000004',
      assistantMessageId: undefined,
      assistantReplyExcerpt: undefined,
    })
    const tStopped = makeThread({
      commentId: '10000000-0000-4000-8000-000000000005',
      sentWithMessageId: '20000000-0000-4000-8000-000000000005',
      assistantMessageId: undefined,
      assistantReplyExcerpt: undefined,
    })
    const tFailed = makeThread({
      commentId: '10000000-0000-4000-8000-000000000006',
      sentWithMessageId: '20000000-0000-4000-8000-000000000006',
      assistantMessageId: undefined,
      assistantReplyExcerpt: undefined,
    })
    const tHistorical = makeThread({
      commentId: '10000000-0000-4000-8000-000000000007',
      sentWithMessageId: '20000000-0000-4000-8000-000000000007',
      assistantReplyExcerpt: '**Historical** `excerpt`',
    })

    const resolved = resolveCodeTrailDisplayThreads(
      [tThinking, tQueued, tSteerDone, tSteerStreaming, tStopped, tFailed, tHistorical],
      {
        runs: [
          {
            id: 'run-thinking',
            userMessageId: tThinking.sentWithMessageId,
            status: 'running',
          },
          {
            id: 'run-steer',
            userMessageId: tSteerDone.sentWithMessageId,
            status: 'running',
            responseMessageId: 'msg-steer-done',
          },
          {
            id: 'run-stopped',
            userMessageId: tStopped.sentWithMessageId,
            status: 'interrupted',
            failureKind: 'user_stopped',
          },
          {
            id: 'run-failed',
            userMessageId: tFailed.sentWithMessageId,
            status: 'failed',
            failureKind: 'process_error',
          },
        ],
        messages: [
          {
            id: tQueued.sentWithMessageId,
            role: 'user',
            pendingAgentId: 'codex',
            content: 'Queued follow-up',
            state: 'complete',
          },
          {
            id: tSteerDone.sentWithMessageId,
            runId: 'run-steer',
            role: 'user',
            content: 'First steered question',
            state: 'complete',
          },
          {
            id: 'msg-steer-done',
            runId: 'run-steer',
            replyToMessageId: tSteerDone.sentWithMessageId,
            role: 'assistant',
            content: '**First answer** completed',
            state: 'complete',
          },
          {
            id: tSteerStreaming.sentWithMessageId,
            runId: 'run-steer',
            role: 'user',
            content: 'Second steered question',
            state: 'complete',
          },
          {
            id: 'msg-steer-streaming',
            runId: 'run-steer',
            replyToMessageId: tSteerStreaming.sentWithMessageId,
            role: 'assistant',
            content: 'Streaming **second** answer…',
            state: 'streaming',
          },
        ],
      },
    )

    expect(resolved[0]?.replyStatus).toBe('thinking')
    expect(resolved[1]?.replyStatus).toBe('thinking')
    expect(resolved[2]?.replyStatus).toBe('complete')
    expect(resolved[2]?.replyContent).toBe('**First answer** completed')
    expect(resolved[2]?.assistantMessageId).toBe('msg-steer-done')
    expect(resolved[3]?.replyStatus).toBe('streaming')
    expect(resolved[3]?.replyContent).toBe('Streaming **second** answer…')
    expect(resolved[4]?.replyStatus).toBe('stopped')
    expect(resolved[5]?.replyStatus).toBe('incomplete')
    expect(resolved[6]?.replyStatus).toBe('complete')
    expect(resolved[6]?.replyContent).toBe('**Historical** `excerpt`')
  })

  it('auto-expands live thinking Q&A, respects manual collapse while streaming Markdown, and wires file links & chat retry (R02-R05)', () => {
    const trail = makeTrail({
      steps: [
        {
          ...makeTrail().steps[0]!,
          body: 'Verify **token expiry** before `refresh()`.',
        },
        makeTrail().steps[1]!,
      ],
    })
    const step = trail.steps[0]!
    const onLocateInChat = vi.fn<(messageId: string) => void>()
    const onOpenProjectFile = vi.fn<(target: ProjectFileTarget) => void>()

    const thinkingThread: CodeTrailDisplayThread = {
      ...makeThread({
        assistantMessageId: undefined,
        assistantReplyExcerpt: undefined,
      }),
      replyStatus: 'thinking',
    }

    const renderCard = (threads: readonly CodeTrailDisplayThread[]) => (
      <LocaleWrapper>
        <CodeTrailCalloutCard
          trail={trail}
          step={step}
          stepIndex={0}
          isStale={false}
          stepThreads={threads}
          hasOlderThreads={false}
          onSelectStep={vi.fn<(index: number) => void>()}
          onPrevStep={vi.fn<() => void>()}
          onNextStep={vi.fn<() => void>()}
          onExitTrail={vi.fn<() => void>()}
          onAskHere={vi.fn<() => void>()}
          onLocateInChat={onLocateInChat}
          onOpenProjectFile={onOpenProjectFile}
        />
      </LocaleWrapper>
    )

    // 1. Live thinking thread auto-expands, renders 3-dot loading indicator (never "No standalone reply"), and renders step body Markdown.
    const { container, rerender } = render(renderCard([thinkingThread]))
    expect(container.querySelector('strong')?.textContent).toBe('token expiry')
    expect(
      container.querySelector('[data-pact-code-trail-qa-toggle]')?.getAttribute('aria-expanded'),
    ).toBe('true')
    expect(
      container.querySelector(`[data-pact-code-trail-qa-loading="${thinkingThread.commentId}"]`),
    ).not.toBeNull()
    expect(container.querySelector('[data-pact-code-trail-qa-live-dot]')).not.toBeNull()
    expect(container.textContent).not.toContain('No standalone reply')

    // 2. Streaming Markdown renders structured elements live.
    const streamingThread: CodeTrailDisplayThread = {
      ...thinkingThread,
      replyStatus: 'streaming',
      replyContent:
        '**Clock skew** handled safely:\n\n- Compare `expiresAt`\n- See [guard.ts](src/guard.ts#L2)\n\n```ts\nconst ok = true\n```',
    }
    rerender(renderCard([streamingThread]))
    expect(
      container.querySelector(`[data-pact-code-trail-qa-streaming="${thinkingThread.commentId}"]`),
    ).not.toBeNull()
    expect(container.querySelectorAll('strong').length).toBeGreaterThanOrEqual(2)
    expect(container.querySelector('ul li')?.textContent).toContain('Compare')
    expect(container.querySelector('pre')).not.toBeNull()

    // Clicking a Markdown file link invokes onOpenProjectFile with parsed line target.
    const fileLink = Array.from(container.querySelectorAll('button, a')).find(
      (link) => link.textContent === 'guard.ts',
    )
    expect(fileLink).toBeDefined()
    fireEvent.click(fileLink!)
    expect(onOpenProjectFile).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'src/guard.ts', lineStart: 2 }),
    )

    // 3. Manual collapse is preserved across further streaming updates while header keeps quiet live dot.
    fireEvent.click(container.querySelector('[data-pact-code-trail-qa-toggle]')!)
    expect(
      container.querySelector('[data-pact-code-trail-qa-toggle]')?.getAttribute('aria-expanded'),
    ).toBe('false')
    rerender(
      renderCard([
        {
          ...streamingThread,
          replyContent: `${streamingThread.replyContent}\n\nMore live tokens.`,
        },
      ]),
    )
    expect(
      container.querySelector('[data-pact-code-trail-qa-toggle]')?.getAttribute('aria-expanded'),
    ).toBe('false')
    expect(container.querySelector('[data-pact-code-trail-qa-live-dot]')).not.toBeNull()

    // 4. Failed thread without content renders concise error + Retry in chat button.
    const failedThread: CodeTrailDisplayThread = {
      ...makeThread({
        commentId: '99999999-9999-4999-8999-999999999999',
        sentWithMessageId: '88888888-8888-4888-8888-888888888888',
        assistantMessageId: undefined,
        assistantReplyExcerpt: undefined,
      }),
      replyStatus: 'incomplete',
    }
    rerender(renderCard([failedThread]))
    fireEvent.click(container.querySelector('[data-pact-code-trail-qa-toggle]')!)
    expect(
      container.querySelector(`[data-pact-code-trail-qa-error="${failedThread.commentId}"]`),
    ).not.toBeNull()
    const retryBtn = container.querySelector<HTMLButtonElement>(
      `[data-pact-code-trail-retry-in-chat="${failedThread.sentWithMessageId}"]`,
    )
    expect(retryBtn).not.toBeNull()
    fireEvent.click(retryBtn!)
    expect(onLocateInChat).toHaveBeenCalledWith(failedThread.sentWithMessageId)

    // 5. Card enforces 524px outer cap matching 540px Monaco ViewZone ceiling (Review Finding 3).
    expect(
      container.querySelector(`[data-pact-code-trail-callout="${step.stepId}"]`)?.className,
    ).toContain('max-h-[524px]')
  })

  it('Review Findings 1, 2 & 4: hardens trail file links, handles steer/retry/delegation precedence, and preserves collapse across overscan & standalone switches', async () => {
    // Finding 1: reject schemes, absolute paths, traversal, and case-insensitive .git while normalizing relative workspace paths.
    for (const unsafe of [
      'file:///etc/passwd',
      'file:///repo/sub/%2e%2e/etc/passwd',
      'sandbox:/etc/passwd',
      '.GIT/config',
      'src/.Git/HEAD',
      '~/secrets.env',
      '../outside.ts',
      'C:\\Windows\\win.ini',
      'src//double.ts',
      '/etc/passwd',
      'src/a\nb.ts',
    ]) {
      expect(normalizeTrailProjectFilePath(unsafe)).toBeUndefined()
    }
    expect(normalizeTrailProjectFilePath('src/helper.ts')).toBe('src/helper.ts')
    expect(normalizeTrailProjectFilePath('  ././src/helper.ts  ')).toBe('src/helper.ts')

    // Finding 2: (a) steer U2 before U1 text -> U1 stays empty, U2 is streaming, later failure does not leak back to U1;
    // (b) active retry R2 overrides abandoned failed R1 with partial incomplete M1;
    // (c) Lead run/message wins over delegation / background reports.
    const u1 = makeThread({
      commentId: '30000000-0000-4000-8000-000000000001',
      sentWithMessageId: '40000000-0000-4000-8000-000000000001',
      assistantMessageId: undefined,
      assistantReplyExcerpt: undefined,
    })
    const u2 = makeThread({
      commentId: '30000000-0000-4000-8000-000000000002',
      sentWithMessageId: '40000000-0000-4000-8000-000000000002',
      assistantMessageId: undefined,
      assistantReplyExcerpt: undefined,
    })
    const uRetry = makeThread({
      commentId: '30000000-0000-4000-8000-000000000003',
      sentWithMessageId: '40000000-0000-4000-8000-000000000003',
      assistantMessageId: 'msg-abandoned',
      assistantReplyExcerpt: 'Old partial excerpt',
    })
    const uLead = makeThread({
      commentId: '30000000-0000-4000-8000-000000000004',
      sentWithMessageId: '40000000-0000-4000-8000-000000000004',
      assistantMessageId: undefined,
      assistantReplyExcerpt: undefined,
    })

    const resolved = resolveCodeTrailDisplayThreads([u1, u2, uRetry, uLead], {
      runs: [
        {
          id: 'run-steered',
          userMessageId: u1.sentWithMessageId,
          status: 'running',
          steerSummary: { lastInputMessageId: u2.sentWithMessageId },
        },
        {
          id: 'run-abandoned',
          userMessageId: uRetry.sentWithMessageId,
          status: 'failed',
          controlDisposition: 'abandoned',
          createdAt: '2026-12-29T10:00:00.000Z',
        },
        {
          id: 'run-retry-live',
          userMessageId: uRetry.sentWithMessageId,
          status: 'running',
          controlDisposition: 'retained',
          createdAt: '2026-12-29T10:01:00.000Z',
        },
        {
          id: 'run-lead',
          userMessageId: uLead.sentWithMessageId,
          status: 'completed',
          createdAt: '2026-12-29T10:00:00.000Z',
        },
        {
          id: 'run-delegation',
          userMessageId: uLead.sentWithMessageId,
          delegationId: 'del-1',
          status: 'running',
          createdAt: '2026-12-29T10:02:00.000Z',
        },
      ],
      messages: [
        {
          id: u1.sentWithMessageId,
          runId: 'run-steered',
          role: 'user',
          sequence: 1,
          content: 'Q1',
          state: 'complete',
        },
        {
          id: u2.sentWithMessageId,
          runId: 'run-steered',
          role: 'user',
          sequence: 2,
          content: 'Q2 steer',
          state: 'complete',
        },
        {
          id: 'msg-u2-stream',
          runId: 'run-steered',
          replyToMessageId: u2.sentWithMessageId,
          role: 'assistant',
          sequence: 3,
          content: 'Answering Q2',
          state: 'streaming',
        },
        {
          id: uRetry.sentWithMessageId,
          runId: 'run-abandoned',
          role: 'user',
          sequence: 4,
          content: 'Retry me',
          state: 'complete',
        },
        {
          id: 'msg-abandoned',
          runId: 'run-abandoned',
          replyToMessageId: uRetry.sentWithMessageId,
          role: 'assistant',
          sequence: 5,
          content: 'Stale broken partial',
          state: 'incomplete',
        },
        {
          id: 'msg-lead',
          runId: 'run-lead',
          replyToMessageId: uLead.sentWithMessageId,
          role: 'assistant',
          sequence: 6,
          content: 'Lead reply',
          state: 'complete',
        },
        {
          id: 'msg-delegation',
          runId: 'run-delegation',
          delegationId: 'del-1',
          replyToMessageId: uLead.sentWithMessageId,
          role: 'assistant',
          sequence: 7,
          content: 'Delegation reply',
          state: 'streaming',
        },
        {
          id: 'msg-bg',
          runId: 'run-lead',
          replyToMessageId: uLead.sentWithMessageId,
          historicalBackgroundReport: true,
          role: 'assistant',
          sequence: 8,
          content: 'Background noise',
          state: 'complete',
        },
      ],
    })

    expect(resolved[0]?.replyStatus).toBe('empty')
    expect(resolved[1]?.replyStatus).toBe('streaming')
    expect(resolved[1]?.replyContent).toBe('Answering Q2')
    expect(resolved[2]?.replyStatus).toBe('thinking')
    expect(resolved[2]?.replyContent).toBeUndefined()
    expect(resolved[3]?.replyStatus).toBe('complete')
    expect(resolved[3]?.replyContent).toBe('Lead reply')

    // Finding 4: (a) overscan unmount/remount preserves manual collapse of live Q&A;
    // (b) standalone Q&A at same line on a different file does not inherit expanded state.
    const trail = makeTrail()
    const step1 = trail.steps[0]!
    let emitStepZoneTop: ((top: number) => void) | undefined
    const dynamicEditor: CodeReviewOverlayEditorLike = {
      getDomNode: () => null,
      getModel: () => null,
      getLayoutInfo: () => ({
        height: 800,
        contentLeft: 64,
        verticalScrollbarWidth: 12,
        minimap: { minimapWidth: 0 },
      }),
      getTopForLineNumber: (line) => (line - 1) * 20,
      getBottomForLineNumber: (line) => line * 20,
      getScrollTop: () => 0,
      setScrollTop: () => undefined,
      getTargetAtClientPoint: () => null,
      onDidScrollChange: () => ({ dispose() {} }),
      onDidChangeModel: () => ({ dispose() {} }),
      onDidLayoutChange: () => ({ dispose() {} }),
      onMouseMove: () => ({ dispose() {} }),
      onMouseLeave: () => ({ dispose() {} }),
      onMouseDown: () => ({ dispose() {} }),
      changeViewZones: (cb) => {
        cb({
          addZone: (z) => {
            if (z.afterLineNumber === step1.endLine) emitStepZoneTop = z.onDomNodeTop
            z.onDomNodeTop?.(120)
            z.onComputedHeight?.(z.heightInPx)
            return `z-${z.afterLineNumber}`
          },
          removeZone: () => {},
        })
      },
    }
    const liveStepThread: CodeTrailDisplayThread = {
      ...makeThread({ stepId: step1.stepId }),
      replyStatus: 'streaming',
      replyContent: 'Streaming tokens...',
    }
    const standaloneA: CodeTrailDisplayThread = {
      ...makeThread({
        commentId: '50000000-0000-4000-8000-000000000001',
        stepId: undefined,
        filePath: 'src/auth.ts',
        startLine: 10,
        endLine: 10,
      }),
      replyStatus: 'complete',
      replyContent: 'Standalone A answer',
    }
    const standaloneB: CodeTrailDisplayThread = {
      ...makeThread({
        commentId: '50000000-0000-4000-8000-000000000002',
        stepId: undefined,
        filePath: 'src/guard.ts',
        startLine: 10,
        endLine: 10,
      }),
      replyStatus: 'complete',
      replyContent: 'Standalone B answer',
    }

    const renderOverlay = (
      activePath: string,
      standalone: ReadonlyMap<number, readonly CodeTrailDisplayThread[]>,
    ) => (
      <LocaleWrapper>
        <CodeReviewEditorOverlay
          editor={dynamicEditor}
          activePath={activePath}
          effectiveMode="file"
          changeKind={undefined}
          isChangedFile={false}
          isRetainedLoading={false}
          canComment
          rejecting={false}
          rejectDisabledForFile
          hunks={[]}
          activeFileDecisions={undefined}
          isWholeFileAccepted={false}
          activeFileDraftComments={[]}
          inlineComposer={undefined}
          codeTrailOverlay={{
            trail,
            step: step1,
            stepIndex: 0,
            isStepStale: false,
            stepThreads: activePath === step1.filePath ? [liveStepThread] : [],
            standaloneThreadsByLine: standalone,
            hasOlderThreads: false,
            onSelectStep: vi.fn<(index: number) => void>(),
            onPrevStep: vi.fn<() => void>(),
            onNextStep: vi.fn<() => void>(),
            onExitTrail: vi.fn<() => void>(),
            onAskStep: vi.fn<() => void>(),
          }}
          onOpenLineComposer={vi.fn<(line: number, endLine?: number) => void>()}
          onComposerDraftChange={vi.fn<(value: string) => void>()}
          onSaveInlineComment={vi.fn<(body: string) => Promise<void>>(async () => undefined)}
          onCancelInlineComposer={vi.fn<() => void>()}
          onRemoveCommentDraft={vi.fn<(id: string) => void>()}
          onAcceptHunk={vi.fn<() => void>()}
          onRejectHunk={vi.fn<() => void>()}
          onSymbolJump={vi.fn<() => void>()}
        />
      </LocaleWrapper>
    )

    const { container: ovContainer, rerender: rerenderOverlay } = render(
      renderOverlay('src/auth.ts', new Map([[10, [standaloneA]]])),
    )
    await waitFor(() => {
      expect(
        ovContainer.querySelector(
          `[data-pact-code-trail-callout="${step1.stepId}"] [data-pact-code-trail-qa-toggle]`,
        ),
      ).not.toBeNull()
    })
    const calloutToggle = ovContainer.querySelector(
      `[data-pact-code-trail-callout="${step1.stepId}"] [data-pact-code-trail-qa-toggle]`,
    )!
    expect(calloutToggle.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(calloutToggle)
    expect(calloutToggle.getAttribute('aria-expanded')).toBe('false')

    // Overscan hide -> remount while still streaming must remain collapsed.
    act(() => {
      emitStepZoneTop?.(-5000)
    })
    await waitFor(() => {
      expect(
        ovContainer.querySelector(`[data-pact-code-trail-callout="${step1.stepId}"]`),
      ).toBeNull()
    })
    act(() => {
      emitStepZoneTop?.(120)
    })
    await waitFor(() => {
      expect(
        ovContainer
          .querySelector(
            `[data-pact-code-trail-callout="${step1.stepId}"] [data-pact-code-trail-qa-toggle]`,
          )
          ?.getAttribute('aria-expanded'),
      ).toBe('false')
    })

    // Expand standalone Q&A on File A line 10, then switch to File B line 10 -> File B starts collapsed.
    const standaloneToggleA = ovContainer.querySelectorAll('[data-pact-code-trail-qa-toggle]')[1]!
    expect(standaloneToggleA.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(standaloneToggleA)
    expect(standaloneToggleA.getAttribute('aria-expanded')).toBe('true')

    rerenderOverlay(renderOverlay('src/guard.ts', new Map([[10, [standaloneB]]])))
    await waitFor(() => {
      expect(
        ovContainer
          .querySelector('[data-pact-code-trail-qa-toggle]')
          ?.getAttribute('aria-expanded'),
      ).toBe('false')
    })
  })
})
