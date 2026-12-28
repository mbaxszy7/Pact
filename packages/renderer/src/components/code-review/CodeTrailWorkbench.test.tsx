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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { CodeTrail, CodeTrailThreadItem, DesktopBridge } from '@pact/contracts'

import { WorkspaceHostKeyProvider } from '../../app/remote-host-scope'
import {
  useCodeReviewWorkbench,
  type CodeReviewWorkbenchState,
} from '../../app/useCodeReviewWorkbench'
import { useCodeTrail, type CodeTrailState } from '../../app/useCodeTrail'
import { LocaleProvider } from '../../i18n/LocaleProvider'
import { CodeReviewWorkbench, type CodeReviewWorkbenchProps } from './CodeReviewWorkbench'
import { CodeTrailCalloutCard, CodeTrailFloatingReturnPill } from './CodeTrailOverlayCards'

function LocaleWrapper({ children }: { children: React.ReactNode }): React.JSX.Element {
  return <LocaleProvider>{children}</LocaleProvider>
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
})
