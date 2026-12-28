// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { StrictMode, useLayoutEffect } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  DesktopBridge,
  ProjectScript,
  TerminalOutputEvent,
  TerminalStateEvent,
  TerminalSummary,
} from '@pact/contracts'

import { createI18n } from '@pact/i18n'

import type { ComposerEditorHandle } from '../conversation/ComposerEditor'

import { LocaleProvider } from '../../i18n/LocaleProvider'
import { replaceComposerDocument, type ComposerDocument } from '../conversation/composer-document'
import { appendTextToComposerEditor } from '../conversation/conversation-view-helpers'
import {
  formatTerminalFailureDraft,
  ProjectScriptsModal,
  ProjectScriptsSplitButton,
  selectPrimaryProjectScript,
  useProjectScripts,
  type ProjectScriptsController,
} from './ProjectScriptsControl'
import { TerminalPanel } from './TerminalPanel'
import { useWorkspaceTerminals, type TerminalScriptRunInfo } from './useWorkspaceTerminals'

vi.mock('./terminal-view-cache', () => ({
  attachTerminalViewToSlot: vi.fn<() => void>(),
  detachTerminalView: vi.fn<() => void>(),
  disposeProjectTerminalViews: vi.fn<() => void>(),
  disposeTerminalView: vi.fn<() => void>(),
  fitAndResizeTerminalView: vi.fn<() => void>(),
  focusTerminalView: vi.fn<() => void>(),
  resyncCachedTerminalView: vi.fn<() => void>(),
  updateCachedTerminalSummary: vi.fn<() => void>(),
}))

if (typeof globalThis.ResizeObserver === 'undefined') {
  class StubResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  Reflect.set(globalThis, 'ResizeObserver', StubResizeObserver)
}
if (typeof Element !== 'undefined' && typeof Element.prototype.getAnimations !== 'function') {
  Reflect.set(Element.prototype, 'getAnimations', () => [])
}
if (typeof Element !== 'undefined' && typeof Element.prototype.animate !== 'function') {
  Reflect.set(Element.prototype, 'animate', () => ({
    addEventListener() {},
    removeEventListener() {},
    cancel() {},
  }))
}

function makeScript(overrides: Partial<ProjectScript> = {}): ProjectScript {
  const now = '2026-12-08T00:00:00.000Z'
  return {
    id: overrides.id ?? '11111111-1111-4111-8111-111111111111',
    projectId: overrides.projectId ?? 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    name: overrides.name ?? 'Check',
    command: overrides.command ?? 'pnpm check',
    icon: overrides.icon ?? 'lint',
    sortOrder: overrides.sortOrder ?? 0,
    lastUsedAt: overrides.lastUsedAt ?? null,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
  }
}

function makeTerminal(overrides: Partial<TerminalSummary> = {}): TerminalSummary {
  return {
    id: overrides.id ?? '22222222-2222-4222-8222-222222222222',
    projectId: overrides.projectId ?? 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    index: overrides.index ?? 1,
    title: overrides.title ?? 'Check',
    shell: overrides.shell ?? 'zsh',
    cwd: overrides.cwd ?? '/tmp/project',
    state: overrides.state ?? 'running',
    hasActiveChild: overrides.hasActiveChild ?? false,
    childCount: overrides.childCount ?? 0,
    foregroundCommand: overrides.foregroundCommand ?? null,
    exitCode: overrides.exitCode ?? null,
    exitSignal: overrides.exitSignal ?? null,
    cols: overrides.cols ?? 80,
    rows: overrides.rows ?? 24,
    seq: overrides.seq ?? 1,
    inputEpoch: overrides.inputEpoch ?? 1,
    inputModes: overrides.inputModes ?? { bracketedPaste: false, applicationCursor: false },
    ...overrides,
  }
}

function withLocale(node: React.ReactElement): React.ReactElement {
  return <LocaleProvider>{node}</LocaleProvider>
}

function ProjectScriptsProbe({ projectId }: { projectId: string }): React.JSX.Element {
  const ctrl = useProjectScripts(projectId)
  return (
    <div data-names={ctrl.scripts.map((s) => s.name).join(',')}>
      <button
        type="button"
        data-probe-save
        onClick={() =>
          void ctrl.saveScript({ name: 'NewCmd', command: 'pnpm build', icon: 'build' })
        }
      >
        Save
      </button>
    </div>
  )
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('M4-3 Project Quick Scripts UI', () => {
  it('selects most recently used script as primary, falling back to sortOrder', () => {
    const first = makeScript({
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Check',
      sortOrder: 0,
      lastUsedAt: null,
    })
    const second = makeScript({
      id: '11111111-1111-4111-8111-111111111112',
      name: 'Test',
      sortOrder: 1,
      lastUsedAt: '2026-12-08T01:00:00.000Z',
    })
    const third = makeScript({
      id: '11111111-1111-4111-8111-111111111113',
      name: 'Build',
      sortOrder: 2,
      lastUsedAt: '2026-12-08T00:30:00.000Z',
    })

    expect(selectPrimaryProjectScript([first, { ...second, lastUsedAt: null }])?.id).toBe(first.id)
    expect(selectPrimaryProjectScript([first, second, third])?.id).toBe(second.id)
    expect(selectPrimaryProjectScript([])).toBeUndefined()
  })

  it('formats failure drafts with safe dynamic backtick fences and honest exit code', () => {
    const { t } = createI18n('en')
    const draft = formatTerminalFailureDraft(
      {
        command: 'pnpm test',
        terminalTitle: 'Test',
        exitCode: 1,
        text: 'Error:\n```ts\nconst x: number = "a"\n```',
        truncated: true,
      },
      t,
    )
    expect(draft).toContain('`$ pnpm test` (exit 1) (showing last output)')
    expect(draft).toContain('````text\nError:\n```ts\nconst x: number = "a"\n```\n````')

    const noExitDraft = formatTerminalFailureDraft(
      {
        command: 'pnpm check',
        terminalTitle: 'Check',
        exitCode: null,
        text: 'TS2345 failure',
        truncated: false,
      },
      t,
    )
    expect(noExitDraft.startsWith('`$ pnpm check`\n```text\nTS2345 failure\n```')).toBe(true)

    const rolePrefixTitleDraft = formatTerminalFailureDraft(
      {
        terminalTitle: '@frontend tests',
        exitCode: 1,
        text: 'boom',
        truncated: false,
      },
      t,
    )
    expect(rolePrefixTitleDraft.startsWith('Terminal `@frontend tests` (exit 1)')).toBe(true)

    const appended = replaceComposerDocument(
      { text: '', skills: [], route: { type: 'agent', agentId: 'codex' } },
      { start: 0, end: 0, text: rolePrefixTitleDraft },
    )
    expect(appended.route).toEqual({ type: 'agent', agentId: 'codex' })
  })

  it('renders empty-state button and populated Split Button actions', () => {
    const onRun = vi.fn<(script: ProjectScript) => void>()
    const onManage = vi.fn<() => void>()
    const empty = render(
      withLocale(
        <ProjectScriptsSplitButton
          projectId="proj-1"
          scripts={[]}
          primaryScript={undefined}
          onRunScript={onRun}
          onOpenManage={onManage}
        />,
      ),
    )
    const addBtn = empty.container.querySelector('[data-project-scripts-empty]')
    expect(addBtn).toBeTruthy()
    if (addBtn instanceof HTMLButtonElement) fireEvent.click(addBtn)
    expect(onManage).toHaveBeenCalledTimes(1)
    empty.unmount()

    const s1 = makeScript({ name: 'Check', command: 'pnpm check' })
    const s2 = makeScript({
      id: '11111111-1111-4111-8111-111111111112',
      name: 'Test',
      command: 'pnpm test',
      icon: 'test',
      sortOrder: 1,
    })
    const populated = render(
      withLocale(
        <ProjectScriptsSplitButton
          projectId="proj-1"
          scripts={[s1, s2]}
          primaryScript={s1}
          onRunScript={onRun}
          onOpenManage={onManage}
        />,
      ),
    )
    const runPrimary = populated.container.querySelector('[data-project-scripts-run-primary]')
    expect(runPrimary?.textContent).toContain('Check')
    if (runPrimary instanceof HTMLButtonElement) fireEvent.click(runPrimary)
    expect(onRun).toHaveBeenCalledWith(s1)

    const manageItem = populated.container.querySelector('[data-project-scripts-manage-item]')
    expect(manageItem).toBeTruthy()
    if (manageItem instanceof HTMLButtonElement) fireEvent.click(manageItem)
    expect(onManage).toHaveBeenCalledTimes(2)
  })

  it('prefills form from package.json strictly read-only without auto-saving, then saves on explicit submit', async () => {
    const saveScript = vi.fn<ProjectScriptsController['saveScript']>(async (input) => ({
      ok: true,
      script: makeScript({ name: input.name, command: input.command, icon: input.icon }),
    }))
    const importScripts = vi.fn<ProjectScriptsController['importScripts']>(async (items) => ({
      ok: true,
      imported: items.map((item, idx) =>
        makeScript({
          id: `22222222-2222-4222-8222-22222222222${idx}`,
          name: item.name,
          command: item.command,
          icon: item.icon,
          sortOrder: idx + 1,
        }),
      ),
    }))
    const deleteScript = vi.fn<ProjectScriptsController['deleteScript']>(async () => ({ ok: true }))
    const reorderScripts = vi.fn<ProjectScriptsController['reorderScripts']>(async () => ({
      ok: true,
    }))
    const previewPackageJson = vi.fn<ProjectScriptsController['previewPackageJson']>(async () => ({
      ok: true,
      found: true,
      scripts: [
        { name: 'lint', command: 'pnpm lint', suggestedIcon: 'lint' },
        { name: 'typecheck', command: 'pnpm run typecheck', suggestedIcon: 'lint' },
        { name: 'test', command: 'pnpm run test', suggestedIcon: 'test' },
      ],
    }))

    const existing = makeScript({
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Lint',
      command: 'pnpm lint',
      sortOrder: 0,
    })
    const controller: ProjectScriptsController = {
      projectId: existing.projectId,
      scripts: [existing],
      primaryScript: existing,
      loading: false,
      saving: false,
      runningScriptId: undefined,
      error: undefined,
      setRunningScriptId: vi.fn<(id: string | undefined) => void>(),
      applyRunSuccess: vi.fn<(script: ProjectScript) => void>(),
      saveScript,
      importScripts,
      deleteScript,
      reorderScripts,
      previewPackageJson,
    }

    const view = render(
      withLocale(
        <ProjectScriptsModal open controller={controller} onClose={vi.fn<() => void>()} />,
      ),
    )

    const pkgBtn = view.container.querySelector('[data-project-scripts-pkg-btn]')
    expect(pkgBtn).toBeTruthy()
    if (pkgBtn instanceof HTMLButtonElement) fireEvent.click(pkgBtn)

    await waitFor(() => {
      expect(view.container.querySelector('[data-pkg-script-item="typecheck"]')).toBeTruthy()
    })

    // Already-saved script is marked Added and disabled.
    const existingRow = view.container.querySelector('[data-pkg-script-item="lint"]')
    const existingCheckbox = existingRow?.querySelector('input[type="checkbox"]')
    expect(existingRow?.textContent).toContain('Added')
    expect(existingCheckbox).toHaveProperty('disabled', true)

    // Select all picks remaining importable scripts without auto-saving.
    const selectAllBtn = view.container.querySelector('[data-project-scripts-pkg-select-all]')
    expect(selectAllBtn).toBeTruthy()
    if (selectAllBtn instanceof HTMLButtonElement) fireEvent.click(selectAllBtn)
    expect(importScripts).not.toHaveBeenCalled()
    expect(saveScript).not.toHaveBeenCalled()

    const importBtn = view.container.querySelector('[data-project-scripts-pkg-import-btn]')
    expect(importBtn?.textContent).toBe('Import selected (2)')
    if (importBtn instanceof HTMLButtonElement) fireEvent.click(importBtn)
    await waitFor(() => {
      expect(importScripts).toHaveBeenCalledWith([
        { name: 'typecheck', command: 'pnpm run typecheck', icon: 'lint' },
        { name: 'test', command: 'pnpm run test', icon: 'test' },
      ])
    })
  })

  it('shows Fix error on non-zero exit and idle script run, but hides while child is running or on clean exit 0', () => {
    const containerRef = { current: document.createElement('div') }
    const onFixError = vi.fn<(terminal: TerminalSummary) => void>()
    const failedTerminal = makeTerminal({ state: 'exited', exitCode: 1 })
    const okTerminal = makeTerminal({
      id: '22222222-2222-4222-8222-222222222223',
      state: 'exited',
      exitCode: 0,
    })

    const renderPanel = (terminal: TerminalSummary, activeScriptRun?: TerminalScriptRunInfo) =>
      render(
        withLocale(
          <TerminalPanel
            projectId={terminal.projectId}
            active
            workspaceContainerRef={containerRef}
            terminals={[terminal]}
            uiState={{ open: true, maximized: false, height: 248, activeTerminalId: terminal.id }}
            busy={false}
            onSelectTab={vi.fn<(id: string) => void>()}
            onCreateTab={vi.fn<() => void>()}
            onRequestCloseTab={vi.fn<(id: string) => void>()}
            onConfirmCloseTab={vi.fn<() => void>()}
            onCancelCloseTab={vi.fn<() => void>()}
            onToggleMaximize={vi.fn<() => void>()}
            onCollapse={vi.fn<() => void>()}
            onHeightChange={vi.fn<(h: number) => void>()}
            onInputError={vi.fn<(id: string, msg: string | undefined) => void>()}
            activeScriptRun={activeScriptRun}
            onFixError={onFixError}
          />,
        ),
      )

    const failedView = renderPanel(failedTerminal)
    expect(
      failedView.container.querySelector('[data-terminal-exit-badge="error"]')?.textContent,
    ).toBe('✕ 1')
    const fixBtn = failedView.container.querySelector('[data-terminal-fix-error]')
    expect(fixBtn).toBeTruthy()
    if (fixBtn instanceof HTMLButtonElement) fireEvent.click(fixBtn)
    expect(onFixError).toHaveBeenCalledWith(failedTerminal, undefined)
    failedView.unmount()

    const okView = renderPanel(okTerminal)
    expect(okView.container.querySelector('[data-terminal-exit-badge="ok"]')?.textContent).toBe(
      '✓ 0',
    )
    expect(okView.container.querySelector('[data-terminal-fix-error]')).toBeNull()
    okView.unmount()

    const runningScriptView = renderPanel(
      makeTerminal({ state: 'running', hasActiveChild: true }),
      {
        runId: 'run-1',
        scriptId: 's1',
        scriptName: 'Test',
        command: 'pnpm test',
        startedAtMs: 1,
        dispatchedSeq: 1,
        phase: 'observed_running',
      },
    )
    expect(runningScriptView.container.querySelector('[data-terminal-fix-error]')).toBeNull()
    runningScriptView.unmount()

    const dispatchedOnlyView = renderPanel(
      makeTerminal({ state: 'running', hasActiveChild: false }),
      {
        runId: 'run-2',
        scriptId: 's1',
        scriptName: 'Test',
        command: 'pnpm test',
        startedAtMs: 1,
        dispatchedSeq: 1,
        phase: 'dispatched',
      },
    )
    expect(dispatchedOnlyView.container.querySelector('[data-terminal-fix-error]')).toBeNull()
    dispatchedOnlyView.unmount()

    const idleScriptView = renderPanel(makeTerminal({ state: 'running', hasActiveChild: false }), {
      runId: 'run-3',
      scriptId: 's1',
      scriptName: 'Test',
      command: 'pnpm test',
      startedAtMs: 1,
      dispatchedSeq: 1,
      phase: 'settled',
    })
    expect(idleScriptView.container.querySelector('[data-terminal-fix-error]')).toBeTruthy()
    idleScriptView.unmount()

    // In the same single header slot, neutral Attach context renders when Fix error is inactive, never side-by-side.
    const onAttachContext = vi.fn<(terminal: TerminalSummary) => void>()
    const attachView = render(
      withLocale(
        <TerminalPanel
          projectId={okTerminal.projectId}
          active
          workspaceContainerRef={containerRef}
          terminals={[okTerminal]}
          uiState={{ open: true, maximized: false, height: 248, activeTerminalId: okTerminal.id }}
          busy={false}
          onSelectTab={vi.fn<(id: string) => void>()}
          onCreateTab={vi.fn<() => void>()}
          onRequestCloseTab={vi.fn<(id: string) => void>()}
          onConfirmCloseTab={vi.fn<() => void>()}
          onCancelCloseTab={vi.fn<() => void>()}
          onToggleMaximize={vi.fn<() => void>()}
          onCollapse={vi.fn<() => void>()}
          onHeightChange={vi.fn<(h: number) => void>()}
          onInputError={vi.fn<(id: string, msg: string | undefined) => void>()}
          onFixError={onFixError}
          onAttachContext={onAttachContext}
        />,
      ),
    )
    expect(attachView.container.querySelector('[data-terminal-fix-error]')).toBeNull()
    const attachBtn = attachView.container.querySelector('[data-terminal-attach-context]')
    expect(attachBtn).toBeTruthy()
    if (attachBtn instanceof HTMLButtonElement) fireEvent.click(attachBtn)
    expect(onAttachContext).toHaveBeenCalledWith(okTerminal)
    attachView.unmount()

    const failedNoDuplicateView = render(
      withLocale(
        <TerminalPanel
          projectId={failedTerminal.projectId}
          active
          workspaceContainerRef={containerRef}
          terminals={[failedTerminal]}
          uiState={{
            open: true,
            maximized: false,
            height: 248,
            activeTerminalId: failedTerminal.id,
          }}
          busy={false}
          onSelectTab={vi.fn<(id: string) => void>()}
          onCreateTab={vi.fn<() => void>()}
          onRequestCloseTab={vi.fn<(id: string) => void>()}
          onConfirmCloseTab={vi.fn<() => void>()}
          onCancelCloseTab={vi.fn<() => void>()}
          onToggleMaximize={vi.fn<() => void>()}
          onCollapse={vi.fn<() => void>()}
          onHeightChange={vi.fn<(h: number) => void>()}
          onInputError={vi.fn<(id: string, msg: string | undefined) => void>()}
          onFixError={onFixError}
          onAttachContext={onAttachContext}
        />,
      ),
    )
    expect(failedNoDuplicateView.container.querySelector('[data-terminal-fix-error]')).toBeTruthy()
    expect(
      failedNoDuplicateView.container.querySelector('[data-terminal-attach-context]'),
    ).toBeNull()
    failedNoDuplicateView.unmount()
  })

  it('guards against stale listProjectScripts responses on rapid project switch', async () => {
    type ListScriptsResult = Awaited<ReturnType<NonNullable<DesktopBridge['listProjectScripts']>>>
    let resolveFirst: ((value: ListScriptsResult) => void) | undefined
    const listProjectScripts = vi.fn<NonNullable<DesktopBridge['listProjectScripts']>>(
      ({ projectId }) => {
        if (projectId === 'proj-a') {
          return new Promise<ListScriptsResult>((resolve) => {
            resolveFirst = resolve
          })
        }
        return Promise.resolve({
          ok: true,
          value: {
            projectId: 'proj-b',
            scripts: [makeScript({ projectId: 'proj-b', name: 'B-Test' })],
          },
        })
      },
    )
    const previousPact = Reflect.get(window, 'pact')
    Reflect.set(window, 'pact', { listProjectScripts })
    try {
      const view = render(withLocale(<ProjectScriptsProbe projectId="proj-a" />))
      view.rerender(withLocale(<ProjectScriptsProbe projectId="proj-b" />))
      await waitFor(() => {
        expect(view.container.querySelector('[data-names]')?.getAttribute('data-names')).toBe(
          'B-Test',
        )
      })
      // Late response from proj-a must be discarded, never overwriting proj-b.
      resolveFirst?.({
        ok: true,
        value: {
          projectId: 'proj-a',
          scripts: [makeScript({ projectId: 'proj-a', name: 'Stale-A' })],
        },
      })
      await Promise.resolve()
      await Promise.resolve()
      expect(view.container.querySelector('[data-names]')?.getAttribute('data-names')).toBe(
        'B-Test',
      )
    } finally {
      Reflect.set(window, 'pact', previousPact)
    }
  })

  it('preserves modal draft across native suspension and resets state on close/reopen', () => {
    const existing = makeScript({ name: 'Lint', command: 'pnpm lint' })
    const onClose = vi.fn<() => void>()
    const controller: ProjectScriptsController = {
      projectId: existing.projectId,
      scripts: [existing],
      primaryScript: existing,
      loading: false,
      saving: false,
      runningScriptId: undefined,
      error: undefined,
      setRunningScriptId: vi.fn<(id: string | undefined) => void>(),
      applyRunSuccess: vi.fn<(script: ProjectScript) => void>(),
      saveScript: vi.fn<ProjectScriptsController['saveScript']>(async () => ({
        ok: true,
        script: existing,
      })),
      importScripts: vi.fn<ProjectScriptsController['importScripts']>(async () => ({
        ok: true,
        imported: [],
      })),
      deleteScript: vi.fn<ProjectScriptsController['deleteScript']>(async () => ({ ok: true })),
      reorderScripts: vi.fn<ProjectScriptsController['reorderScripts']>(async () => ({ ok: true })),
      previewPackageJson: vi.fn<ProjectScriptsController['previewPackageJson']>(async () => ({
        ok: true,
        found: false,
        scripts: [],
      })),
    }

    const view = render(
      withLocale(
        <ProjectScriptsModal open suspended={false} controller={controller} onClose={onClose} />,
      ),
    )
    const dialog = view.container.querySelector('dialog')
    if (dialog) {
      Reflect.set(dialog, 'open', true)
      Reflect.set(dialog, 'close', () => {
        Reflect.set(dialog, 'open', false)
        dialog.dispatchEvent(new Event('close'))
      })
    }
    const nameInput = view.getByLabelText('Name')
    fireEvent.change(nameInput, { target: { value: 'Unsaved Draft' } })

    // Native suspension closes the native dialog without dismissing the modal or dropping the draft.
    view.rerender(
      withLocale(<ProjectScriptsModal open suspended controller={controller} onClose={onClose} />),
    )
    expect(onClose).not.toHaveBeenCalled()
    view.rerender(
      withLocale(
        <ProjectScriptsModal open suspended={false} controller={controller} onClose={onClose} />,
      ),
    )
    expect(view.getByLabelText('Name')).toHaveProperty('value', 'Unsaved Draft')

    // Closing (open=false) and reopening (open=true) resets form state cleanly.
    view.rerender(
      withLocale(
        <ProjectScriptsModal
          open={false}
          suspended={false}
          controller={controller}
          onClose={onClose}
        />,
      ),
    )
    view.rerender(
      withLocale(
        <ProjectScriptsModal open suspended={false} controller={controller} onClose={onClose} />,
      ),
    )
    expect(view.getByLabelText('Name')).toHaveProperty('value', '')
  })

  it('supports arrow/Home/End/Escape keyboard navigation in the scripts menu and hides on suspend', () => {
    const s1 = makeScript({
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Check',
      command: 'pnpm check',
    })
    const s2 = makeScript({
      id: '11111111-1111-4111-8111-111111111112',
      name: 'Test',
      command: 'pnpm test',
      sortOrder: 1,
    })
    const view = render(
      withLocale(
        <ProjectScriptsSplitButton
          projectId="proj-1"
          scripts={[s1, s2]}
          primaryScript={s1}
          suspended={false}
          onRunScript={vi.fn<(script: ProjectScript) => void>()}
          onOpenManage={vi.fn<() => void>()}
        />,
      ),
    )
    const menu = view.container.querySelector('[role="menu"]')
    if (!(menu instanceof HTMLDivElement)) throw new Error('Expected role="menu" element')
    const hidePopover = vi.fn<() => void>()
    Reflect.set(menu, 'hidePopover', hidePopover)
    const items = Array.from(
      view.container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    )
    expect(items).toHaveLength(3)
    items[0]?.focus()
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(items[1])
    fireEvent.keyDown(menu, { key: 'End' })
    expect(document.activeElement).toBe(items[2])
    fireEvent.keyDown(menu, { key: 'Home' })
    expect(document.activeElement).toBe(items[0])
    fireEvent.keyDown(menu, { key: 'Escape' })
    expect(hidePopover).toHaveBeenCalledTimes(1)
    view.rerender(
      withLocale(
        <ProjectScriptsSplitButton
          projectId="proj-1"
          scripts={[s1, s2]}
          primaryScript={s1}
          suspended
          onRunScript={vi.fn<(script: ProjectScript) => void>()}
          onOpenManage={vi.fn<() => void>()}
        />,
      ),
    )
    expect(hidePopover).toHaveBeenCalledTimes(2)
  })

  it('reloads full script list after save when initial list load failed', async () => {
    const existing = makeScript({
      id: '11111111-1111-4111-8111-111111111111',
      projectId: 'proj-recover',
      name: 'Existing',
      sortOrder: 0,
    })
    const created = makeScript({
      id: '11111111-1111-4111-8111-111111111112',
      projectId: 'proj-recover',
      name: 'NewCmd',
      command: 'pnpm build',
      icon: 'build',
      sortOrder: 1,
    })
    let listCall = 0
    const listProjectScripts = vi.fn<NonNullable<DesktopBridge['listProjectScripts']>>(async () => {
      listCall += 1
      if (listCall === 1) {
        return { ok: false as const, error: { code: 'INTERNAL' as const, message: 'db busy' } }
      }
      return {
        ok: true as const,
        value: { projectId: 'proj-recover', scripts: [existing, created] },
      }
    })
    const saveProjectScript = vi.fn<NonNullable<DesktopBridge['saveProjectScript']>>(async () => ({
      ok: true as const,
      value: created,
    }))
    const previousPact = Reflect.get(window, 'pact')
    Reflect.set(window, 'pact', { listProjectScripts, saveProjectScript })
    try {
      const view = render(withLocale(<ProjectScriptsProbe projectId="proj-recover" />))
      await waitFor(() => expect(listProjectScripts).toHaveBeenCalledTimes(1))
      const saveBtn = view.container.querySelector('[data-probe-save]')
      if (saveBtn instanceof HTMLButtonElement) fireEvent.click(saveBtn)
      await waitFor(() => {
        expect(view.container.querySelector('[data-names]')?.getAttribute('data-names')).toBe(
          'Existing,NewCmd',
        )
      })
      expect(listProjectScripts).toHaveBeenCalledTimes(2)
    } finally {
      Reflect.set(window, 'pact', previousPact)
    }
  })

  it('recovers full script list when applyRunSuccess lands after A -> B -> A before A list completes', async () => {
    type ListRes = Awaited<ReturnType<NonNullable<DesktopBridge['listProjectScripts']>>>
    const scriptA1 = makeScript({
      id: '11111111-1111-4111-8111-111111111111',
      projectId: 'proj-a',
      name: 'BuildA',
      sortOrder: 0,
    })
    const scriptA2 = makeScript({
      id: '11111111-1111-4111-8111-111111111112',
      projectId: 'proj-a',
      name: 'TestA',
      sortOrder: 1,
    })
    const scriptB = makeScript({
      id: '22222222-2222-4222-8222-222222222222',
      projectId: 'proj-b',
      name: 'LintB',
      sortOrder: 0,
    })
    let aCalls = 0
    let resolveSecondA: ((value: ListRes) => void) | undefined
    const listProjectScripts = vi.fn<NonNullable<DesktopBridge['listProjectScripts']>>(
      ({ projectId }) => {
        if (projectId === 'proj-b') {
          return Promise.resolve({
            ok: true as const,
            value: { projectId: 'proj-b', scripts: [scriptB] },
          })
        }
        aCalls += 1
        if (aCalls === 2) {
          return new Promise<ListRes>((resolve) => {
            resolveSecondA = resolve
          })
        }
        return Promise.resolve({
          ok: true as const,
          value: { projectId: 'proj-a', scripts: [scriptA1, scriptA2] },
        })
      },
    )
    const previousPact = Reflect.get(window, 'pact')
    Reflect.set(window, 'pact', { listProjectScripts })
    const ctrlRef: { current: ProjectScriptsController | undefined } = { current: undefined }
    function CaptureProbe({ projectId }: { projectId: string }) {
      const ctrl = useProjectScripts(projectId)
      useLayoutEffect(() => {
        ctrlRef.current = ctrl
      })
      return (
        <div
          data-loading={ctrl.loading ? 'yes' : 'no'}
          data-names={ctrl.scripts.map((s) => s.name).join(',')}
        />
      )
    }
    try {
      const view = render(withLocale(<CaptureProbe projectId="proj-a" />))
      await waitFor(() =>
        expect(view.container.querySelector('[data-names]')?.getAttribute('data-names')).toBe(
          'BuildA,TestA',
        ),
      )
      view.rerender(withLocale(<CaptureProbe projectId="proj-b" />))
      await waitFor(() =>
        expect(view.container.querySelector('[data-names]')?.getAttribute('data-names')).toBe(
          'LintB',
        ),
      )
      // Return to A while A's 2nd list read is still pending, then deliver late run success for A.
      view.rerender(withLocale(<CaptureProbe projectId="proj-a" />))
      await waitFor(() => expect(aCalls).toBe(2))
      act(() => {
        ctrlRef.current?.applyRunSuccess({ ...scriptA1, lastUsedAt: '2026-12-08T01:00:00.000Z' })
      })
      // Release stale 2nd read; recovery 3rd read must populate full list and exit loading state.
      resolveSecondA?.({ ok: true, value: { projectId: 'proj-a', scripts: [scriptA1] } })
      await waitFor(() => {
        expect(view.container.querySelector('[data-loading]')?.getAttribute('data-loading')).toBe(
          'no',
        )
        expect(view.container.querySelector('[data-names]')?.getAttribute('data-names')).toBe(
          'BuildA,TestA',
        )
      })
    } finally {
      Reflect.set(window, 'pact', previousPact)
    }
  })

  it('settles builtin commands via onTerminalOutput without script attribution, keeps long child runs hidden, and bumps navEpoch on run/close', async () => {
    vi.useFakeTimers()
    let emitState: ((event: TerminalStateEvent) => void) | undefined
    let emitOutput: ((event: TerminalOutputEvent) => void) | undefined
    const termA = makeTerminal({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      projectId: 'proj-term',
      seq: 2,
      state: 'running',
      hasActiveChild: false,
    })
    const scriptFalse = makeScript({
      id: '11111111-1111-4111-8111-111111111111',
      projectId: 'proj-term',
      name: 'FalseCmd',
      command: 'false',
    })
    const runProjectScript = vi.fn<NonNullable<DesktopBridge['runProjectScript']>>(async () => ({
      ok: true as const,
      value: { script: scriptFalse, terminal: termA, reusedTerminal: true },
    }))
    const closeTerminal = vi.fn<NonNullable<DesktopBridge['closeTerminal']>>(async () => ({
      ok: true as const,
      value: { terminalId: termA.id, closed: true, confirmationRequired: false },
    }))
    const listTerminals = vi.fn<NonNullable<DesktopBridge['listTerminals']>>(async () => ({
      ok: true as const,
      value: { projectId: 'proj-term', terminals: [termA], activeTerminalId: termA.id },
    }))
    const previousPact = Reflect.get(window, 'pact')
    Reflect.set(window, 'pact', {
      listTerminals,
      runProjectScript,
      closeTerminal,
      onTerminalState: (listener: (event: TerminalStateEvent) => void) => {
        emitState = listener
        return () => {
          emitState = undefined
        }
      },
      onTerminalOutput: (listener: (event: TerminalOutputEvent) => void) => {
        emitOutput = listener
        return () => {
          emitOutput = undefined
        }
      },
    })
    const terminalsRef: { current: ReturnType<typeof useWorkspaceTerminals> | undefined } = {
      current: undefined,
    }
    function TerminalsProbe() {
      const api = useWorkspaceTerminals('proj-term')
      useLayoutEffect(() => {
        terminalsRef.current = api
      })
      return (
        <div
          data-phase={api.scriptRunsByTerminal[termA.id]?.phase ?? ''}
          data-active={api.uiByProject['proj-term']?.activeTerminalId ?? ''}
        />
      )
    }
    try {
      const view = render(withLocale(<TerminalsProbe />))
      const epochBefore = terminalsRef.current!.getProjectNavEpoch('proj-term')
      await act(async () => {
        await terminalsRef.current!.runProjectScript('proj-term', scriptFalse.id)
      })
      const epochAfterRun = terminalsRef.current!.getProjectNavEpoch('proj-term')
      expect(epochAfterRun).toBeGreaterThan(epochBefore)
      expect(view.container.querySelector('[data-phase]')?.getAttribute('data-phase')).toBe(
        'dispatched',
      )

      // Builtin `false` emits PTY output without spawning a child -> settles to `output_observed`.
      act(() => {
        emitOutput?.({
          terminalId: termA.id,
          projectId: 'proj-term',
          seq: 3,
          previousSeq: 2,
          utf8Bytes: 7,
          data: 'false\r\n',
        })
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500)
      })
      expect(view.container.querySelector('[data-phase]')?.getAttribute('data-phase')).toBe(
        'output_observed',
      )

      // Verify TerminalPanel shows Fix error for `output_observed`, passing undefined scriptRun (no false attribution).
      const onFixError = vi.fn<(t: TerminalSummary, r?: TerminalScriptRunInfo) => void>()
      const panelView = render(
        withLocale(
          <TerminalPanel
            projectId="proj-term"
            active
            terminals={[termA]}
            uiState={{ open: true, maximized: false, height: 240, activeTerminalId: termA.id }}
            busy={false}
            activeScriptRun={terminalsRef.current!.scriptRunsByTerminal[termA.id]}
            workspaceContainerRef={{ current: null }}
            onSelectTab={vi.fn<(id: string) => void>()}
            onCreateTab={vi.fn<() => void>()}
            onRequestCloseTab={vi.fn<(id: string) => void>()}
            onConfirmCloseTab={vi.fn<() => void>()}
            onCancelCloseTab={vi.fn<() => void>()}
            onToggleMaximize={vi.fn<() => void>()}
            onCollapse={vi.fn<() => void>()}
            onHeightChange={vi.fn<(h: number) => void>()}
            onInputError={vi.fn<(id: string, m: string | undefined) => void>()}
            onFixError={onFixError}
          />,
        ),
      )
      const fixBtn = panelView.container.querySelector('[data-terminal-fix-error]')
      expect(fixBtn).toBeTruthy()
      if (fixBtn instanceof HTMLButtonElement) fireEvent.click(fixBtn)
      expect(onFixError).toHaveBeenCalledWith(termA, undefined)
      panelView.unmount()

      // Closing a tab also advances navEpoch so stale Fix error completions cannot unmaximize or steal focus.
      await act(async () => {
        await terminalsRef.current!.requestCloseTab('proj-term', termA.id)
      })
      expect(terminalsRef.current!.getProjectNavEpoch('proj-term')).toBeGreaterThan(epochAfterRun)
      // Emit state sanity check for unused var guard
      expect(typeof emitState).toBe('function')
    } finally {
      vi.useRealTimers()
      Reflect.set(window, 'pact', previousPact)
    }
  })

  it('distinguishes too_large capacity rejections from locked/IME rejections in appendTextToComposerEditor', () => {
    let composing = true
    const currentDoc: ComposerDocument = { text: 'existing', skills: [] }
    const editor: ComposerEditorHandle = {
      focus: vi.fn<() => void>(),
      selection: () => ({ start: currentDoc.text.length, end: currentDoc.text.length }),
      select: vi.fn<(s: number, e?: number) => void>(),
      document: () => currentDoc,
      isComposing: () => composing,
      refuseEdit: vi.fn<(msg: string) => void>(),
      apply: vi.fn<ComposerEditorHandle['apply']>(() => {
        throw new Error('Draft too large')
      }),
    }
    expect(appendTextToComposerEditor(editor, 'tail', true)).toBe('locked')
    composing = false
    expect(appendTextToComposerEditor(editor, 'tail', false)).toBe('locked')
    expect(appendTextToComposerEditor(editor, 'tail', true)).toBe('too_large')
  })

  it('renders read-only remote TerminalPanel with badge, hidden mutation controls, and retained Fix error action', () => {
    const failedRemoteTerm: TerminalSummary = {
      id: '88888888-8888-4888-8888-888888888888',
      projectId: 'proj-remote',
      index: 1,
      title: 'vitest',
      shell: 'zsh',
      cwd: '.',
      state: 'exited',
      hasActiveChild: false,
      childCount: 0,
      exitCode: 1,
      cols: 100,
      rows: 24,
      seq: 2,
      inputEpoch: 1,
      inputModes: { bracketedPaste: false, applicationCursor: false },
    }
    const onFixError = vi.fn<(t: TerminalSummary, r?: TerminalScriptRunInfo) => void>()
    const view = render(
      withLocale(
        <TerminalPanel
          projectId="proj-remote"
          active
          readOnly
          remoteScopeKey="remote:host-1:1:view"
          terminals={[failedRemoteTerm]}
          uiState={{
            open: true,
            maximized: false,
            height: 240,
            activeTerminalId: failedRemoteTerm.id,
          }}
          busy={false}
          workspaceContainerRef={{ current: null }}
          onSelectTab={vi.fn<(id: string) => void>()}
          onCreateTab={vi.fn<() => void>()}
          onRequestCloseTab={vi.fn<(id: string) => void>()}
          onConfirmCloseTab={vi.fn<() => void>()}
          onCancelCloseTab={vi.fn<() => void>()}
          onToggleMaximize={vi.fn<() => void>()}
          onCollapse={vi.fn<() => void>()}
          onHeightChange={vi.fn<(h: number) => void>()}
          onInputError={vi.fn<(id: string, m: string | undefined) => void>()}
          onFixError={onFixError}
        />,
      ),
    )

    expect(view.container.querySelector('[data-terminal-readonly-badge]')?.textContent).toBe(
      'Read-only',
    )
    expect(view.container.querySelector('.pact-terminal-tab-close')).toBeNull()
    expect(view.container.querySelector('[data-project-scripts-empty]')).toBeNull()
    expect(view.container.querySelector('[data-project-scripts-run-primary]')).toBeNull()
    expect(view.queryByRole('button', { name: /New terminal/i })).toBeNull()

    const fixBtn = view.container.querySelector('[data-terminal-fix-error]')
    expect(fixBtn).toBeTruthy()
    if (fixBtn instanceof HTMLButtonElement) fireEvent.click(fixBtn)
    expect(onFixError).toHaveBeenCalledWith(failedRemoteTerm, undefined)
    view.unmount()
  })

  it('completes collapse cleanly when toggled closed mid-open animation, during dependency churn, or when deactivated, without post-fade flash or orphan animations (R01, R02, R04, R07)', () => {
    interface ControlledAnimation {
      readonly el: Element
      readonly keyframes: Keyframe[]
      readonly api: Animation
      finish(): void
      cancel(): void
      cancelled: boolean
      finished: boolean
    }
    const createdAnims: ControlledAnimation[] = []
    const getAnimationsSpy = vi
      .spyOn(Element.prototype, 'getAnimations')
      .mockImplementation(function (this: Element) {
        return createdAnims.filter((a) => a.el === this && !a.cancelled).map((a) => a.api)
      })
    const animateSpy = vi.spyOn(Element.prototype, 'animate').mockImplementation(function (
      this: Element,
      keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
    ) {
      const listeners = new Map<string, Set<() => void>>()
      const normalized = Array.isArray(keyframes) ? keyframes : []
      const fire = (type: string) => {
        const set = listeners.get(type)
        if (!set) return
        listeners.delete(type)
        for (const fn of set) {
          fn()
        }
      }
      const handle: ControlledAnimation = {
        el: this,
        keyframes: normalized,
        cancelled: false,
        finished: false,
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Controlled Web Animations stub for collapse state machine tests.
        api: {
          addEventListener(type: string, fn: () => void) {
            let set = listeners.get(type)
            if (!set) {
              set = new Set()
              listeners.set(type, set)
            }
            set.add(fn)
          },
          removeEventListener(type: string, fn: () => void) {
            listeners.get(type)?.delete(fn)
          },
          cancel() {
            handle.cancel()
          },
        } as unknown as Animation,
        finish() {
          if (handle.cancelled || handle.finished) return
          handle.finished = true
          fire('finish')
        },
        cancel() {
          if (handle.cancelled) return
          handle.cancelled = true
          fire('cancel')
        },
      }
      createdAnims.push(handle)
      return handle.api
    })

    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 800,
      height: 256,
      top: 0,
      left: 0,
      right: 800,
      bottom: 256,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })

    const term1 = makeTerminal({ id: '11111111-1111-4111-8111-111111111111' })
    const term2 = makeTerminal({ id: '22222222-2222-4222-8222-222222222222', index: 2 })
    const containerRef = { current: document.createElement('div') }
    const baseProps = {
      projectId: term1.projectId,
      workspaceContainerRef: containerRef,
      terminals: [term1, term2],
      busy: false,
      onSelectTab: vi.fn<(id: string) => void>(),
      onCreateTab: vi.fn<() => void>(),
      onRequestCloseTab: vi.fn<(id: string) => void>(),
      onConfirmCloseTab: vi.fn<() => void>(),
      onCancelCloseTab: vi.fn<() => void>(),
      onToggleMaximize: vi.fn<() => void>(),
      onCollapse: vi.fn<() => void>(),
      onHeightChange: vi.fn<(h: number) => void>(),
      onInputError: vi.fn<(id: string, m: string | undefined) => void>(),
    }

    try {
      // R01: Open panel, do NOT finish the open animation, immediately toggle open -> false.
      const view = render(
        withLocale(
          <TerminalPanel
            {...baseProps}
            active
            uiState={{ open: true, maximized: false, height: 248, activeTerminalId: term1.id }}
          />,
        ),
      )
      const section = view.container.querySelector('section.pact-terminal-dock')
      if (!(section instanceof HTMLElement)) throw new Error('Expected terminal section')
      expect(section.hidden).toBe(false)
      expect(section.hasAttribute('inert')).toBe(false)

      const countBeforeClose = createdAnims.length
      view.rerender(
        withLocale(
          <TerminalPanel
            {...baseProps}
            active
            uiState={{ open: false, maximized: false, height: 248, activeTerminalId: term1.id }}
          />,
        ),
      )

      const exitAnim = createdAnims
        .slice(countBeforeClose)
        .find((a) => a.el === section && a.keyframes.some((frame) => frame.height === '0px'))
      expect(exitAnim).toBeDefined()

      // R02: Mutate activeTerminalId and height while collapse animation is still running.
      view.rerender(
        withLocale(
          <TerminalPanel
            {...baseProps}
            active
            uiState={{ open: false, maximized: false, height: 310, activeTerminalId: term2.id }}
          />,
        ),
      )
      expect(section.hidden).toBe(false)

      // Finding-2 guard: exitAnim stays uncanceled while finishCollapse queues hidden=true
      // (zero post-fade flash), then gets canceled right after React commits hidden=true.
      let cancelledDuringFinishCallback: boolean | undefined
      exitAnim!.api.addEventListener('finish', () => {
        cancelledDuringFinishCallback = exitAnim!.cancelled
      })
      act(() => {
        exitAnim!.finish()
      })
      expect(cancelledDuringFinishCallback).toBe(false)
      expect(section.hidden).toBe(true)
      expect(exitAnim!.cancelled).toBe(true)

      // Finding-1 guard (mid-open maximize): Re-open without finishing open animation,
      // then toggle maximized=true -> running open animation MUST be canceled immediately.
      const countBeforeReopen = createdAnims.length
      view.rerender(
        withLocale(
          <TerminalPanel
            {...baseProps}
            active
            uiState={{ open: true, maximized: false, height: 310, activeTerminalId: term2.id }}
          />,
        ),
      )
      expect(section.hidden).toBe(false)
      expect(section.hasAttribute('inert')).toBe(false)
      const openAnim = createdAnims
        .slice(countBeforeReopen)
        .find((a) => a.el === section && !a.cancelled)
      expect(openAnim).toBeDefined()

      view.rerender(
        withLocale(
          <TerminalPanel
            {...baseProps}
            active
            uiState={{ open: true, maximized: true, height: 310, activeTerminalId: term2.id }}
          />,
        ),
      )
      expect(openAnim!.cancelled).toBe(true)
      expect(section.getAttribute('data-animating')).toBe('false')

      // R04: Deactivating (active -> false, e.g., Settings or native modal) hides immediately without waiting for animation.
      view.rerender(
        withLocale(
          <TerminalPanel
            {...baseProps}
            active={false}
            uiState={{ open: true, maximized: true, height: 310, activeTerminalId: term2.id }}
          />,
        ),
      )
      expect(section.hidden).toBe(true)
      view.unmount()

      // Finding-1 guard (StrictMode initial mount): no orphan animation left running after data-animating="false".
      const countBeforeStrict = createdAnims.length
      const strictView = render(
        <StrictMode>
          {withLocale(
            <TerminalPanel
              {...baseProps}
              active
              uiState={{ open: true, maximized: false, height: 248, activeTerminalId: term1.id }}
            />,
          )}
        </StrictMode>,
      )
      const strictSection = strictView.container.querySelector('section.pact-terminal-dock')
      if (!(strictSection instanceof HTMLElement))
        throw new Error('Expected strict terminal section')
      const liveStrictAnims = createdAnims
        .slice(countBeforeStrict)
        .filter((a) => a.el === strictSection && !a.cancelled && !a.finished)
      expect(strictSection.getAttribute('data-animating')).toBe('false')
      expect(liveStrictAnims).toHaveLength(0)
      strictView.unmount()
    } finally {
      getAnimationsSpy.mockRestore()
      animateSpy.mockRestore()
      rectSpy.mockRestore()
    }
  })
})
