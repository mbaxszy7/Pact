import type { Virtualizer } from '@tanstack/react-virtual'
import type { ComponentProps } from 'react'

// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
// oxlint-disable-next-line eslint/no-restricted-imports -- jsdom lacks browser SubtleCrypto; this test-only provider verifies the real source hash.
import { webcrypto } from 'node:crypto'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AgentRun, ConversationPage, DesktopBridge, WorkspaceChangeSet } from '@pact/contracts'

import {
  BUILTIN_ADVISOR_ROLE_ID,
  BUILTIN_ADVISOR_SLUG,
  collaborationActor,
  collaborationTaskSchema,
  DEFAULT_COLLABORATION_LIMITS,
  LEAD_ROLE_ID,
  MESSAGE_ANCHOR_TEXT_BASIS,
  defaultBuiltInSessionAdvisorRole,
} from '@pact/contracts'

import { WorkspaceHostScope } from '../../app/remote-host-scope'
import { LocaleProvider } from '../../i18n/LocaleProvider'
import { collaborationFixture, reportPage, markdownPage } from './collaboration.test-helper'
import { composerBridgeFixture } from './composer.test-helper'
import {
  buildTurnFooterPlacements,
  resolveSessionRoleLabel,
  transcriptRowSpacing,
} from './conversation-view-helpers'
import { windowFromPage } from './conversation-window'
import { ConversationView } from './ConversationView'
import { CurrentPlanPanel, type CurrentPlanDocument } from './CurrentPlanPanel'
import { focusProjectionRange } from './message-selection'
import { CrossSessionOriginBadge } from './SessionControlReceiptRow'
import {
  useConversationPlanPreview,
  type ConversationMessageNavigation,
} from './useConversationPlanPreview'
import { WorkspaceChangesCard } from './WorkspaceChangesCard'

const virtualState = vi.hoisted(() => ({
  interactive: false,
  instance: undefined as Virtualizer<Element, Element> | undefined,
}))

vi.mock('@tanstack/react-virtual', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-virtual')>()
  return {
    ...actual,
    useVirtualizer: (options: Parameters<typeof actual.useVirtualizer>[0]) => {
      const instance = actual.useVirtualizer({
        ...options,
        initialRect: { width: 900, height: 600 },
        observeElementRect: (_instance, callback) => {
          callback({ width: 900, height: 600 })
          return () => undefined
        },
        observeElementOffset: (owner, callback) => {
          if (virtualState.interactive && owner.scrollElement) {
            const element = owner.scrollElement
            const stopObserving = options.observeElementOffset?.(owner, callback)
            callback(element.scrollTop, false)
            if (stopObserving) return stopObserving
            const observe = () => callback(element.scrollTop, true)
            element.addEventListener('scroll', observe)
            return () => element.removeEventListener('scroll', observe)
          }
          callback(0, false)
          return () => undefined
        },
        measureElement: () => (virtualState.interactive ? 100 : 180),
        scrollToFn: (offset, { adjustments }, owner) => {
          if (!owner.scrollElement) return
          owner.scrollElement.scrollTop = offset + (adjustments ?? 0)
          if (virtualState.interactive) {
            const element = owner.scrollElement
            queueMicrotask(() => element.dispatchEvent(new Event('scroll')))
          }
        },
      })
      virtualState.instance = instance
      return instance
    },
  }
})

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, 'showPopover', {
    configurable: true,
    value: vi.fn<(this: HTMLElement) => void>(function (this: HTMLElement) {
      // jsdom keeps the popover UA display:none rule without a native top layer.
      this.style.display = 'block'
    }),
  })
  Object.defineProperty(HTMLElement.prototype, 'hidePopover', {
    configurable: true,
    value: vi.fn<() => void>(),
  })
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener: vi.fn<() => void>(),
    removeEventListener: vi.fn<() => void>(),
  }))
  virtualState.interactive = false
  virtualState.instance = undefined
  Object.defineProperty(crypto, 'subtle', { configurable: true, value: webcrypto.subtle })
  Object.defineProperty(Element.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn<() => void>(),
  })
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
    configurable: true,
    value: vi.fn<() => DOMRect>(() => new DOMRect(0, 0, 80, 20)),
  })
  Object.defineProperty(Range.prototype, 'getClientRects', {
    configurable: true,
    value: () => [new DOMRect(0, 0, 80, 20)],
  })
  vi.stubGlobal('pact', composerBridgeFixture())
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
    window.setTimeout(() => callback(0), 0),
  )
  vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('does not reclaim Comment focus after the user moves to the Composer before its opening frame', async () => {
  const frames = new Map<number, FrameRequestCallback>()
  let frameId = 0
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = ++frameId
    frames.set(id, callback)
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
  const { props, run } = recordingFixture()
  delete run.workspaceChanges
  props.snapshot!.nativeContexts = []
  function View() {
    const [composer, setComposer] = useState('')
    return <ConversationView {...props} composer={composer} onComposerChange={setComposer} />
  }
  const mounted = render(<View />)
  const source = mounted.container.querySelector<HTMLElement>('[data-pact-message-content]')!
  expect(focusProjectionRange(source, 0, 4, { scroll: false, highlight: false })).toBe(true)
  fireEvent.keyUp(source)
  fireEvent.click(await screen.findByRole('button', { name: 'Comment on selected text' }))
  const comment = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Comment' })
  fireEvent.change(comment, { target: { value: 'Keep this original Comment.' } })
  const composer = screen.getByRole('combobox', { name: 'Message' })
  act(() => {
    comment.focus()
    composer.focus()
    const pending = [...frames.values()]
    frames.clear()
    for (const callback of pending) {
      callback(0)
    }
  })
  expect(document.activeElement).toBe(composer)
  // Dispatch to the actual focused input; never refocus to conceal a pending focus transfer.
  const input = new InputEvent('beforeinput', {
    inputType: 'insertText',
    data: '@advisor',
    bubbles: true,
    cancelable: true,
  })
  Object.defineProperty(input, 'getTargetRanges', { value: () => [] })
  fireEvent(document.activeElement!, input)
  expect(composer.textContent).toBe('@advisor')
  expect(comment.value).toBe('Keep this original Comment.')
  expect(screen.getByRole('option', { name: /@advisor/u })).toBeDefined()
})

function dispatchBeforeToggle(el: HTMLElement, newState: 'open' | 'closed'): void {
  const toggleEvent = new Event('beforetoggle', { bubbles: false })
  Object.defineProperty(toggleEvent, 'newState', { value: newState })
  el.dispatchEvent(toggleEvent)
}

function typeInActiveComposer(text: string): void {
  const input = new InputEvent('beforeinput', {
    inputType: 'insertText',
    data: text,
    bubbles: true,
    cancelable: true,
  })
  Object.defineProperty(input, 'getTargetRanges', { value: () => [] })
  fireEvent(document.activeElement!, input)
}

it('restores Composer focus and caret synchronously on mention subview exit and Escape without rAF, respects hidePopover order and light-dismiss, and discards stale focus on hide/disable/session switch', () => {
  const frames = new Map<number, FrameRequestCallback>()
  let frameId = 0
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = ++frameId
    frames.set(id, callback)
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))

  const events: string[] = []
  Object.defineProperty(HTMLElement.prototype, 'showPopover', {
    configurable: true,
    value: vi.fn<(this: HTMLElement) => void>(function (this: HTMLElement) {
      dispatchBeforeToggle(this, 'open')
      this.style.display = 'block'
    }),
  })
  Object.defineProperty(HTMLElement.prototype, 'hidePopover', {
    configurable: true,
    value: vi.fn<(this: HTMLElement) => void>(function (this: HTMLElement) {
      if (this.classList.contains('pact-mention-menu')) {
        events.push('hidePopover')
      }
      dispatchBeforeToggle(this, 'closed')
      this.style.display = ''
    }),
  })

  const { props, run } = recordingFixture()
  delete run.workspaceChanges
  props.snapshot!.nativeContexts = []
  function View({
    visible = true,
    session = props.session,
  }: {
    visible?: boolean
    session?: typeof props.session
  }) {
    const [composer, setComposer] = useState('')
    return (
      <>
        <button type="button" data-test-outside-focus>
          Outside
        </button>
        <ConversationView
          {...props}
          session={session}
          visible={visible}
          composer={composer}
          onComposerChange={setComposer}
        />
      </>
    )
  }
  const mounted = render(<View />)
  const composer = screen.getByRole('combobox', { name: 'Message' })
  const outsideButton = mounted.container.querySelector<HTMLButtonElement>(
    '[data-test-outside-focus]',
  )!
  composer.addEventListener('focus', () => {
    events.push('composerFocus')
  })

  const collapseSelectionToZero = (): void => {
    // Reproduce Chromium's behavior where focusing a subview <input> detaches ComposerEditor's
    // selection (or resets it to offset 0 on unfocused host.focus() without select(caret, caret)).
    const selection = window.getSelection()
    selection?.removeAllRanges()
    const range = document.createRange()
    range.setStart(composer, 0)
    range.collapse(true)
    selection?.addRange(range)
  }

  const assertCaretAt = (expectedOffset: number): void => {
    const selection = window.getSelection()
    expect(selection?.rangeCount).toBe(1)
    expect(composer.contains(selection!.anchorNode)).toBe(true)
    expect(selection!.anchorOffset).toBe(expectedOffset)
    expect(selection!.focusOffset).toBe(expectedOffset)
  }

  const selectCategory = (category: 'files' | 'conversations'): HTMLElement => {
    const button = mounted.container.querySelector<HTMLElement>(
      `[data-mention-category="${category}"]`,
    )
    expect(button).not.toBeNull()
    for (let step = 0; step < 8 && button!.getAttribute('aria-selected') !== 'true'; step += 1) {
      fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
    }
    expect(button!.getAttribute('aria-selected')).toBe('true')
    return button!
  }

  // Prefixed draft ("hello @", caret = 7) verifies caret restoration prevents keyup onCursor(0).
  act(() => {
    composer.focus()
  })
  typeInActiveComposer('hello @')
  expect(composer.textContent).toBe('hello @')

  // R01: Enter @ -> Files, zero out Composer selection, exit via Backspace with rAF stalled.
  selectCategory('files')
  fireEvent.keyDown(document.activeElement!, { key: 'Enter' })
  const firstFilesInput = mounted.container.querySelector<HTMLInputElement>(
    '[data-pact-mention-files-input]',
  )
  expect(firstFilesInput).not.toBeNull()
  expect(document.activeElement).toBe(firstFilesInput)

  collapseSelectionToZero()
  fireEvent.keyDown(document.activeElement!, { key: 'Backspace' })
  fireEvent.keyUp(document.activeElement!, { key: 'Backspace' })
  expect(mounted.container.querySelector('[data-pact-mention-files-input]')).toBeNull()
  expect(document.activeElement).toBe(composer)
  assertCaretAt(7)
  expect(
    mounted.container
      .querySelector('[data-mention-category="files"]')
      ?.getAttribute('aria-selected'),
  ).toBe('true')

  // Immediately re-enter Files via Enter with 0 rAF frames flushed.
  fireEvent.keyDown(document.activeElement!, { key: 'Enter' })
  const reopenedFilesInput = mounted.container.querySelector<HTMLInputElement>(
    '[data-pact-mention-files-input]',
  )
  expect(reopenedFilesInput).not.toBeNull()
  expect(document.activeElement).toBe(reopenedFilesInput)

  // R02: Return to Level-1, enter @ -> Conversations, verify Backspace + caret + immediate Enter.
  collapseSelectionToZero()
  fireEvent.keyDown(document.activeElement!, { key: 'Backspace' })
  fireEvent.keyUp(document.activeElement!, { key: 'Backspace' })
  expect(document.activeElement).toBe(composer)
  assertCaretAt(7)

  selectCategory('conversations')
  fireEvent.keyDown(document.activeElement!, { key: 'Enter' })
  const firstConversationsInput = mounted.container.querySelector<HTMLInputElement>(
    '[data-pact-mention-conversations-input]',
  )
  expect(firstConversationsInput).not.toBeNull()
  expect(document.activeElement).toBe(firstConversationsInput)

  collapseSelectionToZero()
  fireEvent.keyDown(document.activeElement!, { key: 'Backspace' })
  fireEvent.keyUp(document.activeElement!, { key: 'Backspace' })
  expect(mounted.container.querySelector('[data-pact-mention-conversations-input]')).toBeNull()
  expect(document.activeElement).toBe(composer)
  assertCaretAt(7)
  expect(
    mounted.container
      .querySelector('[data-mention-category="conversations"]')
      ?.getAttribute('aria-selected'),
  ).toBe('true')

  fireEvent.keyDown(document.activeElement!, { key: 'Enter' })
  const reopenedConversationsInput = mounted.container.querySelector<HTMLInputElement>(
    '[data-pact-mention-conversations-input]',
  )
  expect(reopenedConversationsInput).not.toBeNull()
  expect(document.activeElement).toBe(reopenedConversationsInput)

  // R03: Escape closes popover via hidePopover() BEFORE restoring composer focus and caret.
  events.length = 0
  collapseSelectionToZero()
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
  fireEvent.keyUp(document.activeElement!, { key: 'Escape' })
  expect(mounted.container.querySelector('[data-pact-mention-conversations-input]')).toBeNull()
  expect(mounted.container.querySelector('.pact-mention-menu')?.getAttribute('data-open')).toBe(
    'false',
  )
  expect(document.activeElement).toBe(composer)
  assertCaretAt(7)
  expect(events.indexOf('hidePopover')).toBeGreaterThanOrEqual(0)
  expect(events.indexOf('composerFocus')).toBeGreaterThan(events.indexOf('hidePopover'))

  // R04: Outside-click light-dismiss (beforetoggle closed -> restoreFocus: false) must NOT steal focus.
  typeInActiveComposer(' @')
  selectCategory('conversations')
  fireEvent.keyDown(document.activeElement!, { key: 'Enter' })
  expect(document.activeElement).toBe(
    mounted.container.querySelector('[data-pact-mention-conversations-input]'),
  )
  const mentionMenu = mounted.container.querySelector<HTMLElement>('.pact-mention-menu')!
  act(() => {
    outsideButton.focus()
    dispatchBeforeToggle(mentionMenu, 'closed')
  })
  expect(mounted.container.querySelector('[data-pact-mention-conversations-input]')).toBeNull()
  expect(mentionMenu.getAttribute('data-open')).toBe('false')
  expect(document.activeElement).toBe(outsideButton)

  // R05: Inactivation (visible=false) during exit discards pending focus and never steals focus later.
  act(() => {
    composer.focus()
  })
  typeInActiveComposer(' @')
  selectCategory('files')
  fireEvent.keyDown(document.activeElement!, { key: 'Enter' })
  expect(document.activeElement).toBe(
    mounted.container.querySelector('[data-pact-mention-files-input]'),
  )
  act(() => {
    outsideButton.focus()
    fireEvent.click(mounted.container.querySelector('[data-pact-mention-files-back]')!)
    mounted.rerender(<View visible={false} />)
  })
  expect(document.activeElement).toBe(outsideButton)
  act(() => {
    mounted.rerender(<View visible={true} />)
  })
  expect(document.activeElement).toBe(outsideButton)

  // R05: Archived session during exit also discards pending focus cleanly and never fires on restore.
  act(() => {
    composer.focus()
  })
  typeInActiveComposer(' @')
  selectCategory('files')
  fireEvent.keyDown(document.activeElement!, { key: 'Enter' })
  const archivedSession = { ...props.session, status: 'archived' as const }
  act(() => {
    outsideButton.focus()
    fireEvent.click(mounted.container.querySelector('[data-pact-mention-files-back]')!)
    mounted.rerender(<View session={archivedSession} />)
  })
  expect(document.activeElement).toBe(outsideButton)
  act(() => {
    mounted.rerender(<View session={props.session} />)
  })
  expect(document.activeElement).toBe(outsideButton)

  // R05: Session switch during exit also discards pending focus cleanly.
  const restoredComposer = screen.getByRole('combobox', { name: 'Message' })
  act(() => {
    restoredComposer.focus()
  })
  typeInActiveComposer(' @')
  selectCategory('files')
  fireEvent.keyDown(document.activeElement!, { key: 'Enter' })
  expect(mounted.container.querySelector('[data-pact-mention-files-back]')).not.toBeNull()
  const nextSession = { ...props.session, id: 'session-other-focus-guard' }
  act(() => {
    outsideButton.focus()
    fireEvent.click(mounted.container.querySelector('[data-pact-mention-files-back]')!)
    mounted.rerender(<View session={nextSession} />)
  })
  expect(document.activeElement).toBe(outsideButton)
})

it.each(['opening', 'focus-return', 'window-blur', 'close', 'visible-return'] as const)(
  'owns the pending Comment focus request through %s and preserves an existing selection',
  async (mode) => {
    const frames = new Map<number, FrameRequestCallback>()
    let frameId = 0
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      const id = ++frameId
      frames.set(id, callback)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
    const { props, run } = recordingFixture()
    delete run.workspaceChanges
    props.snapshot!.nativeContexts = []
    const mounted = render(<ConversationView {...props} />)
    const source = mounted.container.querySelector<HTMLElement>('[data-pact-message-content]')!
    source.tabIndex = -1
    act(() => source.focus())
    expect(focusProjectionRange(source, 0, 4, { scroll: false, highlight: false })).toBe(true)
    fireEvent.keyUp(source)
    fireEvent.click(await screen.findByRole('button', { name: 'Comment on selected text' }))
    const comment = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Comment' })
    fireEvent.change(comment, { target: { value: 'An unchanged Comment draft.' } })
    const origin = document.activeElement
    if (!(origin instanceof HTMLElement)) throw Error('Opening focus origin is unavailable')
    const pending = [...frames.values()]
    let expectedFocus: Element = origin
    act(() => {
      if (mode === 'focus-return') {
        screen.getByRole('combobox', { name: 'Message' }).focus()
        origin.focus()
      }
      if (mode === 'window-blur') window.dispatchEvent(new Event('blur'))
    })
    if (mode === 'visible-return') {
      const composer = screen.getByRole('combobox', { name: 'Message' })
      act(() => composer.focus())
      expectedFocus = composer
      mounted.rerender(<ConversationView {...props} visible={false} />)
      mounted.rerender(<ConversationView {...props} visible />)
      pending.push(...frames.values())
    }
    if (mode === 'close')
      fireEvent.click(screen.getByRole('button', { name: 'Close Comment editor' }))
    // Also exercise a callback already dequeued by the browser before cancellation.
    act(() => {
      frames.clear()
      for (const callback of pending) callback(0)
    })
    const focusedAfterFrame = document.activeElement
    let openingCaretAtEnd: boolean | undefined
    let selectionPreserved: boolean | undefined
    if (mode === 'opening') {
      openingCaretAtEnd = comment.selectionStart === comment.value.length
      comment.setSelectionRange(2, 7)
      mounted.rerender(<ConversationView {...props} composer="An independent draft" />)
      act(() => {
        for (const callback of frames.values()) callback(0)
        frames.clear()
      })
      selectionPreserved =
        document.activeElement === comment &&
        comment.selectionStart === 2 &&
        comment.selectionEnd === 7
    }
    expect(comment.isConnected).toBe(mode !== 'close')
    expect(focusedAfterFrame).toBe(mode === 'opening' ? comment : expectedFocus)
    expect(openingCaretAtEnd).toBe(mode === 'opening' ? true : undefined)
    expect(selectionPreserved).toBe(mode === 'opening' ? true : undefined)
    expect(comment.value).toBe('An unchanged Comment draft.')
  },
)

it('keeps pre-steer and post-steer segments visible in place with independent work log summaries when steer settles', () => {
  const { props, run } = recordingFixture()
  delete run.workspaceChanges
  const steerUserId = crypto.randomUUID()
  run.status = 'completed'
  run.nativeEffectsState = 'settled'
  run.steerSummary = {
    settled: true,
    lastInputMessageId: steerUserId,
    lastInputSequence: 2,
    activeSegmentOrdinal: 1,
    hasActiveSegmentBody: true,
  }
  props.snapshot!.messages.push(
    {
      id: crypto.randomUUID(),
      sessionId: props.session.id,
      runId: run.id,
      replyToMessageId: run.userMessageId,
      role: 'assistant',
      agentId: 'codex',
      content: 'Pre-steer segment M1.',
      contentRevision: 0,
      state: 'complete',
      sequence: 1,
      segmentOrdinal: 0,
      segmentFrozen: true,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
    },
    {
      id: steerUserId,
      sessionId: props.session.id,
      role: 'user',
      content: 'Steered follow-up U2.',
      contentRevision: 0,
      state: 'complete',
      sequence: 2,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
    },
    {
      id: crypto.randomUUID(),
      sessionId: props.session.id,
      runId: run.id,
      replyToMessageId: steerUserId,
      role: 'assistant',
      agentId: 'codex',
      content: 'Post-steer segment M2.',
      contentRevision: 0,
      state: 'complete',
      sequence: 3,
      segmentOrdinal: 1,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
    },
  )
  props.snapshot = { ...props.snapshot!, runs: [{ ...run }] }
  render(<ConversationView {...props} />)
  expect(screen.getByText('Pre-steer segment M1.')).toBeTruthy()
  expect(screen.getByText('Steered follow-up U2.')).toBeTruthy()
  expect(screen.getByText('Post-steer segment M2.')).toBeTruthy()
  expect(screen.queryByRole('button', { name: /Earlier responses/iu })).toBeNull()
})

it.each(['no-output', 'structured-only', 'changes-only', 'answered-changes'] as const)(
  'shows exactly one collaboration recovery/action entry for a settled %s Run',
  async (mode) => {
    const { props, run } = recordingFixture()
    const user = props.snapshot!.messages[0]!
    const task = collaborationTaskSchema.parse({
      protocol: 'native-workflow-v1',
      owner: 'codex',
      automation: 'paused',
      inputSequence: 0,
      handledInputSequence: 0,
      id: crypto.randomUUID(),
      sessionId: props.session.id,
      runId: run.id,
      taskMessageId: user.id,
      kind: 'plan',
      openMode: true,
      revision: 1,

      reviewer: 'claude',
      task: 'Implement cancellation.',
      stage: 'implement',
      actor: 'codex',
      status: mode === 'no-output' ? 'failed' : 'waiting',
      planVersion: 0,
      discussionRounds: 0,

      reviewCycles: 0,
      repairAttempts: 0,

      ...(mode === 'no-output' ? { notice: 'Failed before output.' } : {}),
    })
    run.collaboration = { taskId: task.id, kind: 'plan', stage: 'implement' }
    run.nativeEffectsState = 'settled'
    run.status = mode === 'no-output' ? 'failed' : 'completed'
    user.runId = run.id
    if (!['changes-only', 'answered-changes'].includes(mode)) delete run.workspaceChanges
    else if (run.workspaceChanges) {
      run.workspaceChanges.state = 'ready'
      run.workspaceChanges.finalizedAt = run.updatedAt
    }
    props.snapshot!.nativeContexts = []
    props.history.window!.latestRun = run
    if (mode === 'structured-only' || mode === 'answered-changes')
      props.snapshot!.messages.push({
        id: crypto.randomUUID(),
        sessionId: props.session.id,
        role: 'assistant',
        agentId: 'codex',
        runId: run.id,
        replyToMessageId: user.id,
        content: mode === 'answered-changes' ? 'Implementation complete.' : '',
        contentRevision: 0,
        state: 'complete',
        sequence: 1,
        createdAt: run.createdAt,
        updatedAt: run.updatedAt,
      })
    const bridge = {
      ...composerBridgeFixture(),
      getConversation: vi.fn<DesktopBridge['getConversation']>().mockResolvedValue({
        ok: true,
        value: {
          scope: 'collaboration',
          sessionId: props.session.id,
          view: {
            task,
            availableActions: [mode === 'no-output' ? 'retry' : 'resume'],
            actionable: true,
            accepted: mode !== 'no-output',
            reportAvailable: mode !== 'no-output',
          },
        },
      }),
    }
    vi.stubGlobal('pact', bridge)
    render(<ConversationView {...props} />)
    await waitFor(() =>
      expect(screen.getAllByRole('region', { name: 'Pact collaboration result' })).toHaveLength(1),
    )
    expect(
      screen.getAllByRole('button', {
        name: mode === 'no-output' ? 'Retry' : 'Update plan',
      }),
    ).toHaveLength(1)
  },
)

it.each(['answer', 'standalone', 'historical-source'] as const)(
  'keeps the %s plan in the right context pane and out of its chat card',
  async (mode) => {
    const { props, run } = recordingFixture()
    run.nativeEffectsState = 'settled'
    delete run.workspaceChanges
    const user = props.snapshot!.messages[0]!
    user.runId = run.id
    const task = collaborationTaskSchema.parse({
      protocol: 'native-workflow-v1',
      owner: 'codex',
      automation: 'paused',
      inputSequence: 0,
      handledInputSequence: 0,
      id: crypto.randomUUID(),
      sessionId: props.session.id,
      runId: run.id,
      taskMessageId: user.id,
      kind: 'plan',
      revision: 1,

      reviewer: 'claude',
      task: 'Inspect ownership',
      stage: 'plan',
      actor: 'codex',
      status: 'waiting',
      planVersion: 1,

      planReference: {
        version: 1,
        sourceRunId: run.id,
        sourceMessageId: user.id,
        document: { id: crypto.randomUUID(), sha256: 'a'.repeat(64), bytes: 25, chars: 25 },
      },
      discussionRounds: 0,

      reviewCycles: 0,
      repairAttempts: 0,
    })
    run.collaboration = { taskId: task.id, kind: 'plan', stage: 'plan' }
    props.snapshot!.nativeContexts = []
    if (mode === 'answer')
      props.snapshot!.messages.push({
        id: crypto.randomUUID(),
        sessionId: props.session.id,
        role: 'assistant',
        agentId: 'codex',
        runId: run.id,
        replyToMessageId: user.id,
        content: 'Source answer.',
        contentRevision: 0,
        state: 'complete',
        sequence: 1,
        createdAt: run.createdAt,
        updatedAt: run.updatedAt,
      })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 900, 600),
    )
    const host = document.createElement('aside')
    document.body.append(host)
    props.planPanelHost = host
    props.onPlanAvailable =
      vi.fn<NonNullable<ComponentProps<typeof ConversationView>['onPlanAvailable']>>()
    props.onClosePlan = vi.fn<() => void>()
    props.onPlanPanelExpandedChange = vi.fn<(expanded: boolean) => void>()
    if (mode === 'historical-source')
      props.messageNavigation = {
        navigationId: crypto.randomUUID(),
        messageId: user.id,
        plan: { runId: run.id, version: 1 },
        startOffset: 0,
        endOffset: 5,
      }
    vi.stubGlobal('pact', {
      ...composerBridgeFixture(),
      getConversation: vi
        .fn<DesktopBridge['getConversation']>()
        .mockImplementation(async (request) => {
          if (request.scope === 'collaboration-markdown')
            return { ok: true, value: markdownPage(task, 'Exact frozen plan version') }
          if (request.scope === 'collaboration-quote')
            return {
              ok: true,
              value: {
                ...request,
                text: 'Exact frozen plan version'.slice(request.offset, request.endOffset),
                nextOffset: null,
              },
            }
          if (request.scope !== 'collaboration') throw new Error(`Unexpected ${request.scope}`)
          return {
            ok: true,
            value: {
              scope: 'collaboration',
              sessionId: props.session.id,
              view: {
                task,
                availableActions: [],
                actionable: request.projection !== 'plan',
                accepted: true,
                reportAvailable: true,
                ...(request.projection === 'current' || request.projection === 'plan'
                  ? { planSource: { runId: run.id, messageId: user.id } }
                  : {}),
              },
            },
          }
        }),
    })
    const { container, rerender, unmount } = render(<ConversationView {...props} />)
    await waitFor(() => expect(host.textContent).toContain('Exact frozen plan version'))
    expect(container.textContent).not.toContain('Exact frozen plan version')
    expect(host.querySelectorAll('[data-pact-plan-run-id]')).toHaveLength(1)
    expect(container.querySelectorAll('[data-pact-plan-run-id]')).toHaveLength(0)
    expect(screen.queryByRole('button', { name: 'Not now' })).toBeNull()
    await waitFor(() =>
      expect(window.getSelection()?.toString()).toBe(mode === 'historical-source' ? 'Exact' : ''),
    )
    const text = host.querySelector('[data-pact-projection-start]')!.firstChild!
    const range = document.createRange()
    range.setStart(text, 0)
    range.setEnd(text, 5)
    act(() => {
      window.getSelection()!.removeAllRanges()
      window.getSelection()!.addRange(range)
    })
    rerender(<ConversationView {...props} composer="A new draft" />)
    expect(host.querySelector('[data-pact-projection-start]')!.firstChild).toBe(text)
    expect(window.getSelection()?.toString()).toBe('Exact')
    fireEvent.click(screen.getByRole('button', { name: 'Expand plan panel' }))
    expect(props.onPlanPanelExpandedChange).toHaveBeenLastCalledWith(true)
    rerender(<ConversationView {...props} planPanelExpanded />)
    expect(host.querySelector('[data-pact-projection-start]')!.firstChild).toBe(text)
    const planContent = host.querySelector<HTMLElement>('[data-pact-plan-run-id]')!
    expect(focusProjectionRange(planContent, 0, 5, { scroll: false, highlight: false })).toBe(true)
    // jsdom has no browser caret movement; move to the selected word boundary.
    Object.defineProperty(window.getSelection()!, 'modify', {
      configurable: true,
      value: () => window.getSelection()!.collapse(text, 5),
    })
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Plan text' }), {
      key: 'ArrowRight',
      shiftKey: true,
      ctrlKey: true,
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Comment on selected text' }))
    const editor = await screen.findByRole('textbox', { name: 'Comment' })
    expect(host.contains(editor)).toBe(true)
    await waitFor(() => expect(document.activeElement).toBe(editor))
    fireEvent.change(editor, { target: { value: 'Keep this plan detail.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Restore plan panel' }))
    expect(props.onPlanPanelExpandedChange).toHaveBeenLastCalledWith(false)
    rerender(<ConversationView {...props} planPanelExpanded={false} />)
    expect(host.querySelector('[data-pact-projection-start]')!.firstChild).toBe(text)
    const restoredEditor = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Comment' })
    expect(container.contains(restoredEditor)).toBe(true)
    expect(restoredEditor.value).toBe('Keep this plan detail.')
    await waitFor(() => expect(document.activeElement).toBe(restoredEditor))
    fireEvent.click(screen.getByRole('button', { name: 'Expand plan panel' }))
    rerender(<ConversationView {...props} planPanelExpanded />)
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Comment' }).value).toBe(
      'Keep this plan detail.',
    )
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Comment' })),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Add comment' }))
    await waitFor(() =>
      expect(props.onSaveCommentDraft).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: 'create',
          body: 'Keep this plan detail.',
          anchor: expect.objectContaining({
            quote: 'Exact',
            plan: { runId: run.id, version: 1 },
          }),
        }),
      ),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Close context panel' }))
    expect(props.onClosePlan).toHaveBeenCalledOnce()
    unmount()
    host.remove()
    window.getSelection()?.removeAllRanges()
  },
)

it('finishes historical report navigation after the source page is ready and preserves it across draft edits', async () => {
  window.getSelection()?.removeAllRanges()
  const { props, run } = recordingFixture()
  const { task } = collaborationFixture()
  task.sessionId = props.session.id
  task.runId = run.id
  task.taskMessageId = run.userMessageId
  task.actor = 'claude'
  task.stage = 'plan_review'
  task.review = {
    runId: run.id,
    actor: 'claude',
    stage: 'plan_review',
    verdict: 'accepted',
    inputSequence: 0,
    planReference: task.planReference,
    document: task.planReference?.document ?? task.reviewScopeRef!,
  }
  run.agentId = 'claude'
  run.nativeEffectsState = 'settled'
  run.collaboration = { taskId: task.id, kind: task.kind, stage: task.stage }
  delete run.workspaceChanges
  props.snapshot!.messages[0]!.runId = run.id
  props.snapshot!.nativeContexts = []
  props.history.window!.latestRun = { ...run, id: crypto.randomUUID() }
  props.history.window!.sourceMessageId = run.userMessageId
  props.history.loadingPage = true
  props.messageNavigation = {
    navigationId: 'historical-report-source',
    messageId: run.userMessageId,
    report: { runId: run.id, target: { type: 'summary' } },
    startOffset: 4,
    endOffset: 21,
  }
  const read = vi.fn<DesktopBridge['getConversation']>(async (request) => {
    if (request.scope === 'collaboration-markdown')
      return {
        ok: true,
        value: markdownPage(task, 'The historical review conclusion is preserved.'),
      }
    if (request.scope !== 'collaboration') throw new Error(`Unexpected ${request.scope}`)
    return { ok: true, value: reportPage(task, { actionable: false }) }
  })
  vi.stubGlobal('pact', { ...composerBridgeFixture(), getConversation: read })
  const view = render(<ConversationView {...props} />)
  await screen.findByText('The historical review conclusion is preserved.')
  const summary = view.container.querySelector<HTMLElement>('[data-pact-report-key="summary"]')!
  expect(summary.dataset.pactReportRunId).toBe(run.id)
  expect(window.getSelection()?.toString()).toBe('')
  const sourceBefore = summary.querySelector('[data-pact-projection-start]')!.firstChild!
  const position = vi.spyOn(virtualState.instance!, 'scrollToOffset')
  view.rerender(<ConversationView {...props} history={{ ...props.history, loadingPage: false }} />)
  await waitFor(() => expect(window.getSelection()?.toString()).toBe('historical review'))
  const selected = window.getSelection()!.getRangeAt(0)
  expect(selected.startContainer).toBe(sourceBefore)
  expect(selected.startOffset).toBe(4)
  expect(selected.endOffset).toBe(21)
  expect(position).toHaveBeenCalledOnce()
  expect(screen.getByText('The historical review conclusion is preserved.')).toBeDefined()
  view.rerender(
    <ConversationView
      {...props}
      composer="A separate current draft"
      history={{ ...props.history, loadingPage: false }}
    />,
  )
  expect(screen.getByText('The historical review conclusion is preserved.')).toBeDefined()
  expect(position).toHaveBeenCalledOnce()
  window.getSelection()?.removeAllRanges()
})

it('cancels a superseded report reveal frame and applies only the latest navigation through prop churn', async () => {
  window.getSelection()?.removeAllRanges()
  const frames = new Map<number, FrameRequestCallback>()
  let frameId = 0
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = ++frameId
    frames.set(id, callback)
    return id
  })
  const cancel = vi.fn<(id: number) => void>((id) => {
    frames.delete(id)
  })
  vi.stubGlobal('cancelAnimationFrame', cancel)
  const { props, run } = recordingFixture()
  const { task } = collaborationFixture()
  task.sessionId = props.session.id
  task.runId = run.id
  task.taskMessageId = run.userMessageId
  task.actor = 'claude'
  task.stage = 'plan_review'
  task.review = {
    runId: run.id,
    actor: 'claude',
    stage: 'plan_review',
    verdict: 'accepted',
    inputSequence: 0,
    planReference: task.planReference,
    document: task.planReference?.document ?? task.reviewScopeRef!,
  }
  run.agentId = 'claude'
  run.nativeEffectsState = 'settled'
  run.collaboration = { taskId: task.id, kind: task.kind, stage: task.stage }
  delete run.workspaceChanges
  props.snapshot!.messages[0]!.runId = run.id
  props.snapshot!.nativeContexts = []
  props.history.window!.latestRun = { ...run, id: crypto.randomUUID() }
  props.history.window!.sourceMessageId = run.userMessageId
  props.history.loadingPage = true
  props.messageNavigation = {
    navigationId: 'first-report-source',
    messageId: run.userMessageId,
    report: { runId: run.id, target: { type: 'summary' } },
    startOffset: 4,
    endOffset: 21,
  }
  vi.stubGlobal('pact', {
    ...composerBridgeFixture(),
    getConversation: vi
      .fn<DesktopBridge['getConversation']>()
      .mockImplementation(async (request) => ({
        ok: true,
        value:
          request.scope === 'collaboration-markdown'
            ? markdownPage(task, 'The historical review conclusion is preserved.')
            : reportPage(task, { actionable: false }),
      })),
  })
  const view = render(<ConversationView {...props} />)
  await screen.findByText('The historical review conclusion is preserved.')
  const position = vi.spyOn(virtualState.instance!, 'scrollToOffset')
  const readyHistory = { ...props.history, loadingPage: false }
  view.rerender(<ConversationView {...props} history={readyHistory} />)
  expect(frames.size).toBeGreaterThan(0)
  expect(window.getSelection()?.toString()).toBe('')
  const latestNavigation = {
    ...props.messageNavigation,
    navigationId: 'latest-report-source',
    startOffset: 22,
    endOffset: 32,
  }
  view.rerender(
    <ConversationView {...props} history={readyHistory} messageNavigation={latestNavigation} />,
  )
  expect(cancel).toHaveBeenCalled()
  view.rerender(
    <ConversationView
      {...props}
      history={readyHistory}
      messageNavigation={latestNavigation}
      composer="A separate draft during navigation"
    />,
  )
  await screen.findByText('The historical review conclusion is preserved.')
  // Rendering the text can precede the passive effect that schedules its reveal frame.
  await waitFor(() => expect(frames.size).toBeGreaterThan(0))
  await act(async () => {
    const readyFrames = [...frames]
    for (const [id, callback] of readyFrames) {
      frames.delete(id)
      callback(0)
    }
  })
  expect(window.getSelection()?.toString()).toBe('conclusion')
  const selected = window.getSelection()!.getRangeAt(0)
  expect(selected.startOffset).toBe(22)
  expect(selected.endOffset).toBe(32)
  expect(position).toHaveBeenCalledOnce()
  view.rerender(
    <ConversationView
      {...props}
      history={readyHistory}
      messageNavigation={latestNavigation}
      composer="A separate draft after navigation"
    />,
  )
  await act(async () => {
    const readyFrames = [...frames]
    for (const [id, callback] of readyFrames) {
      frames.delete(id)
      callback(0)
    }
  })
  expect(position).toHaveBeenCalledOnce()
  window.getSelection()?.removeAllRanges()
})

it('keeps a previously accepted code review waiting when a newer input is Received', async () => {
  const { props, run } = recordingFixture()
  const { task } = collaborationFixture()
  task.sessionId = props.session.id
  task.runId = run.id
  task.taskMessageId = run.userMessageId
  task.kind = 'review'
  task.stage = 'code_review'
  task.actor = 'claude'
  task.status = 'waiting'
  task.openMode = true
  task.lastCodeActor = 'codex'
  task.unreviewedCodeActor = 'codex'
  task.planVersion = 0
  task.inputSequence = 2
  task.handledInputSequence = 1
  task.reviewScopeRef = {
    id: crypto.randomUUID(),
    sha256: 'c'.repeat(64),
    bytes: 100,
    chars: 100,
  }
  delete task.planReference
  task.review = {
    runId: run.id,
    actor: 'claude',
    stage: 'code_review',
    verdict: 'accepted',
    inputSequence: 1,
    document: task.reviewScopeRef,
  }
  run.agentId = 'claude'
  run.nativeEffectsState = 'settled'
  run.collaboration = { taskId: task.id, kind: task.kind, stage: task.stage }
  delete run.workspaceChanges
  props.snapshot!.messages[0]!.runId = run.id
  props.snapshot!.nativeContexts = []
  const bridge = {
    ...composerBridgeFixture(),
    getConversation: vi.fn<DesktopBridge['getConversation']>().mockResolvedValue({
      ok: true,
      value: reportPage(task, {
        availableActions: ['review_code'],
        received: {
          id: crypto.randomUUID(),
          actor: 'claude',
          state: 'accepted',
          preview: 'Review the new user feedback.',
        },
      }),
    }),
    actOnCollaboration: vi.fn<DesktopBridge['actOnCollaboration']>(),
  }
  vi.stubGlobal('pact', bridge)
  render(<ConversationView {...props} />)
  await screen.findByRole('region', { name: 'Pact collaboration result' })
  expect(screen.queryByText('· Complete')).toBeNull()
  expect(screen.queryByText('Review complete')).toBeNull()
  expect(screen.getAllByRole('button', { name: 'Review code · Chief Advisor' })).toHaveLength(1)
  expect(bridge.actOnCollaboration).not.toHaveBeenCalled()
  expect(task.status).toBe('waiting')
})

it('reports plan availability only after the first complete plan has been submitted', async () => {
  const { props, run } = recordingFixture()
  run.status = 'running'
  run.collaboration = { taskId: crypto.randomUUID(), kind: 'plan', stage: 'plan' }
  delete run.workspaceChanges
  props.snapshot!.nativeContexts = []
  props.onPlanAvailable =
    vi.fn<NonNullable<ComponentProps<typeof ConversationView>['onPlanAvailable']>>()
  const task = collaborationTaskSchema.parse({
    protocol: 'native-workflow-v1',
    owner: 'codex',
    automation: 'paused',
    inputSequence: 0,
    handledInputSequence: 0,
    id: run.collaboration.taskId,
    sessionId: props.session.id,
    runId: run.id,
    taskMessageId: run.userMessageId,
    kind: 'plan',
    revision: 1,

    reviewer: 'claude',
    task: 'Draft ownership',
    stage: 'plan',
    actor: 'codex',
    status: 'running',
    planVersion: 0,
    discussionRounds: 0,

    reviewCycles: 0,
    repairAttempts: 0,
  })
  const read = vi.fn<DesktopBridge['getConversation']>().mockResolvedValue({
    ok: true,
    value: {
      scope: 'collaboration',
      sessionId: props.session.id,
      view: {
        availableActions: [],
        task,
        actionable: false,
        accepted: false,
        reportAvailable: false,
      },
    },
  })
  vi.stubGlobal('pact', { ...composerBridgeFixture(), getConversation: read })
  const view = render(<ConversationView {...props} />)
  await waitFor(() =>
    expect(props.onPlanAvailable).toHaveBeenCalledWith(props.session.id, undefined),
  )
  expect(screen.queryByRole('button', { name: 'Open current plan' })).toBeNull()
  task.planReference = {
    version: 1,
    sourceRunId: run.id,
    sourceMessageId: run.userMessageId,
    document: { id: crypto.randomUUID(), sha256: 'a'.repeat(64), chars: 20, bytes: 20 },
  }
  task.planVersion = 1
  task.status = 'waiting'
  run.status = 'completed'
  run.nativeEffectsState = 'settled'
  run.updatedAt = '2026-10-10T02:00:00.000Z'
  read.mockResolvedValue({
    ok: true,
    value: {
      scope: 'collaboration',
      sessionId: props.session.id,
      view: {
        task,
        availableActions: [],
        actionable: true,
        accepted: true,
        reportAvailable: true,
        planSource: { runId: run.id, messageId: run.userMessageId },
      },
    },
  })
  view.rerender(<ConversationView {...props} />)
  await waitFor(() => expect(props.onPlanAvailable).toHaveBeenCalledWith(props.session.id, task.id))
})

it.each([
  'Review the current plan and feedback.',
  'Update the current plan using the feedback.',
  'Continue with these user decisions: Choose native delivery.',
  'Draft the plan.',
  'Implement plan v2.',
  'Review the current implementation.',
  'Respond to the Review opinions without editing code.',
  'Repair the Review opinions within this task.',
])(
  'renders and copies the durable generated request %s without inventing a protocol footer',
  async (request) => {
    const { props, run } = recordingFixture()
    delete run.workspaceChanges
    props.snapshot!.nativeContexts = []
    run.collaboration = { taskId: crypto.randomUUID(), kind: 'plan', stage: 'plan_review' }
    const user = props.snapshot!.messages[0]!
    user.runId = run.id
    const visible = `@codex ${request}`
    const content = visible
    user.content = content
    vi.stubGlobal('pact', {
      ...composerBridgeFixture(),
      getConversation: vi.fn<DesktopBridge['getConversation']>().mockResolvedValue({
        ok: true,
        value: {
          scope: 'collaboration',
          sessionId: props.session.id,
          view: {
            availableActions: [],
            task: null,
            actionable: false,
            accepted: false,
            reportAvailable: false,
          },
        },
      }),
    })
    const writeText = vi.fn<(content: string) => Promise<void>>().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const { container } = render(<ConversationView {...props} />)
    await waitFor(() => expect(container.textContent).toContain(visible))
    expect(container.textContent).not.toMatch(/Submit plan_submission|reviewedPlan|verdict:/u)
    fireEvent.click(screen.getByRole('button', { name: 'Copy your message' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(visible))
    expect(user.content).toBe(content)
    if (request !== 'Review the current plan and feedback.') return
    const host = container.querySelector<HTMLElement>('[data-pact-message-content]')!
    expect(focusProjectionRange(host, 0, 6, { scroll: false, highlight: false })).toBe(true)
    fireEvent.keyUp(host)
    fireEvent.click(screen.getByRole('button', { name: 'Comment on selected text' }))
    await screen.findByRole('textbox', { name: 'Comment' })
    fireEvent.change(screen.getByRole('textbox', { name: 'Comment' }), {
      target: { value: 'Preserve this request.' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Add comment' }))
    const digest = await webcrypto.subtle.digest('SHA-256', new TextEncoder().encode(content))
    const hash = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('')
    await waitFor(() =>
      expect(props.onSaveCommentDraft).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: 'create',
          anchor: expect.objectContaining({
            contentHash: hash,
            startOffset: 0,
            endOffset: 6,
            quote: '@codex',
          }),
        }),
      ),
    )
  },
)

it('preserves the visible row when an asynchronous offscreen card changes height during upward scrolling', async () => {
  virtualState.interactive = true
  const props = fixture()
  props.snapshot!.messages = Array.from({ length: 20 }, (_, sequence) => ({
    id: crypto.randomUUID(),
    sessionId: props.session.id,
    role: 'system' as const,
    content: `Visible record ${sequence}`,
    contentRevision: 0,
    state: 'complete' as const,
    sequence,
    createdAt: props.session.createdAt,
    updatedAt: props.session.updatedAt,
  }))
  const { container } = render(<ConversationView {...props} />)
  const transcript = container.querySelector<HTMLElement>('[data-pact-transcript]')!
  Object.defineProperties(transcript, {
    scrollHeight: { configurable: true, value: 4000 },
    clientHeight: { configurable: true, value: 600 },
  })
  // Give the specific offscreen card a measured baseline before scrolling away.
  // Measuring another mounted row leaves this card at the 180px estimate.
  await act(async () => {
    fireEvent.wheel(transcript, { deltaY: -100 })
    transcript.scrollTop = 0
    fireEvent.scroll(transcript)
  })
  const virtualizer = virtualState.instance!
  await act(async () => virtualizer.resizeItem(0, 100))
  expect(virtualizer.getVirtualItems().find((row) => row.index === 0)?.size).toBe(100)
  await act(async () => {
    transcript.scrollTop = 1100
    fireEvent.scroll(transcript)
    fireEvent.wheel(transcript, { deltaY: -100 })
    transcript.scrollTop = 900
    fireEvent.scroll(transcript)
  })
  const before = virtualizer.getVirtualItems().find((row) => row.index === 12)!
  expect(before).toBeDefined()
  const anchoredPixel = before.start - transcript.scrollTop
  await act(async () => virtualizer.resizeItem(0, 274))
  expect(transcript.scrollTop).toBe(1074)
  const after = virtualizer.getVirtualItems().find((row) => row.index === 12)!
  expect(after.start - transcript.scrollTop).toBe(anchoredPixel)
  // A current visible row grows in place rather than shifting the user's reading position.
  await act(async () => virtualizer.resizeItem(12, 420))
  expect(transcript.scrollTop).toBe(1074)
  expect(
    virtualizer.getVirtualItems().find((row) => row.index === 12)!.start - transcript.scrollTop,
  ).toBe(anchoredPixel)
  await act(async () => virtualizer.resizeItem(0, 100))
  expect(transcript.scrollTop).toBe(900)
  expect(
    virtualizer.getVirtualItems().find((row) => row.index === 12)!.start - transcript.scrollTop,
  ).toBe(anchoredPixel)
})

it('does not yank scrollTop backward on downward first-measurement overestimate and never teleports to a stale historical anchor on head eviction', async () => {
  virtualState.interactive = true
  const props = fixture()
  const makeMsg = (sequence: number, content: string) => ({
    id: crypto.randomUUID(),
    sessionId: props.session.id,
    role: sequence % 2 === 0 ? ('user' as const) : ('assistant' as const),
    ...(sequence % 2 === 1 ? { agentId: 'codex' as const } : {}),
    content,
    contentRevision: 0,
    state: 'complete' as const,
    sequence,
    createdAt: props.session.createdAt,
    updatedAt: props.session.updatedAt,
  })
  const initialMessages = Array.from({ length: 100 }, (_, i) =>
    makeMsg(
      50 + i,
      i === 40
        ? `[Summary step 90](https://example.com/${'segment/'.repeat(450)})`
        : `History message ${50 + i}`,
    ),
  )
  props.snapshot!.messages = initialMessages
  const { container, rerender } = render(<ConversationView {...props} />)
  const transcript = container.querySelector<HTMLElement>('[data-pact-transcript]')!
  Object.defineProperties(transcript, {
    scrollHeight: { configurable: true, value: 12000 },
    clientHeight: { configurable: true, value: 600 },
  })
  const virtualizer = virtualState.instance!

  // 1. Scroll up to capture a historical reading anchor near message 62, then scroll back to bottom.
  await act(async () => {
    fireEvent.wheel(transcript, { deltaY: -200 })
    transcript.scrollTop = 1200
    fireEvent.scroll(transcript)
  })
  await act(async () => {
    fireEvent.wheel(transcript, { deltaY: 800 })
    transcript.scrollTop = 11400
    fireEvent.scroll(transcript)
  })
  expect(transcript.scrollTop).toBe(11400)

  // 2. Detach from stickToBottom via a small upward wheel tick without scrolling away,
  // then commit a 100-message head eviction (50..149 -> 51..150). Viewport must NOT teleport to ~1200!
  await act(async () => {
    fireEvent.wheel(transcript, { deltaY: -40 })
  })
  const nextSnapshot = {
    ...props.snapshot!,
    messages: [...initialMessages.slice(1), makeMsg(150, 'New live turn message')],
  }
  await act(async () => {
    rerender(<ConversationView {...props} snapshot={nextSnapshot} />)
  })
  expect(transcript.scrollTop).toBeGreaterThan(10000)

  // 3. Downward scrolling onto an unmeasured overestimated row spanning scrollTop must NOT yank backward.
  const overestimatedIndex = 39
  virtualizer.getTotalSize()
  const overestimatedItem = virtualizer.measurementsCache[overestimatedIndex]!
  const spanningTop = Math.round(overestimatedItem.start + 80)
  expect(overestimatedItem.end).toBeGreaterThan(spanningTop)
  await act(async () => {
    fireEvent.wheel(transcript, { deltaY: 400 })
    transcript.scrollTop = spanningTop
    fireEvent.scroll(transcript)
  })
  const topBeforeResize = transcript.scrollTop
  expect(topBeforeResize).toBeGreaterThanOrEqual(spanningTop)
  await act(async () => {
    virtualizer.resizeItem(overestimatedIndex, 110)
  })
  expect(transcript.scrollTop).toBe(topBeforeResize)
})

it('preserves gapRestore across >1000ms hidden visit and passive selectionchange, while pointer-drag cancels it and head eviction clamp never double-subtracts', async () => {
  virtualState.interactive = true
  const props = fixture()
  const makeMsg = (sequence: number, content: string) => ({
    id: crypto.randomUUID(),
    sessionId: props.session.id,
    role: 'user' as const,
    content,
    contentRevision: 0,
    state: 'complete' as const,
    sequence,
    createdAt: props.session.createdAt,
    updatedAt: props.session.updatedAt,
  })
  const messages = Array.from({ length: 30 }, (_, i) => makeMsg(i, `Restore message ${i}`))
  props.snapshot!.messages = messages
  const { container, rerender } = render(<ConversationView {...props} visible />)
  const transcript = container.querySelector<HTMLElement>('[data-pact-transcript]')!
  Object.defineProperties(transcript, {
    scrollHeight: { configurable: true, writable: true, value: 3000 },
    clientHeight: { configurable: true, value: 600 },
  })
  vi.spyOn(transcript, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 900, 600))

  // Detach from bottom at scrollTop = 500 with msg[5] visible at top = 120.
  await act(async () => {
    fireEvent.wheel(transcript, { deltaY: -200 })
    transcript.scrollTop = 500
    fireEvent.scroll(transcript)
  })
  const anchorEl = container.querySelector<HTMLElement>(
    `[data-pact-message-id="${messages[5]!.id}"]`,
  )!
  expect(anchorEl).toBeTruthy()
  const scrollTopBeforeHide = transcript.scrollTop
  expect(scrollTopBeforeHide).toBeGreaterThanOrEqual(500)
  vi.spyOn(anchorEl, 'getBoundingClientRect').mockImplementation(
    () => new DOMRect(0, scrollTopBeforeHide + 120 - transcript.scrollTop, 900, 100),
  )

  // Hide view (e.g. open Settings) and spend >1500ms away before returning.
  let now = 10_000
  const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => now)
  try {
    await act(async () => {
      rerender(<ConversationView {...props} visible={false} />)
    })
    now += 1_500
    // Simulate scrollTop drift while hidden and a passive selectionchange (not pointer drag).
    transcript.scrollTop = scrollTopBeforeHide + 400
    const textNode = anchorEl.querySelector('[data-pact-message-content]')!.firstChild!
    const range = document.createRange()
    range.selectNodeContents(textNode)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    await act(async () => {
      document.dispatchEvent(new Event('selectionchange'))
      rerender(<ConversationView {...props} visible />)
    })
    // Restoration MUST run instead of expiring at 350ms or being aborted by passive selectionchange.
    expect(transcript.scrollTop).toBe(scrollTopBeforeHide)

    // Conversely, an active pointer-drag selection (pointerdown button 0 + selectionchange)
    // MUST cancel pending gapRestoreRef so user dragging is never fought.
    await act(async () => {
      rerender(<ConversationView {...props} visible={false} />)
    })
    transcript.scrollTop = scrollTopBeforeHide + 400
    await act(async () => {
      fireEvent.pointerDown(anchorEl, { button: 0 })
      document.dispatchEvent(new Event('selectionchange'))
      fireEvent.pointerUp(window)
      rerender(<ConversationView {...props} visible />)
    })
    expect(transcript.scrollTop).toBe(scrollTopBeforeHide + 400)

    // Now test head eviction with browser scrollTop clamp prior to useLayoutEffect:
    // detach near bottom (scrollTop = 2350), evict 10 rows (1000px) and clamp scrollHeight -> 1800
    // (browser clamps scrollTop 2350 -> 1200 before useLayoutEffect). Must NOT double-subtract to 200!
    await act(async () => {
      fireEvent.wheel(transcript, { deltaY: -40 })
      transcript.scrollTop = 2350
      fireEvent.scroll(transcript)
    })
    // Evict rows 0..9 (1000px) while appending 2 short rows; simulate browser clamping scrollTop to 1200.
    Object.defineProperty(transcript, 'scrollHeight', {
      configurable: true,
      writable: true,
      value: 1800,
    })
    transcript.scrollTop = 1200
    const evictedSnapshot = {
      ...props.snapshot!,
      messages: [...messages.slice(10), makeMsg(30, 'Tail 30'), makeMsg(31, 'Tail 31')],
    }
    await act(async () => {
      rerender(<ConversationView {...props} snapshot={evictedSnapshot} visible />)
    })
    expect(transcript.scrollTop).toBeGreaterThanOrEqual(1100)
  } finally {
    nowSpy.mockRestore()
  }
})

it.each([
  { actor: 'codex', inferred: false },
  { actor: 'claude', inferred: false },
  { actor: 'codex', inferred: true },
  { actor: 'claude', inferred: true },
] as const)(
  'routes document-backed feedback through the single Send to $actor (inferred: $inferred)',
  async ({ actor, inferred }) => {
    const { task, run } = collaborationFixture()
    task.planReference!.document = {
      id: crypto.randomUUID(),
      sha256: 'a'.repeat(64),
      bytes: 30000,
      chars: 30000,
    }
    const props = fixture()
    props.session.id = task.sessionId
    props.snapshot!.sessionId = task.sessionId
    props.snapshot!.messages = [
      {
        id: run.userMessageId,
        sessionId: task.sessionId,
        role: 'user',
        content: '/plan Define cancellation.',
        contentRevision: 0,
        state: 'complete',
        sequence: 0,
        createdAt: run.createdAt,
        updatedAt: run.updatedAt,
        runId: run.id,
      },
    ]
    props.snapshot!.runs = [run]
    props.history.window!.latestRun = run
    props.composer =
      actor === 'claude' ? '@advisor Address this review point.' : 'Address this review point.'
    const advisorMentionRoute =
      actor === 'claude'
        ? {
            type: 'role' as const,
            roleSlug: 'advisor',
            agentId: 'claude' as const,
          }
        : undefined
    const expectedSendRoute = actor === 'claude' ? undefined : ({ type: 'primary' } as const)
    if (inferred && advisorMentionRoute) {
      props.composerRoute = advisorMentionRoute
      props.composerMention = {
        route: advisorMentionRoute,
        token: '@advisor',
        start: 0,
        end: '@advisor'.length,
      }
    }
    const planRead = Promise.withResolvers<Awaited<ReturnType<DesktopBridge['getConversation']>>>()
    props.onPlanAvailable = vi.fn<NonNullable<typeof props.onPlanAvailable>>()
    vi.stubGlobal('pact', {
      ...composerBridgeFixture(),
      getConversation: vi.fn<DesktopBridge['getConversation']>().mockReturnValue(planRead.promise),
    })
    render(<ConversationView {...props} />)
    expect(props.onSend).not.toHaveBeenCalled()
    await act(async () => {
      planRead.resolve({
        ok: true,
        value: reportPage(task, { planSource: { runId: run.id, messageId: run.userMessageId } }),
      })
    })
    await waitFor(() => expect(props.onPlanAvailable).toHaveBeenCalledWith(task.sessionId, task.id))
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    await waitFor(() =>
      expect(props.onSend).toHaveBeenCalledWith(props.composer, [], expectedSendRoute, []),
    )
    expect(screen.queryByRole('button', { name: 'Review plan · Chief Advisor' })).toBeNull()
  },
)

it.each([
  {
    kind: 'plan',
    openMode: false,
    lastCodeActor: undefined,
    actor: 'claude',
  },
  {
    kind: 'plan',
    openMode: true,
    lastCodeActor: 'codex',
    actor: 'codex',
  },
  {
    kind: 'review',
    openMode: true,
    lastCodeActor: undefined,
    actor: 'codex',
  },
  {
    kind: 'plan',
    openMode: true,
    lastCodeActor: 'claude',
    actor: 'claude',
  },
] as const)(
  'preserves implicit primary routing on unmentioned $kind feedback while deriving $actor fallback (open: $openMode)',
  async ({ kind, openMode, lastCodeActor, actor }) => {
    const { task, run } = collaborationFixture()
    task.kind = kind
    task.openMode = openMode
    task.owner = 'claude'
    task.reviewer = 'codex'
    if (lastCodeActor) {
      task.codeRunId = run.id
      task.lastCodeActor = lastCodeActor
    }
    expect(collaborationActor(task, 'reply')).toBe(actor)
    const props = fixture()
    props.session.id = task.sessionId
    props.session.settings = {
      lead: { agentId: 'claude', model: null, effort: null },
      roles: [defaultBuiltInSessionAdvisorRole('codex')],
    }
    props.snapshot!.sessionId = task.sessionId
    props.composer = 'Please use the relevant skills to read this information.'
    props.onPlanAvailable = vi.fn<NonNullable<typeof props.onPlanAvailable>>()
    vi.stubGlobal('pact', {
      ...composerBridgeFixture(),
      getConversation: vi.fn<DesktopBridge['getConversation']>().mockResolvedValue({
        ok: true,
        value: reportPage(task, { planSource: { runId: run.id, messageId: run.userMessageId } }),
      }),
    })
    render(<ConversationView {...props} />)
    await waitFor(() => expect(props.onPlanAvailable).toHaveBeenCalledWith(task.sessionId, task.id))
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    await waitFor(() =>
      expect(props.onSend).toHaveBeenCalledWith(props.composer, [], { type: 'primary' }, []),
    )
  },
)

function fixture(): ComponentProps<typeof ConversationView> {
  const sessionId = crypto.randomUUID()
  const timestamp = new Date().toISOString()
  const page: Extract<ConversationPage, { scope: 'messages' }> = {
    scope: 'messages',
    sessionId,
    observation: { incarnation: crypto.randomUUID(), sequence: 1 },
    header: {
      session: {
        id: sessionId,
        title: 'Fixture',
        titleSource: 'local',
        status: 'idle',
        activity: { state: 'idle' },
        hasUnread: false,
        updatedAt: timestamp,
      },
      commentsRevision: 0,
      sessionIssues: { sessionId, inputGate: 'open', agents: [] },
    },
    messages: [],
    runs: [],
    hasOlder: false,
    hasNewer: false,
  }
  const window = windowFromPage(page)
  return {
    visible: true,
    session: {
      ...page.header.session,
      projectId: crypto.randomUUID(),
      settingsRevision: 1,
      createdAt: timestamp,
      settings: {
        lead: { agentId: 'codex', model: null, effort: null },
        roles: [defaultBuiltInSessionAdvisorRole('claude')],
      },
    },
    snapshot: window.view,
    history: {
      window,
      protectReading: vi.fn<ComponentProps<typeof ConversationView>['history']['protectReading']>(),
      readingPositionLost: false,
      loadingPage: false,
      gapRecoveryPending: false,
      draftLimitExceeded: false,
      draftsLoading: false,
      draftError: false,
      retryDrafts: vi.fn<ComponentProps<typeof ConversationView>['history']['retryDrafts']>(),
      retryComments: vi.fn<ComponentProps<typeof ConversationView>['history']['retryComments']>(),
      retryRead: vi.fn<ComponentProps<typeof ConversationView>['history']['retryRead']>(),
      oversizedActivities: {},
      loadOlder: vi
        .fn<ComponentProps<typeof ConversationView>['history']['loadOlder']>()
        .mockResolvedValue(undefined),
      loadLatest: vi
        .fn<ComponentProps<typeof ConversationView>['history']['loadLatest']>()
        .mockResolvedValue(undefined),
      recoverFromGap: vi
        .fn<ComponentProps<typeof ConversationView>['history']['recoverFromGap']>()
        .mockResolvedValue(undefined),
      historyResyncToken: 0,
      ensureMessage: vi
        .fn<ComponentProps<typeof ConversationView>['history']['ensureMessage']>()
        .mockResolvedValue(undefined),
      loadActivities: vi
        .fn<ComponentProps<typeof ConversationView>['history']['loadActivities']>()
        .mockResolvedValue(undefined),
      loadRunArtifacts: vi
        .fn<ComponentProps<typeof ConversationView>['history']['loadRunArtifacts']>()
        .mockResolvedValue(undefined),
      closeRunArtifacts:
        vi.fn<ComponentProps<typeof ConversationView>['history']['closeRunArtifacts']>(),
      loadMoreActivityBody:
        vi.fn<ComponentProps<typeof ConversationView>['history']['loadMoreActivityBody']>(),
    },
    composer: '',
    onComposerChange: vi.fn<ComponentProps<typeof ConversationView>['onComposerChange']>(),
    onComposerMentionChange:
      vi.fn<ComponentProps<typeof ConversationView>['onComposerMentionChange']>(),
    loading: false,
    sending: false,
    stopping: false,
    agentActionsEnabled: true,
    onSend: vi.fn<ComponentProps<typeof ConversationView>['onSend']>().mockResolvedValue(true),
    onSaveCommentDraft: vi
      .fn<ComponentProps<typeof ConversationView>['onSaveCommentDraft']>()
      .mockResolvedValue(true),
    onRemoveCommentDraft: vi
      .fn<ComponentProps<typeof ConversationView>['onRemoveCommentDraft']>()
      .mockResolvedValue(true),
    onStop: vi.fn<ComponentProps<typeof ConversationView>['onStop']>().mockResolvedValue(true),
    onUndoWorkspaceChanges: vi
      .fn<ComponentProps<typeof ConversationView>['onUndoWorkspaceChanges']>()
      .mockResolvedValue(true),
    onRespondNativeInput: vi
      .fn<ComponentProps<typeof ConversationView>['onRespondNativeInput']>()
      .mockResolvedValue(true),
    nativeInputDrafts: {},
    onNativeInputDraftChange:
      vi.fn<ComponentProps<typeof ConversationView>['onNativeInputDraftChange']>(),
    onRespondNativePermission: vi
      .fn<ComponentProps<typeof ConversationView>['onRespondNativePermission']>()
      .mockResolvedValue(true),
    onOpenWorkspaceChanges:
      vi.fn<ComponentProps<typeof ConversationView>['onOpenWorkspaceChanges']>(),
    onPrepareWorkspaceChanges: vi
      .fn<ComponentProps<typeof ConversationView>['onPrepareWorkspaceChanges']>()
      .mockReturnValue(1),
    onOpenProjectFile: vi.fn<ComponentProps<typeof ConversationView>['onOpenProjectFile']>(),
    onOpenComment: vi.fn<ComponentProps<typeof ConversationView>['onOpenComment']>(),
    onNotice: vi.fn<ComponentProps<typeof ConversationView>['onNotice']>(),
  }
}

function recordingFixture() {
  const props = fixture()
  const userMessageId = crypto.randomUUID()
  const run: AgentRun = {
    contextMode: 'incremental_handoff',
    id: crypto.randomUUID(),
    sessionId: props.session.id,
    userMessageId,
    agentId: 'codex',
    status: 'completed',
    attemptCount: 1,
    settingsRevision: 1,
    model: null,
    effort: null,
    dispatchPhase: 'ended',
    nativeOutcome: 'completed',
    nativeEffectsState: 'pending',
    bindingGeneration: 1,
    nativeSessionId: 'healthy-server-owner',
    createdAt: props.session.createdAt,
    updatedAt: props.session.updatedAt,
  }
  const changeSet: WorkspaceChangeSet = {
    id: crypto.randomUUID(),
    runId: run.id,
    sessionId: props.session.id,
    projectId: props.session.projectId,
    agentId: 'codex',
    state: 'recording',
    revision: 1,
    fileCount: 1,
    additions: 2,
    deletions: 1,
    undoUnavailableReason: null,
    createdAt: props.session.createdAt,
    finalizedAt: null,
  }
  run.workspaceChanges = changeSet
  props.snapshot!.runs = [run]
  props.snapshot!.messages = [
    {
      id: userMessageId,
      sessionId: props.session.id,
      role: 'user',
      content: 'Edit and start the development server.',
      contentRevision: 0,
      state: 'complete',
      sequence: 0,
      createdAt: props.session.createdAt,
      updatedAt: props.session.updatedAt,
    },
  ]
  props.snapshot!.nativeContexts = [
    {
      sessionId: props.session.id,
      agentId: 'codex',
      nativeSessionId: run.nativeSessionId!,
      bindingGeneration: 1,
      lastRunId: run.id,
      state: 'active',
      continuationState: 'ready',
      updatedAt: props.session.updatedAt,
    },
  ]
  props.history.window!.latestRun = run
  props.history.window!.runArtifacts = [
    { userMessageId, agentId: 'codex', latestRunId: run.id, totalCount: 1 },
  ]
  const readWorkspaceChanges = vi.fn<DesktopBridge['readWorkspaceChanges']>().mockResolvedValue({
    ok: true,
    value: {
      changeSet,
      nextPath: null,
      files: [
        {
          path: 'src/main.ts',
          previousPath: null,
          kind: 'modified',
          before: { hash: 'a'.repeat(64), bytes: 10, mode: 420 },
          after: { hash: 'b'.repeat(64), bytes: 20, mode: 420 },
          additions: 2,
          deletions: 1,
          hidden: false,
          reason: null,
        },
      ],
    },
  })
  vi.stubGlobal('pact', { ...composerBridgeFixture(), readWorkspaceChanges })
  return { props, run, changeSet, readWorkspaceChanges }
}

it('does not expose a recording changes card while the model root is still responding', () => {
  const { props, run, readWorkspaceChanges } = recordingFixture()
  run.status = 'running'
  run.dispatchPhase = 'accepted'
  run.nativeOutcome = undefined
  props.snapshot!.nativeContexts[0]!.continuationState = 'responding'
  render(<ConversationView {...props} />)
  expect(screen.queryByRole('region', { name: 'Changes from this response' })).toBeNull()
  expect(readWorkspaceChanges).not.toHaveBeenCalled()
})

it('shows recorded changes after the root ends, even without a body, and permits review but not Undo', async () => {
  const { props, readWorkspaceChanges } = recordingFixture()
  render(<ConversationView {...props} />)
  expect(await screen.findByRole('region', { name: 'Changes from this response' })).toBeDefined()
  const explanation = screen.getByRole('group', { name: 'Undo unavailable' })
  expect(
    document.getElementById(explanation.getAttribute('aria-describedby') ?? '')?.textContent,
  ).toBe('Waiting for file changes to finish.')
  const undo = screen.getByRole<HTMLButtonElement>('button', { name: 'Undo' })
  expect(undo.disabled).toBe(true)
  fireEvent.click(undo)
  expect(props.onUndoWorkspaceChanges).not.toHaveBeenCalled()
  await waitFor(() => expect(readWorkspaceChanges).toHaveBeenCalledTimes(1))
  fireEvent.click(screen.getByRole('button', { name: 'View changes' }))
  await waitFor(() =>
    expect(props.onOpenWorkspaceChanges).toHaveBeenCalledWith(
      props.snapshot!.runs[0]!.workspaceChanges!.id,
      'src/main.ts',
      1,
      1,
    ),
  )
  expect(screen.queryByRole('button', { name: 'Rebuild' })).toBeNull()
  expect(props.snapshot!.nativeContexts[0]!.continuationState).toBe('ready')
})

it.each([
  {
    reason:
      'The Agent did not provide complete original and final file versions. A patch alone cannot safely identify this change for Undo.',
    expected: 'Original or final file versions are missing.',
  },
  {
    reason:
      'The file changed outside the recorded native operation. Undo is unavailable for this mixed round.',
    expected: 'The file changed outside the recorded native operation.',
  },
  { reason: null, expected: 'Undo is unavailable for these changes.' },
])('shows the actual mixed Undo cause: $expected', ({ reason, expected }) => {
  const { changeSet } = recordingFixture()
  changeSet.state = 'mixed'
  changeSet.undoUnavailableReason = reason
  const onUndo = vi.fn<ComponentProps<typeof WorkspaceChangesCard>['onUndo']>()
  const onView = vi.fn<ComponentProps<typeof WorkspaceChangesCard>['onView']>()
  render(
    <WorkspaceChangesCard
      changeSet={changeSet}
      undoing={false}
      disabled={false}
      onUndo={onUndo}
      onView={onView}
      onShowFiles={vi.fn<ComponentProps<typeof WorkspaceChangesCard>['onShowFiles']>()}
      onOpenFile={vi.fn<ComponentProps<typeof WorkspaceChangesCard>['onOpenFile']>()}
    />,
  )
  const undo = screen.getByRole<HTMLButtonElement>('button', { name: 'Undo' })
  expect(undo.disabled).toBe(true)
  fireEvent.click(undo)
  expect(onUndo).not.toHaveBeenCalled()
  const explanation = screen.getByRole('group', { name: 'Undo unavailable' })
  fireEvent.focus(explanation)
  const tooltip = screen.getByRole('tooltip')
  expect(tooltip.textContent).toBe(expected)
  expect(explanation.getAttribute('aria-describedby')).toBe(tooltip.id)
  fireEvent.keyDown(explanation, { key: 'Escape' })
  expect(screen.queryByRole('tooltip')).toBeNull()
  fireEvent.focus(explanation)
  expect(screen.getByRole('tooltip').textContent).toBe(expected)
  const view = screen.getByRole<HTMLButtonElement>('button', { name: 'View changes' })
  expect(view.disabled).toBe(false)
  fireEvent.click(view)
  expect(onView).toHaveBeenCalledExactlyOnceWith(changeSet.id)
})

it('suppresses passive recording-unavailable warnings across all 6 reasons without inventing zero-file cards or native rebuild problems', async () => {
  const reasons = [
    'This round was interrupted before its closing Git checkpoint could be captured. Use a Session Checkpoint to inspect or restore workspace files.',
    'Checkpoints, Diff, and Undo require a Git repository. Initialize Git in this Project (and re-add it if needed) to enable them.',
    'File change recording could not verify this Git repository. The native Agent can continue; these edits cannot be undone in Pact.',
    'File change recording skipped this round because changes exceed the 1 GiB snapshot budget. The native Agent can continue; these edits cannot be undone in Pact.',
    'File change recording is unavailable because its bounded recording slots are occupied. The native Agent can continue; these edits cannot be undone in Pact.',
    'Recorded before upgrading to Git Checkpoints.',
  ]
  for (const reason of reasons) {
    const { props, run } = recordingFixture()
    run.workspaceChanges = undefined
    run.workspaceRecordingUnavailableReason = reason
    const nativeState = structuredClone(props.snapshot!.nativeContexts)
    const view = render(<ConversationView {...props} />)
    expect(view.getByText('Edit and start the development server.')).toBeDefined()
    expect(view.container.querySelector('[data-pact-workspace-warning]')).toBeNull()
    expect(view.queryByText(reason)).toBeNull()
    expect(view.queryByRole('region', { name: 'Changes from this response' })).toBeNull()
    expect(view.queryByText(/Edited 0 files/u)).toBeNull()
    expect(view.queryByRole('button', { name: /Previous \d+ attempt/u })).toBeNull()
    expect(view.queryByRole('button', { name: 'Rebuild' })).toBeNull()
    expect(view.queryByRole('button', { name: 'Retry check' })).toBeNull()
    expect(props.snapshot!.nativeContexts).toEqual(nativeState)
    view.unmount()
  }
})

it('suppresses non-Git recording warnings in zh-Hans locale as well', async () => {
  const { props, run } = recordingFixture()
  run.workspaceChanges = undefined
  run.workspaceRecordingUnavailableReason =
    'Checkpoints, Diff, and Undo require a Git repository. Initialize Git in this Project (and re-add it if needed) to enable them.'
  const rawPact: unknown = Reflect.get(window, 'pact')
  const existingPact = typeof rawPact === 'object' && rawPact !== null ? rawPact : {}
  vi.stubGlobal('pact', {
    ...existingPact,
    getLocaleSettings: vi.fn<() => Promise<unknown>>(async () => ({
      ok: true as const,
      value: {
        requested: { preference: 'zh-Hans' as const, revision: 1 },
        effective: {
          locale: 'zh-Hans' as const,
          systemLocale: 'en' as const,
          direction: 'ltr' as const,
          revision: 1,
        },
      },
    })),
    updateLocaleSettings: vi.fn<() => Promise<unknown>>(async () => ({
      ok: true as const,
      value: {},
    })),
    onLocaleChanged: vi.fn<() => () => void>(() => () => undefined),
  })
  const view = render(
    <LocaleProvider>
      <ConversationView {...props} />
    </LocaleProvider>,
  )
  await screen.findByLabelText('对选中文本添加评论')
  expect(view.container.querySelector('[data-pact-workspace-warning]')).toBeNull()
  expect(view.queryByText(/检查点、差异对比和撤销需要 Git 仓库/u)).toBeNull()
})

it('reuses the same recorded revision, but reloads a newer revision from its first page while keeping expansion', async () => {
  const { props, run, changeSet, readWorkspaceChanges } = recordingFixture()
  changeSet.fileCount = 4
  const initialFile = {
    path: 'src/main.ts',
    previousPath: null,
    kind: 'modified' as const,
    before: { hash: 'a'.repeat(64), bytes: 10, mode: 420 },
    after: { hash: 'b'.repeat(64), bytes: 20, mode: 420 },
    additions: 2,
    deletions: 1,
    hidden: false,
    reason: null,
  }
  readWorkspaceChanges.mockResolvedValueOnce({
    ok: true,
    value: {
      changeSet,
      nextPath: 'src/third.ts',
      files: [
        initialFile,
        { ...initialFile, path: 'src/second.ts' },
        { ...initialFile, path: 'src/third.ts' },
      ],
    },
  })
  const rendered = render(<ConversationView {...props} />)
  await screen.findByText('src/main.ts')
  fireEvent.click(screen.getByRole('button', { name: 'Show 1 more file' }))
  fireEvent.click(screen.getByRole('button', { name: 'View changes' }))
  await waitFor(() => expect(props.onOpenWorkspaceChanges).toHaveBeenCalledTimes(1))
  expect(readWorkspaceChanges).toHaveBeenCalledTimes(1)
  const file = vi.mocked(readWorkspaceChanges).mock.results[0]!
  const firstReply = await file.value
  if (!firstReply.ok) throw new Error('Fixture files missing')
  const newer = { ...changeSet, revision: 2 }
  readWorkspaceChanges.mockResolvedValue({
    ok: true,
    value: {
      changeSet: newer,
      nextPath: null,
      files: [...firstReply.value.files, { ...firstReply.value.files[0]!, path: 'src/new.ts' }],
    },
  })
  props.snapshot = { ...props.snapshot!, runs: [{ ...run, workspaceChanges: newer }] }
  props.history.window!.latestRun = props.snapshot.runs[0]
  rendered.rerender(<ConversationView {...props} />)
  await screen.findByText('src/new.ts')
  expect(readWorkspaceChanges).toHaveBeenCalledTimes(2)
  expect(readWorkspaceChanges).toHaveBeenLastCalledWith({ changeSetId: changeSet.id })
  rendered.rerender(<ConversationView {...props} />)
  fireEvent.click(screen.getByRole('button', { name: 'View changes' }))
  await waitFor(() => expect(props.onOpenWorkspaceChanges).toHaveBeenCalledTimes(2))
  expect(readWorkspaceChanges).toHaveBeenCalledTimes(2)
})

it('ignores an old in-flight file-list response after the recorded revision advances', async () => {
  const { props, run, changeSet, readWorkspaceChanges } = recordingFixture()
  const stale = Promise.withResolvers<Awaited<ReturnType<DesktopBridge['readWorkspaceChanges']>>>()
  readWorkspaceChanges.mockReturnValueOnce(stale.promise)
  const rendered = render(<ConversationView {...props} />)
  await waitFor(() => expect(readWorkspaceChanges).toHaveBeenCalledTimes(1))
  const newer = { ...changeSet, revision: 2 }
  readWorkspaceChanges.mockResolvedValue({
    ok: true,
    value: {
      changeSet: newer,
      nextPath: null,
      files: [
        {
          path: 'src/current.ts',
          previousPath: null,
          kind: 'modified',
          before: { hash: 'a'.repeat(64), bytes: 10, mode: 420 },
          after: { hash: 'b'.repeat(64), bytes: 20, mode: 420 },
          additions: 2,
          deletions: 1,
          hidden: false,
          reason: null,
        },
      ],
    },
  })
  props.snapshot = { ...props.snapshot!, runs: [{ ...run, workspaceChanges: newer }] }
  props.history.window!.latestRun = props.snapshot.runs[0]
  rendered.rerender(<ConversationView {...props} />)
  await act(async () =>
    stale.resolve({
      ok: true,
      value: {
        changeSet,
        nextPath: null,
        files: [
          {
            path: 'src/stale.ts',
            previousPath: null,
            kind: 'modified',
            before: { hash: 'a'.repeat(64), bytes: 10, mode: 420 },
            after: { hash: 'b'.repeat(64), bytes: 20, mode: 420 },
            additions: 2,
            deletions: 1,
            hidden: false,
            reason: null,
          },
        ],
      },
    }),
  )
  await screen.findByText('src/current.ts')
  expect(screen.queryByText('src/stale.ts')).toBeNull()
  expect(readWorkspaceChanges).toHaveBeenCalledTimes(2)
  expect(readWorkspaceChanges).toHaveBeenLastCalledWith({ changeSetId: changeSet.id })
})

it.each(['read_only', 'send_blocked', 'open'] as const)(
  'honors the %s input gate without offering session reexecution',
  (inputGate) => {
    const props = fixture()
    props.composer = 'Preserved draft'
    props.snapshot!.sessionIssues = { sessionId: props.session.id, inputGate, agents: [] }
    render(<ConversationView {...props} />)
    expect(screen.getByRole('combobox', { name: 'Message' }).getAttribute('aria-disabled')).toBe(
      String(inputGate === 'read_only'),
    )
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send message' }).disabled).toBe(
      inputGate !== 'open',
    )
    expect(screen.getByRole('combobox', { name: 'Message' }).textContent).toBe('Preserved draft')
    expect(screen.queryByRole('button', { name: 'Reexecute…' })).toBeNull()
  },
)

it.each(['button', 'enter'] as const)(
  'permits an explicit %s Send with the queue disabled and confirmed post-reply background work',
  async (action) => {
    const props = fixture()
    const runId = crypto.randomUUID()
    props.composer = 'Start the next explicit task.'
    props.snapshot!.queue = { enabled: false, revision: 1, input: null }
    props.snapshot!.sessionIssues = {
      sessionId: props.session.id,
      inputGate: 'open',
      agents: [
        {
          agentId: 'claude',
          generation: 1,
          runId,
          nativeSessionId: 'owned-background-session',
          phase: 'background_working',
          title: 'Working in background…',
          reason: '',
          inputDisposition: 'submitted',
          resultDisposition: 'complete',
          action: 'none',
          backgroundStop: {
            runId,
            executorId: 'owned-background-executor',
            nativeSessionId: 'owned-background-session',
            bindingGeneration: 1,
          },
        },
      ],
    }
    render(<ConversationView {...props} />)
    const send = screen.getByRole<HTMLButtonElement>('button', { name: 'Send message' })
    expect(send.disabled).toBe(false)
    expect(screen.getByRole('button', { name: 'Stop background' })).toBeDefined()
    if (action === 'button') fireEvent.click(send)
    else fireEvent.keyDown(screen.getByRole('combobox', { name: 'Message' }), { key: 'Enter' })
    await waitFor(() => expect(props.onSend).toHaveBeenCalledTimes(1))
    expect(vi.mocked(props.onSend).mock.calls[0]?.[0]).toBe('Start the next explicit task.')
    expect(props.onStop).not.toHaveBeenCalled()
  },
)

it.each(['accept', 'cancel'] as const)(
  'replaces the composer with a native question and restores its draft after %s',
  async (action) => {
    const props = fixture()
    props.composer = 'Keep this ordinary draft'
    const request = {
      id: crypto.randomUUID(),
      operationId: crypto.randomUUID(),
      kind: 'questions' as const,
      title: 'Sort notes',
      detail: '',
      createdAt: new Date().toISOString(),
    }
    props.snapshot!.pendingNativeInteractions = [
      { agentId: 'claude', bindingGeneration: 1, request },
    ]
    props.nativeInputDrafts = {
      [request.id]: {
        operationId: request.operationId,
        agentId: 'claude',
        expiresAt: Date.now() + 60000,
        values: { order: 'recent' },
        page: 0,
      },
    }
    const read = vi.fn<DesktopBridge['readNativeInput']>().mockResolvedValue({
      ok: true,
      value: {
        kind: 'questions',
        title: 'Sort notes',
        message: '',
        fields: [
          {
            id: 'order',
            type: 'select',
            label: 'Sort order',
            required: true,
            options: [
              { value: 'recent', label: 'Recently edited' },
              { value: 'title', label: 'Title order' },
            ],
            allowOther: true,
          },
        ],
      },
    })
    vi.stubGlobal('pact', { ...composerBridgeFixture(), readNativeInput: read })
    const mounted = render(<ConversationView {...props} />)
    await screen.findByRole('radio', { name: 'Recently edited' })
    expect(read).toHaveBeenCalledExactlyOnceWith({
      operationId: request.operationId,
      requestId: request.id,
    })
    expect(screen.queryByRole('button', { name: 'Send message' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull()
    expect(screen.queryByText('Your message draft is kept while you answer.')).toBeNull()
    fireEvent.click(
      screen.getByRole('button', { name: action === 'accept' ? 'Submit answers' : 'Cancel' }),
    )
    await waitFor(() =>
      expect(props.onRespondNativeInput).toHaveBeenCalledExactlyOnceWith({
        operationId: request.operationId,
        requestId: request.id,
        action,
        ...(action === 'accept' ? { values: { order: 'recent' } } : {}),
      }),
    )
    expect(props.onSend).not.toHaveBeenCalled()
    expect(props.onStop).not.toHaveBeenCalled()
    expect(props.onComposerChange).not.toHaveBeenCalled()
    mounted.rerender(
      <ConversationView
        {...props}
        snapshot={{ ...props.snapshot!, pendingNativeInteractions: [] }}
      />,
    )
    expect(screen.getByRole('combobox', { name: 'Message' }).textContent).toBe(props.composer)
    expect(screen.queryByRole('region', { name: 'Claude Code native input' })).toBeNull()
  },
)

it('keeps native input cancellation available when details fail and retries the same identity', async () => {
  const props = fixture()
  const request = {
    id: crypto.randomUUID(),
    operationId: crypto.randomUUID(),
    kind: 'questions' as const,
    title: 'Unavailable question',
    detail: '',
    createdAt: new Date().toISOString(),
  }
  props.snapshot!.pendingNativeInteractions = [{ agentId: 'codex', bindingGeneration: 1, request }]
  const read = vi.fn<DesktopBridge['readNativeInput']>().mockResolvedValue({
    ok: false,
    error: { code: 'CONTEXT_UNAVAILABLE', message: 'Request unavailable' },
  })
  vi.stubGlobal('pact', { ...composerBridgeFixture(), readNativeInput: read })
  render(<ConversationView {...props} />)
  await screen.findByRole('alert')
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Submit answers' }).disabled).toBe(
    true,
  )
  expect(screen.queryByRole('button', { name: 'Send message' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
  expect(read.mock.calls[1]?.[0]).toEqual({
    operationId: request.operationId,
    requestId: request.id,
  })
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  await waitFor(() =>
    expect(props.onRespondNativeInput).toHaveBeenCalledWith({
      operationId: request.operationId,
      requestId: request.id,
      action: 'cancel',
    }),
  )
})

it.each([false, true])(
  'prioritizes plan recovery over stale question or processing without clearing drafts (pending: %s)',
  async (pending) => {
    const props = fixture()
    const { task, run } = collaborationFixture()
    task.sessionId = props.session.id
    run.sessionId = props.session.id
    task.inputProcessing = {
      decision: {
        runId: run.id,
        inputSequence: 0,
        actor: 'codex',
        questions: [{ id: 'q1', prompt: 'Preserve boundaries?', selection: 'single' }],
      },
      ...(pending ? { pending: { inputId: crypto.randomUUID(), inputSequence: 1 } } : {}),
    }
    if (pending) task.inputSequence = 1
    props.composer = 'Ordinary unsent draft'
    props.history.clearDecisionDraft = vi
      .fn<NonNullable<typeof props.history.clearDecisionDraft>>()
      .mockReturnValue(true)
    props.history.decisionDraft = {
      reference: {
        taskId: task.id,
        runId: run.id,
        decisionInputSequence: 0,
        expectedInputSequence: task.inputSequence,
      },
      questions: task.inputProcessing.decision!.questions!,
      answers: { q1: { optionIds: [], text: 'Keep boundaries' } },
    }
    props.snapshot!.runs = [run]
    props.history.window!.latestRun = run
    const read = vi.fn<DesktopBridge['getConversation']>().mockResolvedValue({
      ok: true,
      value: reportPage(task, {
        planSync: { state: 'recovery_required', kind: 'plan', runId: run.id, retainedVersion: 2 },
        availableActions: [],
      }),
    })
    vi.stubGlobal('pact', { ...composerBridgeFixture(), getConversation: read })
    render(<ConversationView {...props} />)
    await screen.findByRole('region', { name: 'Plan recovery required' })
    expect(screen.queryByText('Preserve boundaries?')).toBeNull()
    expect(screen.queryByRole('region', { name: 'Answer progress' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Send answers' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Send message' })).toBeNull()
    expect(props.history.clearDecisionDraft).not.toHaveBeenCalled()
    expect(props.onComposerChange).not.toHaveBeenCalled()
    expect(props.onSend).not.toHaveBeenCalled()
  },
)

it.each([true, false])(
  'labels decision replies with their role badge instead of raw CLI name despite a Claude primary (route recorded: %s)',
  async (recorded) => {
    const { props, run } = recordingFixture()
    props.session.settings = {
      lead: { agentId: 'claude', model: null, effort: null },
      roles: [defaultBuiltInSessionAdvisorRole('codex')],
    }
    run.collaboration = { taskId: crypto.randomUUID(), kind: 'plan', stage: 'reply' }
    delete run.workspaceChanges
    props.snapshot!.nativeContexts = []
    const message = props.snapshot!.messages[0]!
    message.runId = run.id
    message.content =
      '**Replies to your questions**\n\n**1. Preserve rules?**\n\n**Your answer:**\n\nYes.'
    if (recorded) message.route = { type: 'agent', agentId: 'codex' }
    vi.stubGlobal('pact', {
      ...composerBridgeFixture(),
      getConversation: vi.fn<DesktopBridge['getConversation']>().mockResolvedValue({
        ok: true,
        value: {
          scope: 'collaboration',
          sessionId: props.session.id,
          view: {
            task: null,
            actionable: false,
            accepted: false,
            reportAvailable: false,
            availableActions: [],
          },
        },
      }),
    })
    const view = render(<ConversationView {...props} />)
    const userReply = view.container.querySelector<HTMLElement>('[data-pact-speaker="user"]')!
    expect(await within(userReply).findByText('@advisor')).toBeDefined()
    expect(within(userReply).queryByText('@codex')).toBeNull()
    expect(within(userReply).queryByText('@claude')).toBeNull()
    expect(screen.getByText('Replies to your questions').closest('strong')).not.toBeNull()
    expect(screen.getByText('1. Preserve rules?').closest('p')).not.toBe(
      screen.getByText('Your answer:').closest('p'),
    )
  },
)

it('omits the reply recipient badge for default Lead replies (no Lead or @agy pill) and resolves same-CLI Lead vs Advisor roles cleanly', async () => {
  const { props, run } = recordingFixture()
  const settings = {
    lead: { agentId: 'agy' as const, model: null, effort: null },
    roles: [
      defaultBuiltInSessionAdvisorRole('agy'),
      {
        id: 'role-coder',
        slug: 'coder',
        isBuiltin: false,
        displayName: 'Coder',
        specialty: 'Implements changes',
        capability: 'write' as const,
        writeScope: null,
        agentId: 'codex' as const,
        model: null,
        effort: null,
        speed: 'native' as const,
        instructions: '',
        position: 1,
        definitionRevision: 1,
      },
    ],
  }
  props.session.settings = settings
  run.agentId = 'agy'
  run.roleId = LEAD_ROLE_ID
  run.collaboration = { taskId: crypto.randomUUID(), kind: 'plan', stage: 'reply' }
  delete run.workspaceChanges
  props.snapshot!.nativeContexts = []
  const message = props.snapshot!.messages[0]!
  message.runId = run.id
  message.route = { type: 'agent', agentId: 'agy' }
  message.content = 'Why did the plan review not pass?'
  vi.stubGlobal('pact', {
    ...composerBridgeFixture(),
    getConversation: vi.fn<DesktopBridge['getConversation']>().mockResolvedValue({
      ok: true,
      value: {
        scope: 'collaboration',
        sessionId: props.session.id,
        view: {
          task: null,
          actionable: false,
          accepted: false,
          reportAvailable: false,
          availableActions: [],
        },
      },
    }),
  })
  const view = render(<ConversationView {...props} />)
  const userReply = view.container.querySelector<HTMLElement>('[data-pact-speaker="user"]')!
  expect(await within(userReply).findByText('Why did the plan review not pass?')).toBeDefined()
  expect(within(userReply).queryByText('Lead')).toBeNull()
  expect(within(userReply).queryByText('@lead')).toBeNull()
  expect(within(userReply).queryByText('@agy')).toBeNull()

  expect(resolveSessionRoleLabel(settings, { roleId: LEAD_ROLE_ID, agentId: 'agy' })).toBe('Lead')
  expect(
    resolveSessionRoleLabel(
      settings,
      { agentId: 'agy' },
      { style: 'display', preferAdvisor: true },
    ),
  ).toBe('Chief Advisor')
  expect(resolveSessionRoleLabel(settings, { agentId: 'codex' }, { style: 'badge' })).toBe('@coder')
  expect(resolveSessionRoleLabel(settings, { agentId: 'codex' }, { style: 'display' })).toBe(
    'Coder',
  )
})

const sourcePlanFixture = (): CurrentPlanDocument => ({
  runId: crypto.randomUUID(),
  messageId: crypto.randomUUID(),
  version: 1,
  author: 'claude',
  content: '',
  status: 'Original version',
})

const renderPlanPanel = ({
  plan,
  source,
  latestVersion,
  onOpenLatest,
}: {
  plan?: CurrentPlanDocument | undefined
  source?: boolean | undefined
  latestVersion?: number | undefined
  onOpenLatest?: (() => void) | undefined
}) =>
  render(
    <CurrentPlanPanel
      plan={plan}
      loading={false}
      source={source}
      latestVersion={latestVersion}
      onOpenLatest={onOpenLatest}
      onClose={vi.fn<() => void>()}
      onRetry={vi.fn<() => void>()}
      onOpenProjectFile={vi.fn<ComponentProps<typeof CurrentPlanPanel>['onOpenProjectFile']>()}
    />,
  )

it('offers the latest plan version while viewing an older plan source', () => {
  const onOpenLatest = vi.fn<() => void>()
  renderPlanPanel({
    plan: sourcePlanFixture(),
    source: true,
    latestVersion: 5,
    onOpenLatest,
  })
  const button = screen.getByRole('button', { name: 'View latest plan version 5' })
  expect(button.textContent).toBe('View latest · v5')
  expect(screen.getByRole('heading', { name: 'Earlier version· v1' })).toBeDefined()
  fireEvent.click(button)
  expect(onOpenLatest).toHaveBeenCalledTimes(1)
})

it.each([
  { description: 'the current plan view', source: false, latestVersion: 5, handler: true },
  { description: 'the same source plan version', source: true, latestVersion: 1, handler: true },
  { description: 'an older latest version', source: true, latestVersion: 0, handler: true },
  { description: 'no newer version', source: true, latestVersion: undefined, handler: true },
  { description: 'a missing open handler', source: true, latestVersion: 5, handler: false },
])('hides the latest-version button for $description', ({ source, latestVersion, handler }) => {
  renderPlanPanel({
    plan: sourcePlanFixture(),
    source,
    latestVersion,
    onOpenLatest: handler ? vi.fn<() => void>() : undefined,
  })
  expect(screen.queryByRole('button', { name: /View latest plan version/ })).toBeNull()
})

it('hides the latest-version button when no plan source is shown', () => {
  renderPlanPanel({ source: true, latestVersion: 5, onOpenLatest: vi.fn<() => void>() })
  expect(screen.queryByRole('button', { name: /View latest plan version/ })).toBeNull()
})

it.each([
  { label: 'Unreviewed', unreviewedPlanActor: 'codex' as const, verdict: undefined },
  { label: 'Accepted', unreviewedPlanActor: undefined, verdict: 'accepted' as const },
  {
    label: 'Changes requested',
    unreviewedPlanActor: undefined,
    verdict: 'changes_requested' as const,
  },
])(
  'shows CurrentPlanPanel status "$label" and Open plan alongside workspace changes',
  async ({ label, unreviewedPlanActor, verdict }) => {
    const { props, run } = recordingFixture()
    const { task, planReference } = collaborationFixture()
    task.sessionId = props.session.id
    task.runId = run.id
    task.taskMessageId = run.userMessageId
    task.openMode = true
    task.codeRunId = run.id
    task.lastCodeActor = 'claude'
    task.unreviewedCodeActor = 'claude'
    task.unreviewedPlanActor = unreviewedPlanActor
    task.planAuthor = 'codex'
    task.planReference = {
      ...planReference,
      sourceRunId: run.id,
      sourceMessageId: run.userMessageId,
      author: 'codex',
    }
    if (verdict) {
      task.review = {
        runId: crypto.randomUUID(),
        actor: 'claude',
        stage: 'plan_review',
        verdict,
        inputSequence: 0,
        planReference: task.planReference,
        document: task.planReference.document,
      }
    }
    run.collaboration = { taskId: task.id, kind: 'plan', stage: 'implement', planVersion: 2 }
    run.nativeEffectsState = 'settled'
    props.snapshot!.messages[0]!.runId = run.id
    props.snapshot!.nativeContexts = []
    props.history.window!.latestRun = run
    const host = document.createElement('div')
    document.body.appendChild(host)
    props.planPanelHost = host
    props.onOpenPlan = vi.fn<() => void>()
    vi.stubGlobal('pact', {
      ...composerBridgeFixture(),
      getConversation: vi
        .fn<DesktopBridge['getConversation']>()
        .mockImplementation(async (req) => ({
          ok: true,
          value:
            req.scope === 'collaboration-markdown'
              ? markdownPage(task, '# Plan body')
              : reportPage(task, {
                  availableActions: ['review_code'],
                  planSource: { runId: run.id, messageId: run.userMessageId },
                }),
        })),
    })
    const { unmount } = render(<ConversationView {...props} />)
    const expectedStatus = label === 'Accepted' ? 'Approved' : label
    await waitFor(() => expect(host.textContent).toContain(expectedStatus))
    expect(host.textContent).not.toContain('Codex ·')
    expect(screen.getByRole('button', { name: 'Open plan' })).toBeDefined()
    expect(screen.getByRole('button', { name: 'Review code · Chief Advisor' })).toBeDefined()
    unmount()
    host.remove()
  },
)

it('adapts the /review composer slash hint between new task and Open Mode in-task review', async () => {
  const newTaskProps = fixture()
  newTaskProps.composer = '/review Check cancellation'
  const view = render(<ConversationView {...newTaskProps} />)
  expect(screen.queryByText(/reviews code\./)).toBeNull()
  view.rerender(
    <ConversationView {...newTaskProps} composer="/review @advisor Check cancellation" />,
  )
  expect(
    await screen.findByText('Chief Advisor (@advisor) reviews code (read-only).'),
  ).toBeDefined()
  cleanup()

  const { task, run } = collaborationFixture()
  task.openMode = true
  task.kind = 'plan'
  task.stage = 'implement'
  task.lastCodeActor = 'claude'
  task.unreviewedCodeActor = 'claude'
  const openProps = fixture()
  openProps.session.id = task.sessionId
  openProps.snapshot!.sessionId = task.sessionId
  openProps.composer = '/review Audit the Open Mode fix'
  openProps.onPlanAvailable = vi.fn<NonNullable<typeof openProps.onPlanAvailable>>()
  vi.stubGlobal('pact', {
    ...composerBridgeFixture(),
    getConversation: vi.fn<DesktopBridge['getConversation']>().mockResolvedValue({
      ok: true,
      value: reportPage(task, { planSource: { runId: run.id, messageId: run.userMessageId } }),
    }),
  })
  const openView = render(<ConversationView {...openProps} />)
  expect(await screen.findByText('Chief Advisor reviews code.')).toBeDefined()
  openView.rerender(
    <ConversationView {...openProps} composer="/review @advisor Audit the Open Mode fix" />,
  )
  expect(
    await screen.findByText('Chief Advisor (@advisor) reviews code (read-only).'),
  ).toBeDefined()
})

const sendMessage = () => fireEvent.click(screen.getByRole('button', { name: 'Send message' }))

describe('task replacement confirmation', () => {
  const showDescriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal')
  const closeDescriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close')

  beforeEach(() => {
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = true
      },
    })
    Object.defineProperty(HTMLDialogElement.prototype, 'close', {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = false
      },
    })
  })
  afterEach(() => {
    // Unmount before removing the dialog shims the effect cleanup relies on.
    cleanup()
    for (const [name, descriptor] of [
      ['showModal', showDescriptor],
      ['close', closeDescriptor],
    ] as const) {
      if (descriptor) Object.defineProperty(HTMLDialogElement.prototype, name, descriptor)
      else Reflect.deleteProperty(HTMLDialogElement.prototype, name)
    }
  })

  function replacementFixture(composer = '/review Audit the next scope.') {
    const { task, run } = collaborationFixture()
    task.task = ''
    const props = fixture()
    props.session.id = task.sessionId
    props.snapshot!.sessionId = task.sessionId
    props.composer = composer
    props.onPlanAvailable = vi.fn<NonNullable<typeof props.onPlanAvailable>>()
    const getConversation = vi
      .fn<DesktopBridge['getConversation']>()
      .mockImplementation(async () => ({
        ok: true,
        value: reportPage(task, {
          availableActions: ['fix', 'review_code'],
          planSource: { runId: run.id, messageId: run.userMessageId },
          replacement: {
            summary: 'Codex is waiting for your next action on the reviewed changes.',
            unreviewedChanges: true,
          },
        }),
      }))
    vi.stubGlobal('pact', { ...composerBridgeFixture(), getConversation })
    return { props, task, run, getConversation }
  }

  it('asks to replace the unfinished task before sending a new command', async () => {
    const { props, task } = replacementFixture()
    render(<ConversationView {...props} />)
    await waitFor(() => expect(props.onPlanAvailable).toHaveBeenCalledWith(task.sessionId, task.id))
    sendMessage()
    const dialog = await screen.findByRole('dialog', { name: 'Replace the current task?' })
    expect(props.onSend).not.toHaveBeenCalled()
    expect(within(dialog).getByText(`Current task · /${task.kind}`)).toBeDefined()
    expect(within(dialog).getByRole('button', { name: `Replace and start /review` })).toBeDefined()
    expect(screen.getByRole('combobox', { name: 'Message' }).textContent).toContain(
      'Audit the next scope.',
    )
  })

  it('keeps the current task on cancel, returns Message focus and asks again on Send', async () => {
    const { props } = replacementFixture()
    render(<ConversationView {...props} />)
    await waitFor(() => expect(props.onPlanAvailable).toHaveBeenCalled())
    const composer = screen.getByRole('combobox', { name: 'Message' })
    act(() => composer.focus())
    sendMessage()
    await screen.findByRole('dialog', { name: 'Replace the current task?' })
    fireEvent.click(screen.getByRole('button', { name: 'Keep current task' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(props.onSend).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(composer)
    sendMessage()
    const reopened = await screen.findByRole('dialog', {
      name: 'Replace the current task?',
    })
    fireEvent(reopened, new Event('cancel', { cancelable: true }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(props.onSend).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(composer)
  })

  it('preserves historical reading window when task replacement is cancelled and loads latest only on confirm', async () => {
    const { props } = replacementFixture()
    props.history.window!.hasNewer = true
    render(<ConversationView {...props} />)
    await waitFor(() => expect(props.onPlanAvailable).toHaveBeenCalled())
    sendMessage()
    await screen.findByRole('dialog', { name: 'Replace the current task?' })
    expect(props.history.loadLatest).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Keep current task' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(props.history.loadLatest).not.toHaveBeenCalled()
    sendMessage()
    await screen.findByRole('dialog', { name: 'Replace the current task?' })
    fireEvent.click(screen.getByRole('button', { name: 'Replace and start /review' }))
    await waitFor(() => expect(props.onSend).toHaveBeenCalledTimes(1))
    expect(props.history.loadLatest).toHaveBeenCalledTimes(1)
  })

  it('confirms with the frozen task reference and closes on success', async () => {
    const { props, task } = replacementFixture()
    render(<ConversationView {...props} />)
    await waitFor(() => expect(props.onPlanAvailable).toHaveBeenCalled())
    sendMessage()
    await screen.findByRole('dialog', { name: 'Replace the current task?' })
    fireEvent.click(screen.getByRole('button', { name: 'Replace and start /review' }))
    await waitFor(() => expect(props.onSend).toHaveBeenCalledTimes(1))
    const call = vi.mocked(props.onSend).mock.calls[0]!
    expect(call).toHaveLength(6)
    expect(call[0]).toBe(props.composer)
    expect(call[5]).toEqual({ taskId: task.id, revision: task.revision })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('keeps the confirmation, draft and error on a rejected send and retries the frozen reference', async () => {
    const { props, task, getConversation } = replacementFixture()
    props.error = 'The Session is busy.'
    vi.mocked(props.onSend).mockResolvedValueOnce(false)
    render(<ConversationView {...props} />)
    await waitFor(() => expect(props.onPlanAvailable).toHaveBeenCalled())
    sendMessage()
    await screen.findByRole('dialog', { name: 'Replace the current task?' })
    fireEvent.click(screen.getByRole('button', { name: 'Replace and start /review' }))
    await waitFor(() => expect(props.onSend).toHaveBeenCalledTimes(1))
    const dialog = screen.getByRole('dialog', { name: 'Replace the current task?' })
    expect(within(dialog).getByRole('alert').textContent).toContain('The Session is busy.')
    expect(screen.getByRole('combobox', { name: 'Message' }).textContent).toContain(
      'Audit the next scope.',
    )
    const confirmedRevision = task.revision
    // A newer task revision must not silently re-authorize the retry.
    task.revision += 1
    await waitFor(() => expect(getConversation.mock.calls.length).toBeGreaterThanOrEqual(2))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Replace and start /review' }))
    await waitFor(() => expect(props.onSend).toHaveBeenCalledTimes(2))
    expect(vi.mocked(props.onSend).mock.calls[1]?.[5]).toEqual({
      taskId: task.id,
      revision: confirmedRevision,
    })
  })

  it('offers to queue the new task while a response is in progress', async () => {
    const { props, run } = replacementFixture()
    run.status = 'running'
    props.snapshot!.runs = [run]
    props.history.window!.latestRun = run
    render(<ConversationView {...props} />)
    await waitFor(() => expect(props.onPlanAvailable).toHaveBeenCalled())
    sendMessage()
    const dialog = await screen.findByRole('dialog', {
      name: 'Queue a new task?',
    })
    expect(within(dialog).getByRole('button', { name: 'Queue new task' })).toBeDefined()
    expect(within(dialog).getByText(/Lead finishes this response first\./u)).toBeDefined()
    expect(props.onSend).not.toHaveBeenCalled()
  })

  it('suspends the confirmation during native presentation and clears it on Session change', async () => {
    const { props } = replacementFixture()
    const mounted = render(<ConversationView {...props} />)
    await waitFor(() => expect(props.onPlanAvailable).toHaveBeenCalled())
    sendMessage()
    const dialog = await screen.findByRole<HTMLDialogElement>('dialog', {
      name: 'Replace the current task?',
    })
    expect(dialog.open).toBe(true)
    mounted.rerender(<ConversationView {...props} nativePresentationSuspended />)
    await waitFor(() => expect(dialog.open).toBe(false))
    mounted.rerender(<ConversationView {...props} />)
    await waitFor(() => expect(dialog.open).toBe(true))
    mounted.rerender(
      <ConversationView {...props} session={{ ...props.session, id: crypto.randomUUID() }} />,
    )
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(props.onSend).not.toHaveBeenCalled()
  })

  it('evicts Fork dialog and @ mention overlay on A -> B -> A session prop roundtrip', async () => {
    const base = fixture()
    const assistantMessageId = crypto.randomUUID()
    base.snapshot!.forkBlocked = false
    base.snapshot!.messages = [
      {
        id: assistantMessageId,
        sessionId: base.session.id,
        role: 'assistant',
        agentId: 'claude',
        content: 'Completed Lead reply eligible for Fork.',
        contentRevision: 0,
        state: 'complete',
        sequence: 1,
        createdAt: base.session.createdAt,
        updatedAt: base.session.updatedAt,
      },
    ]

    const forkPrepare = vi.fn<DesktopBridge['forkSession']>().mockResolvedValue({
      ok: true,
      value: {
        kind: 'prepared',
        prepared: {
          sourceSessionId: base.session.id,
          messageId: assistantMessageId,
          messageRevision: 0,
          settingsRevision: base.session.settingsRevision,
          sourceRevision: 'a'.repeat(64),
          sequence: 1,
          preview: 'Completed Lead reply eligible for Fork.',
          settings: base.session.settings,
          worktreeFork: {
            available: false,
            unavailableReason: 'no_code_changes',
            checkpointId: null,
            activeWorktreeCount: 0,
          },
        },
      },
    })
    const getSessionSettings = vi.fn<DesktopBridge['getSessionSettings']>(async () => ({
      ok: true,
      value: {
        session: base.session,
        modelCatalogs: {
          claude: {
            agentId: 'claude',
            status: 'available',
            checkedAt: base.session.createdAt,
            models: [],
          },
          codex: {
            agentId: 'codex',
            status: 'available',
            checkedAt: base.session.createdAt,
            models: [],
          },
        },
      },
    }))
    vi.stubGlobal('pact', {
      ...composerBridgeFixture(),
      forkSession: forkPrepare,
      getSessionSettings,
    })
    const sessionA = base.session
    const sessionB = { ...base.session, id: crypto.randomUUID() }
    let composerText = ''
    const renderProps = (session: typeof sessionA, text: string) => ({
      ...base,
      session,
      composer: text,
      onComposerChange: (next: string) => {
        composerText = next
      },
      onForkSessionCreated: vi.fn<() => void>(),
    })

    const mounted = render(<ConversationView {...renderProps(sessionA, composerText)} />)

    // 1. Open Fork dialog in session A
    fireEvent.click(screen.getByRole('button', { name: /Fork/i }))
    await waitFor(() => expect(forkPrepare).toHaveBeenCalledTimes(1))
    await screen.findByRole('dialog')

    // 2. Open @ mention listbox in session A
    const editor = screen.getByRole('combobox', { name: 'Message' })
    act(() => editor.focus())
    const typeAt = new InputEvent('beforeinput', {
      inputType: 'insertText',
      data: '@',
      bubbles: true,
      cancelable: true,
    })
    Object.defineProperty(typeAt, 'getTargetRanges', { value: () => [] })
    fireEvent(editor, typeAt)
    mounted.rerender(<ConversationView {...renderProps(sessionA, composerText || '@')} />)
    await screen.findByRole('listbox', { name: 'Roles, terminals, and files' })

    // 3. Switch A -> B: both overlays clear immediately
    mounted.rerender(<ConversationView {...renderProps(sessionB, '')} />)
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(screen.queryByRole('listbox', { name: 'Roles, terminals, and files' })).toBeNull()
    })

    // 4. Switch B -> A: neither stale Fork dialog nor stale @ mention menu resurrects
    mounted.rerender(<ConversationView {...renderProps(sessionA, composerText || '@')} />)
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(screen.queryByRole('listbox', { name: 'Roles, terminals, and files' })).toBeNull()
    })
    expect(forkPrepare).toHaveBeenCalledTimes(1)
  })

  it('offers no standalone End task action', async () => {
    const { props } = replacementFixture()
    render(<ConversationView {...props} />)
    await waitFor(() => expect(props.onPlanAvailable).toHaveBeenCalled())
    sendMessage()
    const dialog = await screen.findByRole('dialog', { name: 'Replace the current task?' })
    expect(within(dialog).getByRole('button', { name: 'Replace and start /review' })).toBeDefined()
    expect(within(dialog).queryByRole('button', { name: /end task/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /\bend task\b/i })).toBeNull()
  })
})

describe('Side-chat UI, /btw, and @Main routing', () => {
  it('renders the /btw Pact chip, enforces send gating, and hands off a stripped draft', async () => {
    const onOpenBtwSideChat = vi
      .fn<NonNullable<ComponentProps<typeof ConversationView>['onOpenBtwSideChat']>>()
      .mockResolvedValue(true)
    const onClearSubmittedDraft = vi.fn<(expectedRevision: number) => void>()
    const base = fixture()
    base.composer = '/btw check auth edge cases'
    base.composerRevision = 7

    // Without onOpenBtwSideChat, Send is disabled for /btw.
    const view = render(<ConversationView {...base} />)
    const chip = document.querySelector<HTMLElement>('[data-pact-command="btw"]')
    expect(chip).not.toBeNull()
    expect(chip?.textContent).toContain('pact:btw')
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send message' }).disabled).toBe(
      true,
    )

    // Attached images block /btw handoff with a notice.
    view.rerender(
      <ConversationView
        {...base}
        onOpenBtwSideChat={onOpenBtwSideChat}
        onClearSubmittedDraft={onClearSubmittedDraft}
        composerImages={[
          {
            id: crypto.randomUUID(),
            name: 'shot.png',
            status: 'ready',
            image: {
              id: crypto.randomUUID(),
              name: 'shot.png',
              mediaType: 'image/png',
              bytes: 128,
              width: 10,
              height: 10,
              sha256: 'a'.repeat(64),
            },
          },
        ]}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    expect(base.onNotice).toHaveBeenCalledWith(
      'Remove attached images or draft comments before starting a /btw side chat.',
    )
    expect(onOpenBtwSideChat).not.toHaveBeenCalled()

    // Saved rebuild recovery input blocks /btw handoff with a notice.
    vi.mocked(base.onNotice).mockClear()
    view.rerender(
      <ConversationView
        {...base}
        onOpenBtwSideChat={onOpenBtwSideChat}
        onClearSubmittedDraft={onClearSubmittedDraft}
        composerReturnedInputOperationId={crypto.randomUUID()}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    expect(base.onNotice).toHaveBeenCalledWith(
      'Send or clear the saved message before starting a /btw side chat.',
    )
    expect(onOpenBtwSideChat).not.toHaveBeenCalled()

    // Queue Edit returned input (composerQueueReturnOperationId) must NOT deadlock /btw,
    // and unhydrated queue.returnedInput renders both Restore and Dismiss actions.
    vi.mocked(base.onNotice).mockClear()
    const queueReturnOpId = crypto.randomUUID()
    const onDiscardQueueReturn = vi.fn<() => Promise<boolean>>(async () => true)
    const queueActionsFixture = {
      pending: false,
      steer: vi.fn<() => Promise<boolean>>(async () => true),
      remove: vi.fn<() => Promise<boolean>>(async () => true),
      returnToComposer: vi.fn<() => Promise<boolean>>(async () => true),
      restoreReturned: vi.fn<() => Promise<boolean>>(async () => true),
      discardReturn: onDiscardQueueReturn,
      resume: vi.fn<() => Promise<boolean>>(async () => true),
      setEnabled: vi.fn<() => Promise<boolean>>(async () => true),
    }
    const queueReturnedInputFixture = {
      operationId: queueReturnOpId,
      inputId: crypto.randomUUID(),
      expectedRevision: 4,
      state: 'installed' as const,
      claimId: crypto.randomUUID(),
      installedCommentsRevision: 0,
    }
    view.rerender(
      <ConversationView
        {...base}
        onOpenBtwSideChat={onOpenBtwSideChat}
        onClearSubmittedDraft={onClearSubmittedDraft}
        composerQueueReturnOperationId={queueReturnOpId}
        history={{
          ...base.history,
          queueActions: queueActionsFixture,
        }}
        snapshot={{
          ...base.snapshot!,
          queue: {
            enabled: true,
            revision: 4,
            input: null,
            returnedInput: queueReturnedInputFixture,
          },
        }}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    await waitFor(() => expect(onOpenBtwSideChat).toHaveBeenCalledTimes(1))
    expect(base.onNotice).not.toHaveBeenCalled()
    expect(onClearSubmittedDraft).toHaveBeenCalledWith(7)

    // With composerQueueReturnOperationId cleared (unhydrated), both Restore returned message and Dismiss render.
    view.rerender(
      <ConversationView
        {...base}
        composer=""
        onOpenBtwSideChat={onOpenBtwSideChat}
        onClearSubmittedDraft={onClearSubmittedDraft}
        composerQueueReturnOperationId={undefined}
        history={{
          ...base.history,
          queueActions: queueActionsFixture,
        }}
        snapshot={{
          ...base.snapshot!,
          queue: {
            enabled: true,
            revision: 4,
            input: null,
            returnedInput: queueReturnedInputFixture,
          },
        }}
      />,
    )
    expect(screen.getByRole('button', { name: 'Restore returned message' })).toBeTruthy()
    const dismissButton = screen.getByRole('button', { name: 'Dismiss' })
    fireEvent.click(dismissButton)
    expect(onDiscardQueueReturn).toHaveBeenCalledOnce()

    // Clean /btw draft opens side chat with stripped text and clears submitted draft revision.
    onOpenBtwSideChat.mockClear()
    onClearSubmittedDraft.mockClear()
    view.rerender(
      <ConversationView
        {...base}
        onOpenBtwSideChat={onOpenBtwSideChat}
        onClearSubmittedDraft={onClearSubmittedDraft}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    await waitFor(() => expect(onOpenBtwSideChat).toHaveBeenCalledTimes(1))
    expect(onOpenBtwSideChat).toHaveBeenCalledWith({
      text: 'check auth edge cases',
      skills: [],
      returnedInputOperationId: undefined,
      mention: undefined,
      route: undefined,
    })
    expect(onClearSubmittedDraft).toHaveBeenCalledWith(7)
    expect(base.onSend).not.toHaveBeenCalled()
  })

  it('offers @Main anywhere in side-chat autocomplete (including CJK), renders an inline @Main pill, and sends normally to the side-chat agent', async () => {
    const parentId = crypto.randomUUID()
    const base = fixture()
    base.session = {
      ...base.session,
      parentSessionId: parentId,
      sideChatOrigin: 'btw',
      settings: {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInSessionAdvisorRole('codex')],
      },
    }
    base.snapshot!.messages = []

    function SideChatHarness() {
      const [composer, setComposer] = useState('')
      const [mention, setMention] =
        useState<ComponentProps<typeof ConversationView>['composerMention']>()
      const [route, setRoute] = useState<ComponentProps<typeof ConversationView>['composerRoute']>()
      return (
        <ConversationView
          {...base}
          composer={composer}
          composerMention={mention}
          composerRoute={route}
          onComposerChange={setComposer}
          onComposerDocumentChange={(doc) => {
            setComposer(doc.text)
            setMention(doc.mention)
            setRoute(doc.route)
          }}
          onComposerMentionChange={setMention}
        />
      )
    }

    render(<SideChatHarness />)

    // Side-chat empty state copy uses primary agent name and natural @Main guidance.
    expect(screen.getByRole('heading', { level: 2, name: 'Ask Claude Code' })).toBeTruthy()
    expect(
      screen.getByText(
        'Ask about the main chat, or mention @Main anywhere to ask the agent to send a takeaway back.',
      ),
    ).toBeTruthy()

    // Typing CJK + "@" mid-sentence opens the mention listbox with @Main first.
    const editor = screen.getByRole('combobox', { name: 'Message' })
    act(() => editor.focus())
    const typeCjkAt = new InputEvent('beforeinput', {
      inputType: 'insertText',
      data: '总结结论并让@',
      bubbles: true,
      cancelable: true,
    })
    Object.defineProperty(typeCjkAt, 'getTargetRanges', { value: () => [] })
    fireEvent(editor, typeCjkAt)

    const listbox = await screen.findByRole('listbox', { name: 'Roles, terminals, and files' })
    const options = within(listbox).getAllByRole('option')
    expect(options.map((option) => option.textContent)).toEqual([
      expect.stringContaining('@Main'),
      expect.stringContaining('@advisor'),
      expect.stringContaining('Files'),
    ])

    // Choosing @Main renders an inline atomic pill and keeps the normal Send message button.
    fireEvent.click(options[0]!)
    await waitFor(() =>
      expect(editor.querySelector('[data-pact-main-mention="true"]')).toBeTruthy(),
    )
    expect(screen.queryByRole('button', { name: 'Send to main' })).toBeNull()
    const sendButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Send message' })

    const typeTail = new InputEvent('beforeinput', {
      inputType: 'insertText',
      data: '知晓',
      bubbles: true,
      cancelable: true,
    })
    Object.defineProperty(typeTail, 'getTargetRanges', { value: () => [] })
    fireEvent(editor, typeTail)

    fireEvent.click(sendButton)
    await waitFor(() => expect(base.onSend).toHaveBeenCalledTimes(1))
    expect(vi.mocked(base.onSend).mock.calls[0]?.[0]).toBe('总结结论并让@Main 知晓')
  })

  it('shows a live From side chat badge tooltip via originCrossSession.kind=side_chat, opens the side chat on click, and renders Sent to main chat receipt', () => {
    const base = fixture()
    const sideChatId = crypto.randomUUID()
    const cutoffId = crypto.randomUUID()
    const onOpenSideChat = vi.fn<(id: string) => void>()
    const assistantMsgId = crypto.randomUUID()
    const assistantRunId = crypto.randomUUID()
    base.snapshot!.messages = [
      {
        id: crypto.randomUUID(),
        sessionId: base.session.id,
        role: 'user',
        content: 'Synced takeaway from side chat',
        contentRevision: 0,
        state: 'complete',
        sequence: 1,
        originCrossSession: {
          kind: 'side_chat',
          cutoffId,
          sourceSessionId: sideChatId,
          sourceProjectId: base.session.projectId,
          sourceProjectName: 'Project',
          sourceSessionTitle: 'Original side chat title',
          sourceRunId: assistantRunId,
          actionId: crypto.randomUUID(),
          crossProject: false,
          hopDepth: 1,
          sourcePermissionMode: 'ask',
        },
        createdAt: base.session.createdAt,
        updatedAt: base.session.updatedAt,
      },
      {
        id: assistantMsgId,
        sessionId: base.session.id,
        runId: assistantRunId,
        role: 'assistant',
        agentId: 'claude',
        content: 'Done.',
        contentRevision: 0,
        state: 'complete',
        sequence: 2,
        createdAt: base.session.createdAt,
        updatedAt: base.session.updatedAt,
      },
    ]
    base.snapshot!.sessionControlActions = [
      {
        id: crypto.randomUUID(),
        sourceSessionId: sideChatId,
        sourceRunId: assistantRunId,
        sourceMessageId: assistantMsgId,
        kind: 'send_session_message',
        status: 'completed',
        targetProjectId: base.session.projectId,
        targetProjectName: 'Project',
        targetSessionId: base.session.id,
        targetSessionTitle: base.session.title,
        crossProject: false,
        hopDepth: 1,
        deliveredMessageId: base.snapshot!.messages[0]!.id,
        summary: {
          toParentMainChat: true,
          cutoffId,
          messagePreview: 'Synced takeaway from side chat',
          deliveryStatus: 'dispatched',
        },
        createdAt: base.session.createdAt,
      },
    ]

    const view = render(
      <ConversationView
        {...base}
        onOpenSideChat={onOpenSideChat}
        resolveSideChatTitle={(id, fallback) =>
          id === sideChatId ? 'Live updated side chat' : fallback
        }
      />,
    )

    // Generic cross-session chip is suppressed; clickable From side chat badge renders instead.
    expect(screen.queryByText(/From Original side chat title/u)).toBeNull()
    const badge = screen.getByRole('button', { name: 'From side chat' })
    expect(badge.getAttribute('title')).toBe('Open side chat: Live updated side chat')
    fireEvent.click(badge)
    expect(onOpenSideChat).toHaveBeenCalledWith(sideChatId)

    // Side-chat send_parent_message receipt renders "Sent to main chat".
    expect(screen.getByText('Sent to main chat')).toBeTruthy()

    view.rerender(
      <ConversationView
        {...base}
        onOpenSideChat={onOpenSideChat}
        resolveSideChatTitle={(id, fallback) => (id === sideChatId ? 'Renamed again' : fallback)}
      />,
    )
    expect(screen.getByRole('button', { name: 'From side chat' }).getAttribute('title')).toBe(
      'Open side chat: Renamed again',
    )
  })

  it('locks the side-chat composer by hiding Permission, Speed, Project context, and Fork and rejecting Pact commands', () => {
    const base = fixture()
    const assistantMessageId = crypto.randomUUID()
    base.session = {
      ...base.session,
      parentSessionId: crypto.randomUUID(),
      sideChatOrigin: 'selection',
    }
    base.snapshot!.forkBlocked = false
    base.snapshot!.messages = [
      {
        id: assistantMessageId,
        sessionId: base.session.id,
        role: 'assistant',
        agentId: 'codex',
        content: 'Assistant answer in side chat.',
        contentRevision: 0,
        state: 'complete',
        sequence: 1,
        createdAt: base.session.createdAt,
        updatedAt: base.session.updatedAt,
      },
    ]

    const commonProps = {
      ...base,
      onSaveSessionPermission: vi.fn<() => Promise<boolean>>().mockResolvedValue(true),
      onSaveSessionSpeed: vi.fn<() => Promise<boolean>>().mockResolvedValue(true),
      onForkSessionCreated: vi.fn<() => void>(),
    }

    const view = render(<ConversationView {...commonProps} composer="/plan draft plan" />)

    // Permission, Speed, Project context, and Fork actions are all hidden in a side chat.
    expect(screen.queryByRole('group', { name: 'Claude Code settings' })).toBeNull()
    expect(screen.queryByRole('group', { name: 'Codex settings' })).toBeNull()
    expect(screen.queryByRole('button', { name: /Project context/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /Fork/i })).toBeNull()

    // Pact commands (/plan, /review, /btw) are never turned into chips and are rejected.
    for (const command of ['/plan ', '/review ', '/btw ']) {
      view.rerender(<ConversationView {...commonProps} composer={`${command}do work`} />)
      expect(document.querySelector('[data-pact-command]')).toBeNull()
      expect(
        screen.getByText('Pact commands (/plan, /review, /btw) can only be used in the main chat.'),
      ).toBeTruthy()
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send message' }).disabled).toBe(
        true,
      )
    }
    view.rerender(<ConversationView {...commonProps} composer="/build do work" />)
    expect(document.querySelector('[data-pact-command]')).toBeNull()
    expect(
      screen.queryByText('Pact commands (/plan, /review, /btw) can only be used in the main chat.'),
    ).toBeNull()
  })

  it('scopes main-chat @ mentions and footer controls to the active (claude, agy) pair and hands off /btw @agy', async () => {
    const base = fixture()
    base.session = {
      ...base.session,
      settings: {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInSessionAdvisorRole('agy')],
      },
    }
    base.snapshot!.messages = []
    const onOpenBtwSideChat = vi
      .fn<NonNullable<ComponentProps<typeof ConversationView>['onOpenBtwSideChat']>>()
      .mockResolvedValue(true)

    function MainPairHarness() {
      const [composer, setComposer] = useState('')
      const [mention, setMention] =
        useState<ComponentProps<typeof ConversationView>['composerMention']>()
      const [route, setRoute] = useState<ComponentProps<typeof ConversationView>['composerRoute']>()
      return (
        <ConversationView
          {...base}
          composer={composer}
          composerMention={mention}
          composerRoute={route}
          onComposerChange={setComposer}
          onComposerDocumentChange={(doc) => {
            setComposer(doc.text)
            setMention(doc.mention)
            setRoute(doc.route)
          }}
          onComposerMentionChange={setMention}
          onSaveSessionPermission={vi.fn<() => Promise<boolean>>().mockResolvedValue(true)}
          onSaveSessionSpeed={vi.fn<() => Promise<boolean>>().mockResolvedValue(true)}
          onOpenBtwSideChat={onOpenBtwSideChat}
        />
      )
    }

    render(<MainPairHarness />)
    // Module 1 exposes single Lead permission + speed group in composer footer (not secondary CLI).
    expect(screen.getByRole('group', { name: 'Claude Code settings' })).toBeTruthy()
    expect(screen.queryByRole('group', { name: 'Antigravity settings' })).toBeNull()
    expect(screen.queryByRole('group', { name: 'Codex settings' })).toBeNull()

    const editor = screen.getByRole('combobox', { name: 'Message' })
    act(() => editor.focus())
    const typeAt = new InputEvent('beforeinput', {
      inputType: 'insertText',
      data: '@',
      bubbles: true,
      cancelable: true,
    })
    Object.defineProperty(typeAt, 'getTargetRanges', { value: () => [] })
    fireEvent(editor, typeAt)

    const listbox = await screen.findByRole('listbox', { name: 'Roles, terminals, and files' })
    const options = within(listbox).getAllByRole('option')
    expect(options.map((option) => option.textContent)).toEqual([
      expect.stringContaining('@advisor'),
      expect.stringContaining('Files'),
      expect.stringContaining('Conversations'),
    ])

    // Insert "/btw @advisor quick question" and submit to verify side-chat draft handoff.
    const replaceWithBtw = new InputEvent('beforeinput', {
      inputType: 'insertText',
      data: 'advisor',
      bubbles: true,
      cancelable: true,
    })
    Object.defineProperty(replaceWithBtw, 'getTargetRanges', { value: () => [] })
    fireEvent(editor, replaceWithBtw)
    fireEvent.click(within(listbox).getByRole('option', { name: /@advisor/u }))

    // Prepend "/btw " before "@advisor "
    editor.focus()
    const selection = window.getSelection()
    if (selection && editor.firstChild) {
      selection.collapse(editor.firstChild, 0)
    }
    const prependBtw = new InputEvent('beforeinput', {
      inputType: 'insertText',
      data: '/btw ',
      bubbles: true,
      cancelable: true,
    })
    Object.defineProperty(prependBtw, 'getTargetRanges', { value: () => [] })
    fireEvent(editor, prependBtw)

    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    await waitFor(() => expect(onOpenBtwSideChat).toHaveBeenCalledTimes(1))
    expect(onOpenBtwSideChat).toHaveBeenCalledWith(
      expect.objectContaining({
        text: '@advisor ',
        mention: expect.objectContaining({
          token: '@advisor',
          route: {
            type: 'role',
            roleSlug: 'advisor',
            agentId: 'agy',
          },
          start: 0,
          end: 8,
        }),
      }),
    )
  })

  it('renders /plan, /build, and /review role-first @advisor command hints across all 6 ordered active pairs without throwing', () => {
    const orderedPairs: ReadonlyArray<
      readonly ['claude' | 'codex' | 'agy', 'claude' | 'codex' | 'agy']
    > = [
      ['claude', 'codex'],
      ['codex', 'claude'],
      ['claude', 'agy'],
      ['agy', 'claude'],
      ['codex', 'agy'],
      ['agy', 'codex'],
    ]
    const base = fixture()
    base.snapshot!.messages = []
    const view = render(<ConversationView {...base} />)

    for (const [primary, secondary] of orderedPairs) {
      const sessionForPair = {
        ...base.session,
        settings: {
          ...base.session.settings,
          lead: {
            ...base.session.settings.lead,
            agentId: primary,
          },
          roles: [defaultBuiltInSessionAdvisorRole(secondary)],
        },
      }
      view.rerender(
        <ConversationView
          {...base}
          session={sessionForPair}
          composer="/plan @advisor design parity"
        />,
      )
      expect(
        screen.getByText('Lead drafts plan · Chief Advisor (@advisor) reviews plan.'),
      ).toBeTruthy()

      view.rerender(
        <ConversationView
          {...base}
          session={sessionForPair}
          composer="/review @advisor audit parity"
        />,
      )
      expect(screen.getByText('Chief Advisor (@advisor) reviews code (read-only).')).toBeTruthy()
    }

    for (const retiredDraft of [
      '@all compare options',
      '@all',
      '/btw @all compare options',
    ] as const) {
      view.rerender(<ConversationView {...base} composer={retiredDraft} />)
      expect(screen.getByText(/@all has been retired\./u)).toBeTruthy()
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send message' }).disabled).toBe(
        true,
      )
      expect(screen.getByRole('combobox', { name: 'Message' }).textContent).toContain(retiredDraft)
    }
    view.rerender(
      <ConversationView {...base} composer="Check this message" composerRoute={{ type: 'all' }} />,
    )
    expect(screen.getByText(/@all has been retired\./u)).toBeTruthy()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send message' }).disabled).toBe(
      true,
    )
  })

  it('omits ContextReceipt and default speed metadata from message headers while keeping Fast speed when active', () => {
    const base = fixture()
    const createdAt = base.session.createdAt
    const user1Id = crypto.randomUUID()
    const standardMsgId = crypto.randomUUID()
    const standardRunId = crypto.randomUUID()
    const user2Id = crypto.randomUUID()
    const fastMsgId = crypto.randomUUID()
    const fastRunId = crypto.randomUUID()

    base.snapshot!.messages = [
      {
        id: user1Id,
        sessionId: base.session.id,
        runId: standardRunId,
        role: 'user',
        content: 'Normal turn with handoff',
        contentRevision: 0,
        state: 'complete',
        sequence: 1,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: standardMsgId,
        sessionId: base.session.id,
        runId: standardRunId,
        replyToMessageId: user1Id,
        role: 'assistant',
        agentId: 'claude',
        roleId: LEAD_ROLE_ID,
        rolePersistence: 'persistent',
        content: 'Normal reply without speed badge.',
        contentRevision: 0,
        state: 'complete',
        sequence: 2,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: user2Id,
        sessionId: base.session.id,
        runId: fastRunId,
        role: 'user',
        content: 'Fast speed turn',
        contentRevision: 0,
        state: 'complete',
        sequence: 3,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: fastMsgId,
        sessionId: base.session.id,
        runId: fastRunId,
        replyToMessageId: user2Id,
        role: 'assistant',
        agentId: 'codex',
        roleId: LEAD_ROLE_ID,
        rolePersistence: 'persistent',
        content: 'Fast speed response.',
        contentRevision: 0,
        state: 'complete',
        sequence: 4,
        createdAt,
        updatedAt: createdAt,
      },
    ]
    base.snapshot!.runs = [
      {
        contextMode: 'incremental_handoff',
        id: standardRunId,
        sessionId: base.session.id,
        userMessageId: user1Id,
        responseMessageId: standardMsgId,
        agentId: 'claude',
        roleId: LEAD_ROLE_ID,
        rolePersistence: 'persistent',
        status: 'completed',
        attemptCount: 1,
        settingsRevision: 1,
        model: 'claude-opus-5-5',
        effort: 'xhigh',
        speed: 'standard',
        observedSpeed: 'standard',
        speedDetail: 'Standard billing tier',
        dispatchPhase: 'ended',
        nativeTurnId: 'lead-turn-1',
        nativeOutcome: 'completed',
        nativeEffectsState: 'settled',
        handoffMessageCount: 4,
        handoffSourceAgents: ['claude', 'codex'],
        createdAt,
        updatedAt: createdAt,
      },
      {
        contextMode: 'incremental_handoff',
        id: fastRunId,
        sessionId: base.session.id,
        userMessageId: user2Id,
        responseMessageId: fastMsgId,
        agentId: 'codex',
        roleId: LEAD_ROLE_ID,
        rolePersistence: 'persistent',
        status: 'completed',
        attemptCount: 1,
        settingsRevision: 1,
        model: 'gpt-6.3-astra',
        effort: 'high',
        speed: 'fast',
        observedSpeed: 'fast',
        dispatchPhase: 'ended',
        nativeTurnId: 'lead-turn-2',
        nativeOutcome: 'completed',
        nativeEffectsState: 'settled',
        handoffMessageCount: 2,
        createdAt,
        updatedAt: createdAt,
      },
    ]

    const requestedFastMsgId = crypto.randomUUID()
    const requestedFastRunId = crypto.randomUUID()
    const user3Id = crypto.randomUUID()
    base.snapshot!.messages.push(
      {
        id: user3Id,
        sessionId: base.session.id,
        role: 'user',
        content: 'Third prompt',
        contentRevision: 0,
        state: 'complete',
        sequence: 5,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: requestedFastMsgId,
        sessionId: base.session.id,
        role: 'assistant',
        agentId: 'codex',
        runId: requestedFastRunId,
        replyToMessageId: user3Id,
        content: 'Requested fast without observed confirmation',
        contentRevision: 0,
        state: 'complete',
        sequence: 6,
        createdAt,
        updatedAt: createdAt,
      },
    )
    base.snapshot!.runs.push({
      contextMode: 'incremental_handoff',
      id: requestedFastRunId,
      sessionId: base.session.id,
      userMessageId: user3Id,
      responseMessageId: requestedFastMsgId,
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      rolePersistence: 'persistent',
      status: 'completed',
      attemptCount: 1,
      settingsRevision: 1,
      model: 'gpt-6.3-astra',
      effort: 'medium',
      speed: 'fast',
      dispatchPhase: 'ended',
      nativeTurnId: 'lead-turn-3',
      nativeOutcome: 'completed',
      nativeEffectsState: 'settled',
      createdAt,
      updatedAt: createdAt,
    })

    render(<ConversationView {...base} />)
    expect(screen.getByText('claude-opus-5-5 · xhigh')).toBeTruthy()
    expect(screen.getByText('gpt-6.3-astra · high · Fast')).toBeTruthy()
    expect(screen.getByText('gpt-6.3-astra · medium')).toBeTruthy()
    expect(screen.queryByText('gpt-6.3-astra · medium · Fast')).toBeNull()
    expect(screen.queryByText(/Standard speed/u)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Speed information' })).toBeNull()
    expect(screen.queryByText(/Included .* earlier message/u)).toBeNull()
  })

  it('gates Side Chat sends uniformly on agentActionsEnabled even when @Main is mentioned', async () => {
    const base = fixture()
    base.session = {
      ...base.session,
      parentSessionId: crypto.randomUUID(),
      sideChatOrigin: 'btw',
      settings: {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInSessionAdvisorRole('agy')],
      },
    }
    base.snapshot!.messages = []
    const onSend = vi
      .fn<ComponentProps<typeof ConversationView>['onSend']>()
      .mockResolvedValue(true)

    const view = render(
      <ConversationView
        {...base}
        agentActionsEnabled={false}
        onSend={onSend}
        composer="@Main Summarize takeaway for main chat"
      />,
    )

    const editor = screen.getByRole('combobox', { name: 'Message' })
    const blockedSend = screen.getByRole<HTMLButtonElement>('button', { name: 'Send message' })
    expect(blockedSend.disabled).toBe(true)
    fireEvent.click(blockedSend)
    fireEvent.keyDown(editor, { key: 'Enter' })
    expect(onSend).not.toHaveBeenCalled()

    view.rerender(
      <ConversationView
        {...base}
        agentActionsEnabled={true}
        onSend={onSend}
        composer="@Main Summarize takeaway for main chat"
      />,
    )
    const enabledSend = screen.getByRole<HTMLButtonElement>('button', { name: 'Send message' })
    expect(enabledSend.disabled).toBe(false)
    fireEvent.click(enabledSend)
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
    expect(onSend.mock.calls[0]?.[0]).toBe('@Main Summarize takeaway for main chat')
  })

  it('keeps the existing Stop action available for a queued approved edit without a Run', () => {
    const base = fixture()
    const approved = {
      id: crypto.randomUUID(),
      sessionId: base.session.id,
      rootUserMessageId: crypto.randomUUID(),
      parentRunId: crypto.randomUUID(),
      turnSequenceOrdinal: 1,
      targetRoleId: crypto.randomUUID(),
      targetRoleSlug: 'editor',
      targetRoleDisplayName: 'Editor',
      targetRoleRevision: 1,
      targetAgentId: 'codex',
      capability: 'write',
      turnWriteAccess: 'write',
      goal: 'Update README',
      doneCriteria: 'Check text',
      status: 'approved',
      approvalPrompt: { promptId: 'prompt-approved-1', baseKind: 'write_git' },
      createdAt: base.session.createdAt,
      updatedAt: base.session.createdAt,
    } as const
    const view = render(
      <ConversationView {...base} snapshot={{ ...base.snapshot!, delegations: [approved] }} />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Stop Editor response' }))
    expect(base.onStop).toHaveBeenCalledTimes(1)
    view.rerender(
      <ConversationView
        {...base}
        snapshot={{ ...base.snapshot!, delegations: [{ ...approved, status: 'cancelled' }] }}
      />,
    )
    expect(screen.queryByRole('button', { name: 'Stop Editor response' })).toBeNull()
  })

  it('keeps Lead Composer unlocked with writer-active placeholder when a delegated writer runs or waits for write lease', () => {
    const base = fixture()
    const writerContext = {
      sessionId: base.session.id,
      agentId: 'codex' as const,
      roleId: 'role-coder',
      state: 'active' as const,
      nativeSessionId: 'native-coder-1',
      continuationState: 'responding' as const,
      updatedAt: base.session.createdAt,
    }
    const waitingWrite = {
      id: 'del-waiting-write',
      sessionId: base.session.id,
      rootUserMessageId: 'user-msg-1',
      parentRunId: 'lead-run-1',
      nativeCallId: 'call-waiting-write',
      turnSequenceOrdinal: 1,
      targetRoleId: 'role-coder',
      targetRoleSlug: 'coder',
      targetRoleDisplayName: 'Coder',
      targetRoleRevision: 1,
      targetAgentId: 'codex' as const,
      capability: 'write' as const,
      turnWriteAccess: 'write' as const,
      goal: 'Refactor retry loop',
      doneCriteria: 'Tests pass',
      status: 'approved' as const,
      waitingForWriteLease: true,
      createdAt: base.session.createdAt,
      updatedAt: base.session.createdAt,
    }
    render(
      <ConversationView
        {...base}
        snapshot={{
          ...base.snapshot!,
          writerActiveReadOnly: true,
          nativeContexts: [writerContext],
          delegations: [waitingWrite],
        }}
      />,
    )
    const composer = screen.getByRole('combobox', { name: 'Message' })
    expect(composer.getAttribute('aria-disabled')).toBe('false')
    expect(composer.getAttribute('data-placeholder')).toBe(
      'Files are being updated — chat or run commands anytime…',
    )
    expect(screen.queryByRole('button', { name: /Stop .*response/i })).toBeNull()
  })

  it('Module 2 (R2-05..R2-08): renders current_session activeWriteLease strip, hides on read-only Lead/Side Chat, syncs workspaceMutationBlocked + null resync, and shows localized Undo hover notices', async () => {
    const base = fixture()
    const { rerender } = render(
      <ConversationView
        {...base}
        snapshot={{
          ...base.snapshot!,
          writerActiveReadOnly: false,
          workspaceMutationBlocked: true,
          activeWriteLease: null,
        }}
      />,
    )
    // Cross-session concurrent writes never surface a blocking Composer strip, even while drafting.
    expect(document.querySelector('[data-pact-write-lease-strip]')).toBeNull()
    rerender(
      <ConversationView
        {...base}
        composer="Apply follow-up edit"
        snapshot={{
          ...base.snapshot!,
          writerActiveReadOnly: false,
          workspaceMutationBlocked: true,
          activeWriteLease: null,
        }}
      />,
    )
    expect(document.querySelector('[data-pact-write-lease-strip]')).toBeNull()

    // Same-session specialist strip shows @coder with zero View session button.
    rerender(
      <ConversationView
        {...base}
        snapshot={{
          ...base.snapshot!,
          writerActiveReadOnly: true,
          activeWriteLease: { scope: 'current_session', roleSlug: 'coder' },
        }}
      />,
    )
    const sameStrip = document.querySelector('[data-pact-write-lease-strip="current_session"]')
    expect(sameStrip).not.toBeNull()
    expect(sameStrip?.textContent).toContain('@coder')
    expect(sameStrip?.querySelector('[data-pact-write-lease-jump]')).toBeNull()

    // Hidden when Lead capability is explicitly read_only.
    rerender(
      <ConversationView
        {...base}
        session={{
          ...base.session,
          settings: {
            ...base.session.settings,
            lead: { ...base.session.settings.lead, capability: 'read_only' },
          },
        }}
        snapshot={{
          ...base.snapshot!,
          writerActiveReadOnly: true,
          activeWriteLease: { scope: 'current_session', roleSlug: 'coder' },
        }}
      />,
    )
    expect(document.querySelector('[data-pact-write-lease-strip]')).toBeNull()

    // Null activeWriteLease clears strip on patch/resync.
    rerender(
      <ConversationView
        {...base}
        snapshot={{
          ...base.snapshot!,
          writerActiveReadOnly: false,
          workspaceMutationBlocked: false,
          activeWriteLease: null,
        }}
      />,
    )
    expect(document.querySelector('[data-pact-write-lease-strip]')).toBeNull()

    // Verify conversation-window resync propagates workspaceMutationBlocked and clears stale activeWriteLease on null.
    const { mergeMessagePage, mergeConversationPatch } = await import('./conversation-window')
    const baseSnapshot = {
      ...base.snapshot!,
      writerActiveReadOnly: true,
      workspaceMutationBlocked: true,
      activeWriteLease: {
        scope: 'current_session' as const,
        roleSlug: 'coder',
      },
    }
    const baseWindow = windowFromPage({
      scope: 'messages',
      sessionId: base.session.id,
      observation: { incarnation: baseSnapshot.observation.incarnation, sequence: 1 },
      hasOlder: false,
      hasNewer: false,
      messages: [],
      runs: [],
      pageDelegations: [],
      header: {
        writerActiveReadOnly: true,
        workspaceMutationBlocked: true,
        activeWriteLease: baseSnapshot.activeWriteLease,
        session: base.session,
        commentsRevision: 0,
        nativeContexts: [],
      },
    })
    expect(baseWindow.view.activeWriteLease?.scope).toBe('current_session')
    expect(baseWindow.view.workspaceMutationBlocked).toBe(true)
    const clearedByPage = mergeMessagePage(
      baseWindow,
      {
        scope: 'messages',
        sessionId: base.session.id,
        observation: { incarnation: baseSnapshot.observation.incarnation, sequence: 2 },
        hasOlder: false,
        hasNewer: false,
        messages: [],
        runs: [],
        pageDelegations: [],
        header: {
          writerActiveReadOnly: false,
          workspaceMutationBlocked: false,
          activeWriteLease: null,
          session: base.session,
          commentsRevision: 0,
          nativeContexts: [],
        },
      },
      'around',
    )
    expect(clearedByPage.view.activeWriteLease).toBeNull()
    expect(clearedByPage.view.workspaceMutationBlocked).toBe(false)
    const clearedByPatch = mergeConversationPatch(baseWindow, {
      version: 'conversation-patch-v1',
      writerActiveReadOnly: false,
      workspaceMutationBlocked: false,
      activeWriteLease: null,
      sessionId: base.session.id,
      observation: { incarnation: baseSnapshot.observation.incarnation, sequence: 3 },
      session: base.session,
      messages: [],
      runs: [],
      activities: [],
      activityStates: [],
    })
    expect(clearedByPatch.window.view.activeWriteLease).toBeNull()
    expect(clearedByPatch.window.view.workspaceMutationBlocked).toBe(false)

    // Verify WorkspaceChangesCard hover tooltips distinguish permanent overlap vs temporary workspace busy
    // across Round Undo, Checkpoint Restore, and Per-file Undo (including mixed partial vs overlapped sets)
    // in both en and zh-Hans locales.
    const undoableFile = {
      path: 'src/app.ts',
      previousPath: null,
      kind: 'modified' as const,
      before: { hash: 'a'.repeat(64), bytes: 10, mode: 0o644 },
      after: { hash: 'b'.repeat(64), bytes: 12, mode: 0o644 },
      additions: 1,
      deletions: 0,
      hidden: false,
      reason: null,
      undoStrategy: 'three_way' as const,
    }
    const safeSet = {
      ...recordingFixture().changeSet,
      state: 'ready' as const,
      postCheckpointId: crypto.randomUUID(),
      undoableFileCount: 1,
      undoUnavailableReason: null,
      undoUnavailableCode: null,
    }
    const mixedPartialSet = {
      ...safeSet,
      state: 'mixed' as const,
      fileCount: 2,
      undoableFileCount: 1,
      undoUnavailableReason: 'One binary file cannot be undone automatically.',
      undoUnavailableCode: 'snapshot_unavailable' as const,
    }
    const overlappedSet = {
      ...safeSet,
      state: 'mixed' as const,
      undoableFileCount: 0,
      undoUnavailableReason:
        'Another Session or Run overlapped in this Project concurrently; inspect or restore via Session Checkpoints instead of per-round Undo.',
      undoUnavailableCode: 'concurrent_write_overlap' as const,
      effectsUncertain: true,
    }
    const expandedList = {
      changeSetId: safeSet.id,
      files: [undoableFile],
      nextPath: null,
      loading: false,
      expanded: true,
    }
    const onUndo = vi.fn<(changeSetId: string) => void>()
    const onUndoFile = vi.fn<(changeSetId: string, path: string) => void>()
    const onRestore = vi.fn<(checkpointId: string) => void>()
    const cardView = render(
      <WorkspaceChangesCard
        changeSet={safeSet}
        list={expandedList}
        undoing={false}
        disabled={false}
        showRestore
        workspaceMutationBlocked
        onUndo={onUndo}
        onUndoFile={onUndoFile}
        onRestore={onRestore}
        onView={vi.fn<(changeSetId: string) => void>()}
        onShowFiles={vi.fn<(changeSetId: string) => void>()}
        onOpenFile={vi.fn<(changeSetId: string, path: string) => void>()}
      />,
    )
    expect(cardView.getByRole('button', { name: 'Undo' }).hasAttribute('disabled')).toBe(true)
    expect(cardView.getByRole('button', { name: 'Restore' }).hasAttribute('disabled')).toBe(true)
    expect(cardView.getByRole('button', { name: 'Undo src/app.ts' }).hasAttribute('disabled')).toBe(
      true,
    )
    // All three disabled controls expose focusable tooltip wrappers with the busy explanation.
    const busyTooltips = cardView.getAllByRole('tooltip')
    expect(busyTooltips).toHaveLength(3)
    for (const tip of busyTooltips) {
      expect(tip.textContent).toBe('The workspace is busy. Try Undo again shortly.')
    }

    // Partial mixed set (snapshot_unavailable with undoableFileCount=1) keeps per-file Undo enabled when idle.
    cardView.rerender(
      <WorkspaceChangesCard
        changeSet={mixedPartialSet}
        list={expandedList}
        undoing={false}
        disabled={false}
        showRestore
        workspaceMutationBlocked={false}
        onUndo={onUndo}
        onUndoFile={onUndoFile}
        onRestore={onRestore}
        onView={vi.fn<(changeSetId: string) => void>()}
        onShowFiles={vi.fn<(changeSetId: string) => void>()}
        onOpenFile={vi.fn<(changeSetId: string, path: string) => void>()}
      />,
    )
    expect(cardView.getByRole('button', { name: 'Undo' }).hasAttribute('disabled')).toBe(true)
    const partialPerFileBtn = cardView.getByRole('button', { name: 'Undo src/app.ts' })
    expect(partialPerFileBtn.hasAttribute('disabled')).toBe(false)

    // Permanent overlap takes precedence over temporary workspaceMutationBlocked AND hides per-file Undo!
    cardView.rerender(
      <WorkspaceChangesCard
        changeSet={overlappedSet}
        list={expandedList}
        undoing={false}
        disabled={false}
        showRestore
        workspaceMutationBlocked
        onUndo={onUndo}
        onUndoFile={onUndoFile}
        onRestore={onRestore}
        onView={vi.fn<(changeSetId: string) => void>()}
        onShowFiles={vi.fn<(changeSetId: string) => void>()}
        onOpenFile={vi.fn<(changeSetId: string, path: string) => void>()}
      />,
    )
    expect(cardView.getByRole('button', { name: 'Undo' }).hasAttribute('disabled')).toBe(true)
    expect(cardView.queryByRole('button', { name: 'Undo src/app.ts' })).toBeNull()
    const overlapUndoGroup = cardView.getByRole('group', { name: 'Undo unavailable' })
    expect(overlapUndoGroup.querySelector('[role="tooltip"]')?.textContent).toBe(
      'Another session edited files during this turn. Undo is unavailable.',
    )
    fireEvent.keyDown(overlapUndoGroup, { key: 'Escape' })
    expect(overlapUndoGroup.querySelector('[role="tooltip"]')).toBeNull()
    cardView.unmount()

    // Verify zh-Hans localized tooltips for both busy (Restore/Undo/per-file) and permanent overlap.
    const rawPact: unknown = Reflect.get(window, 'pact')
    const existingPact = typeof rawPact === 'object' && rawPact !== null ? rawPact : {}
    vi.stubGlobal('pact', {
      ...existingPact,
      getLocaleSettings: vi.fn<() => Promise<unknown>>(async () => ({
        ok: true as const,
        value: {
          requested: { preference: 'zh-Hans' as const, revision: 1 },
          effective: {
            locale: 'zh-Hans' as const,
            systemLocale: 'en' as const,
            direction: 'ltr' as const,
            revision: 1,
          },
        },
      })),
      updateLocaleSettings: vi.fn<() => Promise<unknown>>(async () => ({
        ok: true as const,
        value: {},
      })),
      onLocaleChanged: vi.fn<() => () => void>(() => () => undefined),
    })
    const zhCard = render(
      <LocaleProvider>
        <WorkspaceChangesCard
          changeSet={safeSet}
          list={expandedList}
          undoing={false}
          disabled={false}
          showRestore
          workspaceMutationBlocked
          onUndo={onUndo}
          onUndoFile={onUndoFile}
          onRestore={onRestore}
          onView={vi.fn<(changeSetId: string) => void>()}
          onShowFiles={vi.fn<(changeSetId: string) => void>()}
          onOpenFile={vi.fn<(changeSetId: string, path: string) => void>()}
        />
      </LocaleProvider>,
    )
    await waitFor(() => {
      const zhTips = zhCard.getAllByRole('tooltip')
      expect(zhTips).toHaveLength(3)
      for (const tip of zhTips) {
        expect(tip.textContent).toBe('工作区正在使用中，请稍后再撤销。')
      }
    })
    zhCard.rerender(
      <LocaleProvider>
        <WorkspaceChangesCard
          changeSet={overlappedSet}
          list={expandedList}
          undoing={false}
          disabled={false}
          showRestore
          workspaceMutationBlocked
          onUndo={onUndo}
          onUndoFile={onUndoFile}
          onRestore={onRestore}
          onView={vi.fn<(changeSetId: string) => void>()}
          onShowFiles={vi.fn<(changeSetId: string) => void>()}
          onOpenFile={vi.fn<(changeSetId: string, path: string) => void>()}
        />
      </LocaleProvider>,
    )
    expect(
      zhCard.getByRole('group', { name: '无法撤销' }).querySelector('[role="tooltip"]')
        ?.textContent,
    ).toBe('本轮有其他会话同时编辑，无法安全撤销。')
    expect(zhCard.queryByRole('button', { name: /撤销 src\/app\.ts/u })).toBeNull()
  })

  it('renders neutral Stopped Work Log and keeps Stopping button visible without warning cards during clean user stop', () => {
    const base = fixture()
    const userId = crypto.randomUUID()
    const assistantId = crypto.randomUUID()
    const runId = crypto.randomUUID()
    const createdAt = base.session.createdAt

    // 1. Draining stop state: inputGate = send_blocked + stoppingAgentId = 'codex', zero issues -> disabled Stopping button, no warning card.
    base.snapshot!.messages = [
      {
        id: userId,
        sessionId: base.session.id,
        role: 'user',
        content: 'Stop cleanly',
        contentRevision: 0,
        state: 'complete',
        sequence: 1,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: assistantId,
        sessionId: base.session.id,
        role: 'assistant',
        agentId: 'codex',
        runId,
        content: 'Partial answer before stop.',
        contentRevision: 0,
        state: 'incomplete',
        sequence: 2,
        createdAt,
        updatedAt: createdAt,
      },
    ]
    base.snapshot!.runs = [
      {
        contextMode: 'incremental_handoff',
        id: runId,
        sessionId: base.session.id,
        userMessageId: userId,
        responseMessageId: assistantId,
        agentId: 'codex',
        status: 'interrupted',
        failureKind: 'user_stopped',
        attemptCount: 1,
        settingsRevision: 1,
        model: null,
        effort: null,
        dispatchPhase: 'accepted',
        createdAt,
        updatedAt: createdAt,
      },
    ]
    base.snapshot!.activities = [
      {
        id: crypto.randomUUID(),
        sessionId: base.session.id,
        runId,
        agentId: 'codex',
        nativeId: 'act-stopped-1',
        kind: 'tool',
        status: 'interrupted',
        title: 'Inspecting repository',
        detailRevision: 0,
        sequence: 1,
        createdAt,
        updatedAt: createdAt,
      },
    ]
    base.snapshot!.sessionIssues = {
      sessionId: base.session.id,
      inputGate: 'send_blocked',
      stoppingAgentId: 'codex',
      agents: [],
    }
    const view = render(<ConversationView {...base} />)
    expect(screen.queryByRole('region', { name: 'Session recovery' })).toBeNull()
    const stoppingButton = screen.getByRole<HTMLButtonElement>('button', {
      name: 'Stopping…',
    })
    expect(stoppingButton.disabled).toBe(true)

    // 2. Settled clean user stop: inputGate = open, zero warning card, Work Log item shows neutral Stopped icon (not Failed).
    const settledSnapshot = {
      ...base.snapshot!,
      runs: [
        {
          ...base.snapshot!.runs[0]!,
          dispatchPhase: 'ended' as const,
          nativeOutcome: 'interrupted' as const,
          nativeEffectsState: 'settled' as const,
        },
      ],
      sessionIssues: {
        sessionId: base.session.id,
        inputGate: 'open' as const,
        agents: [],
      },
    }
    view.rerender(<ConversationView {...base} snapshot={settledSnapshot} />)
    expect(screen.queryByRole('region', { name: 'Session recovery' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Stopped · \d+s · 1 step/iu }))
    expect(screen.getByLabelText('Stopped')).toBeTruthy()
    expect(screen.queryByLabelText('Failed')).toBeNull()
  })

  it('stages finding selection from ActiveReviewDock into Composer, clears pure @targetActor text on Fix, and suspends/restores selection across planPanelExpanded', async () => {
    const base = fixture()
    const sessionId = base.session.id
    const reviewRunId = crypto.randomUUID()
    const qaRunId = crypto.randomUUID()
    const taskId = crypto.randomUUID()
    const createdAt = base.session.createdAt
    const reviewDoc = { id: crypto.randomUUID(), sha256: 'a'.repeat(64), bytes: 42, chars: 42 }
    const planDoc = { id: crypto.randomUUID(), sha256: 'b'.repeat(64), bytes: 64, chars: 64 }
    const planRunId = crypto.randomUUID()
    const planRef = {
      version: 1,
      sourceRunId: planRunId,
      sourceMessageId: crypto.randomUUID(),
      document: planDoc,
    }
    const task = collaborationTaskSchema.parse({
      protocol: 'native-workflow-v1',
      id: taskId,
      sessionId,
      kind: 'plan',
      revision: 4,
      owner: 'codex',
      reviewer: 'claude',
      openMode: true,
      task: 'Review rollout plan',
      taskMessageId: crypto.randomUUID(),
      stage: 'collaborate',
      actor: 'claude',
      status: 'waiting',
      automation: 'paused',
      runId: qaRunId,
      inputSequence: 1,
      handledInputSequence: 1,
      planVersion: 1,
      planAuthor: 'codex',
      planReference: planRef,
      unreviewedPlanActor: 'codex',
      discussionRounds: 1,
      reviewCycles: 0,
      repairAttempts: 0,
      review: {
        runId: reviewRunId,
        actor: 'claude',
        stage: 'plan_review',
        verdict: 'changes_requested',
        inputSequence: 1,
        planReference: planRef,
        document: reviewDoc,
      },
    })
    const reviewUserId = crypto.randomUUID()
    const reviewAssistantId = crypto.randomUUID()
    const qaUserId = crypto.randomUUID()
    const qaAssistantId = crypto.randomUUID()
    base.snapshot!.collaborationTask = task
    base.snapshot!.messages = [
      {
        id: reviewUserId,
        sessionId,
        role: 'user',
        content: 'Review Plan v1.',
        contentRevision: 0,
        state: 'complete',
        sequence: 1,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: reviewAssistantId,
        sessionId,
        role: 'assistant',
        agentId: 'claude',
        runId: reviewRunId,
        content: 'Plan needs rollback metrics.',
        contentRevision: 0,
        state: 'complete',
        sequence: 2,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: qaUserId,
        sessionId,
        role: 'user',
        content: '@claude Why canary metrics?',
        contentRevision: 0,
        state: 'complete',
        sequence: 3,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: qaAssistantId,
        sessionId,
        role: 'assistant',
        agentId: 'claude',
        runId: qaRunId,
        content: 'Canary metrics catch regressions early.',
        contentRevision: 0,
        state: 'complete',
        sequence: 4,
        createdAt,
        updatedAt: createdAt,
      },
    ]
    base.snapshot!.nativeContexts = []
    base.snapshot!.runs = [
      {
        contextMode: 'incremental_handoff',
        id: reviewRunId,
        sessionId,
        userMessageId: reviewUserId,
        responseMessageId: reviewAssistantId,
        agentId: 'claude',
        status: 'completed',
        dispatchPhase: 'ended',
        nativeOutcome: 'completed',
        nativeEffectsState: 'settled',
        attemptCount: 1,
        settingsRevision: 1,
        model: null,
        effort: null,
        collaboration: {
          taskId,
          kind: 'plan',
          stage: 'plan_review',
        },
        createdAt,
        updatedAt: createdAt,
      },
      {
        contextMode: 'incremental_handoff',
        id: qaRunId,
        sessionId,
        userMessageId: qaUserId,
        responseMessageId: qaAssistantId,
        agentId: 'claude',
        status: 'completed',
        dispatchPhase: 'ended',
        nativeOutcome: 'completed',
        nativeEffectsState: 'settled',
        attemptCount: 1,
        settingsRevision: 1,
        model: null,
        effort: null,
        collaboration: { taskId, kind: 'plan', stage: 'collaborate' },
        createdAt,
        updatedAt: createdAt,
      },
    ]
    base.history.window!.latestRun = base.snapshot!.runs.at(-1)

    const findingsPage: Extract<ConversationPage, { scope: 'collaboration-findings' }> = {
      scope: 'collaboration-findings',
      sessionId,
      runId: reviewRunId,
      stage: 'plan_review',
      verdict: 'changes_requested',
      currency: 'current',
      workspaceState: 'available',
      totalCount: 2,
      blockingCount: 1,
      truncated: false,
      droppedCount: 0,
      findings: [
        {
          id: 'f1',
          severity: 'high',
          blocking: true,
          title: 'Add canary rollback step',
          body: 'Rollback needs metrics.',
          locationStatus: 'none',
          changedAfterReview: false,
        },
        {
          id: 'f2',
          severity: 'low',
          blocking: false,
          title: 'Clarify owner',
          body: 'Name release owner.',
          locationStatus: 'none',
          changedAfterReview: false,
        },
      ],
    }

    const actOnCollaboration = vi.fn<DesktopBridge['actOnCollaboration']>().mockResolvedValue({
      ok: true,
      value: {
        version: 'conversation-patch-v1',
        sessionId,
        observation: { incarnation: crypto.randomUUID(), sequence: 2 },
        session: base.snapshot!.session,
        messages: [],
        runs: [],
        activities: [],
        activityStates: [],
      },
    })
    const getConversation = vi.fn<DesktopBridge['getConversation']>(async (input) => {
      if (input.scope === 'collaboration-findings') {
        return { ok: true, value: findingsPage }
      }
      if (input.scope === 'collaboration-markdown') {
        return { ok: true, value: markdownPage(task, '# Plan v1\nSteps.', planDoc) }
      }
      return {
        ok: true,
        value: reportPage(task, {
          accepted: false,
          availableActions: ['fix'],
          reviewFindings: {
            runId: reviewRunId,
            totalCount: 2,
            blockingCount: 1,
            truncated: false,
            droppedCount: 0,
          },
        }),
      }
    })
    vi.stubGlobal('pact', {
      ...composerBridgeFixture(),
      getConversation,
      actOnCollaboration,
    })

    const onComposerChange = vi.fn<ComponentProps<typeof ConversationView>['onComposerChange']>()
    const view = render(
      <ConversationView
        {...base}
        composer="@codex"
        onComposerChange={onComposerChange}
        planPanelExpanded={false}
      />,
    )

    // ActiveReviewDock renders "No plan update yet" and lets user select f1.
    await screen.findByText('No plan update yet')
    fireEvent.click(screen.getByRole('checkbox', { name: /Select f1: Add canary rollback step/u }))
    expect(screen.getByText('Update plan · f1 · Lead')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Update plan (1) with Lead' })).toBeTruthy()

    // Expanding the Plan Panel suspends ActiveReviewDock & scope chip while preserving the underlying selection.
    view.rerender(
      <ConversationView
        {...base}
        composer="Tighten cancellation boundary"
        onComposerChange={onComposerChange}
        planPanelExpanded
      />,
    )
    expect(screen.queryByText('No plan update yet')).toBeNull()
    expect(screen.queryByText('Update plan · f1 · Lead')).toBeNull()

    // Collapsing the Plan Panel restores the staged selection cleanly.
    view.rerender(
      <ConversationView
        {...base}
        composer="Tighten cancellation boundary"
        onComposerChange={onComposerChange}
        planPanelExpanded={false}
      />,
    )
    expect(screen.getByText('Update plan · f1 · Lead')).toBeTruthy()

    // Submitting with a user note dispatches targeted fix with that note AND clears Composer text (A2).
    fireEvent.click(screen.getByRole('button', { name: 'Update plan (1) with Lead' }))
    await waitFor(() => expect(actOnCollaboration).toHaveBeenCalledTimes(1))
    expect(actOnCollaboration).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId,
        taskId,
        revision: task.revision,
        action: 'fix',
        selectedFindingIds: ['f1'],
      }),
    )
    const callArg = actOnCollaboration.mock.calls[0]![0]
    expect(callArg.note).toBe('Tighten cancellation boundary')
    expect(onComposerChange).toHaveBeenCalledWith('')
  })

  it('freezes paginated server drafts without passing truncated commentIds when Fix issues is clicked', async () => {
    const base = fixture()
    const sessionId = base.session.id
    const reviewRunId = crypto.randomUUID()
    const taskId = crypto.randomUUID()
    const createdAt = base.session.createdAt
    const reviewDoc = { id: crypto.randomUUID(), sha256: 'c'.repeat(64), bytes: 42, chars: 42 }
    const task = collaborationTaskSchema.parse({
      protocol: 'native-workflow-v1',
      id: taskId,
      sessionId,
      kind: 'review',
      revision: 3,
      owner: 'codex',
      reviewer: 'claude',
      openMode: true,
      task: 'Audit parser',
      taskMessageId: crypto.randomUUID(),
      stage: 'code_review',
      actor: 'claude',
      status: 'waiting',
      automation: 'paused',
      runId: reviewRunId,
      lastCodeActor: 'codex',
      inputSequence: 1,
      handledInputSequence: 1,
      planVersion: 0,
      discussionRounds: 0,
      reviewCycles: 1,
      repairAttempts: 0,
      review: {
        runId: reviewRunId,
        actor: 'claude',
        stage: 'code_review',
        verdict: 'changes_requested',
        inputSequence: 1,
        document: reviewDoc,
      },
    })
    const reviewUserId = crypto.randomUUID()
    const reviewAssistantId = crypto.randomUUID()
    base.snapshot!.collaborationTask = task
    base.snapshot!.commentsRevision = 7
    base.snapshot!.draftComments = []
    base.snapshot!.messages = [
      {
        id: reviewUserId,
        sessionId,
        role: 'user',
        content: '/review Audit parser',
        contentRevision: 0,
        state: 'complete',
        sequence: 1,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: reviewAssistantId,
        sessionId,
        role: 'assistant',
        agentId: 'claude',
        runId: reviewRunId,
        content: 'Found issues to fix.',
        contentRevision: 0,
        state: 'complete',
        sequence: 2,
        createdAt,
        updatedAt: createdAt,
      },
    ]
    base.snapshot!.nativeContexts = []
    base.snapshot!.runs = [
      {
        contextMode: 'incremental_handoff',
        id: reviewRunId,
        sessionId,
        userMessageId: reviewUserId,
        responseMessageId: reviewAssistantId,
        agentId: 'claude',
        status: 'completed',
        dispatchPhase: 'ended',
        nativeOutcome: 'completed',
        nativeEffectsState: 'settled',
        attemptCount: 1,
        settingsRevision: 1,
        model: null,
        effort: null,
        collaboration: { taskId, kind: 'review', stage: 'code_review' },
        createdAt,
        updatedAt: createdAt,
      },
    ]
    base.history.window!.latestRun = base.snapshot!.runs.at(-1)
    base.history.draftPage = {
      hasEarlier: true,
      hasMore: false,
    }

    const actOnCollaboration = vi.fn<DesktopBridge['actOnCollaboration']>().mockResolvedValue({
      ok: true,
      value: {
        version: 'conversation-patch-v1',
        sessionId,
        observation: { incarnation: crypto.randomUUID(), sequence: 2 },
        session: base.snapshot!.session,
        messages: [],
        runs: [],
        activities: [],
        activityStates: [],
      },
    })
    vi.stubGlobal('pact', {
      ...composerBridgeFixture(),
      getConversation: vi.fn<DesktopBridge['getConversation']>(async () => ({
        ok: true,
        value: reportPage(task, { accepted: false, availableActions: ['fix'] }),
      })),
      actOnCollaboration,
    })

    render(<ConversationView {...base} />)
    const fixButton = await screen.findByRole('button', { name: 'Fix issues' })
    fireEvent.click(fixButton)

    await waitFor(() => expect(actOnCollaboration).toHaveBeenCalledTimes(1))
    const payload = actOnCollaboration.mock.calls[0]![0]
    expect(payload).toMatchObject({
      sessionId,
      taskId,
      revision: 3,
      action: 'fix',
      expectedCommentsRevision: 7,
      freezeDrafts: true,
    })
    expect(payload.commentIds).toBeUndefined()
  })

  it('scrolls, pulses, and converges zero-range MESSAGE_ANCHOR_TEXT_BASIS navigation without re-running ensureMessage on subsequent messages', async () => {
    const { props, run } = recordingFixture()
    delete run.workspaceChanges
    props.snapshot!.nativeContexts = []
    const targetMessage = props.snapshot!.messages[0]!
    const ensureMessage = vi.fn<typeof props.history.ensureMessage>(async () => undefined)
    props.history.ensureMessage = ensureMessage
    props.history.window!.sourceMessageId = targetMessage.id
    props.messageNavigation = {
      navigationId: 'search-whole-msg-1',
      messageId: targetMessage.id,
      startOffset: 0,
      endOffset: 0,
      textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
    }

    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 120, 600, 80))
    try {
      // While hidden (e.g. terminal maximized -> visible={false}), navigation must NOT be prematurely consumed
      const view = render(<ConversationView {...props} visible={false} />)
      const scrollSpy = vi.spyOn(virtualState.instance!, 'scrollToOffset')
      expect(view.container.querySelector('[data-pact-comment-pulse="true"]')).toBeNull()
      expect(scrollSpy).not.toHaveBeenCalled()

      // Once visible returns true (terminal un-maximized), the same navigation scrolls and pulses
      view.rerender(<ConversationView {...props} visible />)
      await waitFor(() => {
        expect(view.container.querySelector('[data-pact-comment-pulse="true"]')).toBeTruthy()
      })
      expect(scrollSpy).toHaveBeenCalled()

      // Trigger scroll & pulse on already-mounted message with a fresh navigation object
      const freshNavigation = { ...props.messageNavigation, navigationId: 'search-whole-msg-2' }
      view.rerender(<ConversationView {...props} messageNavigation={freshNavigation} />)

      await waitFor(() => {
        expect(view.container.querySelector('[data-pact-comment-pulse="true"]')).toBeTruthy()
      })
      expect(scrollSpy).toHaveBeenCalled()

      // Appending a new message later must NOT re-trigger ensureMessage for the already-applied navigation
      ensureMessage.mockClear()
      const appendedMessage = {
        ...targetMessage,
        id: crypto.randomUUID(),
        content: 'Follow-up user message after jump.',
        sequence: 5,
      }
      const nextSnapshot = {
        ...props.snapshot!,
        messages: [...props.snapshot!.messages, appendedMessage],
      }
      const nextHistory = {
        ...props.history,
        window: {
          ...props.history.window!,
          view: nextSnapshot,
        },
      }
      view.rerender(
        <ConversationView
          {...props}
          snapshot={nextSnapshot}
          history={nextHistory}
          messageNavigation={freshNavigation}
        />,
      )
      await act(async () => {
        await Promise.resolve()
      })
      expect(ensureMessage).not.toHaveBeenCalled()
    } finally {
      rectSpy.mockRestore()
    }
  })

  it('retires an in-flight non-resident messageNavigation on submit so subsequent row updates do not re-trigger ensureMessage', async () => {
    const { props } = recordingFixture()
    const nonResidentId = crypto.randomUUID()
    const ensureMessage = vi.fn<typeof props.history.ensureMessage>(async () => undefined)
    const cancelNavigation = vi.fn<NonNullable<typeof props.history.cancelNavigation>>()
    props.history.ensureMessage = ensureMessage
    props.history.cancelNavigation = cancelNavigation
    props.history.loadingPage = true
    props.composer = 'Follow-up prompt while jump is in flight'
    props.messageNavigation = {
      navigationId: 'pending-comment-jump-1',
      messageId: nonResidentId,
      startOffset: 0,
      endOffset: 0,
      textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
    }

    const view = render(<ConversationView {...props} />)
    await waitFor(() => expect(ensureMessage).toHaveBeenCalledWith(nonResidentId))

    ensureMessage.mockClear()
    sendMessage()
    await waitFor(() => expect(props.onSend).toHaveBeenCalledTimes(1))
    expect(cancelNavigation).toHaveBeenCalledWith({ clearReading: true })
    expect(props.history.loadLatest).toHaveBeenCalledTimes(1)

    // Subsequent message append (rows update) with the same unconsumed messageNavigation prop must NOT re-trigger ensureMessage.
    const nextMessage = {
      ...props.snapshot!.messages[0]!,
      id: crypto.randomUUID(),
      content: 'Submitted user message landed',
      sequence: 99,
    }
    const nextSnapshot = {
      ...props.snapshot!,
      messages: [...props.snapshot!.messages, nextMessage],
    }
    view.rerender(
      <ConversationView
        {...props}
        snapshot={nextSnapshot}
        history={{
          ...props.history,
          loadingPage: false,
          window: { ...props.history.window!, view: nextSnapshot },
        }}
      />,
    )
    await act(async () => {
      await Promise.resolve()
    })
    expect(ensureMessage).not.toHaveBeenCalled()
  })

  it('opens zero-range active plan search navigation as live CurrentPlanPanel ("Plan vN") and historical plans as "Earlier version"', async () => {
    const { props, run } = recordingFixture()
    const { task, planReference } = collaborationFixture()
    const historicalRunId = crypto.randomUUID()
    const liveRunId = run.id
    task.sessionId = props.session.id
    task.runId = liveRunId
    task.taskMessageId = run.userMessageId
    task.planVersion = 2
    task.planAuthor = 'codex'
    task.planReference = {
      ...planReference,
      version: 2,
      sourceRunId: liveRunId,
      sourceMessageId: run.userMessageId,
      author: 'codex',
    }
    task.review = {
      runId: crypto.randomUUID(),
      actor: 'claude',
      stage: 'plan_review',
      verdict: 'accepted',
      inputSequence: 0,
      planReference: task.planReference,
      document: task.planReference.document,
    }
    const historicalTask = {
      ...task,
      runId: historicalRunId,
      planVersion: 1,
      planReference: {
        ...planReference,
        version: 1,
        sourceRunId: historicalRunId,
        sourceMessageId: run.userMessageId,
        author: 'codex' as const,
      },
    }
    run.collaboration = { taskId: task.id, kind: 'plan', stage: 'implement', planVersion: 2 }
    run.nativeEffectsState = 'settled'
    props.snapshot!.messages[0]!.runId = liveRunId
    props.snapshot!.nativeContexts = []
    props.history.window!.latestRun = run

    const host = document.createElement('div')
    document.body.appendChild(host)
    const onOpenPlan = vi.fn<() => void>()
    const getConversationMock = vi
      .fn<DesktopBridge['getConversation']>()
      .mockImplementation(async (req) => {
        if (req.scope === 'collaboration-markdown') {
          return { ok: true, value: markdownPage(task, '# Live Plan v2 body') }
        }
        if (req.scope === 'collaboration' && req.projection === 'plan') {
          return {
            ok: true,
            value: reportPage(historicalTask, {
              planSource: { runId: historicalRunId, messageId: run.userMessageId },
            }),
          }
        }
        return {
          ok: true,
          value: reportPage(task, {
            planSource: { runId: liveRunId, messageId: run.userMessageId },
          }),
        }
      })
    vi.stubGlobal('pact', {
      ...composerBridgeFixture(),
      getConversation: getConversationMock,
    })

    try {
      const liveNav = {
        navigationId: 'live-plan-hit',
        messageId: run.userMessageId,
        startOffset: 0,
        endOffset: 0,
        textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
        plan: { runId: liveRunId, version: 2 },
      }
      const view = render(
        <ConversationView
          {...props}
          planPanelHost={host}
          onOpenPlan={onOpenPlan}
          messageNavigation={liveNav}
        />,
      )
      await waitFor(
        () => {
          expect(within(host).getByRole('heading', { name: 'Plan v2' })).toBeDefined()
          expect(onOpenPlan).toHaveBeenCalled()
        },
        { timeout: 5_000 },
      )
      expect(host.textContent).toContain('Approved')
      expect(host.textContent).not.toContain('Earlier version')
      expect(host.textContent).not.toContain('Original version')
      expect(
        getConversationMock.mock.calls.some(
          ([req]) => req.scope === 'collaboration' && req.projection === 'plan',
        ),
      ).toBe(false)

      // Historical superseded runId still opens as "Earlier version" with "View latest · v2"
      const historicalNav = {
        navigationId: 'historical-plan-hit',
        messageId: run.userMessageId,
        startOffset: 0,
        endOffset: 0,
        textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
        plan: { runId: historicalRunId, version: 1 },
      }
      view.rerender(
        <ConversationView
          {...props}
          planPanelHost={host}
          onOpenPlan={onOpenPlan}
          messageNavigation={historicalNav}
        />,
      )
      await waitFor(
        () => {
          expect(within(host).getByRole('heading', { name: 'Earlier version· v1' })).toBeDefined()
        },
        { timeout: 5_000 },
      )
      expect(within(host).getByRole('button', { name: 'View latest plan version 2' })).toBeDefined()

      // Advancing latestRun status / queueRevision while viewing historical Plan v1 must NOT flash back to Plan v2 or re-fetch projection: 'plan'
      const planCallsBefore = getConversationMock.mock.calls.filter(
        ([req]) => req.scope === 'collaboration' && req.projection === 'plan',
      ).length
      const nextRun: AgentRun = {
        ...run,
        id: crypto.randomUUID(),
        status: 'running',
        updatedAt: '2026-12-04T00:05:00.000Z',
      }
      const nextHistory = {
        ...props.history,
        window: {
          ...props.history.window!,
          latestRun: nextRun,
          view: {
            ...props.snapshot!,
            ...(props.snapshot!.queue ? { queue: { ...props.snapshot!.queue, revision: 2 } } : {}),
          },
        },
      }
      view.rerender(
        <ConversationView
          {...props}
          history={nextHistory}
          planPanelHost={host}
          onOpenPlan={onOpenPlan}
          messageNavigation={historicalNav}
        />,
      )
      expect(within(host).getByRole('heading', { name: 'Earlier version· v1' })).toBeDefined()
      expect(within(host).queryByRole('heading', { name: 'Plan v2' })).toBeNull()
      await act(async () => {
        await Promise.resolve()
      })
      const planCallsAfter = getConversationMock.mock.calls.filter(
        ([req]) => req.scope === 'collaboration' && req.projection === 'plan',
      ).length
      expect(planCallsAfter).toBe(planCallsBefore)

      // Closing historical plan in a session with NO current planningTask clears onPlanAvailable(sessionId, undefined)
      const onPlanAvailable = vi.fn<(sessionId: string, taskId?: string) => void>()
      const noPlanRun: AgentRun = {
        ...nextRun,
        id: crypto.randomUUID(),
        status: 'completed',
        updatedAt: '2026-12-04T00:06:00.000Z',
      }
      getConversationMock.mockImplementation(async (req) => {
        if (req.scope === 'collaboration-markdown') {
          return { ok: true, value: markdownPage(historicalTask, '# Historical Plan v1') }
        }
        if (req.scope === 'collaboration' && req.projection === 'plan') {
          return {
            ok: true,
            value: reportPage(historicalTask, {
              planSource: { runId: historicalRunId, messageId: run.userMessageId },
            }),
          }
        }
        return {
          ok: true,
          value: {
            scope: 'collaboration',
            sessionId: props.session.id,
            view: {
              task: null,
              reportAvailable: false,
              accepted: false,
              actionable: false,
              availableActions: [],
              documents: [],
            },
          },
        }
      })
      view.rerender(
        <ConversationView
          {...props}
          history={{
            ...nextHistory,
            window: { ...nextHistory.window, latestRun: noPlanRun },
          }}
          planPanelHost={host}
          onPlanAvailable={onPlanAvailable}
          onOpenPlan={onOpenPlan}
          messageNavigation={historicalNav}
        />,
      )
      await act(async () => {
        await Promise.resolve()
      })
      onPlanAvailable.mockClear()
      fireEvent.click(within(host).getByRole('button', { name: 'Close context panel' }))
      await waitFor(
        () => {
          expect(onPlanAvailable).toHaveBeenCalledWith(props.session.id, undefined)
        },
        { timeout: 5_000 },
      )
    } finally {
      host.remove()
    }
  }, 20_000)

  it('re-syncs onPlanAvailable on external planPanelOpen close or non-plan navigation override and clears stale cardPlanNavigation', async () => {
    const { props, run } = recordingFixture()
    const { task, planReference } = collaborationFixture()
    const runV1 = crypto.randomUUID()
    const runV2 = crypto.randomUUID()
    const taskV1 = {
      ...task,
      id: crypto.randomUUID(),
      sessionId: props.session.id,
      runId: runV1,
      planVersion: 1,
      planReference: {
        ...planReference,
        version: 1,
        sourceRunId: runV1,
        sourceMessageId: run.userMessageId,
        author: 'codex' as const,
      },
    }
    const taskV2 = {
      ...task,
      id: crypto.randomUUID(),
      sessionId: props.session.id,
      runId: runV2,
      planVersion: 2,
      planReference: {
        ...planReference,
        version: 2,
        sourceRunId: runV2,
        sourceMessageId: run.userMessageId,
        author: 'codex' as const,
      },
    }

    let currentHasPlan = false
    const getConversationMock = vi
      .fn<DesktopBridge['getConversation']>()
      .mockImplementation(async (req) => {
        if (req.scope === 'collaboration-markdown') {
          return { ok: true, value: markdownPage(taskV1, '# Historical Plan') }
        }
        if (req.scope === 'collaboration' && req.projection === 'plan') {
          const matched = req.runId === runV2 ? taskV2 : taskV1
          return {
            ok: true,
            value: reportPage(matched, {
              planSource: { runId: req.runId!, messageId: run.userMessageId },
            }),
          }
        }
        return {
          ok: true,
          value: currentHasPlan
            ? reportPage(taskV2, {
                planSource: { runId: runV2, messageId: run.userMessageId },
              })
            : {
                scope: 'collaboration',
                sessionId: props.session.id,
                view: {
                  task: null,
                  reportAvailable: false,
                  accepted: false,
                  actionable: false,
                  availableActions: [],
                  documents: [],
                },
              },
        }
      })
    vi.stubGlobal('pact', {
      ...composerBridgeFixture(),
      getConversation: getConversationMock,
    })

    const host = document.createElement('div')
    document.body.appendChild(host)
    const onPlanAvailable = vi.fn<(sessionId: string, taskId?: string) => void>()
    const onOpenPlan = vi.fn<() => void>()

    try {
      // Path A (no current planningTask): external close (planPanelOpen: true -> false) clears ghost Plan button
      const histNav1 = {
        navigationId: 'hist-ext-close',
        messageId: run.userMessageId,
        startOffset: 0,
        endOffset: 0,
        textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
        plan: { runId: runV1, version: 1 },
      }
      const view = render(
        <ConversationView
          {...props}
          planPanelHost={host}
          planPanelOpen
          onPlanAvailable={onPlanAvailable}
          onOpenPlan={onOpenPlan}
          messageNavigation={histNav1}
        />,
      )
      await waitFor(
        () => {
          expect(within(host).getByRole('heading', { name: 'Earlier version· v1' })).toBeDefined()
        },
        { timeout: 5_000 },
      )
      onPlanAvailable.mockClear()
      view.rerender(
        <ConversationView
          {...props}
          planPanelHost={host}
          planPanelOpen={false}
          onPlanAvailable={onPlanAvailable}
          onOpenPlan={onOpenPlan}
          messageNavigation={histNav1}
        />,
      )
      await waitFor(() => {
        expect(onPlanAvailable).toHaveBeenCalledWith(props.session.id, undefined)
      })

      // Path B (no current planningTask): switching messageNavigation to normal message clears ghost Plan button
      const histNav2 = {
        navigationId: 'hist-override',
        messageId: run.userMessageId,
        startOffset: 0,
        endOffset: 0,
        textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
        plan: { runId: runV1, version: 1 },
      }
      view.rerender(
        <ConversationView
          {...props}
          planPanelHost={host}
          planPanelOpen
          onPlanAvailable={onPlanAvailable}
          onOpenPlan={onOpenPlan}
          messageNavigation={histNav2}
        />,
      )
      await waitFor(
        () => {
          expect(within(host).getByRole('heading', { name: 'Earlier version· v1' })).toBeDefined()
        },
        { timeout: 5_000 },
      )
      onPlanAvailable.mockClear()
      view.rerender(
        <ConversationView
          {...props}
          planPanelHost={host}
          planPanelOpen={false}
          onPlanAvailable={onPlanAvailable}
          onOpenPlan={onOpenPlan}
          messageNavigation={{
            navigationId: 'normal-msg-override',
            messageId: run.userMessageId,
            startOffset: 0,
            endOffset: 0,
            textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
          }}
        />,
      )
      await waitFor(() => {
        expect(onPlanAvailable).toHaveBeenCalledWith(props.session.id, undefined)
      })
    } finally {
      host.remove()
    }

    // Path A2 + Path C via useConversationPlanPreview:
    // 1) With active Plan v2: external close + refreshTaskPlan does NOT reopen Earlier version
    // 2) openRecordedPlan(v1) -> search historical Plan v2 -> normal message clears stale cardPlanNavigation without re-opening
    currentHasPlan = true
    const hookOpenPlan = vi.fn<() => void>()
    const hookPlanAvailable = vi.fn<(sessionId: string, taskId?: string) => void>()
    const histNavA2: ConversationMessageNavigation = {
      navigationId: 'hist-v1-a2',
      messageId: run.userMessageId,
      startOffset: 0,
      endOffset: 0,
      textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
      plan: { runId: runV1, version: 1 },
    }
    const { result, rerender } = renderHook(
      (hookProps: {
        planPanelOpen: boolean
        messageNavigation: ConversationMessageNavigation | undefined
      }) =>
        useConversationPlanPreview({
          sessionId: props.session.id,
          visible: true,
          planPanelOpen: hookProps.planPanelOpen,
          latestRun: run,
          queueRevision: 1,
          messageNavigation: hookProps.messageNavigation,
          onPlanAvailable: hookPlanAvailable,
          onOpenPlan: hookOpenPlan,
          onClosePlan: undefined,
          onRegisterShowCurrentPlan: undefined,
        }),
      {
        initialProps: {
          planPanelOpen: true,
          messageNavigation: histNavA2,
        },
      },
    )
    await waitFor(() => {
      expect(result.current.planSourcePreview?.plan?.runId).toBe(runV1)
    })

    // External close -> refreshTaskPlan() must NOT reopen Earlier version
    hookOpenPlan.mockClear()
    rerender({
      planPanelOpen: false,
      messageNavigation: histNavA2,
    })
    act(() => {
      result.current.refreshTaskPlan()
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(result.current.planSourceKey).toBeUndefined()
    expect(hookOpenPlan).not.toHaveBeenCalled()

    // Path C: openRecordedPlan(v1) -> search historical Plan (v1b) -> normal message hit does NOT fall back to v1 or re-open
    act(() => {
      result.current.openRecordedPlan({ runId: runV1, messageId: run.userMessageId, version: 1 })
    })
    await waitFor(() => {
      expect(result.current.planSourcePreview?.plan?.runId).toBe(runV1)
    })
    const runV1b = crypto.randomUUID()
    rerender({
      planPanelOpen: true,
      messageNavigation: {
        navigationId: 'search-hist-v1b',
        messageId: run.userMessageId,
        startOffset: 0,
        endOffset: 0,
        textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
        plan: { runId: runV1b, version: 1 },
      },
    })
    hookOpenPlan.mockClear()
    rerender({
      planPanelOpen: false,
      messageNavigation: {
        navigationId: 'search-normal-msg',
        messageId: run.userMessageId,
        startOffset: 0,
        endOffset: 0,
        textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
      },
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(result.current.planSourceKey).toBeUndefined()
    expect(hookOpenPlan).not.toHaveBeenCalled()
  }, 20_000)

  it('renders automatic workflowHandoff prompts as a left-anchored divider row and falls back to a user bubble when attachments exist', async () => {
    const base = fixture()
    const sessionId = base.session.id
    const createdAt = base.session.createdAt
    const handoffId = crypto.randomUUID()
    const attachedHandoffId = crypto.randomUUID()
    const handoffRunId = crypto.randomUUID()
    const handoffReplyId = crypto.randomUUID()
    const writeText = vi.fn<(content: string) => Promise<void>>().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })

    base.snapshot!.messages = [
      {
        id: handoffId,
        sessionId,
        role: 'user',
        content: 'Review Plan v1.',
        contentRevision: 0,
        state: 'complete',
        sequence: 1,
        workflowHandoff: { fromAgentId: 'codex', fromLabel: 'Lead' },
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: handoffReplyId,
        sessionId,
        role: 'assistant',
        agentId: 'claude',
        runId: handoffRunId,
        content: 'Reviewing Plan v1 now.',
        contentRevision: 0,
        state: 'complete',
        sequence: 2,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: attachedHandoffId,
        sessionId,
        role: 'user',
        content: 'Update Plan v1 based on the review.',
        contentRevision: 0,
        state: 'complete',
        sequence: 3,
        workflowHandoff: { fromAgentId: 'claude', fromLabel: 'Chief Advisor' },
        images: [
          {
            id: crypto.randomUUID(),
            name: 'diagram.png',
            mediaType: 'image/png',
            bytes: 1024,
            width: 320,
            height: 180,
            sha256: 'a'.repeat(64),
          },
        ],
        createdAt,
        updatedAt: createdAt,
      },
    ]
    base.snapshot!.runs = [
      {
        contextMode: 'incremental_handoff',
        id: handoffRunId,
        sessionId,
        userMessageId: handoffId,
        responseMessageId: handoffReplyId,
        agentId: 'claude',
        status: 'completed',
        dispatchPhase: 'ended',
        nativeOutcome: 'completed',
        nativeEffectsState: 'settled',
        attemptCount: 1,
        settingsRevision: 1,
        model: null,
        effort: null,
        createdAt,
        updatedAt: createdAt,
      },
    ]

    const { container } = render(<ConversationView {...base} />)
    const handoffRows = container.querySelectorAll<HTMLElement>('[data-pact-workflow-handoff]')
    expect(handoffRows).toHaveLength(1)
    const row = handoffRows[0]!
    expect(row.getAttribute('data-pact-workflow-handoff')).toBe('codex')
    expect(row.textContent).toContain('Review Plan v1')
    expect(row.textContent).not.toContain('Review Plan v1.')
    expect(row.textContent).toContain('from Lead')

    // Copy button on the handoff row copies the exact raw message content (including trailing period).
    const copyButton = within(row).getByRole('button', {
      name: 'Copy handoff message',
    })
    fireEvent.click(copyButton)
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('Review Plan v1.'))

    // Attached handoff message falls back to an ordinary user bubble rather than a handoff divider row.
    expect(screen.getByText('Update Plan v1 based on the review.')).toBeTruthy()
  })

  it('docks live workflow actions in CollaborationActionBar above Composer, keeps transcript provenance clean, and yields to DelegationProposalBar or expanded Plan panel', async () => {
    const base = fixture()
    const sessionId = base.session.id
    const createdAt = base.session.createdAt
    const userMessageId = crypto.randomUUID()
    const replyMessageId = crypto.randomUUID()
    const planRunId = crypto.randomUUID()
    const taskId = crypto.randomUUID()
    const planDoc = { id: crypto.randomUUID(), sha256: 'd'.repeat(64), bytes: 64, chars: 64 }
    const task = collaborationTaskSchema.parse({
      protocol: 'native-workflow-v1',
      id: taskId,
      sessionId,
      kind: 'plan',
      revision: 4,
      owner: 'codex',
      reviewer: 'claude',
      task: 'Multi-language design',
      taskMessageId: userMessageId,
      stage: 'plan',
      actor: 'codex',
      status: 'waiting',
      automation: 'paused',
      pauseReason: 'limit',
      notice: 'The Session discussion limit has been reached.',
      runId: planRunId,
      inputSequence: 1,
      handledInputSequence: 1,
      planInputSequence: 1,
      planVersion: 4,
      discussionRounds: DEFAULT_COLLABORATION_LIMITS.maxDiscussionRounds,
      reviewCycles: 0,
      repairAttempts: 0,
      planReference: {
        version: 4,
        author: 'codex',
        sourceRunId: planRunId,
        sourceMessageId: replyMessageId,
        document: planDoc,
      },
    })
    base.snapshot!.collaborationTask = task
    base.snapshot!.messages = [
      {
        id: userMessageId,
        sessionId,
        role: 'user',
        content: '/plan Multi-language design',
        contentRevision: 0,
        state: 'complete',
        sequence: 1,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: replyMessageId,
        sessionId,
        role: 'assistant',
        agentId: 'codex',
        runId: planRunId,
        replyToMessageId: userMessageId,
        content: 'Updated Plan v4.',
        contentRevision: 0,
        state: 'complete',
        sequence: 2,
        createdAt,
        updatedAt: createdAt,
      },
    ]
    const planRun: AgentRun = {
      contextMode: 'incremental_handoff',
      id: planRunId,
      sessionId,
      userMessageId,
      responseMessageId: replyMessageId,
      agentId: 'codex',
      status: 'completed',
      dispatchPhase: 'ended',
      nativeOutcome: 'completed',
      nativeEffectsState: 'settled',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      collaboration: { taskId, kind: 'plan', stage: 'plan', planVersion: 4 },
      createdAt,
      updatedAt: createdAt,
    }
    base.snapshot!.runs = [planRun]
    base.history.window!.latestRun = planRun

    vi.stubGlobal('pact', {
      ...composerBridgeFixture(),
      getConversation: vi.fn<DesktopBridge['getConversation']>().mockResolvedValue({
        ok: true,
        value: reportPage(task, {
          availableActions: ['continue_plan_review'],
          planSource: { runId: planRunId, messageId: replyMessageId },
        }),
      }),
    })

    const view = render(<ConversationView {...base} />)
    const dockBar = await view.findByRole('region', { name: 'Workflow next step' })
    expect(dockBar.getAttribute('data-pact-workflow-action-bar')).toBe('continue_plan_review')
    expect(within(dockBar).getByRole('button', { name: 'Continue review' })).toBeTruthy()

    // Message provenance keeps Plan v4 + Open plan, with zero live workflow action buttons.
    const transcriptResult = await view.findByRole('region', {
      name: 'Pact collaboration result',
    })
    expect(within(transcriptResult).getByRole('button', { name: 'Open plan' })).toBeTruthy()
    expect(within(transcriptResult).queryByRole('button', { name: 'Continue review' })).toBeNull()
    expect(within(transcriptResult).queryByLabelText('Pact Proposal')).toBeNull()

    // Expanding the Plan panel hides the docked workflow action bar cleanly.
    view.rerender(<ConversationView {...base} planPanelExpanded />)
    expect(view.queryByRole('region', { name: 'Workflow next step' })).toBeNull()

    // When a DelegationProposalBar is active, CollaborationActionBar yields so only one bar docks above Composer.
    view.rerender(
      <ConversationView
        {...base}
        planPanelExpanded={false}
        onRespondRoleDelegation={vi.fn<() => Promise<boolean>>().mockResolvedValue(true)}
        snapshot={{
          ...base.snapshot!,
          delegations: [
            {
              id: crypto.randomUUID(),
              sessionId,
              rootUserMessageId: userMessageId,
              parentRunId: planRunId,
              turnSequenceOrdinal: 1,
              targetRoleId: 'role-reviewer',
              targetRoleSlug: 'reviewer',
              targetRoleDisplayName: 'Reviewer',
              targetRoleRevision: 1,
              targetAgentId: 'claude',
              capability: 'read_only',
              turnWriteAccess: 'read_only',
              goal: 'Check edge cases',
              doneCriteria: 'Return verified summary.',
              status: 'awaiting_approval',
              approvalPrompt: { promptId: 'prompt-readonly-1', baseKind: 'read_only_ask' },
              createdAt,
              updatedAt: createdAt,
            },
          ],
        }}
      />,
    )
    expect(view.getByRole('region', { name: 'Role delegation approval' })).toBeTruthy()
    expect(view.queryByRole('region', { name: 'Workflow next step' })).toBeNull()
  })

  it('hides redundant run metadata on completed attached replies and localizes Git recording warnings', () => {
    const base = fixture()
    const sessionId = base.session.id
    const createdAt = base.session.createdAt
    const userMessageId = crypto.randomUUID()
    const replyMessageId = crypto.randomUUID()
    const runId = crypto.randomUUID()
    base.snapshot!.messages = [
      {
        id: userMessageId,
        sessionId,
        role: 'user',
        content: 'Check Jenkins results',
        contentRevision: 0,
        state: 'complete',
        sequence: 1,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: replyMessageId,
        sessionId,
        role: 'assistant',
        agentId: 'codex',
        roleId: LEAD_ROLE_ID,
        runId,
        replyToMessageId: userMessageId,
        content: 'Ready to inspect the 57 builds.',
        contentRevision: 0,
        state: 'complete',
        sequence: 2,
        createdAt,
        updatedAt: createdAt,
      },
    ]
    base.snapshot!.runs = [
      {
        contextMode: 'incremental_handoff',
        id: runId,
        sessionId,
        userMessageId,
        responseMessageId: replyMessageId,
        agentId: 'codex',
        roleId: LEAD_ROLE_ID,
        status: 'completed',
        dispatchPhase: 'ended',
        nativeOutcome: 'completed',
        nativeEffectsState: 'settled',
        attemptCount: 1,
        settingsRevision: 1,
        model: null,
        effort: null,
        workspaceRecordingUnavailableReason:
          'File change recording could not verify this Git repository. The native Agent can continue; these edits cannot be undone in Pact.',
        createdAt,
        updatedAt: createdAt,
      },
    ]

    const view = render(<ConversationView {...base} />)
    const warning = view.container.querySelector(`[data-pact-workspace-warning="${runId}"]`)
    expect(warning).toBeNull()
    expect(view.queryByText(/Git verification failed/u)).toBeNull()
    // Duplicate "Lead · date · Completed" metadata line is suppressed when directly attached to the completed reply.
    expect(view.queryByText(/Completed/u)).toBeNull()
  })

  it('renders the centered remote version-mismatch and invalid-response notices instead of the Lead empty state on remote schema errors', () => {
    const base = fixture()
    const retryRead = vi.fn<() => void>()
    base.snapshot!.messages = []
    base.snapshot!.runs = []
    base.history = {
      ...base.history,
      readError: 'Remote host returned an invalid response for conversation.get.request.',
      readErrorRemoteFailure: 'incompatible',
      retryRead,
    }

    const view = render(
      <WorkspaceHostScope hostKey="remote:host-1">
        <ConversationView {...base} remoteHostName="Workstation-Win" />
      </WorkspaceHostScope>,
    )

    const notice = view.getByTestId('remote-version-mismatch-notice')
    expect(notice.textContent).toContain('Pact on “Workstation-Win” is on a different version')
    expect(view.queryByRole('heading', { name: 'Start with Lead' })).toBeNull()
    expect(
      view.queryByText('Remote host returned an invalid response for conversation.get.request.'),
    ).toBeNull()

    fireEvent.click(within(notice).getByRole('button', { name: 'Retry loading messages' }))
    expect(retryRead).toHaveBeenCalledTimes(1)

    // Structured invalid_response renders calm unexpected-response notice without exposing raw RPC names.
    view.rerender(
      <WorkspaceHostScope hostKey="remote:host-1">
        <ConversationView
          {...base}
          history={{
            ...base.history,
            readErrorRemoteFailure: 'invalid_response',
          }}
          remoteHostName="Workstation-Win"
        />
      </WorkspaceHostScope>,
    )
    expect(view.getByTestId('remote-version-mismatch-notice').textContent).toContain(
      'Couldn’t read session data from “Workstation-Win”',
    )
    expect(
      view.queryByText('Remote host returned an invalid response for conversation.get.request.'),
    ).toBeNull()
  })

  it('places the active LiveActivityBar directly beneath the streaming message bubble and before MessageHoverActions', () => {
    const base = fixture()
    const sessionId = base.session.id
    const createdAt = base.session.createdAt
    const userMessageId = crypto.randomUUID()
    const replyMessageId = crypto.randomUUID()
    const runId = crypto.randomUUID()
    base.snapshot!.messages = [
      {
        id: userMessageId,
        sessionId,
        role: 'user',
        content: 'Inspect the failing trace',
        contentRevision: 0,
        state: 'complete',
        sequence: 1,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: replyMessageId,
        sessionId,
        role: 'assistant',
        agentId: 'codex',
        roleId: LEAD_ROLE_ID,
        runId,
        replyToMessageId: userMessageId,
        content: 'Reading the console lines now:',
        contentRevision: 0,
        state: 'streaming',
        sequence: 2,
        createdAt,
        updatedAt: createdAt,
      },
    ]
    base.snapshot!.runs = [
      {
        contextMode: 'incremental_handoff',
        id: runId,
        sessionId,
        userMessageId,
        responseMessageId: replyMessageId,
        agentId: 'codex',
        roleId: LEAD_ROLE_ID,
        status: 'running',
        dispatchPhase: 'accepted',
        nativeEffectsState: 'pending',
        attemptCount: 1,
        settingsRevision: 1,
        model: null,
        effort: null,
        createdAt,
        updatedAt: createdAt,
      },
    ]
    base.snapshot!.activities = [
      {
        id: crypto.randomUUID(),
        sessionId,
        runId,
        agentId: 'codex',
        nativeId: 'cmd-1',
        kind: 'tool',
        toolName: 'bash',
        title: 'Using bash',
        detailRevision: 0,
        status: 'running',
        sequence: 0,
        segmentOrdinal: 0,
        createdAt,
        updatedAt: createdAt,
      },
    ]

    const view = render(<ConversationView {...base} />)
    const article = view.container.querySelector(`[data-pact-message-id="${replyMessageId}"]`)
    const bubble = article?.querySelector('[data-pact-message-bubble]')
    const liveBar = article?.querySelector('[data-pact-live-activity-bar]')
    const hoverActions = article?.querySelector('[data-pact-message-actions]')
    expect(bubble).not.toBeNull()
    expect(liveBar).not.toBeNull()
    expect(hoverActions).not.toBeNull()
    expect(
      bubble!.compareDocumentPosition(liveBar!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(
      liveBar!.compareDocumentPosition(hoverActions!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(hoverActions!.className).toContain('mt-0.5 h-5')
  })

  it('moves MessageHoverActions to the bottom of trailing delegation cards and links whole-turn hover', async () => {
    const base = fixture()
    const sessionId = base.session.id
    const createdAt = base.session.createdAt
    const userMessageId = crypto.randomUUID()
    const leadRunId = crypto.randomUUID()
    const leadMessageId = crypto.randomUUID()
    const failedDelegationId = crypto.randomUUID()
    const fanoutBatchId = crypto.randomUUID()
    const triageRunId = crypto.randomUUID()
    const advisorRunId = crypto.randomUUID()
    const triageDelegationId = crypto.randomUUID()
    const advisorDelegationId = crypto.randomUUID()
    const triageRoleId = crypto.randomUUID()
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })

    base.onForkSessionCreated =
      vi.fn<NonNullable<ComponentProps<typeof ConversationView>['onForkSessionCreated']>>()
    base.snapshot!.forkBlocked = false
    base.snapshot!.messages = [
      {
        id: userMessageId,
        sessionId,
        role: 'user',
        content: 'Run parallel checks on the failing CI traces.',
        contentRevision: 0,
        state: 'complete',
        sequence: 1,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: leadMessageId,
        sessionId,
        runId: leadRunId,
        role: 'assistant',
        agentId: 'codex',
        roleId: LEAD_ROLE_ID,
        replyToMessageId: userMessageId,
        content: 'Dispatching @triage and @advisor; please decide on the logout pattern.',
        contentRevision: 0,
        state: 'complete',
        sequence: 2,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: crypto.randomUUID(),
        sessionId,
        runId: triageRunId,
        role: 'assistant',
        agentId: 'agy',
        roleId: triageRoleId,
        roleSlug: 'triage',
        roleDisplayName: 'Triage',
        roleCapability: 'read_only',
        delegationId: triageDelegationId,
        replyToMessageId: userMessageId,
        content: 'Status: Blocked',
        contentRevision: 0,
        state: 'complete',
        sequence: 3,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: crypto.randomUUID(),
        sessionId,
        runId: advisorRunId,
        role: 'assistant',
        agentId: 'claude',
        roleId: BUILTIN_ADVISOR_ROLE_ID,
        roleSlug: BUILTIN_ADVISOR_SLUG,
        roleDisplayName: 'Advisor',
        roleCapability: 'read_only',
        delegationId: advisorDelegationId,
        replyToMessageId: userMessageId,
        content: 'Confirmed cookie-only state causes falcon undefined user ID.',
        contentRevision: 0,
        state: 'complete',
        sequence: 4,
        createdAt,
        updatedAt: createdAt,
      },
    ]
    base.snapshot!.runs = [
      {
        contextMode: 'incremental_handoff',
        id: leadRunId,
        sessionId,
        userMessageId,
        responseMessageId: leadMessageId,
        agentId: 'codex',
        roleId: LEAD_ROLE_ID,
        status: 'completed',
        dispatchPhase: 'ended',
        nativeEffectsState: 'settled',
        attemptCount: 1,
        settingsRevision: 1,
        model: null,
        effort: null,
        createdAt,
        updatedAt: createdAt,
      },
      {
        contextMode: 'clean_brief',
        id: triageRunId,
        sessionId,
        userMessageId,
        agentId: 'agy',
        roleId: triageRoleId,
        roleSlug: 'triage',
        roleDisplayName: 'Triage',
        roleCapability: 'read_only',
        delegationId: triageDelegationId,
        fanoutBatchId,
        status: 'completed',
        dispatchPhase: 'ended',
        nativeEffectsState: 'settled',
        attemptCount: 1,
        settingsRevision: 1,
        model: null,
        effort: null,
        createdAt,
        updatedAt: createdAt,
      },
      {
        contextMode: 'clean_brief',
        id: advisorRunId,
        sessionId,
        userMessageId,
        agentId: 'claude',
        roleId: BUILTIN_ADVISOR_ROLE_ID,
        roleSlug: BUILTIN_ADVISOR_SLUG,
        roleDisplayName: 'Advisor',
        roleCapability: 'read_only',
        delegationId: advisorDelegationId,
        fanoutBatchId,
        status: 'completed',
        dispatchPhase: 'ended',
        nativeEffectsState: 'settled',
        attemptCount: 1,
        settingsRevision: 1,
        model: null,
        effort: null,
        createdAt,
        updatedAt: createdAt,
      },
    ]
    base.snapshot!.terminalPreStartDelegations = [
      {
        id: failedDelegationId,
        sessionId,
        rootUserMessageId: userMessageId,
        parentRunId: leadRunId,
        turnSequenceOrdinal: 1,
        targetRoleId: triageRoleId,
        targetRoleSlug: 'triage',
        targetRoleDisplayName: 'Triage',
        targetRoleRevision: 1,
        targetAgentId: 'agy',
        capability: 'read_only',
        turnWriteAccess: 'read_only',
        contextMode: 'clean_brief',
        goal: 'Re-classify 8 unfinished E2E cases',
        doneCriteria: 'List verdicts',
        status: 'failed',
        specialistRunId: null,
        declineReason: 'Role runtime failed to attach.',
        createdAt,
        updatedAt: createdAt,
      },
    ]

    const view = render(<ConversationView {...base} />)
    const leadArticle = view.container.querySelector(`[data-pact-message-id="${leadMessageId}"]`)
    const leadLi = leadArticle?.closest('li')
    const preStartLi = view.container
      .querySelector(`[data-pact-pre-start-delegation="${failedDelegationId}"]`)
      ?.closest('li')
    const fanoutLi = view.container
      .querySelector(`[data-pact-fanout-card="${fanoutBatchId}"]`)
      ?.closest('li')

    expect(leadArticle).not.toBeNull()
    expect(leadArticle!.querySelector('[data-pact-message-actions]')).toBeNull()
    expect(leadLi?.className).toBe('pb-3')
    expect(preStartLi?.className).toBe('pb-2')
    expect(fanoutLi?.className).toBe('pb-4')
    expect(leadLi?.dataset.pactTurnKey).toBeTruthy()
    expect(preStartLi?.dataset.pactTurnKey).toBe(leadLi?.dataset.pactTurnKey)
    expect(fanoutLi?.dataset.pactTurnKey).toBe(leadLi?.dataset.pactTurnKey)

    const footerActions = fanoutLi?.querySelector('[data-pact-message-actions]')
    expect(footerActions).not.toBeNull()
    expect(footerActions!.className).toContain('opacity-0')
    expect(footerActions!.className).toContain('mt-1.5 h-6')

    // Hovering the Lead prose row reveals the bottom footer attached to ParallelFanoutCard.
    fireEvent.pointerEnter(leadLi!)
    expect(footerActions!.className).toContain('opacity-100')
    expect(footerActions!.className).toContain('delay-0')

    // Copy action targets the Lead message content cleanly.
    fireEvent.click(within(fanoutLi!).getByRole('button', { name: 'Copy Lead message' }))
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(
        'Dispatching @triage and @advisor; please decide on the logout pattern.',
      )
    })

    // Fork button is mounted and enabled on the bottom footer.
    expect(
      within(fanoutLi!)
        .getByRole('button', { name: 'Fork conversation from this reply' })
        .hasAttribute('disabled'),
    ).toBe(false)

    // Moving the pointer out of the turn fades the footer back to hidden.
    fireEvent.pointerLeave(leadLi!)
    await waitFor(() => {
      expect(footerActions!.className).toContain('opacity-0')
    })
  })

  it('anchors a single footer below trailing file changes for multi-hop Lead turns and targets the final synthesis', async () => {
    const base = fixture()
    const sessionId = base.session.id
    const createdAt = base.session.createdAt
    const later = '2026-09-25T00:05:00.000Z'
    const userMessageId = crypto.randomUUID()
    const leadRun1Id = crypto.randomUUID()
    const leadMsg1Id = crypto.randomUUID()
    const leadRun2Id = crypto.randomUUID()
    const leadMsg2Id = crypto.randomUUID()
    const changeSetId = crypto.randomUUID()
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })

    const changeSet: WorkspaceChangeSet = {
      id: changeSetId,
      sessionId,
      projectId: base.session.projectId,
      runId: leadRun2Id,
      agentId: 'codex',
      state: 'ready',
      revision: 1,
      fileCount: 1,
      additions: 4,
      deletions: 1,
      undoUnavailableReason: null,
      finalizedAt: later,
      createdAt: later,
    }

    base.snapshot!.messages = [
      {
        id: userMessageId,
        sessionId,
        role: 'user',
        content: 'Fix the cache guard.',
        contentRevision: 0,
        state: 'complete',
        sequence: 1,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: leadMsg1Id,
        sessionId,
        runId: leadRun1Id,
        role: 'assistant',
        agentId: 'codex',
        roleId: LEAD_ROLE_ID,
        replyToMessageId: userMessageId,
        content: 'Inspecting the cache guard first.',
        contentRevision: 0,
        state: 'complete',
        sequence: 2,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: leadMsg2Id,
        sessionId,
        runId: leadRun2Id,
        role: 'assistant',
        agentId: 'codex',
        roleId: LEAD_ROLE_ID,
        replyToMessageId: userMessageId,
        content: 'Patched the cache guard and verified.',
        contentRevision: 0,
        state: 'complete',
        sequence: 3,
        createdAt: later,
        updatedAt: later,
      },
    ]
    base.snapshot!.runs = [
      {
        contextMode: 'incremental_handoff',
        id: leadRun1Id,
        sessionId,
        userMessageId,
        responseMessageId: leadMsg1Id,
        agentId: 'codex',
        roleId: LEAD_ROLE_ID,
        status: 'completed',
        dispatchPhase: 'ended',
        nativeEffectsState: 'settled',
        attemptCount: 1,
        settingsRevision: 1,
        model: null,
        effort: null,
        createdAt,
        updatedAt: createdAt,
      },
      {
        contextMode: 'incremental_handoff',
        id: leadRun2Id,
        sessionId,
        userMessageId,
        responseMessageId: leadMsg2Id,
        agentId: 'codex',
        roleId: LEAD_ROLE_ID,
        status: 'completed',
        dispatchPhase: 'ended',
        nativeEffectsState: 'settled',
        attemptCount: 1,
        settingsRevision: 1,
        model: null,
        effort: null,
        workspaceChanges: changeSet,
        createdAt: later,
        updatedAt: later,
      },
    ]

    const view = render(<ConversationView {...base} />)
    const msg1Article = view.container.querySelector(`[data-pact-message-id="${leadMsg1Id}"]`)
    const msg2Article = view.container.querySelector(`[data-pact-message-id="${leadMsg2Id}"]`)
    const changesArticle = view.container.querySelector<HTMLElement>(
      `[data-pact-change-run-id="${leadRun2Id}"]`,
    )

    expect(msg1Article?.querySelector('[data-pact-message-actions]')).toBeNull()
    expect(msg2Article?.querySelector('[data-pact-message-actions]')).toBeNull()
    expect(changesArticle?.querySelector('[data-pact-message-actions]')).not.toBeNull()

    fireEvent.click(within(changesArticle!).getByRole('button', { name: 'Copy Lead message' }))
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('Patched the cache guard and verified.')
    })
  })

  it('keeps ordinary single-row replies and distinct non-Lead direct replies with their own inline actions', () => {
    const base = fixture()
    const sessionId = base.session.id
    const createdAt = base.session.createdAt
    const userMessageId = crypto.randomUUID()
    const leadMsgId = crypto.randomUUID()
    const advisorMsgId = crypto.randomUUID()

    base.snapshot!.messages = [
      {
        id: userMessageId,
        sessionId,
        role: 'user',
        content: '@all compare approaches',
        contentRevision: 0,
        state: 'complete',
        sequence: 1,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: leadMsgId,
        sessionId,
        role: 'assistant',
        agentId: 'codex',
        roleId: LEAD_ROLE_ID,
        replyToMessageId: userMessageId,
        content: 'Lead perspective.',
        contentRevision: 0,
        state: 'complete',
        sequence: 2,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: advisorMsgId,
        sessionId,
        role: 'assistant',
        agentId: 'claude',
        roleId: BUILTIN_ADVISOR_ROLE_ID,
        roleSlug: BUILTIN_ADVISOR_SLUG,
        roleDisplayName: 'Advisor',
        replyToMessageId: userMessageId,
        content: 'Advisor perspective.',
        contentRevision: 0,
        state: 'complete',
        sequence: 3,
        createdAt,
        updatedAt: createdAt,
      },
    ]
    base.snapshot!.runs = []

    const view = render(<ConversationView {...base} />)
    const leadArticle = view.container.querySelector(`[data-pact-message-id="${leadMsgId}"]`)
    const advisorArticle = view.container.querySelector(`[data-pact-message-id="${advisorMsgId}"]`)

    expect(leadArticle?.querySelector('[data-pact-message-actions]')).not.toBeNull()
    expect(advisorArticle?.querySelector('[data-pact-message-actions]')).not.toBeNull()
    expect(leadArticle?.closest('li')?.dataset.pactTurnKey).toBeUndefined()
    expect(advisorArticle?.closest('li')?.dataset.pactTurnKey).toBeUndefined()
  })

  it('unifies concurrent native permission and clarification into the 1/N Composer Pending Dock with @role crest and renders single-specialist resume recovery', async () => {
    window.pact = Object.assign(window.pact ?? {}, {
      readNativeInput: vi.fn<DesktopBridge['readNativeInput']>(async () => ({
        ok: true,
        value: {
          kind: 'approval',
          title: 'Run trace fetch',
          detail: 'python jk.py download-trace --build 57',
          actions: [
            { id: 'allow', kind: 'allow', label: 'Allow once' },
            { id: 'deny', kind: 'decline', label: 'Deny' },
          ],
        },
      })),
    })
    const base = fixture()
    const sessionId = base.session.id
    const createdAt = base.session.createdAt
    const userMessageId = crypto.randomUUID()
    const leadRunId = crypto.randomUUID()
    const triageRunId = crypto.randomUUID()
    const singleRunId = crypto.randomUUID()
    const triageRoleId = crypto.randomUUID()
    const clarDelId = crypto.randomUUID()
    const singleDelId = crypto.randomUUID()
    const onRespondRoleDelegation = vi
      .fn<NonNullable<ComponentProps<typeof ConversationView>['onRespondRoleDelegation']>>()
      .mockResolvedValue(true)

    base.onRespondRoleDelegation = onRespondRoleDelegation
    base.snapshot!.messages = [
      {
        id: userMessageId,
        sessionId,
        role: 'user',
        content: 'Triage and check patch',
        contentRevision: 0,
        state: 'complete',
        sequence: 1,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: crypto.randomUUID(),
        sessionId,
        runId: singleRunId,
        role: 'assistant',
        agentId: 'codex',
        roleId: BUILTIN_ADVISOR_ROLE_ID,
        roleSlug: BUILTIN_ADVISOR_SLUG,
        roleDisplayName: 'Chief Advisor',
        roleCapability: 'read_only',
        delegationId: singleDelId,
        content: 'Audit done.\n<pact_outcome status="partial" reason="edge case"/>',
        contentRevision: 0,
        state: 'complete',
        sequence: 2,
        createdAt,
        updatedAt: createdAt,
      },
    ]
    base.snapshot!.runs = [
      {
        contextMode: 'clean_brief',
        id: triageRunId,
        sessionId,
        userMessageId,
        agentId: 'agy',
        roleId: triageRoleId,
        roleSlug: 'triage',
        roleDisplayName: 'Trace Triage',
        roleCapability: 'read_only',
        status: 'running',
        attemptCount: 1,
        settingsRevision: 1,
        model: null,
        effort: null,
        createdAt,
        updatedAt: createdAt,
      },
      {
        contextMode: 'clean_brief',
        id: singleRunId,
        sessionId,
        userMessageId,
        agentId: 'codex',
        roleId: BUILTIN_ADVISOR_ROLE_ID,
        roleSlug: BUILTIN_ADVISOR_SLUG,
        roleDisplayName: 'Chief Advisor',
        roleCapability: 'read_only',
        delegationId: singleDelId,
        status: 'completed',
        attemptCount: 1,
        settingsRevision: 1,
        model: null,
        effort: null,
        createdAt,
        updatedAt: createdAt,
      },
    ]
    base.snapshot!.pendingNativeInteractions = [
      {
        agentId: 'agy',
        roleId: triageRoleId,
        roleSlug: 'triage',
        roleDisplayName: 'Trace Triage',
        bindingGeneration: 1,
        request: {
          id: 'perm-1',
          operationId: triageRunId,
          kind: 'approval',
          title: 'Run trace fetch',
          detail: 'python jk.py download-trace --build 57',
          createdAt,
        },
      },
    ]
    base.snapshot!.delegations = [
      {
        id: clarDelId,
        sessionId,
        rootUserMessageId: userMessageId,
        parentRunId: leadRunId,
        turnSequenceOrdinal: 1,
        targetRoleId: BUILTIN_ADVISOR_ROLE_ID,
        targetRoleSlug: BUILTIN_ADVISOR_SLUG,
        targetRoleDisplayName: 'Chief Advisor',
        targetRoleRevision: 1,
        targetAgentId: 'codex',
        capability: 'read_only',
        turnWriteAccess: 'read_only',
        status: 'awaiting_approval',
        goal: 'Check startup order',
        doneCriteria: 'Return findings',
        clarification: {
          status: 'pending_user',
          question: 'Include popup handoff?',
        },
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: singleDelId,
        sessionId,
        rootUserMessageId: userMessageId,
        parentRunId: leadRunId,
        turnSequenceOrdinal: 2,
        targetRoleId: BUILTIN_ADVISOR_ROLE_ID,
        targetRoleSlug: BUILTIN_ADVISOR_SLUG,
        targetRoleDisplayName: 'Chief Advisor',
        targetRoleRevision: 1,
        targetAgentId: 'codex',
        capability: 'read_only',
        turnWriteAccess: 'read_only',
        status: 'completed',
        outcomeKind: 'partial',
        specialistRunId: singleRunId,
        goal: 'Review init barrier patch',
        doneCriteria: 'Done',
        declineCode: 'loop_breaker_paused',
        resumeFailedAt: createdAt,
        resumeFailureReason: 'Loop breaker paused automatic Lead resumption.',
        createdAt,
        updatedAt: createdAt,
      },
    ]

    const view = render(<ConversationView {...base} planPanelExpanded />)
    const dock = view.container.querySelector<HTMLElement>('[data-pact-unified-pending-dock]')
    expect(dock).not.toBeNull()
    expect(dock?.querySelector('[data-pact-dock-counter]')?.textContent).toContain('1 / 2')

    // Active item 1: @triage native permission preserving immutable E2E region aria-label
    const permCard = within(dock!).getByRole('region', {
      name: 'Antigravity permission request',
    })
    expect(permCard.textContent).toContain('@triage')
    expect(permCard.textContent).toContain('Antigravity needs approval')

    const getQuestion = vi.fn<DesktopBridge['getConversation']>(async () => ({
      ok: true,
      value: {
        scope: 'delegation-clarification',
        sessionId,
        delegationId: clarDelId,
        clarification: { status: 'pending_user', question: 'Include popup handoff?' },
      },
    }))
    window.pact.getConversation = getQuestion
    // Switch to item 2: @advisor clarification MUST remain visible even when planPanelExpanded is true!
    fireEvent.click(dock!.querySelector('[data-pact-dock-next]')!)
    expect(dock?.querySelector('[data-pact-dock-counter]')?.textContent).toContain('2 / 2')
    expect(await within(dock!).findByText('Include popup handoff?')).toBeTruthy()
    expect(getQuestion).toHaveBeenCalledWith({
      scope: 'delegation-clarification',
      sessionId,
      delegationId: clarDelId,
    })

    // Single-specialist row strips <pact_outcome/> and exposes Resume Lead recovery bar
    expect(view.container.textContent).not.toContain('<pact_outcome')
    const retryBtn = view.container.querySelector<HTMLButtonElement>(
      `[data-pact-retry-resume="${singleDelId}"]`,
    )
    expect(retryBtn).not.toBeNull()
    fireEvent.click(retryBtn!)
    await waitFor(() => {
      expect(onRespondRoleDelegation).toHaveBeenCalledWith({
        delegationId: singleDelId,
        decision: 'retry_resume',
      })
    })
  })

  it('opens single delegated specialist in right inspector without inline prose/tokens/stop, suppresses duplicate same-turn Lead headers, and uses pb-8 before new user turns', () => {
    const base = fixture()
    const sessionId = base.session.id
    const createdAt = '2026-12-15T06:00:00.000Z'
    const userMsg1Id = crypto.randomUUID()
    const userMsg2Id = crypto.randomUUID()
    const leadMsg1Id = crypto.randomUUID()
    const leadMsg2Id = crypto.randomUUID()
    const bgMsgId = crypto.randomUUID()
    const specMsgId = crypto.randomUUID()
    const leadRun1Id = crypto.randomUUID()
    const leadRun2Id = crypto.randomUUID()
    const specRunId = crypto.randomUUID()
    const delId = crypto.randomUUID()
    const coderRoleId = crypto.randomUUID()
    const onSelectSpecialistRun = vi.fn<(runId: string) => void>()

    base.onSelectSpecialistRun = onSelectSpecialistRun
    base.onStopSpecialistRun = vi.fn<() => Promise<boolean>>().mockResolvedValue(true)
    base.snapshot!.messages = [
      {
        id: userMsg1Id,
        sessionId,
        role: 'user',
        content: 'Fix login redirect',
        contentRevision: 1,
        state: 'complete',
        sequence: 1,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: leadMsg1Id,
        sessionId,
        runId: leadRun1Id,
        role: 'assistant',
        agentId: 'codex',
        content: 'Delegating patch to @coder.',
        contentRevision: 1,
        state: 'complete',
        sequence: 2,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: specMsgId,
        sessionId,
        runId: specRunId,
        role: 'assistant',
        agentId: 'claude',
        content: 'INLINE_PROSE_MUST_STAY_IN_INSPECTOR',
        contentRevision: 1,
        state: 'streaming',
        sequence: 3,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: leadMsg2Id,
        sessionId,
        runId: leadRun2Id,
        role: 'assistant',
        agentId: 'codex',
        content: 'Synthesizing @coder result.',
        contentRevision: 1,
        state: 'complete',
        sequence: 4,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: bgMsgId,
        sessionId,
        sourceMessageId: leadMsg2Id,
        role: 'assistant',
        agentId: 'codex',
        content: 'Background task finished cleanly.',
        contentRevision: 1,
        state: 'complete',
        sequence: 5,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: userMsg2Id,
        sessionId,
        role: 'user',
        content: 'Next turn prompt',
        contentRevision: 1,
        state: 'complete',
        sequence: 6,
        createdAt,
        updatedAt: createdAt,
      },
    ]
    base.snapshot!.runs = [
      {
        contextMode: 'incremental_handoff',
        id: leadRun1Id,
        sessionId,
        userMessageId: userMsg1Id,
        agentId: 'codex',
        roleId: LEAD_ROLE_ID,
        status: 'completed',
        attemptCount: 1,
        settingsRevision: 1,
        model: null,
        effort: null,
        createdAt,
        updatedAt: createdAt,
      },
      {
        contextMode: 'brief_on_demand',
        id: specRunId,
        sessionId,
        userMessageId: userMsg1Id,
        agentId: 'claude',
        roleId: coderRoleId,
        roleSlug: 'coder',
        roleDisplayName: 'Coder',
        roleCapability: 'write',
        delegationId: delId,
        status: 'running',
        attemptCount: 1,
        settingsRevision: 1,
        model: null,
        effort: null,
        usage: { inputTokens: 120_000, outputTokens: 8_000 },
        createdAt,
        updatedAt: createdAt,
      },
      {
        contextMode: 'incremental_handoff',
        id: leadRun2Id,
        sessionId,
        userMessageId: userMsg1Id,
        agentId: 'codex',
        roleId: LEAD_ROLE_ID,
        status: 'completed',
        attemptCount: 1,
        settingsRevision: 1,
        model: null,
        effort: null,
        createdAt,
        updatedAt: createdAt,
      },
    ]
    base.snapshot!.delegations = [
      {
        id: delId,
        sessionId,
        rootUserMessageId: userMsg1Id,
        parentRunId: leadRun1Id,
        turnSequenceOrdinal: 1,
        targetRoleId: coderRoleId,
        targetRoleSlug: 'coder',
        targetRoleDisplayName: 'Coder',
        targetRoleRevision: 1,
        targetAgentId: 'claude',
        capability: 'write',
        turnWriteAccess: 'write',
        status: 'running',
        specialistRunId: specRunId,
        goal: 'Patch login redirect handler',
        doneCriteria: 'Redirect fixed',
        createdAt,
        updatedAt: createdAt,
      },
    ]

    const view = render(<ConversationView {...base} />)
    const specRow = view.container.querySelector<HTMLElement>(
      `[data-pact-specialist-row="${specRunId}"]`,
    )
    expect(specRow).not.toBeNull()
    expect(view.container.textContent).not.toContain('INLINE_PROSE_MUST_STAY_IN_INSPECTOR')
    expect(specRow!.textContent).not.toMatch(/128k|tokens/iu)
    expect(specRow!.querySelector('button[aria-label*="Stop @"]')).toBeNull()

    const triggerBtn = specRow!.querySelector<HTMLButtonElement>('button')!
    expect(triggerBtn.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(triggerBtn)
    expect(onSelectSpecialistRun).toHaveBeenCalledWith(specRunId)

    view.rerender(<ConversationView {...base} selectedSpecialistRunId={specRunId} />)
    expect(
      view.container
        .querySelector(`[data-pact-specialist-row="${specRunId}"] button`)
        ?.getAttribute('aria-pressed'),
    ).toBe('true')

    const leadArticle1 = view.container.querySelector(`[data-pact-message-id="${leadMsg1Id}"]`)!
    const leadArticle2 = view.container.querySelector(`[data-pact-message-id="${leadMsg2Id}"]`)!
    const bgArticle = view.container.querySelector(`[data-pact-message-id="${bgMsgId}"]`)!
    expect(leadArticle1.textContent).toContain('Lead')
    expect(leadArticle2.textContent).not.toContain('Lead')
    expect(bgArticle.textContent).toContain('Lead')
    expect(bgArticle.closest('li')?.className).toBe('pb-8')
  })

  it('renders single DelegatedExpertRow Option A: 1-line quiet Done vs 2-line abnormal body row and pre-first-char crash placeholder (M6)', () => {
    const base = fixture()
    const sessionId = base.session.id
    const createdAt = '2026-06-01T12:00:00.000Z'
    const userMsgId = crypto.randomUUID()
    const leadRunId = crypto.randomUUID()
    const leadMsgId = crypto.randomUUID()
    const doneDelId = crypto.randomUUID()
    const doneRunId = crypto.randomUUID()
    const doneMsgId = crypto.randomUUID()
    const partialDelId = crypto.randomUUID()
    const partialRunId = crypto.randomUUID()
    const partialMsgId = crypto.randomUUID()
    const crashDelId = crypto.randomUUID()
    const crashRunId = crypto.randomUUID()

    base.snapshot!.messages = [
      {
        id: userMsgId,
        sessionId,
        role: 'user',
        content: 'Run individual specialist checks',
        contentRevision: 1,
        state: 'complete',
        sequence: 1,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: leadMsgId,
        sessionId,
        runId: leadRunId,
        replyToMessageId: userMsgId,
        agentId: 'claude',
        roleId: LEAD_ROLE_ID,
        role: 'assistant',
        content: 'Delegating individual checks.',
        contentRevision: 1,
        state: 'complete',
        sequence: 2,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: doneMsgId,
        sessionId,
        runId: doneRunId,
        replyToMessageId: userMsgId,
        agentId: 'claude',
        roleId: 'role-advisor',
        roleSlug: 'advisor',
        roleDisplayName: 'Chief Advisor',
        delegationId: doneDelId,
        role: 'assistant',
        content: 'All checks passed cleanly.',
        contentRevision: 1,
        state: 'complete',
        sequence: 3,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: partialMsgId,
        sessionId,
        runId: partialRunId,
        replyToMessageId: userMsgId,
        agentId: 'claude',
        roleId: 'role-triage',
        roleSlug: 'triage',
        roleDisplayName: 'Triage',
        delegationId: partialDelId,
        role: 'assistant',
        content: 'Checked API handlers only.',
        contentRevision: 1,
        state: 'complete',
        sequence: 4,
        createdAt,
        updatedAt: createdAt,
      },
    ]
    base.snapshot!.runs = [
      {
        id: leadRunId,
        sessionId,
        userMessageId: userMsgId,
        agentId: 'claude',
        roleId: LEAD_ROLE_ID,
        status: 'completed',
        attemptCount: 1,
        settingsRevision: 1,
        model: 'claude-opus-5-5',
        effort: 'high',
        contextMode: 'incremental_handoff',
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: doneRunId,
        sessionId,
        userMessageId: userMsgId,
        agentId: 'claude',
        roleId: 'role-advisor',
        roleSlug: 'advisor',
        roleDisplayName: 'Chief Advisor',
        roleCapability: 'read_only',
        delegationId: doneDelId,
        status: 'completed',
        attemptCount: 1,
        settingsRevision: 1,
        model: null,
        effort: null,
        contextMode: 'clean_brief',
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: partialRunId,
        sessionId,
        userMessageId: userMsgId,
        agentId: 'claude',
        roleId: 'role-triage',
        roleSlug: 'triage',
        roleDisplayName: 'Triage',
        roleCapability: 'read_only',
        delegationId: partialDelId,
        status: 'completed',
        attemptCount: 1,
        settingsRevision: 1,
        model: null,
        effort: null,
        contextMode: 'clean_brief',
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: crashRunId,
        sessionId,
        userMessageId: userMsgId,
        agentId: 'codex',
        roleId: 'role-perf',
        roleSlug: 'perf',
        roleDisplayName: 'Perf',
        roleCapability: 'read_only',
        delegationId: crashDelId,
        status: 'failed',
        failureKind: 'agent_process_crash',
        failureMessage: 'SIGKILL before first token',
        attemptCount: 1,
        settingsRevision: 1,
        model: null,
        effort: null,
        contextMode: 'clean_brief',
        createdAt,
        updatedAt: createdAt,
      },
    ]
    base.snapshot!.delegations = [
      {
        id: doneDelId,
        sessionId,
        rootUserMessageId: userMsgId,
        parentRunId: leadRunId,
        turnSequenceOrdinal: 1,
        targetRoleId: 'role-advisor',
        targetRoleSlug: 'advisor',
        targetRoleDisplayName: 'Chief Advisor',
        targetRoleRevision: 1,
        targetAgentId: 'claude',
        capability: 'read_only',
        turnWriteAccess: 'read_only',
        goal: 'Verify lockfile',
        doneCriteria: 'Confirm clean',
        status: 'completed',
        specialistRunId: doneRunId,
        outcomeKind: 'done',
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: partialDelId,
        sessionId,
        rootUserMessageId: userMsgId,
        parentRunId: leadRunId,
        turnSequenceOrdinal: 2,
        targetRoleId: 'role-triage',
        targetRoleSlug: 'triage',
        targetRoleDisplayName: 'Triage',
        targetRoleRevision: 1,
        targetAgentId: 'claude',
        capability: 'read_only',
        turnWriteAccess: 'read_only',
        goal: 'Audit handlers and migrations',
        doneCriteria: 'Cover both',
        status: 'completed',
        specialistRunId: partialRunId,
        outcomeKind: 'partial',
        outcomeReason: 'Skipped migrations due to budget',
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: crashDelId,
        sessionId,
        rootUserMessageId: userMsgId,
        parentRunId: leadRunId,
        turnSequenceOrdinal: 3,
        targetRoleId: 'role-perf',
        targetRoleSlug: 'perf',
        targetRoleDisplayName: 'Perf',
        targetRoleRevision: 1,
        targetAgentId: 'codex',
        capability: 'read_only',
        turnWriteAccess: 'read_only',
        goal: 'Profile memory',
        doneCriteria: 'Return delta',
        status: 'failed',
        specialistRunId: crashRunId,
        declineCode: 'agent_process_crash',
        declineReason: 'SIGKILL before first token',
        createdAt,
        updatedAt: createdAt,
      },
    ]

    const view = render(<ConversationView {...base} />)
    // 1. Done row stays 1-line quiet (no 2nd-line reason)
    const doneRow = view.container.querySelector(`[data-pact-specialist-row="${doneRunId}"]`)!
    expect(doneRow).not.toBeNull()
    expect(doneRow.querySelector('[data-pact-expert-row-reason]')).toBeNull()

    // 2. Partial body row expands 2nd-line reason + badge
    const partialRow = view.container.querySelector(`[data-pact-specialist-row="${partialRunId}"]`)!
    expect(partialRow).not.toBeNull()
    expect(partialRow.querySelector('[data-pact-expert-row-badge="partial"]')).not.toBeNull()
    expect(partialRow.querySelector('[data-pact-expert-row-reason]')?.textContent).toContain(
      'Skipped migrations due to budget',
    )

    // 3. Pre-first-char crash placeholder row stays visible with 2nd-line danger reason + badge
    const crashRow = view.container.querySelector(`[data-pact-specialist-row="${crashRunId}"]`)!
    expect(crashRow).not.toBeNull()
    expect(crashRow.querySelector('[data-pact-expert-row-badge="failed"]')).not.toBeNull()
    expect(crashRow.querySelector('[data-pact-expert-row-reason]')?.textContent).toContain(
      'Agent process exited unexpectedly',
    )

    // 4. B2: Pre-first-char Lead-cancelled placeholder shows "Cancelled by Lead" ONLY in 2nd-line reason (not duplicated in line 1 meta).
    const leadCancelDelId = crypto.randomUUID()
    const leadCancelRunId = crypto.randomUUID()
    base.snapshot!.runs.push({
      id: leadCancelRunId,
      sessionId,
      userMessageId: userMsgId,
      agentId: 'codex',
      roleId: 'role-docs',
      roleSlug: 'docs',
      roleDisplayName: 'Docs',
      roleCapability: 'read_only',
      delegationId: leadCancelDelId,
      status: 'interrupted',
      failureKind: 'lead_cancelled',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      contextMode: 'clean_brief',
      createdAt,
      updatedAt: createdAt,
    })
    base.snapshot!.delegations.push({
      id: leadCancelDelId,
      sessionId,
      rootUserMessageId: userMsgId,
      parentRunId: leadRunId,
      turnSequenceOrdinal: 4,
      targetRoleId: 'role-docs',
      targetRoleSlug: 'docs',
      targetRoleDisplayName: 'Docs',
      targetRoleRevision: 1,
      targetAgentId: 'codex',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      goal: 'Check docs',
      doneCriteria: 'Done',
      status: 'cancelled',
      specialistRunId: leadCancelRunId,
      declineCode: 'lead_cancelled',
      cancelledBy: 'lead',
      cancelReason: 'Superseded by pivot',
      createdAt,
      updatedAt: createdAt,
    })
    view.rerender(
      <ConversationView
        {...base}
        snapshot={{
          ...base.snapshot!,
          runs: [...base.snapshot!.runs],
          delegations: [...base.snapshot!.delegations],
        }}
      />,
    )
    const cancelRow = view.container.querySelector(
      `[data-pact-specialist-row="${leadCancelRunId}"]`,
    )!
    expect(cancelRow).not.toBeNull()
    expect(cancelRow.querySelector('[data-pact-expert-row-badge="cancelled"]')).not.toBeNull()
    expect(cancelRow.querySelector('[data-pact-expert-row-reason]')?.textContent).toContain(
      'Cancelled by Lead · Superseded by pivot',
    )
    expect(cancelRow.textContent?.match(/Cancelled by Lead/gu)).toHaveLength(1)
  })

  it('renders active DelegatedExpertRow long liveStep on a truncated mono 2nd line inside overflow-hidden containers and collapses on Done (R08)', () => {
    const base = fixture()
    const sessionId = base.session.id
    const createdAt = '2026-06-01T12:00:00.000Z'
    const userMsgId = crypto.randomUUID()
    const leadRunId = crypto.randomUUID()
    const leadMsgId = crypto.randomUUID()
    const coderDelId = crypto.randomUUID()
    const coderRunId = crypto.randomUUID()
    const longCommand =
      "$ErrorActionPreference = 'Stop'\n$wt = 'C:\\git-repos\\Pact-public-wt-shortcuts'\ngit -C $wt diff 00ecc867..5a2e300 -- apps/desktop/package.json pnpm-lock.yaml\nWrite-Output \"--- OVERLAPPING FILES ---\""

    base.onSelectSpecialistRun = vi.fn<(runId: string) => void>()
    base.onStopSpecialistRun = vi.fn<(runId: string) => Promise<boolean>>(async () => true)
    base.snapshot!.messages = [
      {
        id: userMsgId,
        sessionId,
        role: 'user',
        content: 'Run coder task',
        contentRevision: 1,
        state: 'complete',
        sequence: 1,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: leadMsgId,
        sessionId,
        runId: leadRunId,
        replyToMessageId: userMsgId,
        agentId: 'codex',
        roleId: LEAD_ROLE_ID,
        role: 'assistant',
        content: 'Delegated to @coder.',
        contentRevision: 1,
        state: 'complete',
        sequence: 2,
        createdAt,
        updatedAt: createdAt,
      },
    ]
    base.snapshot!.runs = [
      {
        id: leadRunId,
        sessionId,
        userMessageId: userMsgId,
        agentId: 'codex',
        roleId: LEAD_ROLE_ID,
        status: 'completed',
        attemptCount: 1,
        settingsRevision: 1,
        model: null,
        effort: null,
        contextMode: 'incremental_handoff',
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: coderRunId,
        sessionId,
        userMessageId: userMsgId,
        agentId: 'agy',
        roleId: 'role-coder',
        roleSlug: 'coder',
        roleDisplayName: 'Coder',
        roleCapability: 'write',
        delegationId: coderDelId,
        status: 'running',
        attemptCount: 1,
        settingsRevision: 1,
        model: 'gemini-4-neon',
        effort: 'high',
        contextMode: 'incremental_handoff',
        createdAt,
        updatedAt: createdAt,
      },
    ]
    base.snapshot!.delegations = [
      {
        id: coderDelId,
        sessionId,
        rootUserMessageId: userMsgId,
        parentRunId: leadRunId,
        turnSequenceOrdinal: 1,
        targetRoleId: 'role-coder',
        targetRoleSlug: 'coder',
        targetRoleDisplayName: 'Coder',
        targetRoleRevision: 1,
        targetAgentId: 'agy',
        capability: 'write',
        turnWriteAccess: 'write',
        goal: 'Sync feat/app-shortcuts branch and run full verification report',
        doneCriteria: 'Done',
        status: 'running',
        specialistRunId: coderRunId,
        createdAt,
        updatedAt: createdAt,
      },
    ]
    base.snapshot!.activities = [
      {
        id: crypto.randomUUID(),
        sessionId,
        runId: coderRunId,
        agentId: 'agy',
        nativeId: 'coder-act-1',
        kind: 'tool',
        title: longCommand,
        detail: '',
        detailRevision: 1,
        status: 'running',
        sequence: 1,
        segmentOrdinal: 0,
        createdAt,
        updatedAt: createdAt,
      },
    ]

    const view = render(<ConversationView {...base} />)
    const row = view.container.querySelector(`[data-pact-specialist-row="${coderRunId}"]`)!
    expect(row).not.toBeNull()
    expect(row.className).toContain('overflow-hidden')
    expect(row.className).toContain('min-w-0')

    const buttons = row.querySelectorAll('button')
    expect(buttons).toHaveLength(2)
    expect(buttons[0]?.className).toContain('overflow-hidden')
    expect(buttons[1]?.getAttribute('aria-label')).toContain('coder')

    const liveStep = row.querySelector('[data-pact-expert-row-live-step]')
    expect(liveStep).not.toBeNull()
    expect(liveStep?.className).toContain('truncate')
    expect(liveStep?.className).toContain('font-mono')
    expect(liveStep?.textContent).toBe(longCommand.replace(/\s+/gu, ' ').trim())
    expect(liveStep?.getAttribute('title')).toBe(longCommand.replace(/\s+/gu, ' ').trim())
    // Line 1 keeps @coder crest and goal cleanly separated from the live command on Line 2.
    const firstLine = buttons[0]?.firstElementChild
    expect(firstLine?.textContent).toContain('@coder')
    expect(firstLine?.textContent).toContain('Sync feat/app-shortcuts branch')
    expect(firstLine?.textContent).not.toContain('OVERLAPPING FILES')

    // Once completed, the 2nd-line live step collapses back into a quiet 1-line Done row.
    const completedRuns = base.snapshot!.runs.slice()
    completedRuns[1] = { ...completedRuns[1]!, status: 'completed' }
    const completedDelegations = base.snapshot!.delegations.slice()
    completedDelegations[0] = {
      ...completedDelegations[0]!,
      status: 'completed',
      outcomeKind: 'done',
    }
    const completedMessages = [
      ...base.snapshot!.messages,
      {
        id: crypto.randomUUID(),
        sessionId,
        runId: coderRunId,
        replyToMessageId: userMsgId,
        agentId: 'agy' as const,
        roleId: 'role-coder',
        roleSlug: 'coder',
        roleDisplayName: 'Coder',
        delegationId: coderDelId,
        role: 'assistant' as const,
        content: 'Synced feat/app-shortcuts and verified all checks.',
        contentRevision: 1,
        state: 'complete' as const,
        sequence: 3,
        createdAt,
        updatedAt: createdAt,
      },
    ]
    view.rerender(
      <ConversationView
        {...base}
        snapshot={{
          ...base.snapshot!,
          messages: completedMessages,
          runs: completedRuns,
          delegations: completedDelegations,
        }}
      />,
    )
    const settledRow = view.container.querySelector(`[data-pact-specialist-row="${coderRunId}"]`)!
    expect(settledRow.querySelector('[data-pact-expert-row-live-step]')).toBeNull()
    expect(settledRow.querySelector('[data-pact-expert-row-reason]')).toBeNull()
  })
})

describe('Stage 3 virtual scroll UX & floating pills', () => {
  it('prefetches newer history on downward scroll, enforces pinned-source A3 zero-progress guard, and handles focused-child keyboard navigation', async () => {
    virtualState.interactive = true
    const props = fixture()
    const loadNewer = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const messages = Array.from({ length: 12 }, (_, sequence) => ({
      id: crypto.randomUUID(),
      sessionId: props.session.id,
      role: sequence % 2 === 0 ? ('user' as const) : ('assistant' as const),
      ...(sequence % 2 === 1 ? { agentId: 'codex' as const } : {}),
      content: `Turn message ${sequence}`,
      contentRevision: 1,
      state: 'complete' as const,
      sequence,
      createdAt: props.session.createdAt,
      updatedAt: props.session.updatedAt,
    }))
    props.snapshot!.messages = messages
    props.history.loadNewer = loadNewer
    props.history.window = {
      ...props.history.window!,
      view: props.snapshot!,
      hasOlder: true,
      hasNewer: true,
      sourceMessageId: messages.at(-1)!.id,
    }
    const { container, getByRole } = render(<ConversationView {...props} />)
    const transcript = container.querySelector<HTMLElement>('[data-pact-transcript]')!
    Object.defineProperties(transcript, {
      scrollHeight: { configurable: true, value: 3000 },
      clientHeight: { configurable: true, value: 600 },
    })

    // Floating Jump to latest pill is shown when hasNewerHistory is true.
    expect(getByRole('button', { name: 'Jump to latest' })).toBeTruthy()

    // Downward scroll into bottom prefetch zone triggers loadNewer once.
    await act(async () => {
      fireEvent.wheel(transcript, { deltaY: 200 })
      transcript.scrollTop = 2200
      fireEvent.scroll(transcript)
    })
    expect(loadNewer).toHaveBeenCalledTimes(1)

    // Repeat downward scroll with pinned sourceMessageId and unchanged endOrder -> A3 guard prevents loop!
    await act(async () => {
      fireEvent.wheel(transcript, { deltaY: 150 })
      transcript.scrollTop = 2350
      fireEvent.scroll(transcript)
    })
    expect(loadNewer).toHaveBeenCalledTimes(1)

    // Focused child inside a message handles End -> calls loadLatest when hasNewerHistory is true!
    const childMsg = container.querySelector<HTMLElement>('[data-pact-message-id]')!
    await act(async () => {
      fireEvent.keyDown(childMsg, { key: 'End' })
    })
    expect(props.history.loadLatest).toHaveBeenCalledTimes(1)
  })

  it('shows floating Scroll to bottom pill when scrolled away from bottom without newer history and protects active pointer-drag selection', async () => {
    virtualState.interactive = true
    const props = fixture()
    const messages = Array.from({ length: 16 }, (_, sequence) => ({
      id: crypto.randomUUID(),
      sessionId: props.session.id,
      role: 'user' as const,
      content: `Selectable record ${sequence}`,
      contentRevision: 1,
      state: 'complete' as const,
      sequence,
      createdAt: props.session.createdAt,
      updatedAt: props.session.updatedAt,
    }))
    props.snapshot!.messages = messages
    props.history.window = {
      ...props.history.window!,
      view: props.snapshot!,
      hasOlder: false,
      hasNewer: false,
    }
    const { container, getByRole, queryByRole } = render(<ConversationView {...props} />)
    const transcript = container.querySelector<HTMLElement>('[data-pact-transcript]')!
    Object.defineProperties(transcript, {
      scrollHeight: { configurable: true, value: 3000 },
      clientHeight: { configurable: true, value: 600 },
    })
    expect(queryByRole('button', { name: 'Scroll to bottom' })).toBeNull()

    // Scroll up far from bottom -> floating Scroll to bottom pill appears.
    await act(async () => {
      transcript.scrollTop = 2400
      fireEvent.scroll(transcript)
      fireEvent.wheel(transcript, { deltaY: -200 })
      transcript.scrollTop = 200
      fireEvent.scroll(transcript)
    })
    const scrollBottomButton = getByRole('button', { name: 'Scroll to bottom' })
    expect(scrollBottomButton).toBeTruthy()

    // Pointer-drag selection inside a message must NOT be cleared mid-drag during scroll.
    const msgEl = container.querySelector<HTMLElement>('[data-pact-message-id]')!
    const textNode = msgEl.querySelector('[data-pact-message-content]')!.firstChild!
    const range = document.createRange()
    range.selectNodeContents(textNode)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    const removeAllRangesSpy = vi.spyOn(selection, 'removeAllRanges')

    // Simulate active pointer drag inside message while scrolling so row leaves viewport.
    vi.spyOn(transcript, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 600,
      left: 0,
      right: 900,
      width: 900,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })
    vi.spyOn(msgEl, 'getBoundingClientRect').mockReturnValue({
      top: -300,
      bottom: -200,
      left: 0,
      right: 900,
      width: 900,
      height: 100,
      x: 0,
      y: -300,
      toJSON: () => ({}),
    })

    await act(async () => {
      fireEvent.pointerDown(msgEl)
      transcript.scrollTop = 400
      fireEvent.scroll(transcript)
    })
    expect(removeAllRangesSpy).not.toHaveBeenCalled()

    // Once pointerup finishes, a subsequent offscreen scroll disposes the ordinary selection.
    await act(async () => {
      fireEvent.pointerUp(window)
      transcript.scrollTop = 600
      fireEvent.scroll(transcript)
    })
    expect(removeAllRangesSpy).toHaveBeenCalled()

    // Clicking Scroll to bottom returns cleanly to the bottom and hides the pill.
    await act(async () => {
      fireEvent.click(scrollBottomButton)
    })
    expect(queryByRole('button', { name: 'Scroll to bottom' })).toBeNull()
  })

  it('admits OverlayScrollbars track-click scrolling after pointerup, ignores opposite-direction layout shrink after downward nudge, and protects margin drag-selection', async () => {
    virtualState.interactive = true
    const props = fixture()
    const messages = Array.from({ length: 16 }, (_, sequence) => ({
      id: crypto.randomUUID(),
      sessionId: props.session.id,
      role: 'user' as const,
      content: `Gesture message ${sequence}`,
      contentRevision: 1,
      state: 'complete' as const,
      sequence,
      createdAt: props.session.createdAt,
      updatedAt: props.session.updatedAt,
    }))
    props.snapshot!.messages = messages
    props.history.window = {
      ...props.history.window!,
      view: props.snapshot!,
      hasOlder: true,
      hasNewer: false,
    }
    const { container, getByRole, queryByRole } = render(<ConversationView {...props} />)
    const transcript = container.querySelector<HTMLElement>('[data-pact-transcript]')!
    const host = transcript.parentElement!
    Object.defineProperties(transcript, {
      scrollHeight: { configurable: true, value: 3000 },
      clientHeight: { configurable: true, value: 600 },
      clientWidth: { configurable: true, value: 900 },
    })

    // Start pinned at bottom.
    await act(async () => {
      transcript.scrollTop = 2400
      fireEvent.scroll(transcript)
    })

    // Downward wheel nudge at bottom followed by an upward layout shrink must NOT detach live tail or call loadOlder.
    await act(async () => {
      fireEvent.wheel(host, { deltaY: 120 })
      transcript.scrollTop = 200
      fireEvent.scroll(transcript)
    })
    expect(queryByRole('button', { name: 'Scroll to bottom' })).toBeNull()
    expect(props.history.loadOlder).not.toHaveBeenCalled()

    const msgEl = container.querySelector<HTMLElement>('[data-pact-message-id]')!
    vi.spyOn(transcript, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 600,
      left: 0,
      right: 900,
      width: 900,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })
    const msgRectSpy = vi.spyOn(msgEl, 'getBoundingClientRect').mockReturnValue({
      top: 40,
      bottom: 140,
      left: 0,
      right: 900,
      width: 900,
      height: 100,
      x: 0,
      y: 40,
      toJSON: () => ({}),
    })

    // Reset scrollTop to bottom, then simulate fast OverlayScrollbars track click (pointerup BEFORE scroll).
    const fakeScrollbar = document.createElement('div')
    fakeScrollbar.className = 'os-scrollbar'
    host.appendChild(fakeScrollbar)
    await act(async () => {
      transcript.scrollTop = 2400
      fireEvent.scroll(transcript)
      fireEvent.pointerDown(fakeScrollbar, { button: 0, pointerType: 'mouse' })
      fireEvent.pointerUp(window)
      transcript.scrollTop = 400
      fireEvent.scroll(transcript)
    })
    expect(getByRole('button', { name: 'Scroll to bottom' })).toBeTruthy()
    expect(props.history.loadOlder).toHaveBeenCalled()

    // Continuous scrollbar thumb drag down to bottom and back up WITHOUT pointerup must stay admitted.
    await act(async () => {
      fireEvent.pointerDown(fakeScrollbar, { button: 0, pointerType: 'mouse' })
      transcript.scrollTop = 2400
      fireEvent.scroll(transcript)
    })
    expect(queryByRole('button', { name: 'Scroll to bottom' })).toBeNull()
    await act(async () => {
      transcript.scrollTop = 1000
      fireEvent.scroll(transcript)
      fireEvent.pointerUp(window)
    })
    expect(getByRole('button', { name: 'Scroll to bottom' })).toBeTruthy()
    fakeScrollbar.remove()

    // Margin pointerdown inside transcript viewport (offsetX < clientWidth) protects active selection mid-drag.
    const textNode = msgEl.querySelector('[data-pact-message-content]')!.firstChild!
    const range = document.createRange()
    range.selectNodeContents(textNode)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    const removeAllRangesSpy = vi.spyOn(selection, 'removeAllRanges')
    msgRectSpy.mockReturnValue({
      top: -300,
      bottom: -200,
      left: 0,
      right: 900,
      width: 900,
      height: 100,
      x: 0,
      y: -300,
      toJSON: () => ({}),
    })

    await act(async () => {
      const marginDown = new MouseEvent('pointerdown', { bubbles: true, button: 0 })
      Object.defineProperty(marginDown, 'offsetX', { value: 20 })
      Object.defineProperty(marginDown, 'offsetY', { value: 50 })
      transcript.dispatchEvent(marginDown)
      transcript.scrollTop = 600
      fireEvent.scroll(transcript)
    })
    expect(removeAllRangesSpy).not.toHaveBeenCalled()
  })
})

describe('buildTurnFooterPlacements & transcriptRowSpacing foreign fanout boundaries', () => {
  it('R01/R02: keeps Turn B footer attached to Batch B and separates adjacent foreign-parentRunId cards with pb-6', () => {
    const sessionId = crypto.randomUUID()
    const createdAt = '2026-12-24T03:00:00.000Z'
    const turnBUserId = crypto.randomUUID()
    const turnBRunId = crypto.randomUUID()
    const turnARunId = crypto.randomUUID()
    const turnAUserId = crypto.randomUUID()
    const batchBId = crypto.randomUUID()
    const batchAId = crypto.randomUUID()

    const leadMsg = {
      id: crypto.randomUUID(),
      sessionId,
      runId: turnBRunId,
      replyToMessageId: turnBUserId,
      role: 'assistant' as const,
      agentId: 'claude' as const,
      roleId: LEAD_ROLE_ID,
      content: 'Dispatching Batch B.',
      contentRevision: 1,
      state: 'complete' as const,
      sequence: 10,
      createdAt,
      updatedAt: createdAt,
    }
    const leadRun: AgentRun = {
      id: turnBRunId,
      sessionId,
      userMessageId: turnBUserId,
      responseMessageId: leadMsg.id,
      agentId: 'claude',
      roleId: LEAD_ROLE_ID,
      status: 'completed',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      contextMode: 'incremental_handoff',
      createdAt,
      updatedAt: createdAt,
    }
    const rows = [
      { key: `message:${leadMsg.id}`, message: leadMsg, run: undefined },
      {
        key: `fanout:${batchBId}`,
        message: undefined,
        run: undefined,
        fanout: {
          batchId: batchBId,
          parentRunId: turnBRunId,
          rootUserMessageId: turnBUserId,
          entries: [{ key: 'b-1' }],
        },
      },
      {
        key: `fanout:${batchAId}`,
        message: undefined,
        run: undefined,
        fanout: {
          batchId: batchAId,
          parentRunId: turnARunId,
          rootUserMessageId: turnAUserId,
          entries: [{ key: 'a-1' }],
        },
      },
    ]
    const runsById = new Map<string, AgentRun>([[leadRun.id, leadRun]])
    const placements = buildTurnFooterPlacements(rows, runsById)

    expect(placements[0]!.turnKey).toBe(rows[0]!.key)
    expect(placements[1]!.turnKey).toBe(rows[0]!.key)
    expect(placements[1]!.hasBottomHoverActions).toBe(true)
    expect(placements[1]!.footerMessage?.id).toBe(leadMsg.id)
    expect(placements[2]!.turnKey).toBeUndefined()
    expect(placements[2]!.footerMessage).toBeUndefined()
    expect(placements[2]!.hasBottomHoverActions).toBe(false)

    // Foreign-parentRunId cards must separate with pb-6 instead of fusing into pb-2.
    expect(transcriptRowSpacing(rows[1]!, rows[2], runsById, placements[1])).toBe('pb-6')
    // Same-parentRunId peer cards remain tightly grouped with pb-2.
    const sameParentPeer = {
      ...rows[2]!,
      fanout: {
        batchId: batchAId,
        entries: [{ key: 'a-1' }],
        parentRunId: turnBRunId,
        rootUserMessageId: turnBUserId,
      },
    }
    expect(transcriptRowSpacing(rows[1]!, sameParentPeer, runsById, placements[1])).toBe('pb-2')

    // Foreign direct batch (no parentRunId, mismatched rootUserMessageId) also flushes Turn B.
    const directForeignRows = [
      rows[0]!,
      rows[1]!,
      {
        key: `fanout:${crypto.randomUUID()}`,
        message: undefined,
        run: undefined,
        fanout: {
          batchId: crypto.randomUUID(),
          rootUserMessageId: turnAUserId,
          entries: [{ key: 'd-1' }],
        },
      },
    ]
    const directPlacements = buildTurnFooterPlacements(directForeignRows, runsById)
    expect(directPlacements[1]!.footerMessage?.id).toBe(leadMsg.id)
    expect(directPlacements[2]!.footerMessage).toBeUndefined()
    expect(directPlacements[2]!.turnKey).toBeUndefined()
    expect(
      transcriptRowSpacing(
        directForeignRows[1]!,
        directForeignRows[2],
        runsById,
        directPlacements[1],
      ),
    ).toBe('pb-6')

    // Two direct batches with distinct rootUserMessageId also separate with pb-6.
    const directPairA = {
      key: `fanout:${crypto.randomUUID()}`,
      message: undefined,
      run: undefined,
      fanout: {
        batchId: crypto.randomUUID(),
        rootUserMessageId: turnBUserId,
        entries: [{ key: 'da-1' }],
      },
    }
    const directPairB = {
      key: `fanout:${crypto.randomUUID()}`,
      message: undefined,
      run: undefined,
      fanout: {
        batchId: crypto.randomUUID(),
        rootUserMessageId: turnAUserId,
        entries: [{ key: 'db-1' }],
      },
    }
    expect(transcriptRowSpacing(directPairA, directPairB, runsById)).toBe('pb-6')

    // FanoutB followed by a foreign standalone specialist separates with pb-6.
    const foreignStandaloneSpecRow = {
      key: 'spec:foreign',
      message: undefined,
      run: {
        ...leadRun,
        id: crypto.randomUUID(),
        userMessageId: turnAUserId,
        roleId: 'role-perf',
        delegationId: crypto.randomUUID(),
      },
    }
    expect(transcriptRowSpacing(rows[1]!, foreignStandaloneSpecRow, runsById)).toBe('pb-6')

    // ownerMessage without runId still flushes before a foreign fanout that has parentRunId set.
    const noRunIdLeadMsg = {
      ...leadMsg,
      id: crypto.randomUUID(),
      runId: undefined,
      replyToMessageId: turnBUserId,
    }
    const noRunIdRows = [
      { key: `message:${noRunIdLeadMsg.id}`, message: noRunIdLeadMsg, run: undefined },
      rows[2]!,
    ]
    const noRunIdPlacements = buildTurnFooterPlacements(noRunIdRows, runsById)
    expect(noRunIdPlacements[0]!.hasBottomHoverActions).toBe(true)
    expect(noRunIdPlacements[1]!.footerMessage).toBeUndefined()
    expect(noRunIdPlacements[1]!.turnKey).toBeUndefined()

    // Standalone specialist message whose runId is absent from runsById falls back to replyToMessageId.
    const missingRunSpecMsg = {
      ...leadMsg,
      id: crypto.randomUUID(),
      runId: crypto.randomUUID(),
      roleId: 'role-perf',
      delegationId: crypto.randomUUID(),
      replyToMessageId: turnAUserId,
    }
    const missingRunRows = [
      rows[0]!,
      { key: `message:${missingRunSpecMsg.id}`, message: missingRunSpecMsg, run: undefined },
    ]
    const missingRunPlacements = buildTurnFooterPlacements(missingRunRows, runsById)
    expect(missingRunPlacements[0]!.hasBottomHoverActions).toBe(true)
    expect(missingRunPlacements[1]!.footerMessage).toBeUndefined()
    expect(missingRunPlacements[1]!.turnKey).toBeUndefined()

    // R04: Standalone delegated specialist row with a foreign parentRunId (same rootUserMessageId)
    // must flush the later Lead hop's footer and separate from different-parent peer rows with pb-6.
    const foreignParentSpecRow = {
      key: `reply:${turnBUserId}:agy:${crypto.randomUUID()}`,
      message: undefined,
      parentRunId: turnARunId,
      run: {
        ...leadRun,
        id: crypto.randomUUID(),
        userMessageId: turnBUserId,
        roleId: 'role-reviewer',
        delegationId: crypto.randomUUID(),
        status: 'failed' as const,
      },
    }
    const sameParentSpecRow = {
      key: `reply:${turnBUserId}:codex:${crypto.randomUUID()}`,
      message: undefined,
      parentRunId: turnBRunId,
      run: {
        ...leadRun,
        id: crypto.randomUUID(),
        userMessageId: turnBUserId,
        roleId: 'role-backend',
        delegationId: crypto.randomUUID(),
        status: 'completed' as const,
      },
    }
    const sameRootForeignParentPlacements = buildTurnFooterPlacements(
      [rows[0]!, foreignParentSpecRow],
      runsById,
    )
    expect(sameRootForeignParentPlacements[0]!.hasBottomHoverActions).toBe(true)
    expect(sameRootForeignParentPlacements[1]!.footerMessage).toBeUndefined()
    expect(sameRootForeignParentPlacements[1]!.turnKey).toBeUndefined()
    expect(transcriptRowSpacing(sameParentSpecRow, foreignParentSpecRow, runsById)).toBe('pb-6')
    expect(
      transcriptRowSpacing(
        sameParentSpecRow,
        { ...foreignParentSpecRow, parentRunId: turnBRunId },
        runsById,
      ),
    ).toBe('pb-2')
  })

  it.each(['claude', 'codex', 'agy'] as const)(
    'R01/R02/R03 (%s): preserves exact DOM identity of article, bubble, crest, live bar, and spinner SVG from preparing -> reasoning -> streaming and retires empty spinner on pure-text streaming',
    (agentId) => {
      const base = fixture()
      const sessionId = base.session.id
      const userMessageId = crypto.randomUUID()
      const replyMessageId = crypto.randomUUID()
      const runId = crypto.randomUUID()
      const createdAt = '2026-12-24T12:00:00.000Z'

      const makeBaseSnapshot = (
        overrides: Partial<NonNullable<typeof base.snapshot>>,
      ): NonNullable<typeof base.snapshot> => ({
        ...base.snapshot!,
        ...overrides,
      })

      const userMessage = {
        id: userMessageId,
        sessionId,
        role: 'user' as const,
        content: `Check zero remount for ${agentId}`,
        contentRevision: 0,
        state: 'complete' as const,
        sequence: 1,
        createdAt,
        updatedAt: createdAt,
      }
      const preparingRun = {
        contextMode: 'incremental_handoff' as const,
        id: runId,
        sessionId,
        userMessageId,
        agentId,
        roleId: LEAD_ROLE_ID,
        status: 'starting' as const,
        preparing: true as const,
        attemptCount: 1,
        settingsRevision: 1,
        model: null,
        effort: null,
        createdAt,
        updatedAt: createdAt,
      }
      const sessionForAgent = {
        ...base.session,
        settings: {
          ...base.session.settings,
          lead: { ...base.session.settings.lead, agentId },
        },
      }

      // Phase 1: started.patch (!message, preparing=true)
      const view = render(
        <ConversationView
          {...base}
          session={sessionForAgent}
          snapshot={makeBaseSnapshot({
            messages: [userMessage],
            runs: [preparingRun],
            activities: [],
          })}
        />,
      )
      const article1 = view.container.querySelector(`article[data-pact-speaker="${agentId}"]`)
      const bubble1 = article1?.querySelector('[data-pact-message-bubble]')
      const crest1 = bubble1?.querySelector('span')
      const liveBar1 = article1?.querySelector('[data-pact-live-activity-bar]')
      const spinnerSvg1 = liveBar1?.querySelector('svg.session-activity-spin')
      expect(article1).not.toBeNull()
      expect(bubble1).not.toBeNull()
      expect(crest1).not.toBeNull()
      expect(liveBar1).not.toBeNull()
      expect(spinnerSvg1).not.toBeNull()
      expect(liveBar1!.textContent).toContain('Preparing')
      expect(
        bubble1!.compareDocumentPosition(liveBar1!) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy()

      // Phase 2: reasoning activity arrives (!message, canExpand flips false -> true)
      const reasoningActivity = {
        id: crypto.randomUUID(),
        sessionId,
        runId,
        agentId,
        nativeId: 'reason-1',
        kind: 'reasoning' as const,
        title: 'Reasoning',
        detail: 'Inspecting reply shell',
        detailRevision: 0,
        status: 'running' as const,
        sequence: 0,
        segmentOrdinal: 0,
        createdAt,
        updatedAt: createdAt,
      }
      const runningRun = {
        ...preparingRun,
        status: 'running' as const,
        preparing: undefined,
        dispatchPhase: 'accepted' as const,
      }
      view.rerender(
        <ConversationView
          {...base}
          session={sessionForAgent}
          snapshot={makeBaseSnapshot({
            messages: [userMessage],
            runs: [runningRun],
            activities: [reasoningActivity],
          })}
        />,
      )
      const article2 = view.container.querySelector(`article[data-pact-speaker="${agentId}"]`)
      const bubble2 = article2?.querySelector('[data-pact-message-bubble]')
      const crest2 = bubble2?.querySelector('span')
      const liveBar2 = article2?.querySelector('[data-pact-live-activity-bar]')
      const spinnerSvg2 = liveBar2?.querySelector('svg.session-activity-spin')
      expect(article2).toBe(article1)
      expect(bubble2).toBe(bubble1)
      expect(crest2).toBe(crest1)
      expect(liveBar2).toBe(liveBar1)
      expect(spinnerSvg2).toBe(spinnerSvg1)

      // Phase 3: first streaming text.delta mounts assistant message alongside active reasoning
      const streamingMessage = {
        id: replyMessageId,
        sessionId,
        runId,
        replyToMessageId: userMessageId,
        role: 'assistant' as const,
        agentId,
        roleId: LEAD_ROLE_ID,
        content: 'Here is the streamed reply.',
        contentRevision: 1,
        state: 'streaming' as const,
        sequence: 2,
        createdAt,
        updatedAt: createdAt,
      }
      view.rerender(
        <ConversationView
          {...base}
          session={sessionForAgent}
          snapshot={makeBaseSnapshot({
            messages: [userMessage, streamingMessage],
            runs: [{ ...runningRun, responseMessageId: replyMessageId }],
            activities: [reasoningActivity],
          })}
        />,
      )
      const article3 = view.container.querySelector(`article[data-pact-speaker="${agentId}"]`)
      const bubble3 = article3?.querySelector('[data-pact-message-bubble]')
      const crest3 = bubble3?.querySelector('span')
      const liveBar3 = article3?.querySelector('[data-pact-live-activity-bar]')
      const spinnerSvg3 = liveBar3?.querySelector('svg.session-activity-spin')
      expect(article3).toBe(article1)
      expect(bubble3).toBe(bubble1)
      expect(crest3).toBe(crest1)
      expect(liveBar3).toBe(liveBar1)
      expect(spinnerSvg3).toBe(spinnerSvg1)

      // Phase 4: pure-text streaming (0 activities) retires empty "Working" spinner once visible
      // prose is rendered, while keeping it visible when content only holds hidden protocol prefix.
      view.rerender(
        <ConversationView
          {...base}
          session={sessionForAgent}
          snapshot={makeBaseSnapshot({
            messages: [
              userMessage,
              { ...streamingMessage, content: '<pact_out', contentRevision: 2 },
            ],
            runs: [{ ...runningRun, responseMessageId: replyMessageId }],
            activities: [],
          })}
        />,
      )
      expect(article3?.querySelector('[data-pact-live-activity-bar]')).not.toBeNull()

      view.rerender(
        <ConversationView
          {...base}
          session={sessionForAgent}
          snapshot={makeBaseSnapshot({
            messages: [userMessage, streamingMessage],
            runs: [{ ...runningRun, responseMessageId: replyMessageId }],
            activities: [],
          })}
        />,
      )
      expect(article3?.querySelector('[data-pact-live-activity-bar]')).toBeNull()
    },
  )
})

describe('virtual scroll state machine review regression guards (F1/F3)', () => {
  it('F1: async selectionchange from focusProjectionRange does not cancel comment navigation target_converge', async () => {
    virtualState.interactive = true
    window.getSelection()?.removeAllRanges()
    const props = fixture()
    const targetMessage = {
      id: crypto.randomUUID(),
      sessionId: props.session.id,
      role: 'assistant' as const,
      agentId: 'claude' as const,
      content: 'Anchored quote paragraph for target convergence verification.',
      contentRevision: 0,
      state: 'complete' as const,
      sequence: 5,
      createdAt: props.session.createdAt,
      updatedAt: props.session.updatedAt,
    }
    props.snapshot!.messages = [
      ...Array.from({ length: 5 }, (_, sequence) => ({
        id: crypto.randomUUID(),
        sessionId: props.session.id,
        role: sequence % 2 === 0 ? ('user' as const) : ('assistant' as const),
        content: `Lead-in message ${sequence}`,
        contentRevision: 0,
        state: 'complete' as const,
        sequence,
        createdAt: props.session.createdAt,
        updatedAt: props.session.updatedAt,
      })),
      targetMessage,
    ]
    props.history.window = {
      ...props.history.window!,
      view: { ...props.snapshot!, messages: props.snapshot!.messages },
      hasOlder: false,
      hasNewer: false,
      sourceMessageId: targetMessage.id,
    }

    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      frames.push(cb)
      return frames.length
    })
    const cancelRaf = vi.fn<(id: number) => void>()
    vi.stubGlobal('cancelAnimationFrame', cancelRaf)

    const view = render(<ConversationView {...props} />)
    const transcript = view.container.querySelector<HTMLElement>('[data-pact-transcript]')!
    Object.defineProperties(transcript, {
      scrollHeight: { configurable: true, value: 3000 },
      clientHeight: { configurable: true, value: 600 },
    })
    vi.spyOn(transcript, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 900, 600))
    const rangeRectSpy = vi
      .spyOn(Range.prototype, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 460, 220, 24))
    try {
      view.rerender(
        <ConversationView
          {...props}
          messageNavigation={{
            navigationId: 'f1-comment-converge',
            messageId: targetMessage.id,
            startOffset: 0,
            endOffset: 14,
            textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
          }}
        />,
      )
      // Simulate the browser's async selectionchange queued by focusProjectionRange().
      const cancelsBeforeSelectionChange = cancelRaf.mock.calls.length
      await act(async () => {
        document.dispatchEvent(new Event('selectionchange'))
      })
      expect(cancelRaf.mock.calls.length).toBe(cancelsBeforeSelectionChange)
      expect(frames.length).toBeGreaterThan(0)
      const topBeforeConverge = transcript.scrollTop
      // Simulate a 140px layout shift before Frame 1 so converge() must write a corrected scrollTop.
      rangeRectSpy.mockReturnValue(new DOMRect(0, 440, 220, 24))
      await act(async () => {
        const pending = frames.splice(0, frames.length)
        for (const cb of pending) cb(performance.now())
      })
      expect(transcript.scrollTop).toBeGreaterThan(topBeforeConverge + 100)
    } finally {
      rangeRectSpy.mockRestore()
      window.getSelection()?.removeAllRanges()
    }
  })

  it('F3: resolving a delayed loadOlder after entering follow_tail never hijacks viewport back to older history', async () => {
    virtualState.interactive = true
    const props = fixture()
    const initialMessages = Array.from({ length: 15 }, (_, idx) => ({
      id: crypto.randomUUID(),
      sessionId: props.session.id,
      role: 'system' as const,
      content: `Resident message ${idx + 10}`,
      contentRevision: 0,
      state: 'complete' as const,
      sequence: idx + 10,
      createdAt: props.session.createdAt,
      updatedAt: props.session.updatedAt,
    }))
    let resolveLoadOlder!: () => void
    const loadOlder = vi.fn<() => Promise<void>>(
      () =>
        new Promise<void>((resolve) => {
          resolveLoadOlder = resolve
        }),
    )
    props.snapshot!.messages = initialMessages
    props.history = {
      ...props.history,
      loadOlder,
      window: {
        ...props.history.window!,
        view: { ...props.snapshot!, messages: initialMessages },
        hasOlder: true,
        hasNewer: false,
      },
    }

    const view = render(<ConversationView {...props} />)
    const transcript = view.container.querySelector<HTMLElement>('[data-pact-transcript]')!
    Object.defineProperties(transcript, {
      scrollHeight: { configurable: true, writable: true, value: 3000 },
      clientHeight: { configurable: true, value: 600 },
    })
    vi.spyOn(transcript, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 900, 600))

    // 1. User wheels up to top so row 0 mounts, then triggers delayed loadOlder.
    await act(async () => {
      fireEvent.wheel(transcript, { deltaY: -120 })
      transcript.scrollTop = 0
      fireEvent.scroll(transcript)
    })
    const firstRow = view.container.querySelector<HTMLElement>(
      `[data-pact-message-id="${initialMessages[0]!.id}"]`,
    )!
    expect(firstRow).toBeTruthy()
    vi.spyOn(firstRow, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 20, 900, 100))
    await act(async () => {
      fireEvent.wheel(transcript, { deltaY: -120 })
    })
    expect(loadOlder).toHaveBeenCalledOnce()

    // 2. Before loadOlder resolves, user wheels down back to bottom (re-entering follow_tail).
    await act(async () => {
      fireEvent.wheel(transcript, { deltaY: 2400 })
      transcript.scrollTop = 2400
      fireEvent.scroll(transcript)
    })
    expect(transcript.scrollTop).toBe(2400)

    // 3. Delayed loadOlder commits 5 older messages at head -> viewport stays pinned at bottom!
    const olderMessages = Array.from({ length: 5 }, (_, idx) => ({
      id: crypto.randomUUID(),
      sessionId: props.session.id,
      role: 'system' as const,
      content: `Older prepended message ${idx + 5}`,
      contentRevision: 0,
      state: 'complete' as const,
      sequence: idx + 5,
      createdAt: props.session.createdAt,
      updatedAt: props.session.updatedAt,
    }))
    const mergedMessages = [...olderMessages, ...initialMessages]
    Object.defineProperty(transcript, 'scrollHeight', {
      configurable: true,
      writable: true,
      value: 3500,
    })
    await act(async () => {
      resolveLoadOlder()
      await Promise.resolve()
      view.rerender(
        <ConversationView
          {...props}
          snapshot={{ ...props.snapshot!, messages: mergedMessages }}
          history={{
            ...props.history,
            loadingPage: false,
            window: {
              ...props.history.window!,
              view: { ...props.snapshot!, messages: mergedMessages },
              hasOlder: true,
              hasNewer: false,
            },
          }}
        />,
      )
    })
    expect(transcript.scrollTop).toBeGreaterThanOrEqual(2900)
  })

  it('Stage 2 (Record C / R10 / R11): jumpToTimelineTurn defers protectReading until aligning, wheel during waiting cancels matching targetMessageId, pageError preserves reading protection, and bodyResync/warmUnverified gate waits until cleared', async () => {
    virtualState.interactive = true
    const props = fixture()
    const offscreenTurnId = crypto.randomUUID()
    const residentMessages = Array.from({ length: 6 }, (_, idx) => ({
      id: crypto.randomUUID(),
      sessionId: props.session.id,
      role: idx % 2 === 0 ? ('user' as const) : ('assistant' as const),
      agentId: idx % 2 === 0 ? undefined : ('claude' as const),
      content: `Resident turn message ${idx + 10}`,
      contentRevision: 0,
      state: 'complete' as const,
      sequence: idx + 10,
      createdAt: props.session.createdAt,
      updatedAt: props.session.updatedAt,
    }))
    const residentTurnId = residentMessages[0]!.id
    const latestTurnId = residentMessages[4]!.id
    const protectReading =
      vi.fn<ComponentProps<typeof ConversationView>['history']['protectReading']>()
    const ensureMessage = vi
      .fn<ComponentProps<typeof ConversationView>['history']['ensureMessage']>()
      .mockResolvedValue(undefined)
    const cancelNavigation = vi.fn<NonNullable<typeof props.history.cancelNavigation>>()
    props.snapshot!.messages = residentMessages
    props.history = {
      ...props.history,
      protectReading,
      ensureMessage,
      cancelNavigation,
      window: {
        ...props.history.window!,
        view: { ...props.snapshot!, messages: residentMessages },
        hasOlder: true,
        hasNewer: false,
      },
    }

    const basePact = composerBridgeFixture()
    vi.stubGlobal('pact', {
      ...basePact,
      getConversation: vi.fn<DesktopBridge['getConversation']>(async (input) => {
        if (input.scope === 'timeline') {
          return {
            ok: true,
            value: {
              scope: 'timeline',
              sessionId: props.session.id,
              observation: props.snapshot!.observation,
              hasOlderTurns: false,
              turns: [
                {
                  userMessageId: offscreenTurnId,
                  sequence: 1,
                  createdAt: props.session.createdAt,
                  promptPreview: 'Older offscreen turn',
                  promptKind: 'text',
                  replyState: 'complete',
                },
                {
                  userMessageId: residentTurnId,
                  sequence: 10,
                  createdAt: props.session.createdAt,
                  promptPreview: 'Resident mid turn',
                  promptKind: 'text',
                  replyState: 'complete',
                },
                {
                  userMessageId: latestTurnId,
                  sequence: 14,
                  createdAt: props.session.createdAt,
                  promptPreview: 'Latest turn',
                  promptKind: 'text',
                  replyState: 'complete',
                },
              ],
            } satisfies Extract<ConversationPage, { scope: 'timeline' }>,
          }
        }
        return { ok: false, error: { code: 'VALIDATION', message: 'Unexpected scope' } }
      }),
    })

    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.hasAttribute('data-pact-transcript')) return new DOMRect(200, 48, 980, 548)
        if (this.parentElement?.hasAttribute('data-pact-transcript')) {
          return new DOMRect(280, 48, 820, 548)
        }
        if (this.hasAttribute('data-pact-turn-timeline')) return new DOMRect(200, 48, 28, 548)
        if (this.hasAttribute('data-pact-timeline-dot')) return new DOMRect(200, 320, 28, 11)
        return new DOMRect(0, 120, 820, 100)
      })
    const clientHeightSpy = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockImplementation(function (this: HTMLElement) {
        if (
          this.hasAttribute('data-pact-turn-timeline') ||
          this.hasAttribute('data-pact-transcript')
        ) {
          return 548
        }
        return 100
      })
    try {
      const view = render(<ConversationView {...props} />)
      const transcript = view.container.querySelector<HTMLElement>('[data-pact-transcript]')!
      Object.defineProperty(transcript, 'scrollHeight', { configurable: true, value: 2400 })

      await waitFor(() => {
        expect(view.container.querySelectorAll('[data-pact-timeline-dot]').length).toBe(3)
      })
      const dots = () =>
        view.container.querySelectorAll<HTMLButtonElement>('[data-pact-timeline-dot]')

      // 1. Clicking offscreen turn 1 enters waiting phase: calls ensureMessage WITHOUT calling protectReading yet.
      protectReading.mockClear()
      cancelNavigation.mockClear()
      fireEvent.click(dots()[0]!)
      expect(ensureMessage).toHaveBeenCalledWith(offscreenTurnId, { historicalSource: false })
      expect(protectReading).not.toHaveBeenCalledWith(offscreenTurnId)

      // 2. User wheel while waiting cancels matching targetMessageId (Record C fix).
      fireEvent.wheel(transcript, { deltaY: -120 })
      expect(cancelNavigation).toHaveBeenCalledWith({ targetMessageId: offscreenTurnId })

      // 3. Clicking offscreen turn 1 again and receiving pageError must NOT call protectReading(undefined) (R10).
      protectReading.mockClear()
      fireEvent.click(dots()[0]!)
      expect(protectReading).not.toHaveBeenCalled()
      view.rerender(
        <ConversationView
          {...props}
          history={{
            ...props.history,
            loadingPage: false,
            pageError: 'Failed to load page',
          }}
        />,
      )
      expect(protectReading).not.toHaveBeenCalledWith(undefined)

      // 4. R11 + F3: Clicking resident turn while warmUnverified/bodyResync is true stays in waiting;
      // if pageError arrives while blocked, waiting retires cleanly (no zombie jump when later cleared).
      protectReading.mockClear()
      view.rerender(
        <ConversationView
          {...props}
          history={{
            ...props.history,
            warmUnverified: true,
            window: {
              ...props.history.window!,
              messageMeta: {
                [residentTurnId]: { hasComments: false, bodyResync: true },
              },
            },
          }}
        />,
      )
      fireEvent.click(dots()[1]!)
      expect(protectReading).not.toHaveBeenCalledWith(residentTurnId)
      view.rerender(
        <ConversationView
          {...props}
          history={{
            ...props.history,
            loadingPage: false,
            pageError: 'Failed to verify warm window',
            warmUnverified: true,
            window: {
              ...props.history.window!,
              messageMeta: {
                [residentTurnId]: { hasComments: false, bodyResync: true },
              },
            },
          }}
        />,
      )
      // Once warmUnverified/bodyResync clears after error, the failed jump must NOT zombie-fire!
      view.rerender(
        <ConversationView
          {...props}
          history={{
            ...props.history,
            loadingPage: false,
            pageError: undefined,
            warmUnverified: false,
            window: {
              ...props.history.window!,
              messageMeta: {},
            },
          }}
        />,
      )
      expect(protectReading).not.toHaveBeenCalledWith(residentTurnId)

      // 5. F2: Pointer drag-selection on message text during waiting preserves requestedResponse (still cancellable on wheel).
      cancelNavigation.mockClear()
      fireEvent.click(dots()[0]!)
      const messageContent = view.container.querySelector<HTMLElement>(
        '[data-pact-message-content]',
      )!
      fireEvent.pointerDown(messageContent, { button: 0, pointerType: 'mouse' })
      const dragRange = document.createRange()
      dragRange.selectNodeContents(messageContent)
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(dragRange)
      await act(async () => {
        document.dispatchEvent(new Event('selectionchange'))
      })
      fireEvent.pointerUp(window)
      selection.removeAllRanges()
      expect(cancelNavigation).not.toHaveBeenCalled()
      fireEvent.wheel(transcript, { deltaY: -120 })
      expect(cancelNavigation).toHaveBeenCalledWith({ targetMessageId: offscreenTurnId })

      // 6. F1: Clicking a resident verified Turn Timeline turn aligns immediately even if background loadingPage is true.
      protectReading.mockClear()
      view.rerender(
        <ConversationView
          {...props}
          history={{
            ...props.history,
            loadingPage: true,
            warmUnverified: false,
            window: {
              ...props.history.window!,
              messageMeta: {},
            },
          }}
        />,
      )
      fireEvent.click(dots()[1]!)
      expect(protectReading).toHaveBeenCalledWith(residentTurnId)
    } finally {
      rectSpy.mockRestore()
      clientHeightSpy.mockRestore()
    }
  })

  it('Bug A regression: pointerDown + focusCapture on an inline button inside a tall bottom message does not yank scrollTop back to bottom before click', () => {
    virtualState.interactive = true
    const props = fixture()
    const messages = [
      {
        id: crypto.randomUUID(),
        sessionId: props.session.id,
        role: 'user' as const,
        content: 'Initial prompt',
        contentRevision: 0,
        state: 'complete' as const,
        sequence: 1,
        createdAt: props.session.createdAt,
        updatedAt: props.session.updatedAt,
      },
      {
        id: crypto.randomUUID(),
        sessionId: props.session.id,
        role: 'assistant' as const,
        agentId: 'claude' as const,
        content: 'Tall bottom reply with inline action buttons.',
        contentRevision: 0,
        state: 'complete' as const,
        sequence: 2,
        createdAt: props.session.createdAt,
        updatedAt: props.session.updatedAt,
      },
    ]
    props.snapshot!.messages = messages
    props.history = {
      ...props.history,
      window: {
        ...props.history.window!,
        view: { ...props.snapshot!, messages },
        hasOlder: false,
        hasNewer: false,
      },
    }

    const view = render(<ConversationView {...props} />)
    const transcript = view.container.querySelector<HTMLElement>('[data-pact-transcript]')!
    Object.defineProperties(transcript, {
      scrollHeight: { configurable: true, value: 3000 },
      clientHeight: { configurable: true, value: 600 },
    })

    // Simulate scrollIntoViewIfNeeded scrolling a tall bottom message up to reveal an inline button
    // while still in follow_tail, followed by pointerDown + focus before pointerUp/click.
    transcript.scrollTop = 900
    const copyButton = view.container.querySelector<HTMLButtonElement>(
      'article button[aria-label]',
    )!
    expect(copyButton).toBeTruthy()
    fireEvent.pointerDown(copyButton, { button: 0, pointerType: 'mouse' })
    fireEvent.focus(copyButton)
    expect(transcript.scrollTop).toBe(900)
    fireEvent.pointerUp(window)
  })

  it('Astra XHigh F2/F3: same-session incarnation update preserves reading position, and hiding with active gap restore calls protectReading', async () => {
    virtualState.interactive = true
    const props = fixture()
    const messages = Array.from({ length: 12 }, (_, idx) => ({
      id: crypto.randomUUID(),
      sessionId: props.session.id,
      role: idx % 2 === 0 ? ('user' as const) : ('assistant' as const),
      agentId: idx % 2 === 0 ? undefined : ('claude' as const),
      content: `Incarnation msg ${idx + 1}`,
      contentRevision: 0,
      state: 'complete' as const,
      sequence: idx + 1,
      createdAt: props.session.createdAt,
      updatedAt: props.session.updatedAt,
    }))
    const protectReading =
      vi.fn<ComponentProps<typeof ConversationView>['history']['protectReading']>()
    const cancelNavigation = vi.fn<NonNullable<typeof props.history.cancelNavigation>>()
    props.snapshot!.messages = messages
    props.history = {
      ...props.history,
      protectReading,
      cancelNavigation,
      window: {
        ...props.history.window!,
        view: { ...props.snapshot!, messages },
        hasOlder: true,
        hasNewer: false,
      },
    }

    const view = render(<ConversationView {...props} />)
    const transcript = view.container.querySelector<HTMLElement>('[data-pact-transcript]')!
    Object.defineProperties(transcript, {
      scrollHeight: { configurable: true, value: 3000 },
      clientHeight: { configurable: true, value: 600 },
    })

    // 1. Enter historical reading position at scrollTop=400.
    await act(async () => {
      fireEvent.wheel(transcript, { deltaY: -200 })
      transcript.scrollTop = 400
      fireEvent.scroll(transcript)
    })
    expect(transcript.scrollTop).toBe(400)

    // 2. F2: Same-session incarnation update (e.g. Utility restart + CONFLICT recovery) must NOT jump to bottom (2400)!
    const nextObs = { incarnation: 'inc-new-after-restart', sequence: 20 }
    view.rerender(
      <ConversationView
        {...props}
        snapshot={{ ...props.snapshot!, observation: nextObs, messages }}
        history={{
          ...props.history,
          window: {
            ...props.history.window!,
            view: { ...props.snapshot!, observation: nextObs, messages },
            hasOlder: true,
            hasNewer: false,
          },
        }}
      />,
    )
    expect(transcript.scrollTop).toBeLessThan(1000)

    // 3. F3: Trigger a history gap (historyResyncToken 0 -> 1) then hide view (Settings) before gap finishes ->
    // protectReading must be called with the active gap restore's messageId.
    const rowEl = view.container.querySelector<HTMLElement>('[data-pact-message-id]')!
    const expectedGapMessageId = rowEl.dataset.pactMessageId!
    vi.spyOn(transcript, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 900, 600))
    vi.spyOn(rowEl, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 80, 900, 100))
    protectReading.mockClear()
    view.rerender(
      <ConversationView
        {...props}
        snapshot={{ ...props.snapshot!, observation: nextObs, messages }}
        history={{
          ...props.history,
          historyResyncToken: 1,
          gapRecoveryPending: true,
          window: {
            ...props.history.window!,
            view: { ...props.snapshot!, observation: nextObs, messages },
            hasOlder: true,
            hasNewer: false,
          },
        }}
      />,
    )
    protectReading.mockClear()
    view.rerender(
      <ConversationView
        {...props}
        visible={false}
        snapshot={{ ...props.snapshot!, observation: nextObs, messages }}
        history={{
          ...props.history,
          historyResyncToken: 1,
          gapRecoveryPending: true,
          window: {
            ...props.history.window!,
            view: { ...props.snapshot!, observation: nextObs, messages },
            hasOlder: true,
            hasNewer: false,
          },
        }}
      />,
    )
    expect(protectReading).toHaveBeenCalledWith(expectedGapMessageId)
  })

  it('Astra XHigh Round 2 #1: prepend_older onFinish clears isPrependCommitting suppression so subsequent above-fold async row growth compensates without another parent render', async () => {
    virtualState.interactive = true
    const props = fixture()
    const makeMsg = (seq: number) => ({
      id: crypto.randomUUID(),
      sessionId: props.session.id,
      role: seq % 2 === 1 ? ('user' as const) : ('assistant' as const),
      agentId: seq % 2 === 1 ? undefined : ('claude' as const),
      content: `Prepend msg ${seq}`,
      contentRevision: 0,
      state: 'complete' as const,
      sequence: seq,
      createdAt: props.session.createdAt,
      updatedAt: props.session.updatedAt,
    })
    const initialMessages = Array.from({ length: 12 }, (_, idx) => makeMsg(idx + 11))
    const olderMessages = Array.from({ length: 10 }, (_, idx) => makeMsg(idx + 1))
    const olderGate = Promise.withResolvers<void>()
    const loadOlder = vi.fn<() => Promise<void>>(() => olderGate.promise)
    props.snapshot!.messages = initialMessages
    props.history = {
      ...props.history,
      loadOlder,
      window: {
        ...props.history.window!,
        view: { ...props.snapshot!, messages: initialMessages },
        hasOlder: true,
        hasNewer: false,
      },
    }

    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.hasAttribute('data-pact-transcript')) return new DOMRect(0, 0, 900, 600)
        const scrollTop = this.closest<HTMLElement>('[data-pact-transcript]')?.scrollTop ?? 0
        if (this.tagName === 'OL') return new DOMRect(0, -scrollTop, 900, 2200)
        const li = this.closest<HTMLElement>('li[data-index]')
        if (li) {
          const idx = Number(li.dataset.index)
          return new DOMRect(0, idx * 100 - scrollTop, 900, 100)
        }
        return new DOMRect(0, 0, 900, 100)
      })
    try {
      const view = render(<ConversationView {...props} />)
      const transcript = view.container.querySelector<HTMLElement>('[data-pact-transcript]')!
      Object.defineProperties(transcript, {
        scrollHeight: { configurable: true, value: 1200 },
        clientHeight: { configurable: true, value: 600 },
      })

      // Start at bottom, then scroll up near top to trigger loadOlder and capture PrependOlderAnchor.
      await act(async () => {
        transcript.scrollTop = 600
        fireEvent.scroll(transcript)
      })
      await act(async () => {
        fireEvent.wheel(transcript, { deltaY: -400 })
        transcript.scrollTop = 20
        fireEvent.scroll(transcript)
      })
      await waitFor(() => expect(loadOlder).toHaveBeenCalledTimes(1))

      // Commit the prepended older messages and resolve loadOlder; prepend_older restore finishes via onFinish.
      const combined = [...olderMessages, ...initialMessages]
      Object.defineProperty(transcript, 'scrollHeight', { configurable: true, value: 2200 })
      await act(async () => {
        view.rerender(
          <ConversationView
            {...props}
            snapshot={{ ...props.snapshot!, messages: combined }}
            history={{
              ...props.history,
              window: {
                ...props.history.window!,
                view: { ...props.snapshot!, messages: combined },
                hasOlder: false,
                hasNewer: false,
              },
            }}
          />,
        )
        olderGate.resolve()
      })
      await act(async () => {
        await new Promise((resolve) => window.setTimeout(resolve, 60))
      })

      // Without ANY additional parent render, an above-viewport mounted row growing +160px
      // MUST be compensated (not suppressed by leaked isPrependCommittingRef).
      const instance = virtualState.instance!
      expect(instance.shouldAdjustScrollPositionOnItemSizeChange).toBeDefined()
      const currentTop = Math.max(400, transcript.scrollTop)
      transcript.scrollTop = currentTop
      instance.scrollOffset = currentTop
      const aboveItem = {
        key: `message:${olderMessages[0]!.id}`,
        index: 0,
        start: 0,
        end: 100,
        size: 100,
        lane: 0,
      }
      instance.itemSizeCache.set(aboveItem.key, 100)
      const adjusted = instance.shouldAdjustScrollPositionOnItemSizeChange!(
        aboveItem,
        160,
        instance,
      )
      expect(adjusted).toBe(true)
    } finally {
      rectSpy.mockRestore()
    }
  })

  it('Astra XHigh Round 2 #2 & #3: explicitAroundTargetId blocks premature align across fail/succeed/supersede, and same-session incarnation change during aligning stays on target M', async () => {
    virtualState.interactive = true
    const props = fixture()
    const messages = Array.from({ length: 14 }, (_, idx) => ({
      id: crypto.randomUUID(),
      sessionId: props.session.id,
      role: idx % 2 === 0 ? ('user' as const) : ('assistant' as const),
      agentId: idx % 2 === 0 ? undefined : ('claude' as const),
      content: `Nav target msg ${idx + 1}`,
      contentRevision: 0,
      state: 'complete' as const,
      sequence: idx + 1,
      createdAt: props.session.createdAt,
      updatedAt: props.session.updatedAt,
    }))
    const anchorTurnId = messages[0]!.id
    const targetTurnId = messages[10]!.id
    const latestTurnId = messages[12]!.id
    const protectReading =
      vi.fn<ComponentProps<typeof ConversationView>['history']['protectReading']>()
    const ensureMessage = vi
      .fn<ComponentProps<typeof ConversationView>['history']['ensureMessage']>()
      .mockResolvedValue(undefined)
    props.snapshot!.messages = messages
    props.history = {
      ...props.history,
      protectReading,
      ensureMessage,
      window: {
        ...props.history.window!,
        view: { ...props.snapshot!, messages },
        hasOlder: false,
        hasNewer: false,
      },
    }
    vi.stubGlobal('pact', {
      ...composerBridgeFixture(),
      getConversation: vi
        .fn<DesktopBridge['getConversation']>()
        .mockImplementation(async (input) => {
          if (input.scope === 'timeline') {
            return {
              ok: true,
              value: {
                scope: 'timeline',
                sessionId: props.session.id,
                observation: props.snapshot!.observation,
                hasOlderTurns: false,
                turns: [
                  {
                    userMessageId: anchorTurnId,
                    sequence: 1,
                    createdAt: props.session.createdAt,
                    promptPreview: 'Turn X',
                    promptKind: 'text',
                    replyState: 'complete',
                  },
                  {
                    userMessageId: targetTurnId,
                    sequence: 11,
                    createdAt: props.session.createdAt,
                    promptPreview: 'Turn M',
                    promptKind: 'text',
                    replyState: 'complete',
                  },
                  {
                    userMessageId: latestTurnId,
                    sequence: 13,
                    createdAt: props.session.createdAt,
                    promptPreview: 'Turn Latest',
                    promptKind: 'text',
                    replyState: 'complete',
                  },
                ],
              } satisfies Extract<ConversationPage, { scope: 'timeline' }>,
            }
          }
          return { ok: false, error: { code: 'VALIDATION', message: 'Unexpected scope' } }
        }),
    })

    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.hasAttribute('data-pact-transcript')) return new DOMRect(200, 48, 980, 548)
        if (this.parentElement?.hasAttribute('data-pact-transcript')) {
          return new DOMRect(280, 48, 820, 548)
        }
        if (this.hasAttribute('data-pact-turn-timeline')) return new DOMRect(200, 48, 28, 548)
        if (this.hasAttribute('data-pact-timeline-dot')) return new DOMRect(200, 320, 28, 11)
        const li = this.closest<HTMLElement>('li[data-index]')
        if (li) {
          const idx = Number(li.dataset.index)
          const scrollTop = this.closest<HTMLElement>('[data-pact-transcript]')?.scrollTop ?? 0
          return new DOMRect(280, 48 + idx * 100 - scrollTop, 820, 100)
        }
        return new DOMRect(280, 120, 820, 100)
      })
    const clientHeightSpy = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockImplementation(function (this: HTMLElement) {
        if (
          this.hasAttribute('data-pact-turn-timeline') ||
          this.hasAttribute('data-pact-transcript')
        ) {
          return 548
        }
        return 100
      })

    try {
      const view = render(<ConversationView {...props} />)
      const transcript = view.container.querySelector<HTMLElement>('[data-pact-transcript]')!
      Object.defineProperty(transcript, 'scrollHeight', { configurable: true, value: 2400 })
      await waitFor(() => {
        expect(view.container.querySelectorAll('[data-pact-timeline-dot]').length).toBe(3)
      })
      const dots = () =>
        view.container.querySelectorAll<HTMLButtonElement>('[data-pact-timeline-dot]')

      // Start reading at message X (scrollTop = 0).
      await act(async () => {
        fireEvent.wheel(transcript, { deltaY: -400 })
        transcript.scrollTop = 0
        fireEvent.scroll(transcript)
      })

      // 1. Block premature align on resident verified target M while explicitAroundTargetId === M.
      protectReading.mockClear()
      view.rerender(
        <ConversationView
          {...props}
          history={{
            ...props.history,
            loadingPage: true,
            explicitAroundTargetId: targetTurnId,
          }}
        />,
      )
      fireEvent.click(dots()[1]!)
      expect(protectReading).not.toHaveBeenCalledWith(targetTurnId)
      expect(transcript.scrollTop).toBe(0)

      // 2. Terminal state (fail): explicitAroundTargetId clears with failedExplicitAroundTargetId === M & pageError ->
      // must NOT scroll or call protectReading(M).
      view.rerender(
        <ConversationView
          {...props}
          history={{
            ...props.history,
            loadingPage: false,
            explicitAroundTargetId: undefined,
            failedExplicitAroundTargetId: targetTurnId,
            pageError: 'Around failed',
          }}
        />,
      )
      expect(protectReading).not.toHaveBeenCalledWith(targetTurnId)
      expect(transcript.scrollTop).toBe(0)

      // 3. Terminal state (succeed): new jump blocked while explicitAroundTargetId === M, then clears cleanly -> aligns & protects M.
      view.rerender(
        <ConversationView
          {...props}
          history={{
            ...props.history,
            loadingPage: true,
            explicitAroundTargetId: targetTurnId,
            failedExplicitAroundTargetId: undefined,
            pageError: undefined,
          }}
        />,
      )
      fireEvent.click(dots()[1]!)
      expect(protectReading).not.toHaveBeenCalledWith(targetTurnId)

      // Hold rAF frames manually so we can test Finding #3 (same-session incarnation update during aligning)!
      const queuedFrames = new Map<number, FrameRequestCallback>()
      let nextRafId = 100
      const origRaf = window.requestAnimationFrame
      const origCancelRaf = window.cancelAnimationFrame
      const cancelledIds = new Set<number>()
      vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
        const id = nextRafId++
        queuedFrames.set(id, cb)
        return id
      })
      vi.stubGlobal('cancelAnimationFrame', (id: number) => {
        cancelledIds.add(id)
        queuedFrames.delete(id)
      })
      try {
        view.rerender(
          <ConversationView
            {...props}
            history={{
              ...props.history,
              loadingPage: false,
              explicitAroundTargetId: undefined,
              failedExplicitAroundTargetId: undefined,
              pageError: undefined,
            }}
          />,
        )
        expect(protectReading).toHaveBeenCalledWith(targetTurnId)
        expect(transcript.scrollTop).toBeGreaterThan(500)
        const preIncarnationIds = Array.from(queuedFrames.keys())
        expect(preIncarnationIds.length).toBeGreaterThan(0)

        // Finding #3: Same-session incarnation update installs a new page containing both X and M BEFORE rAF fires.
        // Old rAF must be cancelled, and viewport must stay on M (never pulled back to X at scrollTop=0)!
        const nextObs = { incarnation: 'inc-aligning-update', sequence: 20 }
        view.rerender(
          <ConversationView
            {...props}
            snapshot={{ ...props.snapshot!, observation: nextObs, messages }}
            history={{
              ...props.history,
              loadingPage: false,
              explicitAroundTargetId: undefined,
              failedExplicitAroundTargetId: undefined,
              pageError: undefined,
              window: {
                ...props.history.window!,
                view: { ...props.snapshot!, observation: nextObs, messages },
              },
            }}
          />,
        )
        for (const id of preIncarnationIds) {
          expect(cancelledIds.has(id)).toBe(true)
        }
        // Drain newly scheduled aligning rAFs and assert final position stays aligned to M (idx 10 -> ~972px, never 0).
        await act(async () => {
          for (let step = 0; step < 6 && queuedFrames.size > 0; step += 1) {
            const entries = Array.from(queuedFrames.entries())
            queuedFrames.clear()
            for (const [, cb] of entries) cb(performance.now())
          }
        })
        expect(transcript.scrollTop).toBeGreaterThan(500)
      } finally {
        vi.stubGlobal('requestAnimationFrame', origRaf)
        vi.stubGlobal('cancelAnimationFrame', origCancelRaf)
      }
    } finally {
      rectSpy.mockRestore()
      clientHeightSpy.mockRestore()
    }
  })

  it('folds mild LoopBreaker into LiveActivityBar even during prose-only active streaming, falls back to LoopBreakerBar when hasNewer is true, and avoids duplicate LiveActivityBar when empty assistant has workLogSummary', async () => {
    const bridge = composerBridgeFixture()
    const mildState = {
      status: 'warning' as const,
      autoPauseEnabled: false,
      escalated: false,
      reason: 'repeat_tool' as const,
      toolName: 'pnpm test',
      repeatCount: 3,
    }
    vi.stubGlobal('pact', bridge)

    const { props, run } = recordingFixture()
    delete run.workspaceChanges
    const activeRun: AgentRun = {
      ...run,
      status: 'running',
      dispatchPhase: 'accepted',
      nativeOutcome: undefined,
    }
    const userMsg = props.snapshot!.messages[0]!
    const streamingMsg = {
      id: '00000000-0000-4000-8000-000000000999',
      sessionId: userMsg.sessionId,
      role: 'assistant' as const,
      agentId: activeRun.agentId,
      replyToMessageId: userMsg.id,
      content: 'Streaming prose without any tool activities yet.',
      contentRevision: 1,
      state: 'streaming' as const,
      sequence: userMsg.sequence + 1,
      createdAt: activeRun.createdAt,
      updatedAt: activeRun.updatedAt,
      runId: activeRun.id,
    }
    const baseSnapshot = {
      ...props.snapshot!,
      runs: [activeRun],
      messages: [userMsg, streamingMsg],
      activities: [],
      nativeContexts: [],
      loopBreaker: mildState,
    }
    const baseWindow = {
      ...props.history.window!,
      view: baseSnapshot,
      latestRun: activeRun,
      hasNewer: false,
    }

    // 1. Active run streaming prose with 0 activities -> mild breaker folds inline into LiveActivityBar
    //    and hides Composer LoopBreakerBar (exactly 1 mild breaker rendered, zero double-hide).
    const view = render(
      <LocaleProvider>
        <ConversationView
          {...props}
          snapshot={baseSnapshot}
          history={{ ...props.history, window: baseWindow }}
        />
      </LocaleProvider>,
    )
    await waitFor(() => {
      const mildNodes = view.container.querySelectorAll(
        '[data-pact-loop-breaker="warning"][data-pact-loop-breaker-tier="mild"]',
      )
      expect(mildNodes.length).toBe(1)
    })
    expect(view.container.querySelector('[data-pact-live-activity-bar]')).not.toBeNull()

    // 2. When the user is viewing an older history window (hasNewer: true), mild breaker must NOT
    //    be double-hidden — it falls back to LoopBreakerBar above Composer.
    view.rerender(
      <LocaleProvider>
        <ConversationView
          {...props}
          snapshot={baseSnapshot}
          history={{ ...props.history, window: { ...baseWindow, hasNewer: true } }}
        />
      </LocaleProvider>,
    )
    await waitFor(() => {
      const mildNodes = view.container.querySelectorAll(
        '[data-pact-loop-breaker="warning"][data-pact-loop-breaker-tier="mild"]',
      )
      expect(mildNodes.length).toBe(1)
    })
    // In LoopBreakerBar fallback, the rendered mild warning lives outside LiveActivityBar.
    const fallbackNode = view.container.querySelector(
      '[data-pact-loop-breaker="warning"][data-pact-loop-breaker-tier="mild"]',
    )
    expect(fallbackNode?.closest('[data-pact-live-activity-bar]')).toBeNull()

    // 3. When activeRun has an empty-text assistant message carrying workLogSummary, activeRunHasMessage
    //    must match transcript-row-projection so no duplicate placeholder/LiveActivityBar is rendered.
    const emptyWorkLogMsg = { ...streamingMsg, content: '' }
    const emptyWorkLogSnapshot = {
      ...baseSnapshot,
      messages: [props.snapshot!.messages[0]!, emptyWorkLogMsg],
    }
    const emptyWorkLogWindow = {
      ...baseWindow,
      view: emptyWorkLogSnapshot,
      hasNewer: false,
      messageMeta: {
        ...baseWindow.messageMeta,
        [emptyWorkLogMsg.id]: {
          hasComments: false,
          workLogSummary: {
            segmentOrdinal: 0,
            toolSteps: 1,
            failedSteps: 0,
            interruptedSteps: 0,
            hasThinking: false,
            startedAt: activeRun.createdAt,
          },
        },
      },
    }
    view.rerender(
      <LocaleProvider>
        <ConversationView
          {...props}
          snapshot={emptyWorkLogSnapshot}
          history={{ ...props.history, window: emptyWorkLogWindow }}
        />
      </LocaleProvider>,
    )
    await waitFor(() => {
      expect(view.container.querySelectorAll('[data-pact-live-activity-bar]').length).toBe(1)
      expect(
        view.container.querySelectorAll(
          '[data-pact-loop-breaker="warning"][data-pact-loop-breaker-tier="mild"]',
        ).length,
      ).toBe(1)
    })
  })

  it('keeps Composer editable and Stop button enabled when sendTargetBlocked is true for an unavailable draft @mention', async () => {
    const { props, run } = recordingFixture()
    delete run.workspaceChanges
    const activeRun: AgentRun = {
      ...run,
      status: 'running',
      dispatchPhase: 'accepted',
      nativeOutcome: undefined,
    }
    const baseSnapshot = {
      ...props.snapshot!,
      runs: [activeRun],
      nativeContexts: [],
    }
    render(
      <LocaleProvider>
        <ConversationView
          {...props}
          composer="@advisor check this"
          agentActionsEnabled
          sendTargetBlocked
          snapshot={baseSnapshot}
          history={{
            ...props.history,
            window: { ...props.history.window!, view: baseSnapshot, latestRun: activeRun },
          }}
        />
      </LocaleProvider>,
    )
    const composer = screen.getByRole('combobox', { name: 'Message' })
    expect(composer.getAttribute('contenteditable')).toBe('true')
    const stopBtn = screen.getByRole<HTMLButtonElement>('button', { name: /Stop/u })
    expect(stopBtn.disabled).toBe(false)
    const sendBtn = screen.queryByRole<HTMLButtonElement>('button', { name: /^Send/u })
    expect(sendBtn?.disabled ?? true).toBe(true)
  })

  it.each<{
    readonly name: string
    readonly owner: 'claude' | 'agy'
    readonly reviewer: 'claude' | 'codex' | 'agy'
    readonly unreviewedCodeActor: 'claude' | 'agy'
  }>([
    {
      name: 'single-CLI claude',
      owner: 'claude',
      reviewer: 'claude',
      unreviewedCodeActor: 'claude',
    },
    {
      name: 'single-CLI agy',
      owner: 'agy',
      reviewer: 'agy',
      unreviewedCodeActor: 'agy',
    },
    {
      name: '3-CLI open mode',
      owner: 'claude',
      reviewer: 'codex',
      unreviewedCodeActor: 'agy',
    },
  ])(
    'renders /review hint without crashing for open-mode /plan task ($name)',
    async ({ owner, reviewer, unreviewedCodeActor }) => {
      const { task, run } = collaborationFixture()
      task.kind = 'plan'
      task.openMode = true
      task.stage = 'implement'
      task.owner = owner
      task.reviewer = reviewer
      task.actor = owner
      task.lastCodeActor = unreviewedCodeActor
      task.unreviewedCodeActor = unreviewedCodeActor
      const openProps = fixture()
      openProps.session.id = task.sessionId
      openProps.session.settings = {
        ...openProps.session.settings,
        lead: { agentId: owner, model: null, effort: null },
        roles: [defaultBuiltInSessionAdvisorRole(reviewer)],
      }
      openProps.snapshot!.sessionId = task.sessionId
      openProps.composer = '/review Audit the open-mode changes'
      vi.stubGlobal('pact', {
        ...composerBridgeFixture(),
        getConversation: vi.fn<DesktopBridge['getConversation']>().mockResolvedValue({
          ok: true,
          value: reportPage(task, { planSource: { runId: run.id, messageId: run.userMessageId } }),
        }),
      })
      const { unmount } = render(
        <LocaleProvider>
          <ConversationView {...openProps} />
        </LocaleProvider>,
      )
      expect(await screen.findByText('Chief Advisor reviews code.')).toBeDefined()
      unmount()
    },
  )

  it('closes mention popover and skips searchWorkspaceFiles when typing spaceless CJK after @Main in side chat', async () => {
    const searchWorkspaceFiles = vi.fn<NonNullable<DesktopBridge['searchWorkspaceFiles']>>(
      async (input) => ({
        ok: true,
        value: { query: input.query, hits: [], truncated: false, indexedFileCount: 0 },
      }),
    )
    vi.stubGlobal('pact', {
      ...composerBridgeFixture(),
      searchWorkspaceFiles,
    })
    const baseProps = fixture()
    baseProps.session.parentSessionId = 'parent-session-id'
    function Harness(): React.JSX.Element {
      const [composer, setComposer] = useState('让知晓')
      const [composerSkills, setComposerSkills] = useState(baseProps.composerSkills)
      const [composerMention, setComposerMention] = useState(baseProps.composerMention)
      return (
        <LocaleProvider>
          <ConversationView
            {...baseProps}
            composer={composer}
            composerSkills={composerSkills}
            composerMention={composerMention}
            onComposerChange={setComposer}
            onComposerSkillsChange={setComposerSkills}
            onComposerMentionChange={setComposerMention}
            onComposerDocumentChange={(doc) => {
              setComposer(doc.text)
              setComposerSkills(doc.skills)
              setComposerMention(doc.mention)
            }}
          />
        </LocaleProvider>
      )
    }
    render(<Harness />)
    const editor = screen.getByRole('combobox', { name: 'Message' })
    editor.focus()
    // Place caret between "让" and "知晓" and type "@" to open the mention popover
    const textNode = editor.firstChild!
    const range = document.createRange()
    range.setStart(textNode, 1)
    range.setEnd(textNode, 1)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    const typeAt = new InputEvent('beforeinput', {
      inputType: 'insertText',
      data: '@',
      bubbles: true,
      cancelable: true,
    })
    Object.defineProperty(typeAt, 'getTargetRanges', { value: () => [] })
    fireEvent(editor, typeAt)

    const listbox = await screen.findByRole('listbox', { name: 'Roles, terminals, and files' })
    fireEvent.mouseDown(within(listbox).getByRole('option', { name: /@Main/u }))
    fireEvent.click(within(listbox).getByRole('option', { name: /@Main/u }))

    await waitFor(() => {
      expect(screen.queryByRole('listbox', { name: 'Roles, terminals, and files' })).toBeNull()
    })
    expect(editor.textContent).toBe('让@Main知晓')

    // Continue typing spaceless CJK right after @Main -> popover stays closed & searchWorkspaceFiles stays uncalled
    const insertEvent = new InputEvent('beforeinput', {
      inputType: 'insertText',
      data: '总结',
      bubbles: true,
      cancelable: true,
    })
    Object.defineProperty(insertEvent, 'getTargetRanges', { value: () => [] })
    fireEvent(editor, insertEvent)
    expect(editor.textContent).toBe('让@Main总结知晓')
    expect(screen.queryByRole('listbox', { name: 'Roles, terminals, and files' })).toBeNull()
    expect(searchWorkspaceFiles).not.toHaveBeenCalled()
  })

  it('localizes New side chat placeholder in zh-Hans CrossSessionOriginBadge and omits Open action when disabled', async () => {
    const zhSnapshot = {
      requested: { preference: 'zh-Hans' as const, revision: 1 },
      effective: {
        locale: 'zh-Hans' as const,
        systemLocale: 'zh-Hans' as const,
        direction: 'ltr' as const,
        revision: 1,
      },
    }
    vi.stubGlobal('pact', {
      ...composerBridgeFixture(),
      initialLocale: 'zh-Hans',
      getLocaleSettings: vi.fn<DesktopBridge['getLocaleSettings']>(async () => ({
        ok: true,
        value: zhSnapshot,
      })),
      updateLocaleSettings: vi.fn<DesktopBridge['updateLocaleSettings']>(async () => ({
        ok: true,
        value: zhSnapshot,
      })),
      onLocaleChanged: vi.fn<DesktopBridge['onLocaleChanged']>(() => () => undefined),
    })
    const origin = {
      kind: 'side_chat' as const,
      sourceSessionId: 'side-1',
      sourceSessionTitle: 'New side chat',
      sourceSessionTitlePlaceholderKind: 'side_chat' as const,
      sourceProjectId: 'proj-1',
      sourceProjectName: 'Pact',
      sourceRunId: 'run-1',
      actionId: 'act-1',
      crossProject: false,
      hopDepth: 1,
      cutoffId: 'cutoff-1',
    }
    const { rerender } = render(
      <LocaleProvider>
        <CrossSessionOriginBadge origin={origin} onOpenSideChat={vi.fn<(id: string) => void>()} />
      </LocaleProvider>,
    )
    const clickable = await screen.findByRole('button', { name: '来自侧边对话' })
    expect(clickable.getAttribute('title')).toBe('打开侧边对话：新侧边对话')
    expect(clickable.getAttribute('title')).not.toContain('New side chat')

    rerender(
      <LocaleProvider>
        <CrossSessionOriginBadge origin={origin} />
      </LocaleProvider>,
    )
    const disabledBtn = screen.getByRole<HTMLButtonElement>('button', { name: '来自侧边对话' })
    expect(disabledBtn.disabled).toBe(true)
    expect(disabledBtn.getAttribute('title')).toBe('新侧边对话')
  })
})
