// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  workspaceFileSearchInputSchema,
  type DesktopBridge,
  type WorkspaceFileSearchHit,
  type WorkspaceFileSearchInput,
  type WorkspaceFileSearchResult,
} from '@pact/contracts'

import {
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
    expect(result.current).toEqual({ hits: [], loading: false, stale: false, settled: false })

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
      limit: 12,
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
    expect(result.current).toEqual({ hits: [], loading: false, stale: false, settled: true })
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
})
