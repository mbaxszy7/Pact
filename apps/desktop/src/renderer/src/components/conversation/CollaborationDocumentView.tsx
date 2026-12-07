import { ChevronLeft, ChevronRight } from 'lucide-react'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react'

import type {
  CollaborationDocument,
  CollaborationMarkdownNode,
  ConversationPage,
  ConversationPatch,
  ConversationGetInput,
} from '@pact/contracts'
import type { I18nRuntime } from '@pact/i18n'

import type {
  DocumentSelectionAdapter,
  DocumentSelectionRange,
  MessageTextSelection,
} from './MessageSelectionSurface'

import {
  collaborationDisplayEdits,
  readableCollaborationText,
  type CollaborationDisplayContext,
} from '../../../../shared/collaboration-display-text'
import { useI18n } from '../../i18n/LocaleProvider'
import { MessageMarkdown, type ProjectFileTarget } from './MessageMarkdown'

type Page = Extract<ConversationPage, { scope: 'collaboration-markdown' }>

type DocumentRequest = Extract<ConversationGetInput, { scope: 'collaboration-markdown' }>

/** Subscribe before admission: a fast compiler may finish before the pending reply arrives. */
async function readDocumentPage(
  input: DocumentRequest,
  signal: AbortSignal,
  request: typeof window.pact.getConversation = (value) => window.pact.getConversation(value),
  t?: I18nRuntime['t'],
): Promise<Page> {
  let terminal: NonNullable<ConversationPatch['documentProjection']> | undefined
  let preparationId: string | undefined
  let wake!: () => void
  const finished = new Promise<void>((resolve) => {
    wake = resolve
  })
  const unsubscribe = window.pact.onConversationChanged((patch) => {
    const event = patch.documentProjection
    if (
      patch.sessionId !== input.sessionId ||
      event?.runId !== input.runId ||
      event.document.id !== input.document.id ||
      event.document.sha256 !== input.document.sha256 ||
      (preparationId && event.preparationId !== preparationId)
    )
      return
    terminal = event
    if (preparationId) wake()
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  signal.addEventListener('abort', wake, { once: true })
  try {
    signal.throwIfAborted()
    let response = await request(input)
    signal.throwIfAborted()
    if (response.ok && response.value.scope === 'collaboration-markdown-pending') {
      const pending = response.value
      if (
        pending.sessionId !== input.sessionId ||
        pending.runId !== input.runId ||
        pending.document.id !== input.document.id ||
        pending.document.sha256 !== input.document.sha256
      )
        throw new Error(t ? t('conversation.doc.source_changed') : 'The document source changed.')
      preparationId = pending.preparationId
      if (terminal?.preparationId !== preparationId) {
        terminal = undefined
        timer = setTimeout(wake, Math.max(0, Math.min(30_000, pending.deadline - Date.now())))
        await finished
      }
      signal.throwIfAborted()
      if (terminal?.status === 'failed')
        throw new Error(
          terminal.message ??
            (t ? t('conversation.doc.plan_load_failed') : 'Plan could not be loaded.'),
        )
      // One receipt read also handles a lost notification. It cannot start another compilation.
      response = await request({ ...input, preparationId })
      signal.throwIfAborted()
    }
    if (!response.ok) throw new Error(response.error.message)
    if (response.value.scope !== 'collaboration-markdown')
      throw new Error(
        t ? t('conversation.doc.plan_preparing') : 'The plan is still being prepared. Try again.',
      )
    if (input.basis && response.value.basis !== input.basis)
      throw new Error(
        t ? t('conversation.doc.view_unavailable') : 'The requested document view is unavailable.',
      )
    return response.value
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    signal.removeEventListener('abort', wake)
    unsubscribe()
  }
}

/** Plain-source cursors can overlap after an aroundOffset read. Keep each character once. */
function clipPlainPage(page: Page, start: number, end: number, t?: I18nRuntime['t']): Page {
  if (
    page.basis !== 'plain-visible-v1' ||
    start < page.visibleStart ||
    end > page.visibleEnd ||
    end <= start
  )
    throw new Error(
      t ? t('conversation.doc.pages_not_contiguous') : 'Document pages are not contiguous.',
    )
  const span = page.tree.children?.[0]
  const text = span?.children?.[0]?.value
  if (typeof text !== 'string' || text.length !== page.visibleEnd - page.visibleStart)
    throw new Error(
      t
        ? t('conversation.doc.source_range_unavailable')
        : 'The document source range is unavailable.',
    )
  return {
    ...page,
    offset: start,
    visibleStart: start,
    visibleEnd: end,
    previousOffset: start ? Math.max(0, start - 8192) : null,
    nextOffset: end < page.visibleEnd ? end : page.nextOffset,
    tree: {
      type: 'root',
      children: [
        {
          ...span,
          type: 'element',
          properties: {
            ...span?.properties,
            'data-pact-projection-start': start,
            'data-pact-projection-end': end,
          },
          children: [
            { type: 'text', value: text.slice(start - page.visibleStart, end - page.visibleStart) },
          ],
        },
      ],
    },
  }
}

function extendProjectionWindow(
  pages: Page[],
  page: Page,
  direction: 'previous' | 'next',
  t?: I18nRuntime['t'],
): Page[] {
  const edge = direction === 'previous' ? pages[0] : pages.at(-1)
  if (!edge) return [page]
  if (
    page.document.id !== edge.document.id ||
    page.document.sha256 !== edge.document.sha256 ||
    page.basis !== edge.basis
  )
    throw new Error(t ? t('conversation.doc.source_changed') : 'The document source changed.')
  if (page.basis === 'plain-visible-v1') {
    page =
      direction === 'previous'
        ? clipPlainPage(page, page.visibleStart, edge.visibleStart, t)
        : clipPlainPage(page, edge.visibleEnd, page.visibleEnd, t)
  }
  if (
    direction === 'previous'
      ? page.visibleEnd !== edge.visibleStart || page.nextOffset !== edge.offset
      : page.visibleStart !== edge.visibleEnd || edge.nextOffset !== page.offset
  )
    throw new Error(
      t ? t('conversation.doc.pages_not_contiguous') : 'Document pages are not contiguous.',
    )
  return direction === 'previous' ? [page, ...pages].slice(0, 3) : [...pages, page].slice(-3)
}

type ContinuousOptions = {
  viewport: RefObject<HTMLDivElement | null>
  reveal?: (DocumentSelectionRange & { id: string }) | undefined
  onRevealApplied?: ((id: string) => void) | undefined
}

type DocumentViewProps = Parameters<typeof PagedDocumentView>[0]

export function CollaborationDocumentView({
  continuous,
  ...props
}: DocumentViewProps & { continuous?: ContinuousOptions | undefined }): React.JSX.Element {
  return continuous ? (
    <ContinuousDocumentView {...props} {...continuous} />
  ) : (
    <PagedDocumentView {...props} />
  )
}

type WindowState = { key: string; revision: number; pages: Page[]; error?: string }
type ReadJob = { owner: object; run: () => Promise<void>; reject: (error: Error) => void }

// Lifetime exceeds mounted Plan panels: a closing panel cannot release an unsettled RPC.
const documentReads = { busy: false, desired: undefined as ReadJob | undefined }
async function drainDocumentReads(queue = documentReads): Promise<void> {
  if (queue.busy) return
  queue.busy = true
  try {
    while (queue.desired) {
      const next = queue.desired
      queue.desired = undefined
      try {
        // oxlint-disable-next-line no-await-in-loop -- One physical document RPC slot.
        await next.run()
      } catch (error) {
        next.reject(error instanceof Error ? error : new Error('Document unavailable.'))
      }
    }
  } finally {
    queue.busy = false
  }
}
function cancelPendingRead(owner: object, queue = documentReads): void {
  if (queue.desired?.owner !== owner) return
  queue.desired.reject(new Error('Document request cancelled.'))
  queue.desired = undefined
}

/** The Plan's one physical read slot also verifies logical selections. */
function ContinuousDocumentView({
  sessionId,
  runId,
  source,
  messageId,
  basis,
  aroundOffset,
  viewport,
  reveal,
  onRevealApplied,
  onOpenProjectFile,
  onCreateComment,
  displayContext,
}: DocumentViewProps & ContinuousOptions): React.JSX.Element {
  const { t } = useI18n()
  const tRef = useRef(t)
  useLayoutEffect(() => {
    tRef.current = t
  }, [t])
  const sourceKey = `${sessionId}:${runId}:${source.id}:${source.sha256}:${basis ?? ''}`
  const hostRef = useRef<HTMLDivElement>(null)
  const [state, setState] = useState<WindowState>({ key: sourceKey, revision: 0, pages: [] })
  const failedMove = useRef<'previous' | 'next' | number | undefined>(undefined)
  const owner = useRef({
    active: true,
    key: sourceKey,

    state: state,
    revision: 0,
    commit: undefined as
      | { revision: number; resolve: () => void; anchor?: { offset: number; top: number } }
      | undefined,
  })
  const movements = useRef({ busy: false, desired: undefined as ReadJob | undefined })
  const expectedScroll = useRef<number | undefined>(undefined)
  const scrollPosition = useRef(0)
  const scrollViewport = useCallback(
    (top: number): void => {
      const root = viewport.current
      if (!root) return
      root.scrollTop = top
      expectedScroll.current = root.scrollTop
      scrollPosition.current = root.scrollTop
    },
    [viewport],
  )
  useLayoutEffect(() => {
    const current = owner.current
    current.state = state
    const commit = current.commit
    if (commit && state.revision >= commit.revision) {
      const root = viewport.current
      const host = hostRef.current
      if (root && host && commit.anchor && state.revision === commit.revision) {
        const span = [...host.querySelectorAll<HTMLElement>('[data-pact-projection-start]')].find(
          (entry) =>
            Number(entry.dataset.pactProjectionStart) <= commit.anchor!.offset &&
            Number(entry.dataset.pactProjectionEnd) > commit.anchor!.offset,
        )
        if (span)
          scrollViewport(root.scrollTop + span.getBoundingClientRect().top - commit.anchor.top)
      }
      current.commit = undefined
      commit.resolve()
    }
  }, [state, viewport, scrollViewport])
  useEffect(() => {
    const current = owner.current
    current.active = true
    const movementQueue = movements.current
    return () => {
      current.active = false
      cancelPendingRead(current)
      cancelPendingRead(current, movementQueue)
      current.commit?.resolve()
      current.commit = undefined
    }
  }, [])

  // One replaceable intent. An obsolete RPC retains its physical slot until it settles.
  const schedule = <T,>(
    operation: () => Promise<T>,
    signal?: AbortSignal,
    queue = documentReads,
  ): Promise<T> => {
    const current = owner.current
    return new Promise<T>((resolve, reject) => {
      queue.desired?.reject(new Error('Document request replaced.'))
      const requestedKey = sourceKey
      const job: ReadJob = {
        owner: current,
        reject,
        run: async () => {
          if (!current.active || current.key !== requestedKey || signal?.aborted)
            throw new Error('Document request cancelled.')
          const value = await operation()
          if (!current.active || current.key !== requestedKey || signal?.aborted)
            throw new Error('Document request cancelled.')
          resolve(value)
        },
      }
      queue.desired = job
      void drainDocumentReads(queue)
    })
  }
  const checkCurrent = (signal?: AbortSignal): void => {
    if (!owner.current.active || owner.current.key !== sourceKey || signal?.aborted)
      throw new Error('Document request cancelled.')
  }
  const readPage = async (
    offset: number,
    around?: number,
    signal?: AbortSignal,
    selectedBasis = basis ??
      (owner.current.state.key === sourceKey ? owner.current.state.pages[0]?.basis : undefined),
  ): Promise<Page> => {
    checkCurrent(signal)
    const page = await readDocumentPage(
      {
        scope: 'collaboration-markdown',
        sessionId,
        runId,
        document: source,
        offset,
        ...(selectedBasis ? { basis: selectedBasis } : {}),
        ...(around !== undefined ? { aroundOffset: around } : {}),
      },
      signal ?? new AbortController().signal,
      (request) => schedule(() => window.pact.getConversation(request), signal),
      tRef.current,
    )
    checkCurrent(signal)
    if (
      page.sessionId !== sessionId ||
      page.document.id !== source.id ||
      page.document.sha256 !== source.sha256
    )
      throw new Error(tRef.current('conversation.doc.source_changed'))
    return page
  }
  const commit = async (pages: Page[], preserve: boolean, signal?: AbortSignal): Promise<void> => {
    checkCurrent(signal)
    const current = owner.current
    const root = viewport.current
    const host = hostRef.current
    const rootTop = root?.getBoundingClientRect().top ?? 0
    const retainedStart = pages[0]?.visibleStart ?? 0
    const retainedEnd = pages.at(-1)?.visibleEnd ?? 0
    const span =
      preserve && host
        ? [...host.querySelectorAll<HTMLElement>('[data-pact-projection-start]')].find((entry) => {
            const start = Number(entry.dataset.pactProjectionStart)
            return (
              start >= retainedStart &&
              start < retainedEnd &&
              entry.getBoundingClientRect().bottom >= rootTop
            )
          })
        : undefined
    const anchor = span
      ? { offset: Number(span.dataset.pactProjectionStart), top: span.getBoundingClientRect().top }
      : undefined
    const revision = ++current.revision
    await new Promise<void>((resolve) => {
      current.commit = { revision, resolve, ...(anchor ? { anchor } : {}) }
      setState({ key: sourceKey, revision, pages })
    })
    checkCurrent(signal)
  }
  const loadWindow = async (around?: number, signal?: AbortSignal): Promise<void> => {
    let page = await readPage(0, around, signal)
    const pages = [page]
    for (let index = 1; index < 3 && page.nextOffset !== null; index++) {
      // oxlint-disable-next-line no-await-in-loop -- The prior cursor is authoritative.
      page = await readPage(page.nextOffset, undefined, signal, page.basis)
      pages.push(page)
    }
    await commit(pages, false, signal)
  }
  const moveViewport: DocumentSelectionAdapter['moveViewport'] = async (target, signal) => {
    try {
      await schedule(
        async () => {
          if (typeof target === 'number') {
            const pages = owner.current.state.pages
            if (pages.some((page) => page.visibleStart <= target && page.visibleEnd > target))
              return
            await loadWindow(target, signal)
            return
          }
          const pages = owner.current.state.pages
          const edge = target === 'previous' ? pages[0] : pages.at(-1)
          const offset = target === 'previous' ? edge?.previousOffset : edge?.nextOffset
          if (offset === null || offset === undefined) return
          const page = await readPage(offset, undefined, signal)
          await commit(extendProjectionWindow(pages, page, target, tRef.current), true, signal)
        },
        signal,
        movements.current,
      )
      failedMove.current = undefined
    } catch (error) {
      if (!signal.aborted && owner.current.active && owner.current.key === sourceKey) {
        failedMove.current = target
        setState((old) => ({
          ...old,
          error:
            error instanceof Error ? error.message : tRef.current('conversation.doc.unavailable'),
        }))
      }
      throw error
    }
  }
  const resolveRange: DocumentSelectionAdapter['resolveRange'] = async (range, signal) => {
    let quote = ''
    await schedule(async () => {
      const selectedBasis = owner.current.state.pages[0]?.basis
      if (
        !selectedBasis ||
        range.endOffset <= range.startOffset ||
        range.endOffset - range.startOffset > 20_000
      )
        throw new Error(tRef.current('conversation.doc.selected_range_unavailable'))
      for (let offset = range.startOffset; offset < range.endOffset;) {
        checkCurrent(signal)
        // oxlint-disable-next-line no-await-in-loop -- Verify consecutive quote fragments in the shared read slot.
        const reply = await window.pact.getConversation({
          scope: 'collaboration-quote',
          sessionId,
          runId,
          document: source,
          basis: selectedBasis,
          ...range,
          offset,
        })
        checkCurrent(signal)
        if (!reply.ok || reply.value.scope !== 'collaboration-quote')
          throw new Error(
            reply.ok ? tRef.current('conversation.selection.verify_failed') : reply.error.message,
          )
        const value = reply.value
        if (
          value.document.id !== source.id ||
          value.document.sha256 !== source.sha256 ||
          value.sessionId !== sessionId ||
          value.basis !== selectedBasis ||
          value.offset !== offset ||
          value.startOffset !== range.startOffset ||
          value.endOffset !== range.endOffset ||
          !value.text.length ||
          offset + value.text.length > range.endOffset
        )
          throw new Error(tRef.current('conversation.doc.selection_source_changed'))
        quote += value.text
        offset += value.text.length
        if (value.nextOffset !== (offset < range.endOffset ? offset : null))
          throw new Error(tRef.current('conversation.doc.selection_source_incomplete'))
      }
    }, signal)
    return quote
  }
  useEffect(() => {
    const current = owner.current
    current.key = sourceKey
    failedMove.current = undefined
    cancelPendingRead(current)
    const controller = new AbortController()
    current.commit?.resolve()
    current.commit = undefined
    current.state = { key: sourceKey, revision: ++current.revision, pages: [] }
    setState(current.state)
    void schedule(
      () => loadWindow(aroundOffset, controller.signal),
      controller.signal,
      movements.current,
    ).catch((error: unknown) => {
      if (controller.signal.aborted || current.key !== sourceKey) return
      setState((old) => ({
        ...old,
        error:
          error instanceof Error ? error.message : tRef.current('conversation.doc.unavailable'),
      }))
    })
    return () => {
      controller.abort()
    }
    // Immutable source identity owns this lifecycle; navigation is handled by the selection surface.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceKey])

  const [retry, setRetry] = useState<{ key: string; sequence: number }>()
  useEffect(() => {
    if (!retry || retry.key !== sourceKey) return undefined
    const controller = new AbortController()
    const pending =
      failedMove.current === undefined
        ? schedule(
            () => loadWindow(aroundOffset, controller.signal),
            controller.signal,
            movements.current,
          )
        : moveViewport(failedMove.current, controller.signal)
    void pending.catch((error: unknown) => {
      if (!controller.signal.aborted && owner.current.key === sourceKey)
        setState((old) =>
          old.key === sourceKey
            ? {
                ...old,
                error:
                  error instanceof Error
                    ? error.message
                    : tRef.current('conversation.doc.section_load_failed'),
              }
            : old,
        )
    })
    return () => controller.abort()
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [retry, sourceKey])
  const movement = useRef(moveViewport)
  useLayoutEffect(() => {
    movement.current = moveViewport
  })
  useEffect(() => {
    const root = viewport.current
    if (!root) return undefined
    const controller = new AbortController()
    let touchY: number | undefined
    let pending = false
    const request = (direction: 'previous' | 'next'): void => {
      if (
        pending ||
        failedMove.current !== undefined ||
        owner.current.state.key !== sourceKey ||
        !owner.current.state.pages.length
      )
        return
      if (
        direction === 'next'
          ? root.scrollHeight - root.scrollTop - root.clientHeight > 160
          : root.scrollTop > 160
      )
        return
      pending = true
      void movement
        .current(direction, controller.signal)
        .catch((error: unknown) => {
          if (!controller.signal.aborted)
            setState((old) => ({
              ...old,
              error:
                error instanceof Error
                  ? error.message
                  : tRef.current('conversation.doc.unavailable'),
            }))
        })
        .finally(() => {
          pending = false
        })
    }
    const wheel = (event: WheelEvent): void => {
      if (event.deltaY) request(event.deltaY > 0 ? 'next' : 'previous')
    }
    const touchStart = (event: TouchEvent): void => {
      touchY = event.touches[0]?.clientY
    }
    const touchMove = (event: TouchEvent): void => {
      const y = event.touches[0]?.clientY
      if (y !== undefined && touchY !== undefined && y !== touchY)
        request(y < touchY ? 'next' : 'previous')
      touchY = y
    }
    const key = (event: KeyboardEvent): void => {
      if (event.shiftKey || event.defaultPrevented) return
      if (['ArrowDown', 'PageDown', 'End'].includes(event.key)) request('next')
      if (['ArrowUp', 'PageUp', 'Home'].includes(event.key)) request('previous')
    }
    scrollPosition.current = root.scrollTop
    const scroll = (): void => {
      const top = root.scrollTop
      const previous = scrollPosition.current
      scrollPosition.current = top
      if (expectedScroll.current === top) {
        expectedScroll.current = undefined
        return
      }
      expectedScroll.current = undefined
      if (top !== previous) request(top > previous ? 'next' : 'previous')
    }
    root.addEventListener('scroll', scroll, { passive: true })
    root.addEventListener('wheel', wheel, { passive: true })
    root.addEventListener('touchstart', touchStart, { passive: true })
    root.addEventListener('touchmove', touchMove, { passive: true })
    root.addEventListener('keydown', key)
    return () => {
      controller.abort()
      root.removeEventListener('scroll', scroll)
      root.removeEventListener('wheel', wheel)
      root.removeEventListener('touchstart', touchStart)
      root.removeEventListener('touchmove', touchMove)
      root.removeEventListener('keydown', key)
    }
  }, [viewport, sourceKey])
  const pages = useMemo(
    () => (state.key === sourceKey ? state.pages : []),
    [state.key, state.pages, sourceKey],
  )
  const tree = useMemo(() => mergeProjectionPages(pages), [pages])
  const readable = useMemo(() => {
    try {
      return {
        tree: readableCollaborationTree(
          tree,
          { ...displayContext, runId, documentId: source.id, documentHash: source.sha256 },
          true,
          t,
        ),
      }
    } catch (error) {
      return { error: error instanceof Error ? error.message : t('conversation.doc.unavailable') }
    }
  }, [tree, displayContext, runId, source.id, source.sha256, t])
  return (
    <div
      ref={hostRef}
      className={pages[0]?.basis === 'plain-visible-v1' ? 'whitespace-pre-wrap' : undefined}
    >
      {pages[0]?.basis === 'plain-visible-v1' ? (
        <p className="mb-group whitespace-normal text-caption text-secondary">
          {t('conversation.doc.formatting_unavailable')}
        </p>
      ) : null}
      {!pages.length && !state.error ? (
        <p aria-busy="true" className="text-caption text-secondary">
          {t('nav.loading')}
        </p>
      ) : null}
      {pages.length && readable.tree ? (
        <MessageMarkdown
          content=""
          tree={readable.tree}
          messageId={messageId}
          onOpenProjectFile={onOpenProjectFile}
          documentSelection={{
            sourceKey,
            windowRevision: state.revision,
            viewport,
            reveal,
            onRevealApplied,
            resolveRange,
            moveViewport,
            scrollViewport,
          }}
          onCreateComment={
            onCreateComment
              ? (selection) =>
                  onCreateComment({
                    ...selection,
                    contentHash: source.sha256,
                    textBasis: pages[0]!.basis,
                  })
              : undefined
          }
        />
      ) : null}
      {state.error || readable.error ? (
        <div role="alert" className="mt-group text-caption text-secondary">
          <p>{state.error ?? readable.error}</p>
          <button
            type="button"
            className="mt-2 underline"
            onClick={() =>
              setRetry((value) => ({ key: sourceKey, sequence: (value?.sequence ?? 0) + 1 }))
            }
          >
            {t('common.retry')}
          </button>
        </div>
      ) : null}
    </div>
  )
}

/** One document read, at most three interpreted pages; stale reads never replace a new source. */
function PagedDocumentView({
  sessionId,
  runId,
  source,
  messageId,
  aroundOffset,
  basis,
  onOpenProjectFile,
  onCreateComment,
  onReady,
  displayContext,
}: {
  sessionId: string
  runId: string
  source: CollaborationDocument
  messageId: string
  aroundOffset?: number | undefined
  basis?: 'markdown-visible-v2' | 'plain-visible-v1' | undefined
  onOpenProjectFile: (target: ProjectFileTarget) => void
  onCreateComment?:
    | ((
        selection: MessageTextSelection & {
          contentHash: string
          textBasis: 'markdown-visible-v2' | 'plain-visible-v1'
        },
      ) => void)
    | undefined
  onReady?: (() => (() => void) | undefined) | undefined
  displayContext?: CollaborationDisplayContext | undefined
}): React.JSX.Element {
  const { t } = useI18n()
  const tRef = useRef(t)
  useLayoutEffect(() => {
    tRef.current = t
  }, [t])
  const [offset, setOffset] = useState(aroundOffset !== undefined ? -1 : 0)
  const [retry, setRetry] = useState(0)
  const [state, setState] = useState<{ key: string; pages: Page[]; error?: string }>()
  const key = `${sessionId}:${runId}:${source.id}:${source.sha256}:${offset}:${aroundOffset ?? ''}:${basis ?? ''}:${retry}`
  useEffect(() => {
    let current = true
    const controller = new AbortController()
    const read = async () => {
      const pages: Page[] = []
      let next = Math.max(0, offset)
      try {
        for (let i = 0; i < 3; i++) {
          // oxlint-disable-next-line no-await-in-loop -- Next page is fenced by the immutable prior response.
          const page = await readDocumentPage(
            {
              scope: 'collaboration-markdown',
              ...((basis ?? pages[0]?.basis) ? { basis: basis ?? pages[0]!.basis } : {}),
              sessionId,
              runId,
              document: source,
              offset: next,
              ...(i === 0 && offset === -1 && aroundOffset !== undefined ? { aroundOffset } : {}),
            },
            controller.signal,
            undefined,
            tRef.current,
          )
          if (!current) return
          pages.push(page)
          if (page.nextOffset === null) break
          next = page.nextOffset
        }
        if (current) setState({ key, pages })
      } catch (error) {
        if (current)
          setState({
            key,
            pages: [],
            error:
              error instanceof Error ? error.message : tRef.current('conversation.doc.read_failed'),
          })
      }
    }
    void read()
    return () => {
      current = false
      controller.abort()
    }
    // Source hash is the immutable identity; object/callback churn must not re-read the document.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  useEffect(
    () => (state?.key === key && state.pages.length ? onReady?.() : undefined),
    [state, key, onReady],
  )
  const tree = useMemo(() => mergeProjectionPages(state?.pages ?? []), [state?.pages])
  const readable = useMemo(() => {
    try {
      return {
        tree: readableCollaborationTree(
          tree,
          {
            ...displayContext,
            runId,
            documentId: source.id,
            documentHash: source.sha256,
          },
          false,
          t,
        ),
      }
    } catch (error) {
      return {
        error: error instanceof Error ? error.message : t('conversation.doc.display_failed'),
      }
    }
    // Context values are immutable identities; a new wrapper object must not reinterpret the page.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [
    tree,
    runId,
    source.id,
    source.sha256,
    displayContext?.taskId,
    displayContext?.todoId,
    displayContext?.questionId,
    t,
  ])
  if (state?.key !== key)
    return (
      <p aria-busy="true" className="text-caption text-secondary">
        {t('nav.loading')}
      </p>
    )
  if (state.error || readable.error)
    return (
      <div role="alert" className="text-caption text-secondary">
        <p>{state.error ?? readable.error}</p>
        <button
          type="button"
          onClick={() => setRetry((value) => value + 1)}
          className="mt-2 underline"
        >
          {t('common.retry')}
        </button>
      </div>
    )
  const previous = state.pages[0]?.previousOffset
  const next = state.pages.at(-1)?.nextOffset
  return (
    <div
      className={state.pages[0]?.basis === 'plain-visible-v1' ? 'whitespace-pre-wrap' : undefined}
    >
      {state.pages[0]?.basis === 'plain-visible-v1' ? (
        <p className="mb-group whitespace-normal text-caption text-secondary">
          {t('conversation.doc.formatting_unavailable')}
        </p>
      ) : null}
      <MessageMarkdown
        content=""
        tree={readable.tree}
        messageId={messageId}
        onOpenProjectFile={onOpenProjectFile}
        onCreateComment={
          onCreateComment
            ? (selection) =>
                onCreateComment({
                  ...selection,
                  contentHash: source.sha256,
                  textBasis: state.pages[0]!.basis,
                })
            : undefined
        }
      />
      {(previous !== null && previous !== undefined) || (next !== null && next !== undefined) ? (
        <nav
          aria-label={t('conversation.doc.pages_aria')}
          className="mt-panel flex items-center justify-between gap-group text-caption text-secondary"
        >
          <button
            type="button"
            disabled={previous === null || previous === undefined}
            className="inline-flex min-h-8 items-center gap-1 rounded-control px-2 hover:bg-surface-muted disabled:opacity-40"
            onClick={() =>
              setOffset(
                Math.max(
                  0,
                  (previous ?? 0) - (state.pages[0]?.basis === 'plain-visible-v1' ? 16384 : 2),
                ),
              )
            }
          >
            <ChevronLeft aria-hidden="true" className="size-4" />
            {t('common.previous')}
          </button>
          <button
            type="button"
            disabled={next === null || next === undefined}
            className="inline-flex min-h-8 items-center gap-1 rounded-control px-2 hover:bg-surface-muted disabled:opacity-40"
            onClick={() => setOffset(next ?? offset)}
          >
            {t('common.next')}
            <ChevronRight aria-hidden="true" className="size-4" />
          </button>
        </nav>
      ) : null}
    </div>
  )
}

/** Consecutive pages from one semantic block render as one block and one selection surface. */
function mergeProjectionPages(pages: Page[]): CollaborationMarkdownNode {
  const merge = (left: CollaborationMarkdownNode[], right: CollaborationMarkdownNode[]): void => {
    for (const node of right) {
      const last = left.at(-1)
      if (
        last &&
        node.type === 'element' &&
        last.type === 'element' &&
        node.tagName === last.tagName &&
        node.properties?.['data-pact-projection-start'] === undefined &&
        node.properties?.['data-pact-node-id'] !== undefined &&
        node.properties['data-pact-node-id'] === last.properties?.['data-pact-node-id']
      ) {
        last.children ??= []
        merge(last.children, node.children ?? [])
      } else left.push(copy(node))
    }
  }
  const children: CollaborationMarkdownNode[] = []
  for (const page of pages) merge(children, page.tree.children ?? [])
  return { type: 'root', children }
}

const copy = (node: CollaborationMarkdownNode): CollaborationMarkdownNode => ({
  ...node,
  properties: node.properties ? { ...node.properties } : undefined,
  children: node.children?.map(copy),
})

/** Display aliases never become counterfeit source selections; unchanged spans keep their exact offsets. */
export function readableCollaborationTree(
  tree: CollaborationMarkdownNode,
  context: CollaborationDisplayContext,
  splitAliases = false,
  t?: I18nRuntime['t'],
): CollaborationMarkdownNode {
  const fragments: Array<{ start: number; end: number; text: string }> = []
  const collect = (node: CollaborationMarkdownNode): void => {
    if (node.properties?.['data-pact-projection-start'] !== undefined) {
      const start = Number(node.properties['data-pact-projection-start'])
      const end = Number(node.properties['data-pact-projection-end'])
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        !node.children?.every((child) => child.type === 'text' && typeof child.value === 'string')
      )
        throw new Error(
          t
            ? t('conversation.doc.text_source_unavailable')
            : 'The document text source is unavailable.',
        )
      const text = node.children.map((child) => child.value!).join('')
      if (start + text.length !== end || (fragments.length && fragments.at(-1)!.end !== start))
        throw new Error(
          t
            ? t('conversation.doc.text_source_not_contiguous')
            : 'The document text source is not contiguous.',
        )
      fragments.push({ start, end, text })
      return
    }
    node.children?.forEach(collect)
  }
  collect(tree)
  const base = fragments[0]?.start ?? 0
  const edits = collaborationDisplayEdits(
    fragments.map((fragment) => fragment.text).join(''),
    context,
  ).map((edit) => ({ start: edit.start + base, end: edit.end + base, text: edit.text }))
  let editCursor = 0
  const display = (node: CollaborationMarkdownNode): CollaborationMarkdownNode => {
    const properties = node.properties ? { ...node.properties } : undefined
    for (const name of ['title', 'alt'])
      if (typeof properties?.[name] === 'string')
        properties[name] = readableCollaborationText(properties[name], context)
    if (properties?.['data-pact-projection-start'] !== undefined) {
      const start = Number(properties['data-pact-projection-start'])
      const end = Number(properties['data-pact-projection-end'])
      const original = node.children!.map((child) => child.value!).join('')
      while (edits[editCursor] && edits[editCursor]!.end <= start) editCursor++
      const parts: string[] = []
      let position = start
      for (let index = editCursor; edits[index] && edits[index]!.start < end; index++) {
        const edit = edits[index]!
        parts.push(original.slice(position - start, Math.max(start, edit.start) - start))
        if (edit.start >= start) parts.push(edit.text)
        position = Math.min(end, edit.end)
      }
      parts.push(original.slice(position - start))
      const value = parts.join('')
      if (value !== original) {
        // Alias labels are readable references, not the original characters at these offsets.
        // Whole-Todo Comment remains available; meaningful unchanged text keeps anchored Comment.
        delete properties['data-pact-projection-start']
        delete properties['data-pact-projection-end']
        if (splitAliases) {
          properties['data-pact-fragment-start'] = start
          properties['data-pact-fragment-end'] = end
          const children: CollaborationMarkdownNode[] = []
          let cursor = start
          const segment = (from: number, to: number, text: string, alias: boolean): void => {
            if (to <= from) return
            children.push({
              type: 'element',
              tagName: 'span',
              properties: alias
                ? { 'data-pact-source-start': from, 'data-pact-source-end': to }
                : { 'data-pact-projection-start': from, 'data-pact-projection-end': to },
              children: [{ type: 'text', value: text }],
            })
          }
          for (let index = editCursor; edits[index] && edits[index]!.start < end; index++) {
            const edit = edits[index]!
            const from = Math.max(start, edit.start)
            segment(cursor, from, original.slice(cursor - start, from - start), false)
            const to = Math.min(end, edit.end)
            segment(from, to, edit.start >= start ? edit.text : '', true)
            cursor = to
          }
          segment(cursor, end, original.slice(cursor - start), false)
          return { ...node, properties, children }
        }
        return { ...node, properties, children: [{ type: 'text', value }] }
      }
    }
    return { ...node, properties, children: node.children?.map(display) }
  }
  return display(tree)
}
