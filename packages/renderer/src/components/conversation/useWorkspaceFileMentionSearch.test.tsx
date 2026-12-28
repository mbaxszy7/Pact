// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  REMOTE_RPC_TIMEOUT_MS,
  WORKSPACE_FILE_MENTION_MAX_RESULTS,
  workspaceFileSearchInputSchema,
  type DesktopBridge,
  type WorkspaceFileSearchHit,
  type WorkspaceFileSearchInput,
  type WorkspaceFileSearchResult,
} from '@pact/contracts'

import {
  clearWorkspaceFileMentionCache,
  matchesFilesCategoryQuery,
  recordWorkspaceRecentFile,
  useWorkspaceFileMentionSearch,
} from './useWorkspaceFileMentionSearch'

type SearchWorkspaceFilesFn = NonNullable<DesktopBridge['searchWorkspaceFiles']>

function hit(path: string, extra: Partial<WorkspaceFileSearchHit> = {}): WorkspaceFileSearchHit {
  const name = path.includes('/') ? path.slice(path.lastIndexOf('/') + 1) : path
  const parentDir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
  return { path, name, parentDir, ...extra }
}

const PROJECT_ID = '00000000-0000-4000-8000-000000000001'
const SESSION_ID = '00000000-0000-4000-8000-000000000002'

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

describe('useWorkspaceFileMentionSearch', () => {
  beforeEach(() => {
    clearWorkspaceFileMentionCache()
    vi.useFakeTimers()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('sends schema-valid activeSessionId, skips IPC while closed, debounces typing, and keeps stale hits while loading', async () => {
    const resolvers: Array<(value: { ok: true; value: WorkspaceFileSearchResult }) => void> = []
    const searchWorkspaceFiles = vi.fn<SearchWorkspaceFilesFn>(
      (rawInput: WorkspaceFileSearchInput) => {
        const parsed = workspaceFileSearchInputSchema.parse(rawInput)
        expect(parsed.projectId).toBe(PROJECT_ID)
        expect(parsed.activeSessionId).toBe(SESSION_ID)
        return new Promise<{ ok: true; value: WorkspaceFileSearchResult }>((resolve) => {
          resolvers.push(resolve)
        })
      },
    )
    vi.stubGlobal('pact', { searchWorkspaceFiles })

    const { result, rerender } = renderHook(
      (props: { open: boolean; query: string }) =>
        useWorkspaceFileMentionSearch({
          open: props.open,
          projectId: PROJECT_ID,
          sessionId: SESSION_ID,
          query: props.query,
        }),
      { initialProps: { open: false, query: '' } },
    )

    expect(searchWorkspaceFiles).not.toHaveBeenCalled()
    expect(result.current).toEqual({
      hits: [],
      loading: false,
      stale: false,
      settled: false,
      failed: false,
      retry: expect.any(Function),
    })

    // Opening with an empty query fetches immediately (0ms debounce).
    rerender({ open: true, query: '' })
    await act(async () => {
      await flushMicrotasks()
    })
    expect(searchWorkspaceFiles).toHaveBeenCalledTimes(1)
    expect(result.current.loading).toBe(true)

    const initialHits = [hit('src/auth/token-store.ts', { gitStatus: 'M' }), hit('README.md')]
    await act(async () => {
      resolvers[0]!({
        ok: true,
        value: { query: '', hits: initialHits, truncated: false },
      })
      await flushMicrotasks()
    })
    expect(result.current.settled).toBe(true)
    expect(result.current.stale).toBe(false)
    expect(result.current.hits.map((item) => item.path)).toEqual([
      'src/auth/token-store.ts',
      'README.md',
    ])

    // Typing debounces 120ms and keeps prior hits dimmed (`stale: true`) to avoid layout flicker.
    rerender({ open: true, query: 'tok' })
    expect(searchWorkspaceFiles).toHaveBeenCalledTimes(1)
    expect(result.current.loading).toBe(true)
    expect(result.current.stale).toBe(true)
    expect(result.current.hits).toHaveLength(2)

    await act(async () => {
      vi.advanceTimersByTime(119)
      await flushMicrotasks()
    })
    expect(searchWorkspaceFiles).toHaveBeenCalledTimes(1)

    await act(async () => {
      vi.advanceTimersByTime(1)
      await flushMicrotasks()
    })
    expect(searchWorkspaceFiles).toHaveBeenCalledTimes(2)
    expect(searchWorkspaceFiles).toHaveBeenLastCalledWith({
      projectId: PROJECT_ID,
      activeSessionId: SESSION_ID,
      query: 'tok',
      limit: WORKSPACE_FILE_MENTION_MAX_RESULTS,
    })
  })

  it('clears stale hits when a subsequent search hits the 3s timeout', async () => {
    const resolvers: Array<(value: { ok: true; value: WorkspaceFileSearchResult }) => void> = []
    const searchWorkspaceFiles = vi.fn<SearchWorkspaceFilesFn>(
      (rawInput: WorkspaceFileSearchInput) => {
        workspaceFileSearchInputSchema.parse(rawInput)
        return new Promise<{ ok: true; value: WorkspaceFileSearchResult }>((resolve) => {
          resolvers.push(resolve)
        })
      },
    )
    vi.stubGlobal('pact', { searchWorkspaceFiles })

    const { result, rerender } = renderHook(
      (props: { query: string }) =>
        useWorkspaceFileMentionSearch({
          open: true,
          projectId: PROJECT_ID,
          sessionId: SESSION_ID,
          query: props.query,
        }),
      { initialProps: { query: 'foo' } },
    )

    await act(async () => {
      vi.advanceTimersByTime(120)
      await flushMicrotasks()
    })
    await act(async () => {
      resolvers[0]!({
        ok: true,
        value: {
          query: 'foo',
          hits: [hit('src/foo.ts')],
          truncated: false,
        },
      })
      await flushMicrotasks()
    })
    expect(result.current.hits.map((item) => item.path)).toEqual(['src/foo.ts'])

    rerender({ query: 'foozzz' })
    await act(async () => {
      vi.advanceTimersByTime(120)
      await flushMicrotasks()
    })
    expect(result.current.stale).toBe(true)
    expect(result.current.hits).toHaveLength(1)

    await act(async () => {
      vi.advanceTimersByTime(3_000)
      await flushMicrotasks()
    })
    expect(result.current).toEqual({
      hits: [],
      loading: false,
      stale: false,
      settled: true,
      failed: true,
      retry: expect.any(Function),
    })
  })

  it('ranks git-changed files ahead of session MRU and clean workspace files on zero query', async () => {
    const mruSession = '00000000-0000-4000-8000-000000000099'
    recordWorkspaceRecentFile(mruSession, 'src/recent-older.ts')
    recordWorkspaceRecentFile(mruSession, './src/recent-newest.ts')

    const searchWorkspaceFiles = vi.fn<SearchWorkspaceFilesFn>(
      async (rawInput: WorkspaceFileSearchInput) => {
        workspaceFileSearchInputSchema.parse(rawInput)
        return {
          ok: true as const,
          value: {
            query: '',
            hits: [
              hit('src/clean-a.ts'),
              hit('src/recent-older.ts'),
              hit('src/modified.ts', { gitStatus: 'M' as const }),
              hit('src/recent-newest.ts'),
            ],
            truncated: false,
          },
        }
      },
    )
    vi.stubGlobal('pact', { searchWorkspaceFiles })

    const { result } = renderHook(() =>
      useWorkspaceFileMentionSearch({
        open: true,
        projectId: PROJECT_ID,
        sessionId: mruSession,
        query: '',
      }),
    )

    await act(async () => {
      await flushMicrotasks()
    })

    expect(result.current.hits.map((item) => item.path)).toEqual([
      'src/modified.ts',
      'src/recent-newest.ts',
      'src/recent-older.ts',
      'src/clean-a.ts',
    ])
  })

  it('surfaces errors, retries immediately, and clears failed state on reopen', async () => {
    let attempt = 0
    const searchWorkspaceFiles = vi.fn<SearchWorkspaceFilesFn>(async () => {
      attempt += 1
      if (attempt === 1) {
        return {
          ok: false as const,
          error: { code: 'RUNTIME_UNAVAILABLE' as const, message: 'boom' },
        }
      }
      if (attempt === 2) {
        return {
          ok: true as const,
          value: { query: 'auth', hits: [hit('src/auth.ts')], truncated: false },
        }
      }
      return {
        ok: false as const,
        error: { code: 'RUNTIME_UNAVAILABLE' as const, message: 'second failure' },
      }
    })
    vi.stubGlobal('pact', { searchWorkspaceFiles })

    const { result, rerender } = renderHook(
      (props: { open: boolean; query: string }) =>
        useWorkspaceFileMentionSearch({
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
    expect(result.current.hits).toEqual([])

    // retry() re-fetches immediately (0ms debounce) without waiting 120ms.
    await act(async () => {
      result.current.retry()
      await flushMicrotasks()
    })
    expect(searchWorkspaceFiles).toHaveBeenCalledTimes(2)
    expect(result.current.failed).toBe(false)
    expect(result.current.hits.map((item) => item.path)).toEqual(['src/auth.ts'])

    // Trigger another failure, close popover, and reopen -> must reset failed to loading immediately.
    await act(async () => {
      result.current.retry()
      await flushMicrotasks()
    })
    expect(result.current.failed).toBe(true)

    let resolveReopen!: (value: { ok: true; value: WorkspaceFileSearchResult }) => void
    searchWorkspaceFiles.mockImplementationOnce(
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
        value: { query: '', hits: [hit('README.md')], truncated: false },
      })
      await flushMicrotasks()
    })
    expect(result.current.failed).toBe(false)
    expect(result.current.hits.map((item) => item.path)).toEqual(['README.md'])
  })

  it('ignores trailing-space query edits, applies remote 18s timeout, isolates MRU by hostKey, and matches Files keywords', async () => {
    const resolvers: Array<(value: { ok: true; value: WorkspaceFileSearchResult }) => void> = []
    const searchWorkspaceFiles = vi.fn<SearchWorkspaceFilesFn>(
      () =>
        new Promise<{ ok: true; value: WorkspaceFileSearchResult }>((resolve) => {
          resolvers.push(resolve)
        }),
    )
    vi.stubGlobal('pact', { searchWorkspaceFiles })

    const { result, rerender } = renderHook(
      (props: { hostKey: string; query: string }) =>
        useWorkspaceFileMentionSearch({
          open: true,
          hostKey: props.hostKey,
          projectId: PROJECT_ID,
          sessionId: SESSION_ID,
          query: props.query,
        }),
      { initialProps: { hostKey: 'remote:host-1', query: 'foo' } },
    )

    await act(async () => {
      vi.advanceTimersByTime(120)
      await flushMicrotasks()
    })
    expect(searchWorkspaceFiles).toHaveBeenCalledTimes(1)

    // Appending trailing whitespace keeps trimmed query identical -> no redundant IPC.
    rerender({ hostKey: 'remote:host-1', query: 'foo ' })
    await act(async () => {
      vi.advanceTimersByTime(200)
      await flushMicrotasks()
    })
    expect(searchWorkspaceFiles).toHaveBeenCalledTimes(1)

    // Remote host stays loading past 3s local timeout and fails only at REMOTE_RPC_TIMEOUT_MS.read (18s).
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

    // MRU is isolated per hostKey.
    recordWorkspaceRecentFile(SESSION_ID, 'src/remote-only.ts', 'remote:host-1')
    searchWorkspaceFiles.mockImplementation(async () => ({
      ok: true as const,
      value: {
        query: '',
        hits: [hit('src/a-clean.ts'), hit('src/remote-only.ts')],
        truncated: false,
      },
    }))

    rerender({ hostKey: 'local', query: '' })
    await act(async () => {
      await flushMicrotasks()
    })
    expect(result.current.hits.map((item) => item.path)).toEqual([
      'src/a-clean.ts',
      'src/remote-only.ts',
    ])

    rerender({ hostKey: 'remote:host-1', query: '' })
    await act(async () => {
      await flushMicrotasks()
    })
    expect(result.current.hits.map((item) => item.path)).toEqual([
      'src/remote-only.ts',
      'src/a-clean.ts',
    ])

    // matchesFilesCategoryQuery matches empty, English, and Chinese keywords.
    expect(matchesFilesCategoryQuery('')).toBe(true)
    expect(matchesFilesCategoryQuery('f')).toBe(true)
    expect(matchesFilesCategoryQuery('files')).toBe(true)
    expect(matchesFilesCategoryQuery('path')).toBe(true)
    expect(matchesFilesCategoryQuery('文件')).toBe(true)
    expect(matchesFilesCategoryQuery('路径')).toBe(true)
    expect(matchesFilesCategoryQuery('oauth')).toBe(false)
  })
})
