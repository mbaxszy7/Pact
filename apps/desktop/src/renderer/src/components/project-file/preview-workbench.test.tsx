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
import { useRef, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  ProjectFile,
  ProjectImage,
  ProjectPreviewRootScope,
  RpcResult,
  SessionSettingsEditorState,
} from '@pact/contracts'

import type { ProjectFileTarget } from '../conversation/MessageMarkdown'
import type { ConversationFlow } from '../conversation/useConversation'
import type { WorkspaceChangesPanelState } from './WorkspaceChangesPanel'

import { PREVIEW_TAB_IDLE_TTL_MS } from '../../app/preview-tabs'
import { useWorkspacePanels } from '../../app/useWorkspacePanels'
import { RichPreviewContext } from '../conversation/rich-media/rich-media-types'
import { resetWorkspaceImageCacheForTests } from '../conversation/rich-media/WorkspaceImageEmbed'
import { ProjectFilePanel } from './ProjectFilePanel'
import { ProjectHtmlViewer } from './ProjectHtmlViewer'
import { evaluateMarkdownPreviewAdmission, ProjectMarkdownViewer } from './ProjectMarkdownViewer'

const TINY_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const TEST_PREVIEW_CONTEXT = { sessionId: 'sess-1' }

afterEach(() => {
  cleanup()
  resetWorkspaceImageCacheForTests()
  vi.restoreAllMocks()
})

function makeProjectFile(overrides: Partial<ProjectFile> = {}): ProjectFile {
  return {
    sessionId: 'sess-1',
    relativePath: 'docs/guide.md',
    content: '# Guide\n',
    contentHash: 'a'.repeat(64),
    lineCount: 1,
    updatedAt: '2026-12-16T00:00:00.000Z',
    ...overrides,
  }
}

function makeProjectImage(overrides: Partial<ProjectImage> = {}): ProjectImage {
  return {
    sessionId: 'sess-1',
    relativePath: 'docs/shot.png',
    mimeType: 'image/png',
    byteLength: 70,
    width: 1,
    height: 1,
    dataUrl: TINY_DATA_URL,
    revision: 'sha256:aaa',
    ...overrides,
  }
}

describe('ProjectMarkdownViewer cross-root resolution (Phase 1B)', () => {
  it('propagates sibling worktree rootScope for both relative images and relative links without needing host absolutePath (Remote Control safe)', async () => {
    const onOpenProjectFile = vi.fn<(target: ProjectFileTarget) => void>()
    const readProjectImage = vi.fn<
      (input: {
        sessionId: string
        path: string
        literalPath?: boolean
        rootScope?: ProjectPreviewRootScope
      }) => Promise<RpcResult<ProjectImage>>
    >(async () => ({
      ok: true,
      value: makeProjectImage({
        relativePath: '[wt-feat/b] docs/shot.png',
        sourceKind: 'worktree',
        sourceWorktreeId: 'wt-b',
      }),
    }))
    Object.defineProperty(window, 'pact', {
      configurable: true,
      value: { readProjectImage },
    })

    const file = makeProjectFile({
      relativePath: '[wt-feat/b] docs/guide.md',
      sourceKind: 'worktree',
      sourceWorktreeId: 'wt-b',
      sourceRelativePath: 'docs/guide.md',
      content: 'See [spec.md](../specs/spec.md)\n\n![Shot](./shot.png)',
    })

    const { container } = render(
      <RichPreviewContext.Provider value={TEST_PREVIEW_CONTEXT}>
        <ProjectMarkdownViewer file={file} onOpenProjectFile={onOpenProjectFile} />
      </RichPreviewContext.Provider>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'spec.md' }))
    expect(onOpenProjectFile).toHaveBeenCalledExactlyOnceWith({
      path: 'specs/spec.md',
      rootScope: { kind: 'worktree', worktreeId: 'wt-b' },
    })

    await waitFor(() => {
      expect(container.querySelector('img[alt="Shot"]')).not.toBeNull()
    })
    expect(readProjectImage).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'sess-1',
      path: 'docs/shot.png',
      literalPath: true,
      rootScope: { kind: 'worktree', worktreeId: 'wt-b' },
    })
  })

  it('falls back to local absolutePath for legacy path-only sibling worktrees and fails closed on Remote when worktree ID is missing', () => {
    const onOpenLocal = vi.fn<(target: ProjectFileTarget) => void>()
    const legacyLocalFile = makeProjectFile({
      relativePath: '[wt-legacy] docs/guide.md',
      sourceKind: 'worktree',
      absolutePath: 'C:/repo-wt-legacy/docs/guide.md',
      content: 'Open [spec.md](./spec.md)',
    })
    render(<ProjectMarkdownViewer file={legacyLocalFile} onOpenProjectFile={onOpenLocal} />)
    fireEvent.click(screen.getByRole('button', { name: 'spec.md' }))
    expect(onOpenLocal).toHaveBeenCalledExactlyOnceWith({
      path: 'C:/repo-wt-legacy/docs/spec.md',
    })
    cleanup()

    // Remote sibling worktree lacking both sourceWorktreeId and absolutePath MUST fail closed
    const onOpenRemote = vi.fn<(target: ProjectFileTarget) => void>()
    const remoteMissingIdFile = makeProjectFile({
      relativePath: '[wt-legacy] docs/guide.md',
      sourceKind: 'worktree',
      content: 'Open [spec.md](./spec.md)',
    })
    render(<ProjectMarkdownViewer file={remoteMissingIdFile} onOpenProjectFile={onOpenRemote} />)
    const linkBtn = screen.queryByRole('button', { name: 'spec.md' })
    if (linkBtn) fireEvent.click(linkBtn)
    expect(onOpenRemote).not.toHaveBeenCalled()
    cleanup()

    // Root-level README.md normalizes redundant dot segments (`assets/./plot.png` -> `assets/plot.png`)
    const onOpenRootLink = vi.fn<(target: ProjectFileTarget) => void>()
    const rootReadme = makeProjectFile({
      relativePath: 'README.md',
      sourceKind: 'current',
      sourceRelativePath: 'README.md',
      content: 'See [plot](./assets/./plot.png)',
    })
    render(<ProjectMarkdownViewer file={rootReadme} onOpenProjectFile={onOpenRootLink} />)
    fireEvent.click(screen.getByRole('button', { name: 'plot' }))
    expect(onOpenRootLink).toHaveBeenCalledExactlyOnceWith({
      path: 'assets/plot.png',
    })
    cleanup()

    // Remote external Markdown (no host absolutePath) MUST fail closed on relative links
    const onOpenRemoteExt = vi.fn<(target: ProjectFileTarget) => void>()
    const remoteExternalMd = makeProjectFile({
      relativePath: 'summary.md',
      isExternal: true,
      sourceKind: 'external',
      content: 'Open [neighbor](./neighbor.md)',
    })
    render(<ProjectMarkdownViewer file={remoteExternalMd} onOpenProjectFile={onOpenRemoteExt} />)
    const extBtn = screen.queryByRole('button', { name: 'neighbor' })
    if (extBtn) fireEvent.click(extBtn)
    expect(onOpenRemoteExt).not.toHaveBeenCalled()
  })
})

function usePanelsHarness() {
  const selectedSessionIdRef = useRef<string | undefined>('sess-1')
  const [workspaceChangesPanel, setWorkspaceChangesPanel] = useState<
    WorkspaceChangesPanelState | undefined
  >()
  const [projectFileSessionId, setProjectFileSessionId] = useState<string | undefined>()
  const [, setSessionSettingsOpen] = useState(false)
  const [, setSessionSettingsEditorState] = useState<SessionSettingsEditorState | undefined>(
    undefined,
  )
  const [, setSideChatsOpen] = useState(false)
  const [, setActiveSideChatId] = useState<string | undefined>()
  const [, setPreviewBackToSideChatId] = useState<string | undefined>()

  return useWorkspacePanels({
    selectedSessionId: 'sess-1',
    selectedSessionIdRef,
    activeSideChatId: undefined,
    previewBackToSideChatId: undefined,
    workspaceChangesPanel,
    setWorkspaceChangesPanel,
    projectFileSessionId,
    setProjectFileSessionId,
    conversation: {
      snapshot: undefined,
      saveCommentDraft: vi.fn<ConversationFlow['saveCommentDraft']>(),
    },
    sideChatConversation: {
      snapshot: undefined,
      saveCommentDraft: vi.fn<ConversationFlow['saveCommentDraft']>(),
    },
    setSessionSettingsOpen,
    setSessionSettingsEditorState,
    setSideChatsOpen,
    setActiveSideChatId,
    setPreviewBackToSideChatId,
    maybeDiscardEmptySideChat: () => false,
    openSideChatDetail: () => undefined,
    showToast: () => undefined,
  })
}

describe('useWorkspacePanels multi-tab concurrency, nav epoch, and throttled freshness (Phase 2)', () => {
  it('settles pinned Tab A reload independently while opening Tab B, and blocks stale Skill loads after openRichPreview', async () => {
    const fileResolvers = new Map<string, Array<(res: RpcResult<ProjectFile>) => void>>()
    const readProjectFile = vi.fn<
      (input: { sessionId: string; path: string }) => Promise<RpcResult<ProjectFile>>
    >(
      (input) =>
        new Promise<RpcResult<ProjectFile>>((resolve) => {
          const list = fileResolvers.get(input.path) ?? []
          list.push(resolve)
          fileResolvers.set(input.path, list)
        }),
    )
    let resolveSkill!: (
      res: RpcResult<{ path: string; content: string; truncated: boolean }>,
    ) => void
    const readSkillDocument = vi.fn<
      () => Promise<RpcResult<{ path: string; content: string; truncated: boolean }>>
    >(
      () =>
        new Promise<RpcResult<{ path: string; content: string; truncated: boolean }>>((resolve) => {
          resolveSkill = resolve
        }),
    )
    const cancelSkillDocument = vi.fn<() => Promise<RpcResult<undefined>>>(async () => ({
      ok: true as const,
      value: undefined,
    }))
    Object.defineProperty(window, 'pact', {
      configurable: true,
      value: { readProjectFile, readSkillDocument, cancelSkillDocument },
    })

    const { result } = renderHook(() => usePanelsHarness())

    // 1. Open Tab A and resolve it, then pin Tab A
    act(() => {
      result.current.openProjectFile({ path: 'docs/a.md' })
    })
    const tabAId = result.current.previewWorkbench.activeTabId!
    await act(async () => {
      fileResolvers.get('docs/a.md')!.shift()!({
        ok: true,
        value: makeProjectFile({ relativePath: 'docs/a.md', content: 'A v1' }),
      })
    })
    act(() => {
      result.current.previewWorkbench.onPinTab(tabAId, true)
    })

    // 2. Trigger reload of Tab A AND immediately open Tab B while Tab A reload is still in flight
    act(() => {
      result.current.retryProjectFile()
      result.current.openProjectFile({ path: 'docs/b.md' })
    })
    expect(result.current.previewWorkbench.tabs).toHaveLength(2)
    expect(result.current.previewWorkbench.activeTab?.title).toBe('b.md')

    // Resolve Tab B first, then Tab A reload -> BOTH settle loading: false and Tab B stays active!
    await act(async () => {
      fileResolvers.get('docs/b.md')!.shift()!({
        ok: true,
        value: makeProjectFile({ relativePath: 'docs/b.md', content: 'B v1' }),
      })
      fileResolvers.get('docs/a.md')!.shift()!({
        ok: true,
        value: makeProjectFile({ relativePath: 'docs/a.md', content: 'A v2' }),
      })
    })
    const tabA = result.current.previewWorkbench.tabs.find((t) => t.id === tabAId)
    const tabB = result.current.previewWorkbench.activeTab
    expect(tabA?.loading).toBe(false)
    expect(tabA?.file?.content).toBe('A v2')
    expect(tabB?.loading).toBe(false)
    expect(tabB?.title).toBe('b.md')
    expect(tabB?.file?.content).toBe('B v1')

    // 3. Start slow readSkillDocument then immediately openRichPreview -> stale skill resolution MUST NOT resurrect Skill panel
    act(() => {
      void result.current.readSkillDocument('sess-1', {
        id: 'demo-skill',
        agentId: 'codex',
        name: 'demo-skill',
      })
      result.current.openRichPreview({
        kind: 'mermaid',
        title: 'Arch',
        code: 'graph LR; A-->B',
      })
    })
    await act(async () => {
      resolveSkill({
        ok: true,
        value: { path: 'C:/skills/demo/SKILL.md', content: '# Stale skill', truncated: false },
      })
    })
    expect(result.current.skillDocumentPanel).toBeUndefined()
    expect(result.current.richPreviewPanel?.title).toBe('Arch')
  })

  it('throttles focus freshness checks and detects same-length remote image overwrites via SHA-256 revision', async () => {
    let callCount = 0
    const readProjectImage = vi.fn<() => Promise<RpcResult<ProjectImage>>>(async () => {
      callCount += 1
      return {
        ok: true as const,
        value: makeProjectImage({
          byteLength: 70,
          revision: callCount === 1 ? 'sha256:1111' : 'sha256:2222',
        }),
      }
    })
    Object.defineProperty(window, 'pact', {
      configurable: true,
      value: { readProjectImage },
    })

    const { result } = renderHook(() => usePanelsHarness())
    await act(async () => {
      result.current.openProjectFile({ path: 'docs/shot.png' })
    })
    await waitFor(() => {
      expect(result.current.previewWorkbench.activeTab?.loading).toBe(false)
    })
    expect(result.current.previewWorkbench.activeTab?.dirtyOnDisk).toBe(false)
    expect(readProjectImage).toHaveBeenCalledTimes(1)

    // Dispatch rapid duplicate focus events -> coalesced into a single freshness check detecting revision change
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
      window.dispatchEvent(new Event('focus'))
    })
    await waitFor(() => {
      expect(result.current.previewWorkbench.activeTab?.dirtyOnDisk).toBe(true)
    })
    expect(readProjectImage).toHaveBeenCalledTimes(2)
    expect(readProjectImage).toHaveBeenLastCalledWith(
      expect.objectContaining({ metadataOnly: true }),
    )
  })
})

describe('Wave 4 renderer performance & lifecycle invariants (Shards 3 & 4)', () => {
  it('ProjectMarkdownViewer guards list-nested fences, shortcut-ref bursts, and O(N) unclosed-bracket tails without mounting MessageMarkdown', () => {
    // 1. List-nested fence cannot blind the image/link complexity counter
    const listFenceBomb = `- ~~~\n  x\n  ~~~\n\n${'![](a.png)\n'.repeat(220)}`
    const listAdmission = evaluateMarkdownPreviewAdmission(listFenceBomb)
    expect(listAdmission.withinRenderBudget).toBe(false)
    expect(listAdmission.imageCount).toBeGreaterThan(150)

    // 2. Shortcut reference link storm (`[x]: ...` + 1,200 `[x]`) AND unreferenced bracket storm (`[x]` x 4,500)
    const shortcutStorm = `[x]: https://example.com\n\n${'[x] '.repeat(1_200)}`
    const shortcutAdmission = evaluateMarkdownPreviewAdmission(shortcutStorm)
    expect(shortcutAdmission.withinRenderBudget).toBe(false)
    expect(shortcutAdmission.linkCount).toBeGreaterThan(1_000)
    expect(evaluateMarkdownPreviewAdmission('[x] '.repeat(4_500)).withinRenderBudget).toBe(false)

    // 3. Adversarial 3,999 `[x]\n` + 400 KiB tail (Astra O(N^2) indexOf vector) scans strictly in O(N)
    const linearStress = `${'[x]\n'.repeat(3_999)}${'a'.repeat(400_000)}`
    const t0 = performance.now()
    const stressAdmission = evaluateMarkdownPreviewAdmission(linearStress)
    const elapsedMs = performance.now() - t0
    expect(stressAdmission.lineCount).toBe(4_000)
    expect(stressAdmission.withinRenderBudget).toBe(true)
    expect(elapsedMs).toBeLessThan(150)
    expect(
      evaluateMarkdownPreviewAdmission(`${'[x]\n'.repeat(4_001)}${'a'.repeat(10_000)}`)
        .withinRenderBudget,
    ).toBe(false)

    // Oversized / complex Markdown renders fallback notice and never mounts heavy MessageMarkdown
    const { container } = render(
      <ProjectMarkdownViewer
        file={makeProjectFile({ content: listFenceBomb })}
        onOpenProjectFile={() => undefined}
      />,
    )
    expect(container.querySelector('[data-pact-markdown-budget-fallback]')).not.toBeNull()
    expect(container.querySelector('[data-pact-markdown-viewer]')).toBeNull()
    expect(container.querySelector('img')).toBeNull()
  })

  it('ProjectHtmlViewer keeps the exact same sandboxed iframe instance across desktop/mobile viewport toggles', () => {
    const { container, rerender } = render(
      <ProjectHtmlViewer
        html="<div>Hello viewport</div>"
        title="index.html"
        viewport="desktop"
        reloadKey={0}
      />,
    )
    const initialIframe = container.querySelector('iframe')
    expect(initialIframe).not.toBeNull()

    rerender(
      <ProjectHtmlViewer
        html="<div>Hello viewport</div>"
        title="index.html"
        viewport="mobile"
        reloadKey={0}
      />,
    )
    expect(container.querySelector('iframe')).toBe(initialIframe)
    expect(container.querySelector('[data-pact-html-mobile-stage]')).not.toBeNull()

    rerender(
      <ProjectHtmlViewer
        html="<div>Hello viewport</div>"
        title="index.html"
        viewport="desktop"
        reloadKey={0}
      />,
    )
    expect(container.querySelector('iframe')).toBe(initialIframe)

    // Dedicated 4 MiB HTML file preview ceiling admits 2 MiB standalone bundles and degrades >4 MiB
    const twoMbHtml = `<!doctype html><html><body>${'x'.repeat(2 * 1024 * 1024)}</body></html>`
    rerender(
      <ProjectHtmlViewer html={twoMbHtml} title="big.html" viewport="desktop" reloadKey={1} />,
    )
    expect(container.querySelector('iframe')).not.toBeNull()

    const fiveMbHtml = `<!doctype html><html><body>${'x'.repeat(4 * 1024 * 1024 + 64)}</body></html>`
    rerender(
      <ProjectHtmlViewer html={fiveMbHtml} title="huge.html" viewport="desktop" reloadKey={2} />,
    )
    expect(container.querySelector('iframe')).toBeNull()
  })

  it('ProjectFilePanel omits hidden FileContent DOM when rendering Markdown Preview mode', () => {
    const { container } = render(
      <ProjectFilePanel
        state={{
          target: { path: 'docs/guide.md' },
          file: makeProjectFile({
            relativePath: 'docs/guide.md',
            content: '# Heading\n\nParagraph text.',
          }),
          loading: false,
        }}
        expanded={false}
        viewMode="preview"
        onClose={() => undefined}
        onExpandedChange={() => undefined}
        onRetry={() => undefined}
        onCreateComment={async () => true}
      />,
    )
    expect(container.querySelector('[data-pact-markdown-viewer]')).not.toBeNull()
    expect(container.querySelector('[data-pact-plain-file-viewer]')).toBeNull()
  })

  it('useWorkspacePanels single-flights 20 rapid clicks, recovers A->Skill->B->A, skips wasted reads for evicted tabs, serves queued tabs in same batch, and preserves displayed active tab past 5 min', async () => {
    const resolvers = new Map<string, Array<(res: RpcResult<ProjectFile>) => void>>()
    const readProjectFile = vi.fn<
      (input: { sessionId: string; path: string }) => Promise<RpcResult<ProjectFile>>
    >(
      (input) =>
        new Promise<RpcResult<ProjectFile>>((resolve) => {
          const list = resolvers.get(input.path) ?? []
          list.push(resolve)
          resolvers.set(input.path, list)
        }),
    )
    const readSkillDocument = vi.fn<
      () => Promise<RpcResult<{ path: string; content: string; truncated: boolean }>>
    >(() => new Promise(() => {}))
    const cancelSkillDocument = vi.fn<() => Promise<RpcResult<undefined>>>(async () => ({
      ok: true as const,
      value: undefined,
    }))
    const cancelProjectPreviewRead = vi.fn<() => Promise<RpcResult<undefined>>>(async () => ({
      ok: true as const,
      value: undefined,
    }))
    Object.defineProperty(window, 'pact', {
      configurable: true,
      value: {
        readProjectFile,
        readSkillDocument,
        cancelSkillDocument,
        cancelProjectPreviewRead,
      },
    })

    const { result } = renderHook(() => usePanelsHarness())

    // 1. 20x rapid clicks on the same path coalesce into ONE bridge call
    act(() => {
      for (let i = 0; i < 20; i += 1) {
        result.current.openProjectFile({ path: 'docs/coalesce.md' })
      }
    })
    expect(readProjectFile).toHaveBeenCalledTimes(1)
    await act(async () => {
      resolvers.get('docs/coalesce.md')!.shift()!({
        ok: true,
        value: makeProjectFile({ relativePath: 'docs/coalesce.md', content: 'Coalesced' }),
      })
    })
    expect(result.current.previewWorkbench.activeTab?.loading).toBe(false)

    // 2. A (in-flight) -> Skill (cancels A) -> B -> click A again recovers cleanly instead of staying loading=true
    readProjectFile.mockClear()
    act(() => {
      result.current.openProjectFile({ path: 'docs/recover-a.md' })
    })
    const tabAId = result.current.previewWorkbench.activeTabId!
    act(() => {
      void result.current.readSkillDocument('sess-1', {
        id: 'sk-1',
        agentId: 'codex',
        name: 'sk-1',
      })
    })
    expect(cancelProjectPreviewRead).toHaveBeenCalled()
    // Settle the physically aborted first request so its concurrency slot is freed cleanly
    await act(async () => {
      resolvers.get('docs/recover-a.md')!.shift()!({
        ok: false,
        error: { code: 'TIMEOUT', message: 'cancelled' },
      })
    })
    act(() => {
      result.current.openProjectFile({ path: 'docs/recover-b.md' })
    })
    await act(async () => {
      resolvers.get('docs/recover-b.md')!.shift()!({
        ok: true,
        value: makeProjectFile({ relativePath: 'docs/recover-b.md', content: 'B ok' }),
      })
    })
    // Switching back to A triggers a fresh rehydrate read because A was cancelled cleanly
    act(() => {
      result.current.previewWorkbench.onSelectTab(tabAId)
    })
    await act(async () => {
      resolvers.get('docs/recover-a.md')!.pop()!({
        ok: true,
        value: makeProjectFile({ relativePath: 'docs/recover-a.md', content: 'A recovered' }),
      })
    })
    expect(result.current.previewWorkbench.activeTab?.id).toBe(tabAId)
    expect(result.current.previewWorkbench.activeTab?.loading).toBe(false)
    expect(result.current.previewWorkbench.activeTab?.file?.content).toBe('A recovered')

    // 3. Clicking the already-displayed active tab after >5 min MUST NOT re-fetch it
    const callsBeforeActiveClick = readProjectFile.mock.calls.length
    const baseNow = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(baseNow + PREVIEW_TAB_IDLE_TTL_MS + 60_000)
    act(() => {
      result.current.previewWorkbench.onSelectTab(tabAId)
    })
    expect(readProjectFile).toHaveBeenCalledTimes(callsBeforeActiveClick)
    vi.restoreAllMocks()

    // 4. Queued tab D waking within the same React batch (slots 1..3 busy, D queued -> slot 1 settles) proceeds to bridge!
    readProjectFile.mockClear()
    act(() => {
      result.current.openProjectFile({ path: 'docs/slot-1.md' })
      result.current.openProjectFile({ path: 'docs/slot-2.md' })
      result.current.openProjectFile({ path: 'docs/slot-3.md' })
      result.current.openProjectFile({ path: 'docs/slot-4-queued.md' })
    })
    // Concurrency cap = 3 -> slot-4 is queued, not dispatched yet
    expect(readProjectFile).toHaveBeenCalledTimes(3)
    await act(async () => {
      resolvers.get('docs/slot-1.md')!.shift()!({
        ok: true,
        value: makeProjectFile({ relativePath: 'docs/slot-1.md', content: '1' }),
      })
    })
    await waitFor(() => {
      expect(readProjectFile).toHaveBeenCalledTimes(4)
    })
    await act(async () => {
      for (const p of ['docs/slot-2.md', 'docs/slot-3.md', 'docs/slot-4-queued.md']) {
        resolvers.get(p)!.shift()!({
          ok: true,
          value: makeProjectFile({ relativePath: p, content: p }),
        })
      }
    })
    const slot4Tab = result.current.previewWorkbench.tabs.find(
      (t) => t.title === 'slot-4-queued.md',
    )
    expect(slot4Tab?.loading).toBe(false)
    expect(slot4Tab?.file?.content).toBe('docs/slot-4-queued.md')

    // 5. Evicting queued file tabs with 8 rich blocks emits ZERO wasted bridge reads for evicted tabs
    readProjectFile.mockClear()
    act(() => {
      result.current.openProjectFile({ path: 'docs/keep-1.md' })
      result.current.openProjectFile({ path: 'docs/keep-2.md' })
      result.current.openProjectFile({ path: 'docs/keep-3.md' })
      result.current.openProjectFile({ path: 'docs/evict-queued.md' })
      for (let i = 1; i <= 8; i += 1) {
        result.current.openRichPreview({
          kind: 'mermaid',
          title: `Rich ${i}`,
          code: `graph LR; A${i}-->B${i}`,
        })
      }
    })
    await act(async () => {
      for (const p of ['docs/keep-1.md', 'docs/keep-2.md', 'docs/keep-3.md']) {
        resolvers.get(p)?.shift()?.({
          ok: true,
          value: makeProjectFile({ relativePath: p, content: p }),
        })
      }
    })
    await new Promise((r) => setTimeout(r, 15))
    expect(readProjectFile.mock.calls.some(([arg]) => arg.path === 'docs/evict-queued.md')).toBe(
      false,
    )
  })
})
