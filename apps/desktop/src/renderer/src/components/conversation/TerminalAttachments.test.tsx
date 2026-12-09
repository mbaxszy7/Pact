// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  DesktopBridge,
  LocaleSnapshot,
  TerminalAttachmentSnapshot,
  TerminalSummary,
} from '@pact/contracts'

import { createI18n } from '@pact/i18n'

import { LocaleProvider } from '../../i18n/LocaleProvider'
import { ComposerResidencyStore, type ComposerResidencyTransport } from './composer-residency-store'
import {
  emptyComposerDraft,
  type ComposerTerminalAttachmentDraft,
} from './conversation-draft-helpers'
import {
  ComposerTerminalChips,
  filterProjectTerminalsForMention,
  formatTerminalBytesLabel,
  resolveTerminalCommandLabel,
  resolveTerminalFallbackLocation,
  resolveTerminalMentionSubtitle,
  SentTerminalAttachmentCards,
} from './TerminalAttachments'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function stubLocale(locale: 'en' | 'zh-Hans'): void {
  const snapshot: LocaleSnapshot = {
    requested: { preference: locale, revision: 1 },
    effective: { locale, systemLocale: locale, direction: 'ltr', revision: 1 },
  }
  vi.stubGlobal('pact', {
    onLocaleChanged: vi.fn<DesktopBridge['onLocaleChanged']>(() => () => undefined),
    getLocaleSettings: vi.fn<DesktopBridge['getLocaleSettings']>(async () => ({
      ok: true,
      value: snapshot,
    })),
    updateLocaleSettings: vi.fn<DesktopBridge['updateLocaleSettings']>(async () => ({
      ok: true,
      value: snapshot,
    })),
  })
}

function makeTerminal(overrides: Partial<TerminalSummary> = {}): TerminalSummary {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    projectId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    index: 1,
    title: 'Terminal 1',
    defaultTitleIndex: 1,
    shell: '/bin/zsh',
    cwd: '/tmp/project',
    worktreeId: null,
    worktreeBranch: null,
    state: 'running',
    hasActiveChild: false,
    childCount: 0,
    foregroundCommand: null,
    exitCode: null,
    exitSignal: null,
    cols: 80,
    rows: 24,
    seq: 1,
    inputEpoch: 1,
    inputModes: { bracketedPaste: false, applicationCursor: false },
    ...overrides,
  }
}

function makeDraft(id: string, title: string): ComposerTerminalAttachmentDraft {
  return {
    terminalId: id,
    title,
    cwd: '/tmp/project',
    state: 'running',
    exitCode: null,
    tailStatus: 'loading',
  }
}

describe('TerminalAttachments helpers & components', () => {
  it('formats UTF-8 byte labels accurately across B and KiB ranges', () => {
    expect(formatTerminalBytesLabel('abc')).toBe('3 B')
    expect(formatTerminalBytesLabel('a'.repeat(1536))).toBe('1.5 KiB')
    expect(formatTerminalBytesLabel('a'.repeat(12 * 1024))).toBe('12 KiB')
  })

  it('filters project terminals by generic keyword, localized title, index, command, and worktree branch', () => {
    const enI18n = createI18n('en')
    const zhI18n = createI18n('zh-Hans')
    const t1 = makeTerminal({
      id: '11111111-1111-4111-8111-111111111111',
      index: 1,
      title: 'Terminal 1',
      defaultTitleIndex: 1,
      foregroundCommand: 'vitest',
      worktreeBranch: 'feat/auth',
    })
    const t2 = makeTerminal({
      id: '22222222-2222-4222-8222-222222222222',
      index: 2,
      title: 'Dev Server',
      defaultTitleIndex: undefined,
      foregroundCommand: 'vite',
    })

    expect(filterProjectTerminalsForMention([t1, t2], '', enI18n.t)).toHaveLength(2)
    expect(filterProjectTerminalsForMention([t1, t2], 'term', enI18n.t)).toHaveLength(2)
    expect(filterProjectTerminalsForMention([t1, t2], '终端', zhI18n.t)).toHaveLength(2)
    expect(filterProjectTerminalsForMention([t1, t2], 't1', enI18n.t)).toEqual([t1])
    expect(filterProjectTerminalsForMention([t1, t2], 'vitest', enI18n.t)).toEqual([t1])
    expect(filterProjectTerminalsForMention([t1, t2], 'feat/auth', enI18n.t)).toEqual([t1])
    expect(filterProjectTerminalsForMention([t1, t2], 'dev server', enI18n.t)).toEqual([t2])
    expect(filterProjectTerminalsForMention([t1, t2], 'terminal 1', enI18n.t)).toEqual([t1])
    expect(filterProjectTerminalsForMention([t1, t2], '终端 1', zhI18n.t)).toEqual([t1])
    expect(filterProjectTerminalsForMention([t1, t2], 'nonexistent', enI18n.t)).toEqual([])

    // 3-tier mention subtitle resolution & filtering (script/foreground -> lastCommand -> cwd · shell).
    const tScript = makeTerminal({
      id: '33333333-3333-4333-8333-333333333333',
      index: 3,
      title: 'Dev Server',
      defaultTitleIndex: undefined,
      foregroundCommand: 'node',
      lastCommand: 'pnpm run dev',
      cwd: '/tmp/pact-demo',
      shell: '/bin/zsh',
    })
    const tExited = makeTerminal({
      id: '44444444-4444-4444-8444-444444444444',
      index: 4,
      title: 'Terminal 4',
      defaultTitleIndex: 4,
      state: 'exited',
      exitCode: 1,
      foregroundCommand: null,
      lastCommand: 'vitest',
      cwd: '/tmp/pact-demo',
      shell: '/bin/zsh',
    })
    const tIdle = makeTerminal({
      id: '55555555-5555-4555-8555-555555555555',
      index: 5,
      title: 'Terminal 5',
      defaultTitleIndex: 5,
      foregroundCommand: null,
      lastCommand: null,
      cwd: 'C:\\repo\\apps\\desktop\\',
      shell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    })

    expect(resolveTerminalCommandLabel(tScript)).toBe('pnpm run dev')
    expect(resolveTerminalCommandLabel(tExited)).toBe('vitest')
    expect(resolveTerminalCommandLabel(tIdle)).toBeUndefined()
    expect(resolveTerminalFallbackLocation(tIdle)).toBe('desktop · powershell')
    expect(resolveTerminalMentionSubtitle(tScript)).toBe('pnpm run dev')
    expect(resolveTerminalMentionSubtitle(tExited)).toBe('vitest')
    expect(resolveTerminalMentionSubtitle(tIdle)).toBe('desktop · powershell')
    expect(filterProjectTerminalsForMention([tScript, tExited, tIdle], 'pnpm', enI18n.t)).toEqual([
      tScript,
    ])
    expect(
      filterProjectTerminalsForMention([tScript, tExited, tIdle], 'powershell', enI18n.t),
    ).toEqual([tIdle])
  })

  it('renders live and closed-tab ComposerTerminalChips with anchored preview dialog, Focus terminal, Escape dismiss, and remove', async () => {
    stubLocale('en')
    const liveTerm = makeTerminal({
      id: '11111111-1111-4111-8111-111111111111',
      index: 1,
      title: 'Terminal 1',
      defaultTitleIndex: 1,
      state: 'exited',
      exitCode: 1,
    })
    const attachments: ComposerTerminalAttachmentDraft[] = [
      {
        terminalId: liveTerm.id,
        title: 'Terminal 1',
        defaultTitleIndex: 1,
        cwd: '/tmp/project',
        command: 'pnpm test',
        state: 'exited',
        exitCode: 1,
        inputEpoch: 1,
        capturedText: 'AssertionError: expected 401 to equal 200',
        capturedTruncated: true,
        capturedAt: '2026-12-09T00:00:00.000Z',
        tailStatus: 'ready',
      },
      {
        terminalId: '22222222-2222-4222-8222-222222222222',
        title: 'Terminal 2',
        defaultTitleIndex: 2,
        cwd: '/tmp/project',
        state: 'running',
        exitCode: null,
        inputEpoch: 1,
        capturedText: 'vite ready on 5173',
        capturedTruncated: false,
        capturedAt: '2026-12-09T00:00:00.000Z',
        tailStatus: 'ready',
      },
    ]

    const onRemove = vi.fn<(terminalId: string) => void>()
    const onFocusTerminal = vi.fn<(terminalId: string) => void>()

    const { container } = render(
      <LocaleProvider>
        <ComposerTerminalChips
          attachments={attachments}
          projectTerminals={[liveTerm]}
          disabled={false}
          onRemove={onRemove}
          onFocusTerminal={onFocusTerminal}
        />
      </LocaleProvider>,
    )

    await waitFor(() => {
      expect(screen.getByText('Tab closed · snapshot kept')).toBeTruthy()
    })
    expect(
      container
        .querySelector(`[data-pact-terminal-chip="${liveTerm.id}"]`)
        ?.getAttribute('data-closed-snapshot'),
    ).toBe('false')
    expect(
      container
        .querySelector('[data-pact-terminal-chip="22222222-2222-4222-8222-222222222222"]')
        ?.getAttribute('data-closed-snapshot'),
    ).toBe('true')

    // Click live chip -> opens preview section (not <dialog> so workspace shortcuts remain enabled)
    // with Tail 8 KiB badge and Focus terminal action.
    const liveTrigger = screen.getByRole('button', { name: 'Preview Terminal 1 output' })
    fireEvent.click(liveTrigger)
    expect(container.querySelector('section[data-pact-terminal-preview]')).toBeTruthy()
    expect(container.querySelector('dialog[open]')).toBeNull()
    expect(screen.getByText('AssertionError: expected 401 to equal 200')).toBeTruthy()
    expect(screen.getByText('Tail 8 KiB')).toBeTruthy()

    // Persistent closed ComposerIsland listboxes (inert + aria-hidden) must NOT block Escape dismissal,
    // while an active open listbox or expanded menu trigger causes Escape to yield.
    const closedListbox = document.createElement('div')
    closedListbox.setAttribute('role', 'listbox')
    closedListbox.setAttribute('aria-hidden', 'true')
    closedListbox.setAttribute('inert', '')
    closedListbox.setAttribute('data-open', 'false')
    document.body.appendChild(closedListbox)

    const openListbox = document.createElement('div')
    openListbox.setAttribute('role', 'listbox')
    openListbox.setAttribute('aria-hidden', 'false')
    openListbox.setAttribute('data-open', 'true')
    document.body.appendChild(openListbox)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(container.querySelector('[data-pact-terminal-preview]')).toBeTruthy()
    openListbox.remove()

    const openMenuTrigger = document.createElement('button')
    openMenuTrigger.setAttribute('aria-haspopup', 'menu')
    openMenuTrigger.setAttribute('aria-expanded', 'true')
    document.body.appendChild(openMenuTrigger)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(container.querySelector('[data-pact-terminal-preview]')).toBeTruthy()
    openMenuTrigger.remove()

    fireEvent.click(screen.getByRole('button', { name: 'Focus terminal' }))
    expect(onFocusTerminal).toHaveBeenCalledWith(liveTerm.id)
    expect(container.querySelector('[data-pact-terminal-preview]')).toBeNull()

    // Click closed-tab chip -> preserves captured snapshot and hides Focus terminal.
    const closedTrigger = screen.getByRole('button', { name: 'Preview Terminal 2 output' })
    fireEvent.click(closedTrigger)
    expect(screen.getByText('vite ready on 5173')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Focus terminal' })).toBeNull()

    // Escape from inside preview closes preview even with persistent closed listbox mounted, and restores focus.
    const closeBtn = screen.getByRole('button', { name: 'Close' })
    closeBtn.focus()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(container.querySelector('[data-pact-terminal-preview]')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(closedTrigger))
    closedListbox.remove()

    // Remove button invokes onRemove.
    fireEvent.click(screen.getByRole('button', { name: 'Remove Terminal 1' }))
    expect(onRemove).toHaveBeenCalledWith(liveTerm.id)
  })

  it('renders SentTerminalAttachmentCards collapsed by default, expands on click, and localizes defaultTitleIndex in zh-Hans', async () => {
    stubLocale('zh-Hans')
    const snapshots: TerminalAttachmentSnapshot[] = [
      {
        terminalId: '11111111-1111-4111-8111-111111111111',
        title: 'Terminal 1',
        defaultTitleIndex: 1,
        cwd: '/tmp/project',
        worktreeBranch: 'feat/auth',
        command: 'pnpm test',
        state: 'exited',
        exitCode: 1,
        truncated: true,
        capturedAt: '2026-12-09T00:00:00.000Z',
        excerpt: 'FAIL src/auth/token.test.ts',
      },
    ]

    const { container } = render(
      <LocaleProvider>
        <SentTerminalAttachmentCards attachments={snapshots} hasBodyText={false} />
      </LocaleProvider>,
    )

    await waitFor(() => {
      expect(screen.getByText('终端 1')).toBeTruthy()
    })
    expect(container.querySelector('[data-pact-sent-terminal-body]')).toBeNull()
    expect(screen.queryByText('FAIL src/auth/token.test.ts')).toBeNull()

    const toggleBtn = screen.getByRole('button', { name: '展开或收起 终端 1 输出' })
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggleBtn)
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('FAIL src/auth/token.test.ts')).toBeTruthy()
  })

  it('enforces dedupe, max-3 cap, updates, removal, and non-empty draft checks in ComposerResidencyStore', () => {
    const transport: ComposerResidencyTransport = {
      uploadImage: vi.fn<ComposerResidencyTransport['uploadImage']>(),
      chooseImages: vi.fn<ComposerResidencyTransport['chooseImages']>(),
      releaseImage: vi.fn<(sessionId: string, imageId: string) => void>(),
      releasePreparedInput: vi.fn<(sessionId: string, inputId: string) => void>(),
    }
    const store = new ComposerResidencyStore({
      activeSessionId: 's1',
      onNotice: vi.fn<(msg: string) => void>(),
      transport,
    })
    try {
      expect(
        store.addComposerTerminalAttachment(
          's1',
          makeDraft('11111111-1111-4111-8111-111111111111', 'Terminal 1'),
        ),
      ).toBe('added')
      // Same terminalId updates in place without duplicating.
      expect(
        store.addComposerTerminalAttachment('s1', {
          ...makeDraft('11111111-1111-4111-8111-111111111111', 'Terminal 1'),
          capturedText: 'hello',
          tailStatus: 'ready',
        }),
      ).toBe('updated')
      expect(store.getDraft('s1')?.terminalAttachments).toHaveLength(1)
      expect(emptyComposerDraft(store.getDraft('s1')!)).toBe(false)

      expect(
        store.addComposerTerminalAttachment(
          's1',
          makeDraft('22222222-2222-4222-8222-222222222222', 'Terminal 2'),
        ),
      ).toBe('added')
      expect(
        store.addComposerTerminalAttachment(
          's1',
          makeDraft('33333333-3333-4333-8333-333333333333', 'Terminal 3'),
        ),
      ).toBe('added')
      // 4th distinct terminal hits MAX_TERMINAL_ATTACHMENTS_PER_MESSAGE (3).
      expect(
        store.addComposerTerminalAttachment(
          's1',
          makeDraft('44444444-4444-4444-8444-444444444444', 'Terminal 4'),
        ),
      ).toBe('limit')

      store.updateComposerTerminalAttachment(
        's1',
        '22222222-2222-4222-8222-222222222222',
        (existing) => ({ ...existing, capturedText: 'tail output', tailStatus: 'ready' }),
      )
      expect(
        store.getDraft('s1')?.terminalAttachments?.find((item) => item.title === 'Terminal 2')
          ?.capturedText,
      ).toBe('tail output')

      store.removeComposerTerminalAttachment('s1', '22222222-2222-4222-8222-222222222222')
      expect(store.getDraft('s1')?.terminalAttachments).toHaveLength(2)
    } finally {
      store.dispose()
    }
  })

  it('prevents mid-send tail hydration from stranding submitted text, preserves follow-up re-attachments by attachmentId, and clears stale re-attach metadata', () => {
    const transport: ComposerResidencyTransport = {
      uploadImage: vi.fn<ComposerResidencyTransport['uploadImage']>(),
      chooseImages: vi.fn<ComposerResidencyTransport['chooseImages']>(),
      releaseImage: vi.fn<(sessionId: string, imageId: string) => void>(),
      releasePreparedInput: vi.fn<(sessionId: string, inputId: string) => void>(),
    }
    const store = new ComposerResidencyStore({
      activeSessionId: 's1',
      onNotice: vi.fn<(msg: string) => void>(),
      transport,
    })
    try {
      const t1 = '11111111-1111-4111-8111-111111111111'

      // (a) Re-attaching after command clears & across inputEpoch bump discards stale fields.
      expect(
        store.addComposerTerminalAttachment('s1', {
          ...makeDraft(t1, 'Terminal 1'),
          command: 'pnpm test',
          inputEpoch: 1,
          capturedText: 'old epoch output',
          tailStatus: 'ready',
        }),
      ).toBe('added')
      expect(
        store.addComposerTerminalAttachment('s1', {
          ...makeDraft(t1, 'Terminal 1'),
          inputEpoch: 2,
          tailStatus: 'loading',
        }),
      ).toBe('updated')
      const reattached = store.getDraft('s1')?.terminalAttachments?.[0]
      expect(reattached?.command).toBeUndefined()
      expect(reattached?.capturedText).toBeUndefined()

      // (b) Mid-send tail hydration aligns pending.composerRevision so settleSubmission clears text + chip.
      store.setComposer('s1', 'fix this ')
      const submittedDraft = store.getDraft('s1')!
      const a1 = submittedDraft.terminalAttachments![0]!.attachmentId!
      store.setPendingSubmission('s1', {
        kind: 'message',
        sourceDocument: submittedDraft,
        imageIds: [],
        terminalAttachments: [{ terminalId: t1, title: 'Terminal 1' }],
        composerRevision: submittedDraft.revision ?? 0,
        operationId: 'op-1',
        clientMessageId: 'msg-1',
        content: 'fix this',
        composerSnapshot: 'fix this ',
        commentIds: [],
        expectedCommentsRevision: 0,
      })
      store.updateComposerTerminalAttachment(
        's1',
        t1,
        (curr) => ({ ...curr, capturedText: 'hydrated tail', tailStatus: 'ready' }),
        a1,
      )
      store.settleSubmission('s1', 'msg-1')
      expect(store.getDraft('s1')?.text).toBe('')
      expect(store.getDraft('s1')?.terminalAttachments).toBeUndefined()

      // (c) Follow-up re-attachment of the same persistent terminalId survives earlier submission settle.
      expect(
        store.addComposerTerminalAttachment('s1', {
          ...makeDraft(t1, 'Terminal 1'),
          attachmentId: 'att-first',
          inputEpoch: 2,
          capturedText: 'first',
          tailStatus: 'ready',
        }),
      ).toBe('added')
      const firstDraft = store.getDraft('s1')!
      store.setPendingSubmission('s1', {
        kind: 'message',
        sourceDocument: firstDraft,
        imageIds: [],
        terminalAttachments: [{ terminalId: t1, title: 'Terminal 1' }],
        composerRevision: firstDraft.revision ?? 0,
        operationId: 'op-2',
        clientMessageId: 'msg-2',
        content: '',
        composerSnapshot: '',
        commentIds: [],
        expectedCommentsRevision: 0,
      })
      // User starts a follow-up draft and re-attaches the same terminal tab while ACK is pending.
      store.setComposer('s1', 'follow up')
      expect(
        store.addComposerTerminalAttachment('s1', {
          ...makeDraft(t1, 'Terminal 1'),
          attachmentId: 'att-second',
          inputEpoch: 2,
          capturedText: 'second',
          tailStatus: 'ready',
        }),
      ).toBe('updated')
      store.settleSubmission('s1', 'msg-2')
      expect(store.getDraft('s1')?.text).toBe('follow up')
      expect(store.getDraft('s1')?.terminalAttachments?.[0]?.attachmentId).toBe('att-second')

      // (d) Active sending operation blocks terminal add/remove.
      store.updateSessionOperations('s1', (curr) => ({ ...curr, sendingOperationId: 'op-send' }))
      expect(store.addComposerTerminalAttachment('s1', makeDraft(t1, 'Terminal 1'))).toBe('locked')
      store.removeComposerTerminalAttachment('s1', t1)
      expect(store.getDraft('s1')?.terminalAttachments).toHaveLength(1)
    } finally {
      store.dispose()
    }
  })
})
