// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { DesktopBridge, ProjectScript, TerminalSummary } from '@pact/contracts'

import { createI18n } from '@pact/i18n'

import { LocaleProvider } from '../../i18n/LocaleProvider'
import {
  formatTerminalFailureDraft,
  ProjectScriptsModal,
  ProjectScriptsSplitButton,
  selectPrimaryProjectScript,
  useProjectScripts,
  type ProjectScriptsController,
} from './ProjectScriptsControl'
import { TerminalPanel } from './TerminalPanel'

vi.mock('./terminal-view-cache', () => ({
  attachTerminalViewToSlot: vi.fn<() => void>(),
  detachTerminalView: vi.fn<() => void>(),
  fitAndResizeTerminalView: vi.fn<() => void>(),
  focusTerminalView: vi.fn<() => void>(),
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
  return <div data-names={ctrl.scripts.map((s) => s.name).join(',')} />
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
    const deleteScript = vi.fn<ProjectScriptsController['deleteScript']>(async () => ({ ok: true }))
    const reorderScripts = vi.fn<ProjectScriptsController['reorderScripts']>(async () => ({
      ok: true,
    }))
    const previewPackageJson = vi.fn<ProjectScriptsController['previewPackageJson']>(async () => ({
      ok: true,
      found: true,
      scripts: [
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
    const candidate = view.container.querySelector('[data-pkg-script-item="typecheck"]')
    if (candidate instanceof HTMLButtonElement) fireEvent.click(candidate)

    // Strictly read-only prefill: clicking candidate NEVER auto-saves.
    expect(saveScript).not.toHaveBeenCalled()
    expect(view.getByLabelText('Name')).toHaveProperty('value', 'typecheck')
    expect(view.getByLabelText('Command')).toHaveProperty('value', 'pnpm run typecheck')

    const saveBtn = view.container.querySelector('[data-project-scripts-save-btn]')
    if (saveBtn instanceof HTMLButtonElement) fireEvent.click(saveBtn)
    await waitFor(() => {
      expect(saveScript).toHaveBeenCalledWith({
        name: 'typecheck',
        command: 'pnpm run typecheck',
        icon: 'lint',
      })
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

    const renderPanel = (
      terminal: TerminalSummary,
      activeScriptRun?: {
        scriptId: string
        scriptName: string
        command: string
        startedAtMs: number
      },
    ) =>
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
      { scriptId: 's1', scriptName: 'Test', command: 'pnpm test', startedAtMs: 1 },
    )
    expect(runningScriptView.container.querySelector('[data-terminal-fix-error]')).toBeNull()
    runningScriptView.unmount()

    const idleScriptView = renderPanel(makeTerminal({ state: 'running', hasActiveChild: false }), {
      scriptId: 's1',
      scriptName: 'Test',
      command: 'pnpm test',
      startedAtMs: 1,
    })
    expect(idleScriptView.container.querySelector('[data-terminal-fix-error]')).toBeTruthy()
    idleScriptView.unmount()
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
})
