// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  conversationMentionSearchInputSchema,
  MAX_CONVERSATION_MENTION_TOTAL_RESULTS,
  REMOTE_RPC_TIMEOUT_MS,
  type ConversationMentionHit,
  type ConversationMentionSearchInput,
  type ConversationMentionSearchResult,
  type DesktopBridge,
} from '@pact/contracts'

import {
  clearConversationMentionSearchCache,
  useConversationMentionSearch,
} from './useConversationMentionSearch'

type SearchConversationMentionsFn = NonNullable<DesktopBridge['searchConversationMentions']>

const PROJECT_ID = '00000000-0000-4000-8000-000000000101'
const SESSION_ID = '00000000-0000-4000-8000-000000000102'

function makeHit(id: string, title: string, isCurrentProject = true): ConversationMentionHit {
  return {
    sessionId: id,
    projectId: isCurrentProject ? PROJECT_ID : '00000000-0000-4000-8000-000000000199',
    projectName: isCurrentProject ? 'Pact' : 'Billing-Service',
    isCurrentProject,
    title,
    leadAgentId: 'claude',
    messageCount: 3,
    updatedAt: '2026-12-20T10:00:00.000Z',
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

describe('useConversationMentionSearch', () => {
  beforeEach(() => {
    clearConversationMentionSearchCache()
    vi.useFakeTimers()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('skips IPC while closed, fetches immediately on empty query, debounces typing, and clears stale hits on 3s timeout', async () => {
    const resolvers: Array<(value: { ok: true; value: ConversationMentionSearchResult }) => void> =
      []
    const searchConversationMentions = vi.fn<SearchConversationMentionsFn>(
      (rawInput: ConversationMentionSearchInput) => {
        const parsed = conversationMentionSearchInputSchema.parse(rawInput)
        expect(parsed.projectId).toBe(PROJECT_ID)
        expect(parsed.activeSessionId).toBe(SESSION_ID)
        return new Promise<{ ok: true; value: ConversationMentionSearchResult }>((resolve) => {
          resolvers.push(resolve)
        })
      },
    )
    vi.stubGlobal('pact', { searchConversationMentions })

    const { result, rerender } = renderHook(
      (props: { open: boolean; query: string }) =>
        useConversationMentionSearch({
          open: props.open,
          projectId: PROJECT_ID,
          sessionId: SESSION_ID,
          query: props.query,
        }),
      { initialProps: { open: false, query: '' } },
    )

    expect(searchConversationMentions).not.toHaveBeenCalled()
    expect(result.current).toEqual({
      currentProjectHits: [],
      otherProjectHits: [],
      loading: false,
      stale: false,
      settled: false,
      failed: false,
      retry: expect.any(Function),
    })

    rerender({ open: true, query: '' })
    await act(async () => {
      await flushMicrotasks()
    })
    expect(searchConversationMentions).toHaveBeenCalledTimes(1)
    expect(result.current.loading).toBe(true)

    const initialCurrent = [makeHit('00000000-0000-4000-8000-000000000201', 'OAuth PKCE')]
    const initialOther = [makeHit('00000000-0000-4000-8000-000000000202', 'Stripe Queue', false)]
    await act(async () => {
      resolvers[0]!({
        ok: true,
        value: {
          query: '',
          currentProjectHits: initialCurrent,
          otherProjectHits: initialOther,
          truncated: false,
        },
      })
      await flushMicrotasks()
    })
    expect(result.current.settled).toBe(true)
    expect(result.current.stale).toBe(false)
    expect(result.current.currentProjectHits).toHaveLength(1)
    expect(result.current.otherProjectHits).toHaveLength(1)

    // Typing debounces 120ms while keeping prior hits dimmed (`stale: true`).
    rerender({ open: true, query: 'auth' })
    expect(searchConversationMentions).toHaveBeenCalledTimes(1)
    expect(result.current.loading).toBe(true)
    expect(result.current.stale).toBe(true)
    expect(result.current.currentProjectHits).toHaveLength(1)

    await act(async () => {
      vi.advanceTimersByTime(120)
      await flushMicrotasks()
    })
    expect(searchConversationMentions).toHaveBeenCalledTimes(2)
    expect(searchConversationMentions).toHaveBeenLastCalledWith({
      projectId: PROJECT_ID,
      activeSessionId: SESSION_ID,
      query: 'auth',
      limit: MAX_CONVERSATION_MENTION_TOTAL_RESULTS,
    })

    // If the new query times out after 3s, stale hits from the earlier empty query MUST be cleared.
    await act(async () => {
      vi.advanceTimersByTime(3_000)
      await flushMicrotasks()
    })
    expect(result.current.loading).toBe(false)
    expect(result.current.stale).toBe(false)
    expect(result.current.failed).toBe(true)
    expect(result.current.currentProjectHits).toEqual([])
    expect(result.current.otherProjectHits).toEqual([])
  })

  it('surfaces errors without caching, retries immediately, and clears failed state on reopen', async () => {
    let attempt = 0
    const searchConversationMentions = vi.fn<SearchConversationMentionsFn>(async () => {
      attempt += 1
      if (attempt === 1) {
        return {
          ok: false as const,
          error: { code: 'PERMISSION_DENIED' as const, message: 'denied' },
        }
      }
      if (attempt === 2) {
        return {
          ok: true as const,
          value: {
            query: 'auth',
            currentProjectHits: [makeHit('00000000-0000-4000-8000-000000000205', 'Recovered')],
            otherProjectHits: [],
            truncated: false,
          },
        }
      }
      return {
        ok: false as const,
        error: { code: 'RUNTIME_UNAVAILABLE' as const, message: 'offline' },
      }
    })
    vi.stubGlobal('pact', { searchConversationMentions })

    const { result, rerender } = renderHook(
      (props: { open: boolean; query: string }) =>
        useConversationMentionSearch({
          open: props.open,
          projectId: PROJECT_ID,
          sessionId: SESSION_ID,
          query: props.query,
        }),
      { initialProps: { open: true, query: 'auth' } },
    )

    await act(async () => {
      vi.advanceTimersByTime(120)
      await flushMicrotasks()
    })
    expect(result.current.settled).toBe(true)
    expect(result.current.failed).toBe(true)

    // retry() bypasses the 120ms debounce and clears failure upon success.
    await act(async () => {
      result.current.retry()
      await flushMicrotasks()
    })
    expect(searchConversationMentions).toHaveBeenCalledTimes(2)
    expect(result.current.failed).toBe(false)
    expect(result.current.currentProjectHits).toHaveLength(1)

    // Fail again, close popover, then reopen -> failed resets to false and loading becomes true immediately.
    await act(async () => {
      result.current.retry()
      await flushMicrotasks()
    })
    expect(result.current.failed).toBe(true)

    let resolveReopen!: (value: { ok: true; value: ConversationMentionSearchResult }) => void
    searchConversationMentions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveReopen = resolve
        }),
    )

    rerender({ open: false, query: '' })
    rerender({ open: true, query: '' })
    expect(result.current.failed).toBe(false)
    expect(result.current.loading).toBe(true)

    await act(async () => {
      resolveReopen({
        ok: true,
        value: {
          query: '',
          currentProjectHits: [makeHit('00000000-0000-4000-8000-000000000206', 'Fresh')],
          otherProjectHits: [],
          truncated: false,
        },
      })
      await flushMicrotasks()
    })
    expect(result.current.failed).toBe(false)
    expect(result.current.currentProjectHits[0]?.title).toBe('Fresh')
  })

  it('isolates search cache by hostKey and uses 18s timeout for remote hosts', async () => {
    const localHit = makeHit('00000000-0000-4000-8000-000000000211', 'Local Session')
    let resolveRemote:
      | ((value: { ok: true; value: ConversationMentionSearchResult }) => void)
      | undefined
    const searchConversationMentions = vi.fn<SearchConversationMentionsFn>((input) => {
      if (input.query === '' && !resolveRemote) {
        return Promise.resolve({
          ok: true as const,
          value: {
            query: '',
            currentProjectHits: [localHit],
            otherProjectHits: [],
            truncated: false,
          },
        })
      }
      return new Promise<{ ok: true; value: ConversationMentionSearchResult }>((resolve) => {
        resolveRemote = resolve
      })
    })
    vi.stubGlobal('pact', { searchConversationMentions })

    // Populate local host cache first.
    const { result, rerender } = renderHook(
      (props: { hostKey: string; open: boolean }) =>
        useConversationMentionSearch({
          open: props.open,
          hostKey: props.hostKey,
          projectId: PROJECT_ID,
          sessionId: SESSION_ID,
          query: '',
        }),
      { initialProps: { hostKey: 'local', open: true } },
    )
    await act(async () => {
      await flushMicrotasks()
    })
    expect(result.current.currentProjectHits[0]?.title).toBe('Local Session')

    // Switch to remote host -> must NOT leak cached local hits and must stay loading past 3s.
    searchConversationMentions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRemote = resolve
        }),
    )
    rerender({ hostKey: 'remote:host-1', open: true })
    await act(async () => {
      await flushMicrotasks()
    })
    expect(result.current.currentProjectHits).toEqual([])
    expect(result.current.loading).toBe(true)

    await act(async () => {
      vi.advanceTimersByTime(3_500)
      await flushMicrotasks()
    })
    expect(result.current.loading).toBe(true)
    expect(result.current.failed).toBe(false)

    await act(async () => {
      vi.advanceTimersByTime(REMOTE_RPC_TIMEOUT_MS.read - 3_500)
      await flushMicrotasks()
    })
    expect(result.current.loading).toBe(false)
    expect(result.current.failed).toBe(true)

    // clearConversationMentionSearchCache() evicts cached local entries.
    clearConversationMentionSearchCache()
    searchConversationMentions.mockImplementationOnce(
      () =>
        new Promise(() => {
          // keep pending
        }),
    )
    rerender({ hostKey: 'local', open: true })
    await act(async () => {
      await flushMicrotasks()
    })
    expect(result.current.currentProjectHits).toEqual([])
    expect(result.current.loading).toBe(true)
  })
})
