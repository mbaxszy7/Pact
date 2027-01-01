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

import type {
  CodeIntelligenceChanged,
  CodeServerStatus,
  DesktopBridge,
  ProjectFile,
} from '@pact/contracts'

import { createI18n, preloadLocaleCatalog } from '@pact/i18n/renderer'

import {
  matchServerIdForPath,
  mergeCodeServerStatuses,
  useCodeIntelligence,
} from '../../app/useCodeIntelligence'
import { useCodeReviewWorkbench } from '../../app/useCodeReviewWorkbench'
import { LocaleProvider } from '../../i18n/LocaleProvider'
import { CodeLensLanguageServicesModal } from './CodeLensLanguageServicesModal'
import { buildHighlightedSearchPreview, CodeReviewExplorerRail } from './CodeReviewExplorerRail'
import { CodeReviewQuickOpenModal } from './CodeReviewQuickOpenModal'
import {
  CodeReviewRichPreviewStage,
  resolveCodeReviewStageState,
} from './CodeReviewRichPreviewStage'
import {
  CodeReviewStatusBar,
  formatServerStateLabel,
  resolveCodeServerPresentation,
} from './CodeReviewStatusBar'
import { CodeReviewWalkthroughBar } from './CodeReviewWalkthroughBar'

const SESSION_ID = '11111111-1111-4111-8111-111111111111'
const PROJECT_ID = '22222222-2222-4222-8222-222222222222'
const CONTENT_HASH = 'a'.repeat(64)

function makeServerStatus(overrides: Partial<CodeServerStatus> = {}): CodeServerStatus {
  return {
    serverId: 'typescript',
    displayName: 'TypeScript',
    availability: 'builtin',
    phase: 'ready',
    ...overrides,
  }
}

describe('Code Lens IDE read-only UI (Stage 2B)', () => {
  const originalPact = window.pact
  let listProjectDirectoryMock: ReturnType<
    typeof vi.fn<NonNullable<DesktopBridge['listProjectDirectory']>>
  >
  let searchWorkspaceTextMock: ReturnType<typeof vi.fn<DesktopBridge['searchWorkspaceText']>>

  beforeEach(() => {
    listProjectDirectoryMock = vi.fn<NonNullable<DesktopBridge['listProjectDirectory']>>(
      async () => ({
        ok: true,
        value: {
          sessionId: SESSION_ID,
          scopeRootLabel: 'demo',
          relativePath: '',
          entries: [{ name: 'src', relativePath: 'src', kind: 'directory', ignored: false }],
          nextCursor: null,
          truncated: false,
        },
      }),
    )
    searchWorkspaceTextMock = vi.fn<DesktopBridge['searchWorkspaceText']>(async () => ({
      ok: true,
      value: {
        hits: [
          {
            relativePath: 'src/service.ts',
            range: {
              start: { line: 4, character: 13 },
              end: { line: 4, character: 25 },
            },
            previewLine: 'export class ScoreService {}',
          },
        ],
        truncated: false,
        scopeApplied: {
          maxFileBytes: 1_048_576,
          respectIgnoreFiles: true,
          excludedSensitiveFiles: true,
        },
      },
    }))
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow test double for DesktopBridge.
    window.pact = {
      searchWorkspaceFiles: vi.fn<NonNullable<DesktopBridge['searchWorkspaceFiles']>>(async () => ({
        ok: true,
        value: {
          query: 'app',
          hits: [{ path: 'src/app.ts', name: 'app.ts', parentDir: 'src' }],
          truncated: false,
        },
      })),
      listProjectDirectory: listProjectDirectoryMock,
      readCodeSymbols: vi.fn<DesktopBridge['readCodeSymbols']>(async (input) => ({
        ok: true,
        value: {
          symbols:
            input.kind === 'document'
              ? [
                  {
                    name: 'renderDashboard',
                    kind: 12,
                    target: {
                      kind: 'workspace',
                      relativePath: 'src/app.ts',
                      range: {
                        start: { line: 14, character: 0 },
                        end: { line: 14, character: 15 },
                      },
                      selectionRange: {
                        start: { line: 14, character: 0 },
                        end: { line: 14, character: 15 },
                      },
                    },
                  },
                ]
              : [
                  {
                    name: 'ScoreService',
                    kind: 5,
                    containerName: 'src/service.ts',
                    target: {
                      kind: 'workspace',
                      relativePath: 'src/service.ts',
                      range: {
                        start: { line: 4, character: 0 },
                        end: { line: 4, character: 12 },
                      },
                      selectionRange: {
                        start: { line: 4, character: 0 },
                        end: { line: 4, character: 12 },
                      },
                    },
                  },
                ],
          truncated: false,
        },
      })),
      searchWorkspaceText: searchWorkspaceTextMock,
      cancelCodeIntelligenceRequest: vi.fn<DesktopBridge['cancelCodeIntelligenceRequest']>(
        async () => ({ ok: true, value: { cancelled: true } }),
      ),
      selectCodeIntelligenceExecutable: vi.fn<DesktopBridge['selectCodeIntelligenceExecutable']>(
        async () => ({ ok: true, value: { path: '/usr/local/bin/my-lsp' } }),
      ),
    } as unknown as DesktopBridge
  })

  afterEach(() => {
    cleanup()
    window.pact = originalPact
  })

  it('CodeReviewQuickOpenModal uses single-input VS Code prefixes (plain, @, #, :) without segmented tabs', async () => {
    const onSelectFile =
      vi.fn<
        (path: string, loc?: { line?: number | undefined; column?: number | undefined }) => void
      >()
    const onGoToLine = vi.fn<(line: number) => void>()
    const onClose = vi.fn<() => void>()

    render(
      <LocaleProvider>
        <CodeReviewQuickOpenModal
          open
          projectId={PROJECT_ID}
          sessionId={SESSION_ID}
          leaseId="lease-1"
          activePath="src/app.ts"
          activeContentHash={CONTENT_HASH}
          activeSourceKind="file"
          onClose={onClose}
          onSelectFile={onSelectFile}
          onGoToLine={onGoToLine}
        />
      </LocaleProvider>,
    )

    // No segmented mode tabs inside the single-input palette.
    expect(screen.queryByRole('tablist')).toBeNull()

    const input = document.querySelector<HTMLInputElement>(
      '[data-pact-code-review-quick-open] input',
    )!
    expect(input).not.toBeNull()
    // 1. Outline mode via @ prefix.
    fireEvent.change(input, { target: { value: '@render' } })
    await waitFor(() => {
      expect(screen.getByText('renderDashboard')).toBeTruthy()
    })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSelectFile).toHaveBeenCalledWith('src/app.ts', { line: 15, column: 1 })

    // 2. Workspace symbols mode via # prefix.
    fireEvent.change(input, { target: { value: '#Score' } })
    await waitFor(() => {
      expect(screen.getByText('ScoreService')).toBeTruthy()
    })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSelectFile).toHaveBeenCalledWith('src/service.ts', { line: 5, column: 1 })

    // 3. Go to line via : prefix.
    fireEvent.change(input, { target: { value: ':42' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onGoToLine).toHaveBeenCalledWith(42)
  })

  it('CodeReviewExplorerRail defaults to Files when 0 diffs and queries ripgrep in Search tab', async () => {
    const onSelectProjectFile =
      vi.fn<
        (
          path: string,
          pin: boolean,
          loc?: { line?: number | undefined; column?: number | undefined },
        ) => void
      >()

    const { container } = render(
      <LocaleProvider>
        <CodeReviewExplorerRail
          sessionId={SESSION_ID}
          leaseId="lease-1"
          projectId={PROJECT_ID}
          scopeRootLabel="demo"
          changedFiles={[]}
          changedLoading={false}
          reviewedFilePaths={new Set()}
          activePath={undefined}
          commentCountByPath={new Map()}
          onSelectChangedFile={vi.fn<() => void>()}
          onSelectProjectFile={onSelectProjectFile}
        />
      </LocaleProvider>,
    )

    // With 0 changed files, Files tab is active by default and lists root directory.
    await waitFor(() => {
      expect(listProjectDirectoryMock).toHaveBeenCalled()
    })

    // Switch to 3rd Search tab and run a workspace text search.
    const searchTab = container.querySelector('[data-pact-cr-rail-tab="search"]')!
    expect(searchTab).not.toBeNull()
    fireEvent.click(searchTab)

    const searchInput = container.querySelector<HTMLInputElement>(
      '[data-pact-cr-text-search-input]',
    )!
    expect(searchInput).not.toBeNull()
    fireEvent.change(searchInput, { target: { value: 'ScoreService' } })

    await waitFor(() => {
      expect(searchWorkspaceTextMock).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: SESSION_ID, query: 'ScoreService' }),
      )
    })

    const hitRow = await waitFor(() => {
      const el = container.querySelector('[data-pact-cr-search-hit]')
      expect(el).not.toBeNull()
      return el!
    })
    fireEvent.click(hitRow)
    expect(onSelectProjectFile).toHaveBeenCalledWith('src/service.ts', false, {
      line: 5,
      column: 14,
      endColumn: 26,
    })
  })

  it('CodeReviewStatusBar shows 24px bar, flyout actions, missing-LSP toast, and hides local mutations in remote mode', () => {
    const onOpenLanguageServices = vi.fn<(id?: string) => void>()
    const onRecheckServer = vi.fn<(id?: string) => void>()
    const onDismissToast = vi.fn<(id: string) => void>()

    const missingGo = makeServerStatus({
      serverId: 'go',
      displayName: 'Go (gopls)',
      availability: 'missing',
      phase: 'idle',
    })

    const { container, rerender } = render(
      <LocaleProvider>
        <CodeReviewStatusBar
          languageLabel="Go"
          cursorPosition={{ line: 12, column: 7 }}
          activeServer={missingGo}
          isRemote={false}
          reprobing={false}
          toastDismissed={false}
          onDismissToast={onDismissToast}
          onRestartServer={vi.fn<() => void>()}
          onRecheckServer={onRecheckServer}
          onTrustWorkspace={vi.fn<() => void>()}
          onOpenLanguageServices={onOpenLanguageServices}
        />
      </LocaleProvider>,
    )

    expect(container.querySelector('[data-pact-code-intelligence-toast="go"]')).not.toBeNull()
    fireEvent.click(container.querySelector('[data-pact-code-toast-configure]')!)
    expect(onOpenLanguageServices).toHaveBeenCalledWith('go')

    // Open status flyout via { } Go button.
    fireEvent.click(container.querySelector('[data-pact-code-status-language]')!)
    expect(container.querySelector('[data-pact-code-status-flyout]')).not.toBeNull()
    fireEvent.click(container.querySelector('[data-pact-status-flyout-recheck]')!)
    expect(onRecheckServer).toHaveBeenCalledWith('go')

    // Remote mode suppresses local configure/recheck buttons in toast.
    rerender(
      <LocaleProvider>
        <CodeReviewStatusBar
          languageLabel="Go"
          cursorPosition={{ line: 12, column: 7 }}
          activeServer={missingGo}
          isRemote
          reprobing={false}
          toastDismissed={false}
          onDismissToast={onDismissToast}
          onRestartServer={vi.fn<() => void>()}
          onRecheckServer={onRecheckServer}
          onTrustWorkspace={vi.fn<() => void>()}
          onOpenLanguageServices={onOpenLanguageServices}
        />
      </LocaleProvider>,
    )
    expect(container.querySelector('[data-pact-code-toast-configure]')).toBeNull()
    expect(container.querySelector('[data-pact-code-toast-recheck]')).toBeNull()
  })

  it('CodeLensLanguageServicesModal supports Test Handshake, Custom LSP creation, and remote read-only mode', async () => {
    const goStatus = makeServerStatus({
      serverId: 'go',
      displayName: 'Go (gopls)',
      availability: 'available',
      phase: 'idle',
    })
    const onReprobe = vi.fn<
      () => Promise<{
        statuses: CodeServerStatus[]
        handshake: { serverId: string; ok: boolean }
      }>
    >(async () => ({
      statuses: [makeServerStatus(), goStatus],
      handshake: { serverId: 'go', ok: true },
    }))
    const onConfigure = vi.fn<() => Promise<{ ok: boolean }>>(async () => ({ ok: true }))

    const { container, rerender } = render(
      <LocaleProvider>
        <CodeLensLanguageServicesModal
          open
          sessionId={SESSION_ID}
          projectId={PROJECT_ID}
          isRemote={false}
          statuses={[makeServerStatus(), goStatus]}
          customServers={[]}
          reprobing={false}
          onClose={vi.fn<() => void>()}
          onReprobe={onReprobe}
          onConfigure={onConfigure}
        />
      </LocaleProvider>,
    )

    // Built-in preset tab: Test Handshake invokes onReprobe with testHandshake: true.
    const testBtn = container.querySelector('[data-pact-lsp-handshake="go"]')!
    expect(testBtn).not.toBeNull()
    fireEvent.click(testBtn)
    await waitFor(() => {
      expect(onReprobe).toHaveBeenCalledWith({
        serverId: 'go',
        refreshPath: true,
        testHandshake: true,
      })
    })

    // Switch to Custom LSP tab and open add form.
    fireEvent.click(container.querySelector('[data-pact-lsp-tab="custom"]')!)
    fireEvent.click(container.querySelector('[data-pact-lsp-add-custom]')!)
    expect(container.querySelector('[data-pact-lsp-custom-form]')).not.toBeNull()

    // Remote mode hides add-custom action and recheck-all button and renders read-only notice.
    rerender(
      <LocaleProvider>
        <CodeLensLanguageServicesModal
          open
          sessionId={SESSION_ID}
          projectId={PROJECT_ID}
          isRemote
          statuses={[makeServerStatus(), goStatus]}
          customServers={[]}
          reprobing={false}
          onClose={vi.fn<() => void>()}
          onReprobe={onReprobe}
          onConfigure={onConfigure}
        />
      </LocaleProvider>,
    )
    expect(container.querySelector('[data-pact-lsp-recheck-all]')).toBeNull()
    expect(container.querySelector('[data-pact-lsp-add-custom]')).toBeNull()
    expect(container.textContent).toMatch(/local|host/i)
  })

  it('F3/F5/A2: guards plain HTML from Angular toast, enforces monotonic settingsRevision, supports unmodified Save/clear project override, and preserves changedError', async () => {
    // F3: Plain .html in non-Angular workspace must NOT match angular when missing/dependencies_missing.
    expect(
      matchServerIdForPath(
        'index.html',
        [],
        [
          makeServerStatus({
            serverId: 'angular',
            displayName: 'Angular',
            availability: 'missing',
          }),
        ],
      ),
    ).toBeUndefined()
    expect(
      matchServerIdForPath(
        'index.html',
        [],
        [
          makeServerStatus({
            serverId: 'angular',
            displayName: 'Angular',
            availability: 'dependencies_missing',
          }),
        ],
      ),
    ).toBeUndefined()
    expect(
      matchServerIdForPath(
        'app.component.html',
        [],
        [
          makeServerStatus({
            serverId: 'angular',
            displayName: 'Angular',
            availability: 'untrusted_workspace',
          }),
        ],
      ),
    ).toBe('angular')

    // F3: Monotonic settingsRevision prevents stale out-of-order status responses from regressing expectedRevision.
    let pushCb: ((event: CodeIntelligenceChanged) => void) | undefined
    type StatusRes = Awaited<ReturnType<DesktopBridge['getCodeIntelligenceStatus']>>
    let resolveStaleStatus: ((value: StatusRes) => void) | undefined
    let statusCalls = 0
    window.pact = {
      ...window.pact,
      attachCodeIntelligence: vi.fn<DesktopBridge['attachCodeIntelligence']>(async () => ({
        ok: true,
        value: {
          sessionId: SESSION_ID,
          projectId: PROJECT_ID,
          workspaceGeneration: 'wg-1',
          statuses: [makeServerStatus()],
          leaseId: 'lease-1',
        },
      })),
      releaseCodeIntelligence: vi.fn<DesktopBridge['releaseCodeIntelligence']>(async () => ({
        ok: true,
        value: { released: true },
      })),
      getCodeIntelligenceStatus: vi.fn<DesktopBridge['getCodeIntelligenceStatus']>(() => {
        statusCalls += 1
        if (statusCalls === 1) {
          return new Promise<StatusRes>((resolve) => {
            resolveStaleStatus = resolve
          })
        }
        return Promise.resolve({
          ok: true as const,
          value: {
            sessionId: SESSION_ID,
            projectId: PROJECT_ID,
            workspaceGeneration: 'wg-1',
            statuses: [makeServerStatus()],
            settingsRevision: 5,
            customServers: [],
          },
        })
      }),
      onCodeIntelligenceChanged: vi.fn<DesktopBridge['onCodeIntelligenceChanged']>((cb) => {
        pushCb = cb
        return () => {
          pushCb = undefined
        }
      }),
      configureCodeIntelligenceServer: vi.fn<DesktopBridge['configureCodeIntelligenceServer']>(
        async (input) => ({
          ok: true,
          value: {
            revision: input.expectedRevision + 1,
            statuses: [makeServerStatus()],
            customServers: [],
          },
        }),
      ),
    }

    const hook = renderHook(() =>
      useCodeIntelligence({
        enabled: true,
        sessionId: SESSION_ID,
        projectId: PROJECT_ID,
        documents: [],
      }),
    )
    await waitFor(() => expect(hook.result.current.leaseId).toBe('lease-1'))
    act(() => {
      pushCb?.({ type: 'code-intelligence.changed', settingsRevision: 5 })
    })
    await waitFor(() => expect(hook.result.current.settingsRevision).toBe(5))
    // Resolve stale earlier status response (revision 1) -> must NOT regress from 5!
    await act(async () => {
      resolveStaleStatus?.({
        ok: true,
        value: {
          sessionId: SESSION_ID,
          projectId: PROJECT_ID,
          workspaceGeneration: 'wg-1',
          statuses: [makeServerStatus()],
          settingsRevision: 1,
          customServers: [],
        },
      })
    })
    expect(hook.result.current.settingsRevision).toBe(5)
    hook.unmount()

    // F5: Unmodified approval_invalidated row Save calls onConfigure; projectOnly with empty path sends clear: true.
    const onConfigure = vi.fn<() => Promise<{ ok: boolean }>>(async () => ({ ok: true }))
    const goInvalidated = makeServerStatus({
      serverId: 'go',
      displayName: 'Go (gopls)',
      availability: 'approval_invalidated',
      executablePath: '/opt/bin/gopls',
    })
    const { container, unmount } = render(
      <LocaleProvider>
        <CodeLensLanguageServicesModal
          open
          sessionId={SESSION_ID}
          projectId={PROJECT_ID}
          isRemote={false}
          statuses={[goInvalidated]}
          customServers={[]}
          reprobing={false}
          onClose={vi.fn<() => void>()}
          onReprobe={vi.fn<() => Promise<undefined>>(async () => undefined)}
          onConfigure={onConfigure}
        />
      </LocaleProvider>,
    )
    fireEvent.click(container.querySelector('[data-pact-lsp-save="go"]')!)
    await waitFor(() => {
      expect(onConfigure).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'set_builtin_override',
          serverId: 'go',
          executablePath: '/opt/bin/gopls',
        }),
      )
    })
    const execInput = container.querySelector<HTMLInputElement>('[data-pact-lsp-exec-input="go"]')!
    fireEvent.change(execInput, { target: { value: '' } })
    const checkboxes = container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
    const projectOnlyCheckbox = checkboxes[checkboxes.length - 1]!
    fireEvent.click(projectOnlyCheckbox)
    fireEvent.click(container.querySelector('[data-pact-lsp-save="go"]')!)
    await waitFor(() => {
      expect(onConfigure).toHaveBeenLastCalledWith(
        expect.objectContaining({
          action: 'set_project_override',
          serverId: 'go',
          clear: true,
        }),
      )
    })
    unmount()

    // A2: Explorer rail does NOT auto-switch away from Changed tab when changedError is present.
    const rail = render(
      <LocaleProvider>
        <CodeReviewExplorerRail
          sessionId={SESSION_ID}
          projectId={PROJECT_ID}
          scopeRootLabel="demo"
          changedFiles={[]}
          changedLoading={false}
          changedError="Git diff failed"
          reviewedFilePaths={new Set()}
          activePath={undefined}
          commentCountByPath={new Map()}
          onSelectChangedFile={vi.fn<() => void>()}
          onSelectProjectFile={vi.fn<() => void>()}
        />
      </LocaleProvider>,
    )
    expect(rail.container.querySelector('[data-pact-cr-changed-error]')).not.toBeNull()
    rail.unmount()
  })

  it('useCodeIntelligence re-syncs docs on settingsRevision push, re-attaches on recoveryGeneration, and skips unverified configure fallback', async () => {
    let pushCb:
      | ((event: { type: 'code-intelligence.changed'; settingsRevision?: number }) => void)
      | undefined
    let leaseCounter = 0
    const initialStatus = makeServerStatus({
      serverId: 'go',
      displayName: 'Go (gopls)',
      availability: 'missing',
    })
    const updatedStatus = makeServerStatus({
      serverId: 'go',
      displayName: 'Go (gopls)',
      availability: 'available',
    })
    let statusCall = 0
    const attachCodeIntelligence = vi.fn<() => Promise<unknown>>(async () => {
      leaseCounter += 1
      return {
        ok: true as const,
        value: {
          leaseId: `lease-${leaseCounter}`,
          workspaceGeneration: 'wg-1',
          statuses: [initialStatus],
        },
      }
    })
    const releaseCodeIntelligence = vi.fn<() => Promise<unknown>>(async () => ({
      ok: true as const,
      value: undefined,
    }))
    const getCodeIntelligenceStatus = vi.fn<() => Promise<unknown>>(async () => {
      statusCall += 1
      if (statusCall === 3) {
        return { ok: false as const, error: { code: 'BUSY', message: 'busy' } }
      }
      return {
        ok: true as const,
        value: {
          sessionId: SESSION_ID,
          projectId: PROJECT_ID,
          workspaceGeneration: 'wg-1',
          statuses: [statusCall >= 2 ? updatedStatus : initialStatus],
          settingsRevision: statusCall >= 2 ? 2 : 1,
          customServers: [],
        },
      }
    })
    const syncCodeIntelligenceDocuments = vi.fn<() => Promise<unknown>>(async () => ({
      ok: true as const,
      value: { syncedPaths: ['main.go'], skippedPaths: [] },
    }))
    const configureCodeIntelligenceServer = vi.fn<() => Promise<unknown>>(async () => ({
      ok: true as const,
      value: {
        revision: 3,
        statuses: [
          makeServerStatus({
            serverId: 'other-project-server',
            displayName: 'Other Project',
            availability: 'available',
          }),
        ],
        customServers: [],
      },
    }))
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow test stub for DesktopBridge.
    window.pact = {
      attachCodeIntelligence,
      releaseCodeIntelligence,
      getCodeIntelligenceStatus,
      syncCodeIntelligenceDocuments,
      configureCodeIntelligenceServer,
      onCodeIntelligenceChanged: (cb: typeof pushCb) => {
        pushCb = cb
        return () => {
          pushCb = undefined
        }
      },
    } as unknown as DesktopBridge

    const docs = [
      { relativePath: 'main.go', expectedContentHash: 'a'.repeat(64), sourceKind: 'file' as const },
    ]
    const hook = renderHook(
      ({ recoveryGeneration }: { recoveryGeneration: number }) =>
        useCodeIntelligence({
          enabled: true,
          sessionId: SESSION_ID,
          projectId: PROJECT_ID,
          recoveryGeneration,
          documents: docs,
        }),
      { initialProps: { recoveryGeneration: 0 } },
    )
    await waitFor(() => expect(hook.result.current.leaseId).toBe('lease-1'))
    await waitFor(() => expect(syncCodeIntelligenceDocuments).toHaveBeenCalledTimes(1))

    // Remote settingsRevision push triggers status refresh AND document re-sync
    act(() => {
      pushCb?.({ type: 'code-intelligence.changed', settingsRevision: 2 })
    })
    await waitFor(() => expect(syncCodeIntelligenceDocuments).toHaveBeenCalledTimes(2))
    expect(hook.result.current.statuses[0]?.availability).toBe('available')

    // Post-configure status refresh failure must NOT adopt unverified fallback payload
    await act(async () => {
      await hook.result.current.configure({
        action: 'set_builtin_override',
        serverId: 'go',
        enabled: true,
      })
    })
    expect(hook.result.current.statuses.some((s) => s.serverId === 'other-project-server')).toBe(
      false,
    )

    // Utility recoveryGeneration bump cleanly releases old lease and re-attaches
    hook.rerender({ recoveryGeneration: 1 })
    await waitFor(() => expect(hook.result.current.leaseId).toBe('lease-2'))
    expect(releaseCodeIntelligence).toHaveBeenCalledWith({ leaseId: 'lease-1' })
    hook.unmount()
  })

  it('buildHighlightedSearchPreview highlights normal, indented, long-windowed, and regex-special matches accurately', () => {
    const simple = buildHighlightedSearchPreview(
      '    readonly identity: RemoteClientIdentity',
      23,
      43,
      'RemoteClientIdentity',
    )
    expect(simple.match).toBe('RemoteClientIdentity')
    expect(simple.before.startsWith('…')).toBe(true)

    // Ripgrep 160-char backtrack window on a long single line (character=210 -> local offset=160)
    const longPrefix = 'a'.repeat(160)
    const windowed = buildHighlightedSearchPreview(
      `${longPrefix}findMe(x + y)${'z'.repeat(20)}`,
      210,
      223,
      'findMe(x + y)',
    )
    expect(windowed.match).toBe('findMe(x + y)')
    expect(windowed.before.length).toBeLessThanOrEqual(14)
    expect(windowed.after).toContain('z')
  })

  it('resolveCodeReviewStageState handles non-code rich previews while preserving Code Trail, line-jump, and Angular HTML defaults', () => {
    // Untouched Markdown defaults to preview
    const mdUntouched = resolveCodeReviewStageState({
      path: 'docs/README.md',
      content: '# Hello\n',
      lineCount: 1,
      isChangedFile: false,
      effectiveMode: 'file',
      manualViewMode: undefined,
      hasLineOrTrailAnchor: false,
      hasActiveDependencyTab: false,
      binaryFallbackFile: undefined,
      hasFileError: false,
      isFileLoading: false,
    })
    expect(mdUntouched.uiViewMode).toBe('preview')
    expect(mdUntouched.activeRichStageKind).toBe('markdown')
    expect(mdUntouched.isRichPreviewActive).toBe(true)
    expect(mdUntouched.previewSummary).toContain('Markdown')

    // Code Trail or explicit line jump forces Code mode even on Markdown (R03)
    const mdTrailAnchored = resolveCodeReviewStageState({
      path: 'docs/README.md',
      content: '# Hello\n',
      lineCount: 1,
      isChangedFile: false,
      effectiveMode: 'file',
      manualViewMode: undefined,
      hasLineOrTrailAnchor: true,
      hasActiveDependencyTab: false,
      binaryFallbackFile: undefined,
      hasFileError: false,
      isFileLoading: false,
    })
    expect(mdTrailAnchored.uiViewMode).toBe('file')
    expect(mdTrailAnchored.activeRichStageKind).toBeUndefined()

    // Untouched HTML defaults to Code to protect Angular *.component.html LSP (R06)
    const ngHtml = resolveCodeReviewStageState({
      path: 'src/app/banner.component.html',
      content: '<div>{{ title }}</div>',
      isChangedFile: false,
      effectiveMode: 'file',
      manualViewMode: undefined,
      hasLineOrTrailAnchor: false,
      hasActiveDependencyTab: false,
      binaryFallbackFile: undefined,
      hasFileError: false,
      isFileLoading: false,
    })
    expect(ngHtml.uiViewMode).toBe('file')
    expect(ngHtml.richCaps.canPreviewText).toBe(true)
    expect(ngHtml.activeRichStageKind).toBeUndefined()

    // Raster images (untouched & deleted) resolve to image / deleted-image stages
    const imgAdded = resolveCodeReviewStageState({
      path: 'assets/logo.png',
      content: '',
      changeKind: 'added',
      isChangedFile: true,
      effectiveMode: 'diff',
      manualViewMode: undefined,
      hasLineOrTrailAnchor: false,
      hasActiveDependencyTab: false,
      binaryFallbackFile: undefined,
      hasFileError: false,
      isFileLoading: false,
      imageMeta: '480 × 280 · PNG · 3.5 KB',
    })
    expect(imgAdded.activeRichStageKind).toBe('image')
    expect(imgAdded.previewSummary).toBe('480 × 280 · PNG · 3.5 KB')

    const imgDeleted = resolveCodeReviewStageState({
      path: 'assets/old.webp',
      content: '',
      changeKind: 'deleted',
      isChangedFile: true,
      effectiveMode: 'diff',
      manualViewMode: undefined,
      hasLineOrTrailAnchor: false,
      hasActiveDependencyTab: false,
      binaryFallbackFile: undefined,
      hasFileError: false,
      isFileLoading: false,
    })
    expect(imgDeleted.activeRichStageKind).toBe('deleted-image')

    // F3: literal filesystem paths containing `#` or `?` are classified accurately
    const hashPng = resolveCodeReviewStageState({
      path: 'assets/photo#1.png',
      content: '',
      isChangedFile: false,
      effectiveMode: 'file',
      manualViewMode: undefined,
      hasLineOrTrailAnchor: false,
      hasActiveDependencyTab: false,
      binaryFallbackFile: undefined,
      hasFileError: false,
      isFileLoading: false,
    })
    expect(hashPng.richCaps.isRasterImage).toBe(true)
    expect(hashPng.activeRichStageKind).toBe('image')

    const falsePositiveJson = resolveCodeReviewStageState({
      path: 'fixtures/logo.png#meta.json',
      content: '{"ok":true}',
      isChangedFile: false,
      effectiveMode: 'file',
      manualViewMode: undefined,
      hasLineOrTrailAnchor: false,
      hasActiveDependencyTab: false,
      binaryFallbackFile: undefined,
      hasFileError: false,
      isFileLoading: false,
    })
    expect(falsePositiveJson.richCaps.isRasterImage).toBe(false)
    expect(falsePositiveJson.activeRichStageKind).toBeUndefined()

    // F4: deleted .md/.svg/.html files disable rich preview toggle
    const deletedMd = resolveCodeReviewStageState({
      path: 'docs/removed.md',
      content: '',
      changeKind: 'deleted',
      isChangedFile: true,
      effectiveMode: 'diff',
      manualViewMode: undefined,
      hasLineOrTrailAnchor: false,
      hasActiveDependencyTab: false,
      binaryFallbackFile: undefined,
      hasFileError: false,
      isFileLoading: false,
    })
    expect(deletedMd.richCaps.canPreviewText).toBe(false)
    expect(deletedMd.activeRichStageKind).toBeUndefined()
  })

  it('F7 & A2: syncs SVG preview theme across stage transitions and hides status flyout in rich preview', () => {
    const prevTheme = document.documentElement.dataset.theme
    try {
      document.documentElement.dataset.theme = 'light'
      const svgFile = {
        sessionId: SESSION_ID,
        relativePath: 'assets/icon.svg',
        content:
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="currentColor"/></svg>',
        contentHash: CONTENT_HASH,
        lineCount: 1,
        updatedAt: '2026-12-30T00:00:00.000Z',
      }
      const noop = vi.fn<() => void>()
      const { rerender, container } = render(
        <LocaleProvider>
          <CodeReviewRichPreviewStage
            kind="deleted-image"
            path="assets/old.png"
            sessionId={SESSION_ID}
            refreshNonce={0}
            htmlViewport="desktop"
            onOpenWorkspaceFile={noop}
            onSwitchToCode={noop}
            onImageMetaChange={noop}
            onNotice={noop}
            onToast={noop}
          />
        </LocaleProvider>,
      )
      // Flip document theme while another rich stage is active, then switch to SVG
      document.documentElement.dataset.theme = 'dark'
      rerender(
        <LocaleProvider>
          <CodeReviewRichPreviewStage
            kind="svg"
            path="assets/icon.svg"
            sessionId={SESSION_ID}
            refreshNonce={0}
            file={svgFile}
            htmlViewport="desktop"
            onOpenWorkspaceFile={noop}
            onSwitchToCode={noop}
            onImageMetaChange={noop}
            onNotice={noop}
            onToast={noop}
          />
        </LocaleProvider>,
      )
      expect(container.querySelector('[data-pact-cr-svg-stage] > div:last-child svg')).toBeNull()
      const imgEl = container.querySelector<HTMLImageElement>('[data-pact-cr-svg-stage] img')
      expect(imgEl).not.toBeNull()
      const src = imgEl?.getAttribute('src') ?? ''
      expect(src.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true)
      const decodedSvg = decodeURIComponent(src.slice('data:image/svg+xml;charset=utf-8,'.length))
      // Dark theme sets Pact Midnight Slate foreground (#f2f7fb) on the sanitized SVG root
      expect(decodedSvg).toContain('#f2f7fb')

      // R09: adversarial root attributes cannot inject an inline <svg> or clobber parent DOM IDs/classes
      const adversarialSvgFile: ProjectFile = {
        ...svgFile,
        relativePath: 'assets/adversarial.svg',
        content:
          '<svg xmlns="http://www.w3.org/2000/svg" id="root" class="fixed inset-0 z-50 !max-w-none" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>',
      }
      rerender(
        <LocaleProvider>
          <CodeReviewRichPreviewStage
            kind="svg"
            path="assets/adversarial.svg"
            sessionId={SESSION_ID}
            refreshNonce={1}
            file={adversarialSvgFile}
            htmlViewport="desktop"
            onOpenWorkspaceFile={noop}
            onSwitchToCode={noop}
            onImageMetaChange={noop}
            onNotice={noop}
            onToast={noop}
          />
        </LocaleProvider>,
      )
      expect(
        container.querySelectorAll('[data-pact-cr-svg-stage] > div:last-child svg'),
      ).toHaveLength(0)
      expect(container.querySelector('[data-pact-cr-svg-stage] [id="root"]')).toBeNull()
      expect(container.querySelector('[data-pact-cr-svg-stage] img')).not.toBeNull()
    } finally {
      if (prevTheme === undefined) delete document.documentElement.dataset.theme
      else document.documentElement.dataset.theme = prevTheme
    }

    // A2: status bar hides LSP flyout when transitioning into rich preview
    const statusProps = {
      languageLabel: 'TypeScript',
      cursorPosition: { line: 1, column: 1 },
      activeServer: makeServerStatus(),
      isRemote: false,
      reprobing: false,
      toastDismissed: true,
      onDismissToast: vi.fn<() => void>(),
      onRestartServer: vi.fn<() => void>(),
      onRecheckServer: vi.fn<() => void>(),
      onTrustWorkspace: vi.fn<() => void>(),
      onOpenLanguageServices: vi.fn<() => void>(),
    }
    const statusRender = render(
      <LocaleProvider>
        <CodeReviewStatusBar {...statusProps} isRichPreview={false} />
      </LocaleProvider>,
    )
    fireEvent.click(statusRender.container.querySelector('[data-pact-code-status-language]')!)
    expect(statusRender.container.querySelector('[data-pact-code-status-flyout]')).not.toBeNull()
    statusRender.rerender(
      <LocaleProvider>
        <CodeReviewStatusBar {...statusProps} isRichPreview previewSummary="SVG · 118 B" />
      </LocaleProvider>,
    )
    expect(statusRender.container.querySelector('[data-pact-code-status-flyout]')).toBeNull()
  })

  it('CodeReviewWalkthroughBar exposes Language Services… in display options popover and invokes callback', () => {
    const onOpenLanguageServices = vi.fn<() => void>()
    const noop = vi.fn<() => void>()
    const { container } = render(
      <LocaleProvider>
        <CodeReviewWalkthroughBar
          activePath="src/app.ts"
          isChangedFile={false}
          fileAccepted={false}
          currentHunkIndex={0}
          totalHunks={0}
          viewMode="file"
          renderSideBySide={false}
          foldUnchanged={false}
          rejecting={false}
          onPrevHunk={noop}
          onNextHunk={noop}
          onAcceptFile={noop}
          onRejectFile={noop}
          onViewModeChange={noop}
          onToggleSplit={noop}
          onToggleFold={noop}
          onRefresh={noop}
          onOpenLanguageServices={onOpenLanguageServices}
        />
      </LocaleProvider>,
    )

    fireEvent.click(container.querySelector('[data-pact-cr-view-options-btn]')!)
    const menuBtn = container.querySelector('[data-pact-cr-open-language-services]')
    expect(menuBtn).not.toBeNull()
    fireEvent.click(menuBtn!)
    expect(onOpenLanguageServices).toHaveBeenCalledTimes(1)
  })

  it('CodeLensLanguageServicesModal auto-reprobes on open and window focus, hides install banner when detected, and exposes Re-detect + TS 5.9 badge + Java card', async () => {
    const onReprobe = vi.fn<
      (options?: {
        readonly serverId?: string | undefined
        readonly refreshPath?: boolean | undefined
        readonly restart?: boolean | undefined
        readonly testHandshake?: boolean | undefined
      }) => Promise<undefined>
    >(async () => undefined)
    const onConfigure = vi.fn<() => Promise<{ ok: boolean }>>(async () => ({ ok: true }))

    const statuses: CodeServerStatus[] = [
      makeServerStatus({ serverId: 'typescript', engineKind: 'ts-legacy' }),
      makeServerStatus({
        serverId: 'angular',
        displayName: 'Angular',
        availability: 'dependencies_missing',
        phase: 'idle',
        executablePath: '/opt/homebrew/bin/ngserver',
        nodeExecutablePath: '/opt/homebrew/bin/node',
      }),
      makeServerStatus({
        serverId: 'python',
        displayName: 'Python',
        availability: 'missing',
        phase: 'idle',
      }),
      makeServerStatus({
        serverId: 'java',
        displayName: 'Java',
        availability: 'missing',
        phase: 'idle',
        compatibilityIssue: 'jdk_missing',
      }),
    ]

    const { container } = render(
      <LocaleProvider>
        <CodeLensLanguageServicesModal
          open
          sessionId={SESSION_ID}
          projectId={PROJECT_ID}
          isRemote={false}
          platform="darwin"
          statuses={statuses}
          customServers={[]}
          reprobing={false}
          onClose={vi.fn<() => void>()}
          onReprobe={onReprobe}
          onConfigure={onConfigure}
        />
      </LocaleProvider>,
    )

    // Auto-reprobes on modal open with refreshPath: true
    expect(onReprobe).toHaveBeenCalledWith({ refreshPath: true })
    // TypeScript shows Built-in · TS 5.9 badge
    expect(
      container.querySelector('[data-pact-lsp-engine-badge="ts-legacy"]')?.textContent,
    ).toContain('TS 5.9')
    // Angular has executablePath detected -> install banner hidden, contextual hint + Re-detect visible!
    expect(container.querySelector('[data-pact-lsp-install-banner="angular"]')).toBeNull()
    expect(container.querySelector('[data-pact-lsp-compat-hint="angular"]')).not.toBeNull()
    expect(
      container.querySelector<HTMLInputElement>('[data-pact-lsp-exec-input="angular"]')?.value,
    ).toBe('/opt/homebrew/bin/ngserver')
    // Python shows npm install -g pyright, Java shows brew install jdtls + jdk_missing hint
    expect(
      container.querySelector('[data-pact-lsp-install-banner="python"]')?.textContent,
    ).toContain('npm install -g pyright')
    expect(container.querySelector('[data-pact-lsp-install-banner="java"]')?.textContent).toContain(
      'brew install jdtls',
    )
    expect(container.querySelector('[data-pact-lsp-compat-hint="java"]')).not.toBeNull()

    // Per-card Re-detect triggers targeted refreshPath: true
    onReprobe.mockClear()
    fireEvent.click(container.querySelector('[data-pact-lsp-redetect="angular"]')!)
    expect(onReprobe).toHaveBeenCalledWith({ serverId: 'angular', refreshPath: true })
  })

  it('CodeLensLanguageServicesModal keeps TypeScript Node recovery controls visible on approval_invalidated without compatibilityIssue, and mergeCodeServerStatuses clears stale compatibilityIssue', async () => {
    const onConfigure = vi.fn<() => Promise<{ ok: boolean }>>(async () => ({ ok: true }))
    const { container } = render(
      <LocaleProvider>
        <CodeLensLanguageServicesModal
          open
          sessionId={SESSION_ID}
          projectId={PROJECT_ID}
          isRemote={false}
          platform="darwin"
          statuses={[
            makeServerStatus({
              serverId: 'typescript',
              availability: 'approval_invalidated',
              phase: 'idle',
            }),
          ]}
          customServers={[]}
          reprobing={false}
          onClose={vi.fn<() => void>()}
          onReprobe={vi.fn<() => Promise<undefined>>(async () => undefined)}
          onConfigure={onConfigure}
        />
      </LocaleProvider>,
    )

    // Recovery Node input & Save button must be rendered so user can clear/re-approve stale pin!
    expect(container.querySelector('[data-pact-lsp-node-input="typescript"]')).not.toBeNull()
    fireEvent.click(container.querySelector('[data-pact-lsp-save="typescript"]')!)
    await waitFor(() => {
      expect(onConfigure).toHaveBeenCalledWith({
        action: 'set_builtin_override',
        serverId: 'typescript',
        clearNodeExecutablePath: true,
      })
    })

    // mergeCodeServerStatuses clears stale compatibilityIssue on newer ready push while preserving host paths
    const merged = mergeCodeServerStatuses(
      [
        makeServerStatus({
          serverId: 'typescript',
          availability: 'builtin',
          phase: 'idle',
          engineKind: 'tsgo',
          compatibilityIssue: 'node_missing',
          executablePath: '/bundled/tsc',
        }),
      ],
      [
        makeServerStatus({
          serverId: 'typescript',
          availability: 'builtin',
          phase: 'ready',
          engineKind: 'ts-legacy',
          serverGeneration: 'gen-2',
        }),
      ],
    )
    expect(merged[0]?.engineKind).toBe('ts-legacy')
    expect(merged[0]?.compatibilityIssue).toBeUndefined()
    expect(merged[0]?.executablePath).toBe('/bundled/tsc')
  })

  it('useCodeReviewWorkbench tracks VS Code 1:1 origin-line anchors, >=10 line jumps, intra-file jumps, and bidirectional workspace <-> dependency navigation', () => {
    const { result } = renderHook(
      () =>
        useCodeReviewWorkbench({
          sessionId: SESSION_ID,
          projectId: PROJECT_ID,
          activeHostKey: 'local',
          enabled: true,
          draftComments: [],
          commentsRevision: 0,
          onNotice: vi.fn<() => void>(),
          onToast: vi.fn<() => void>(),
        }),
      { wrapper: LocaleProvider },
    )

    // Open File A at line 1, scroll down to line 26, record origin, then jump to File B line 4
    act(() => {
      result.current.openFile('src/a.ts', { line: 1, pushHistory: true })
    })
    act(() => {
      result.current.recordNavigationOrigin?.({
        kind: 'workspace',
        path: 'src/a.ts',
        line: 26,
        column: 48,
      })
      result.current.openFile('src/b.ts', { line: 4, column: 3, pushHistory: true })
    })
    // From File B line 4, jump to external dependency tab (primeng/api/index.d.ts line 1)
    act(() => {
      result.current.recordNavigationOrigin?.({
        kind: 'workspace',
        path: 'src/b.ts',
        line: 4,
        column: 25,
      })
      result.current.pushNavigationEntry?.({
        kind: 'dependency',
        tabId: 'dep:primeng',
        targetId: 'primeng',
        displayName: 'index.d.ts',
        packageLabel: 'primeng/api',
        languageId: 'typescript',
        line: 1,
        column: 18,
      })
    })

    expect(result.current.canGoBack).toBe(true)
    expect(result.current.canGoForward).toBe(false)

    // Back 1: primeng -> src/b.ts line 4
    let back1: ReturnType<typeof result.current.goBack> = undefined
    act(() => {
      back1 = result.current.goBack()
    })
    expect(back1).toMatchObject({ kind: 'workspace', path: 'src/b.ts', line: 4, column: 25 })
    expect(result.current.activePath).toBe('src/b.ts')
    expect(result.current.activeLocation?.lineStart).toBe(4)

    // Back 2: src/b.ts -> src/a.ts origin line 26 (appended because |26 - 1| >= 10!)
    let back2: ReturnType<typeof result.current.goBack> = undefined
    act(() => {
      back2 = result.current.goBack()
    })
    expect(back2).toMatchObject({ kind: 'workspace', path: 'src/a.ts', line: 26, column: 48 })
    expect(result.current.activePath).toBe('src/a.ts')
    expect(result.current.activeLocation?.lineStart).toBe(26)

    // Back 3: src/a.ts line 26 -> src/a.ts initial line 1
    let back3: ReturnType<typeof result.current.goBack> = undefined
    act(() => {
      back3 = result.current.goBack()
    })
    expect(back3).toMatchObject({ kind: 'workspace', path: 'src/a.ts', line: 1 })

    // Forward all the way back to external dependency tab!
    let fwd3: ReturnType<typeof result.current.goForward> = undefined
    act(() => {
      result.current.goForward()
      result.current.goForward()
      fwd3 = result.current.goForward()
    })
    expect(fwd3).toMatchObject({
      kind: 'dependency',
      tabId: 'dep:primeng',
      targetId: 'primeng',
      line: 1,
    })
    expect(result.current.canGoForward).toBe(false)
  })

  it('resolveCodeServerPresentation distinguishes initializing, ready, idle, failed, and warning states uniformly across en and zh-Hans', async () => {
    await preloadLocaleCatalog('zh-Hans')
    const enRuntime = createI18n('en')
    const zhRuntime = createI18n('zh-Hans')

    const init = resolveCodeServerPresentation(
      {
        serverId: 'typescript',
        displayName: 'TypeScript',
        availability: 'builtin',
        phase: 'initializing',
      },
      enRuntime.t,
    )
    expect(init).toEqual({ kind: 'initializing', label: 'Initializing…' })

    const initZh = resolveCodeServerPresentation(
      {
        serverId: 'typescript',
        displayName: 'TypeScript',
        availability: 'builtin',
        phase: 'initializing',
      },
      zhRuntime.t,
    )
    expect(initZh).toEqual({ kind: 'initializing', label: '初始化中…' })

    const failed = resolveCodeServerPresentation(
      {
        serverId: 'typescript',
        displayName: 'TypeScript',
        availability: 'builtin',
        phase: 'failed',
      },
      enRuntime.t,
    )
    expect(failed).toEqual({ kind: 'failed', label: 'Failed' })
    expect(
      formatServerStateLabel(
        {
          serverId: 'typescript',
          displayName: 'TypeScript',
          availability: 'builtin',
          phase: 'failed',
        },
        zhRuntime.t,
      ),
    ).toBe('启动失败')

    const idleBuiltin = resolveCodeServerPresentation(
      {
        serverId: 'typescript',
        displayName: 'TypeScript',
        availability: 'builtin',
        phase: 'idle',
      },
      enRuntime.t,
    )
    expect(idleBuiltin).toEqual({ kind: 'idle', label: 'Built-in' })

    const ready = resolveCodeServerPresentation(
      {
        serverId: 'typescript',
        displayName: 'TypeScript',
        availability: 'builtin',
        phase: 'ready',
      },
      enRuntime.t,
    )
    expect(ready).toEqual({ kind: 'ready', label: 'Ready' })
  })

  it('CodeReviewStatusBar renders inline Initializing pill and settles cleanly to language label on ready', async () => {
    await preloadLocaleCatalog('zh-Hans')
    const prevPact = window.pact
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow test stub for initialLocale.
    window.pact = { initialLocale: 'zh-Hans' } as unknown as DesktopBridge
    try {
      const view = render(
        <LocaleProvider>
          <CodeReviewStatusBar
            languageLabel="TypeScript"
            cursorPosition={{ line: 5, column: 12 }}
            activeServer={{
              serverId: 'typescript',
              displayName: 'TypeScript',
              availability: 'builtin',
              phase: 'initializing',
            }}
            isRemote={false}
            reprobing={false}
            toastDismissed={false}
            onDismissToast={() => undefined}
            onRestartServer={() => undefined}
            onRecheckServer={() => undefined}
            onTrustWorkspace={() => undefined}
            onOpenLanguageServices={() => undefined}
          />
        </LocaleProvider>,
      )
      const pill = view.container.querySelector('[data-pact-code-status-language]')
      expect(pill?.getAttribute('data-pact-code-status-phase')).toBe('initializing')
      expect(pill?.textContent).toContain('TypeScript · 初始化中…')
      view.unmount()
    } finally {
      window.pact = prevPact
    }
  })

  it('useCodeIntelligence preserves concurrent ready/failed pushes across in-flight reprobe, drains multi-pass dirty revisions, and never resurrects deleted custom servers', async () => {
    const listeners: Array<(event: CodeIntelligenceChanged) => void> = []
    let resolveReprobe!: (value: unknown) => void
    let statusCallCount = 0
    const statusResolvers: Array<(value: unknown) => void> = []

    const prevPact = window.pact
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow test stub for DesktopBridge.
    window.pact = {
      attachCodeIntelligence: vi.fn<() => Promise<unknown>>(async () => ({
        ok: true,
        value: {
          leaseId: 'lease-r1',
          sessionId: 'sess-r1',
          projectId: 'proj-r1',
          workspaceGeneration: 'wg-1',
          statuses: [
            {
              serverId: 'typescript',
              displayName: 'TypeScript',
              availability: 'builtin',
              phase: 'initializing',
            },
          ],
        },
      })),
      releaseCodeIntelligence: vi.fn<() => Promise<unknown>>(async () => ({
        ok: true,
        value: { released: true },
      })),
      getCodeIntelligenceStatus: vi.fn<() => Promise<unknown>>(() => {
        statusCallCount += 1
        return new Promise((resolve) => {
          statusResolvers.push(resolve)
        })
      }),
      reprobeCodeIntelligenceServer: vi.fn<() => Promise<unknown>>(
        () =>
          new Promise((resolve) => {
            resolveReprobe = resolve
          }),
      ),
      syncCodeIntelligenceDocuments: vi.fn<() => Promise<unknown>>(async () => ({
        ok: true,
        value: { synced: [], unsupported: [] },
      })),
      onCodeIntelligenceChanged: vi.fn<
        (cb: (event: CodeIntelligenceChanged) => void) => () => void
      >((cb) => {
        listeners.push(cb)
        return () => {
          const idx = listeners.indexOf(cb)
          if (idx >= 0) listeners.splice(idx, 1)
        }
      }),
    } as unknown as DesktopBridge

    try {
      const { result, unmount } = renderHook(() =>
        useCodeIntelligence({
          enabled: true,
          sessionId: 'sess-r1',
          projectId: 'proj-r1',
          documents: [],
        }),
      )

      // Wait for attach -> pass 0 status fetch to be in flight
      await waitFor(() => expect(statusCallCount).toBe(1))

      // During pass 0: rev 1 arrives (dirties pass 0 -> triggers pass 1) AND a deleted custom server emits a push
      act(() => {
        for (const cb of listeners) {
          cb({
            type: 'code-intelligence.changed',
            sessionId: 'sess-r1',
            projectId: 'proj-r1',
            workspaceGeneration: 'wg-1',
            statuses: [
              {
                serverId: 'deleted-custom',
                displayName: 'Deleted Custom',
                availability: 'available',
                phase: 'ready',
              },
            ],
          })
          cb({
            type: 'code-intelligence.changed',
            sessionId: 'sess-r1',
            projectId: 'proj-r1',
            settingsRevision: 1,
          })
        }
      })

      // Resolve pass 0 with stale rev 0 (discarded, triggers pass 1)
      await act(async () => {
        statusResolvers[0]!({
          ok: true,
          value: {
            sessionId: 'sess-r1',
            projectId: 'proj-r1',
            workspaceGeneration: 'wg-1',
            settingsRevision: 0,
            statuses: [
              {
                serverId: 'typescript',
                displayName: 'TypeScript',
                availability: 'builtin',
                phase: 'initializing',
              },
            ],
            customServers: [],
          },
        })
      })

      await waitFor(() => expect(statusCallCount).toBe(2))

      // During pass 1: rapid rev 2 arrives (would have been dropped with pass < 1 cap!)
      act(() => {
        for (const cb of listeners) {
          cb({
            type: 'code-intelligence.changed',
            sessionId: 'sess-r1',
            projectId: 'proj-r1',
            settingsRevision: 2,
          })
        }
      })

      // Resolve pass 1 with rev 1 (discarded -> must drain dirty pass 2!)
      await act(async () => {
        statusResolvers[1]!({
          ok: true,
          value: {
            sessionId: 'sess-r1',
            projectId: 'proj-r1',
            workspaceGeneration: 'wg-1',
            settingsRevision: 1,
            statuses: [
              {
                serverId: 'typescript',
                displayName: 'TypeScript',
                availability: 'builtin',
                phase: 'initializing',
              },
            ],
            customServers: [],
          },
        })
      })

      await waitFor(() => expect(statusCallCount).toBe(3))

      // Resolve pass 2 with rev 2 (without deleted-custom -> deleted-custom must NOT be resurrected!)
      await act(async () => {
        statusResolvers[2]!({
          ok: true,
          value: {
            sessionId: 'sess-r1',
            projectId: 'proj-r1',
            workspaceGeneration: 'wg-1',
            settingsRevision: 2,
            statuses: [
              {
                serverId: 'typescript',
                displayName: 'TypeScript',
                availability: 'builtin',
                phase: 'initializing',
              },
            ],
            customServers: [],
          },
        })
      })

      expect(result.current.settingsRevision).toBe(2)
      expect(result.current.statuses.some((s) => s.serverId === 'deleted-custom')).toBe(false)

      // Now start reprobe({ refreshPath: true }); while in flight, a push transitions typescript -> 'ready'!
      let reprobePromise!: Promise<unknown>
      act(() => {
        reprobePromise = result.current.reprobe({ refreshPath: true })
      })
      act(() => {
        for (const cb of listeners) {
          cb({
            type: 'code-intelligence.changed',
            sessionId: 'sess-r1',
            projectId: 'proj-r1',
            workspaceGeneration: 'wg-1',
            statuses: [
              {
                serverId: 'typescript',
                displayName: 'TypeScript',
                availability: 'builtin',
                phase: 'ready',
              },
            ],
          })
        }
      })
      // Reprobe returns stale 'initializing' -> must preserve concurrent 'ready' push!
      await act(async () => {
        resolveReprobe({
          ok: true,
          value: {
            statuses: [
              {
                serverId: 'typescript',
                displayName: 'TypeScript',
                availability: 'builtin',
                phase: 'initializing',
              },
            ],
          },
        })
        await reprobePromise
      })

      expect(result.current.statuses.find((s) => s.serverId === 'typescript')?.phase).toBe('ready')
      unmount()
    } finally {
      window.pact = prevPact
    }
  })
})
