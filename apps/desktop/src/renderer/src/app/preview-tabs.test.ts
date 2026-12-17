import { describe, expect, it } from 'vitest'

import {
  activatePreviewTab,
  buildFilePreviewTabId,
  closeAllPreviewTabs,
  closeOtherPreviewTabs,
  closePreviewTab,
  closePreviewTabsToRight,
  dehydrateBackgroundPreviewPayloads,
  EMPTY_PREVIEW_WORKBENCH_STATE,
  estimateWorkbenchResidentBytes,
  getSessionPreviewTabs,
  isPreviewTabDehydrated,
  isPreviewTabIdleExpired,
  MAX_PREVIEW_SESSION_RESIDENT_BYTES,
  MAX_PREVIEW_TAB_SESSIONS,
  MAX_PREVIEW_TABS_PER_SESSION,
  MAX_PREVIEW_WORKBENCH_RESIDENT_BYTES,
  openFilePreviewTab,
  openRichBlockPreviewTab,
  pinPreviewTab,
  PREVIEW_TAB_IDLE_TTL_MS,
  resolvePreviewTabRequest,
  updatePreviewTabUi,
} from './preview-tabs'

describe('Right-side bounded multi-tab preview workbench (Phase 2)', () => {
  it('appends distinct files and images directly as separate tabs, activates existing tabs without duplicating, and protects pinned tabs from LRU eviction', () => {
    let state = EMPTY_PREVIEW_WORKBENCH_STATE

    const openA = openFilePreviewTab(state, {
      sessionId: 'sess-1',
      kind: 'file',
      target: { path: 'docs/a.md' },
      requestId: 1,
      now: 100,
    })
    state = openA.state
    expect(getSessionPreviewTabs(state, 'sess-1').tabs).toHaveLength(1)
    expect(getSessionPreviewTabs(state, 'sess-1').activeTab?.pinned).toBe(false)
    expect(getSessionPreviewTabs(state, 'sess-1').activeTab?.viewMode).toBe('preview')

    // Opening B appends a second tab directly instead of replacing A
    const openB = openFilePreviewTab(state, {
      sessionId: 'sess-1',
      kind: 'file',
      target: { path: 'docs/b.html' },
      requestId: 2,
      now: 200,
    })
    state = openB.state
    expect(getSessionPreviewTabs(state, 'sess-1').tabs.map((t) => t.title)).toEqual([
      'a.md',
      'b.html',
    ])
    expect(getSessionPreviewTabs(state, 'sess-1').activeTab?.id).toBe(openB.tabId)

    // Opening image C appends a third tab; re-clicking A activates A without duplicating
    state = pinPreviewTab(state, 'sess-1', openB.tabId, true)
    const openC = openFilePreviewTab(state, {
      sessionId: 'sess-1',
      kind: 'image',
      target: { path: 'assets/shot.png' },
      requestId: 3,
      now: 300,
    })
    state = openC.state
    expect(getSessionPreviewTabs(state, 'sess-1').tabs.map((t) => [t.title, t.pinned])).toEqual([
      ['a.md', false],
      ['b.html', true],
      ['shot.png', false],
    ])

    const reopenA = openFilePreviewTab(state, {
      sessionId: 'sess-1',
      kind: 'file',
      target: { path: 'docs/a.md' },
      requestId: 4,
      now: 400,
    })
    state = reopenA.state
    expect(reopenA.tabId).toBe(openA.tabId)
    expect(getSessionPreviewTabs(state, 'sess-1').tabs).toHaveLength(3)
    expect(getSessionPreviewTabs(state, 'sess-1').activeTab?.id).toBe(openA.tabId)
  })

  it('refreshes lastAccessedAt when closing an active tab or closing tabs to the right promotes a neighbor tab', () => {
    let state = EMPTY_PREVIEW_WORKBENCH_STATE
    const ids: string[] = []
    for (let i = 0; i < MAX_PREVIEW_TABS_PER_SESSION; i += 1) {
      const letter = String.fromCharCode(65 + i) // A..H
      const opened = openFilePreviewTab(state, {
        sessionId: 'sess-1',
        kind: 'file',
        target: { path: `src/${letter}.ts` },
        requestId: i + 1,
        now: (i + 1) * 100,
      })
      state = opened.state
      ids.push(opened.tabId)
    }

    // Activate A (index 0) and then close A -> B becomes active and gets refreshed lastAccessedAt=900
    state = activatePreviewTab(state, 'sess-1', ids[0]!, 850)
    state = closePreviewTab(state, 'sess-1', ids[0]!, 900)
    expect(getSessionPreviewTabs(state, 'sess-1').activeTab?.id).toBe(ids[1])
    expect(getSessionPreviewTabs(state, 'sess-1').activeTab?.lastAccessedAt).toBe(900)

    // Append I and J -> C (oldest unpinned at ts=300) is evicted while freshly promoted B (ts=900) is kept
    state = openFilePreviewTab(state, {
      sessionId: 'sess-1',
      kind: 'file',
      target: { path: 'src/I.ts' },
      requestId: 9,
      now: 1000,
    }).state
    state = openFilePreviewTab(state, {
      sessionId: 'sess-1',
      kind: 'file',
      target: { path: 'src/J.ts' },
      requestId: 10,
      now: 1100,
    }).state
    const titlesAfterCloseActive = getSessionPreviewTabs(state, 'sess-1').tabs.map((t) => t.title)
    expect(titlesAfterCloseActive).toContain('B.ts')
    expect(titlesAfterCloseActive).not.toContain('C.ts')

    // Closing tabs to the right of B while J is active promotes B and refreshes its lastAccessedAt
    state = closePreviewTabsToRight(state, 'sess-1', ids[1]!, 1500)
    expect(getSessionPreviewTabs(state, 'sess-1').activeTab?.id).toBe(ids[1])
    expect(getSessionPreviewTabs(state, 'sess-1').activeTab?.lastAccessedAt).toBe(1500)
  })

  it('strictly caps at 8 tabs per session with LRU eviction (unpinned first, then oldest non-active) and 16 sessions LRU', () => {
    let state = EMPTY_PREVIEW_WORKBENCH_STATE
    const openedIds: string[] = []

    // Open 8 pinned tabs with increasing access timestamps
    for (let i = 1; i <= MAX_PREVIEW_TABS_PER_SESSION; i += 1) {
      const opened = openFilePreviewTab(state, {
        sessionId: 'sess-1',
        kind: 'file',
        target: { path: `src/file-${i}.ts` },
        requestId: i,
        pin: true,
        now: i * 100,
      })
      state = opened.state
      openedIds.push(opened.tabId)
    }
    expect(getSessionPreviewTabs(state, 'sess-1').tabs).toHaveLength(MAX_PREVIEW_TABS_PER_SESSION)

    // Touch file-1 so file-2 becomes the oldest non-active tab
    state = activatePreviewTab(state, 'sess-1', openedIds[0]!, 950)

    // Opening 9th pinned tab evicts file-2 (oldest LRU), keeping cap at 8
    const open9 = openFilePreviewTab(state, {
      sessionId: 'sess-1',
      kind: 'file',
      target: { path: 'src/file-9.ts' },
      requestId: 9,
      pin: true,
      now: 1000,
    })
    state = open9.state
    const titles = getSessionPreviewTabs(state, 'sess-1').tabs.map((t) => t.title)
    expect(titles).toHaveLength(MAX_PREVIEW_TABS_PER_SESSION)
    expect(titles).toContain('file-1.ts')
    expect(titles).not.toContain('file-2.ts')
    expect(titles).toContain('file-9.ts')

    // Opening across 17 sessions prunes the oldest session (sess-1) while keeping 16 sessions
    let multi = EMPTY_PREVIEW_WORKBENCH_STATE
    for (let s = 1; s <= MAX_PREVIEW_TAB_SESSIONS + 1; s += 1) {
      multi = openFilePreviewTab(multi, {
        sessionId: `sess-${s}`,
        kind: 'file',
        target: { path: 'README.md' },
        requestId: s,
        now: s * 10,
      }).state
    }
    expect(multi.sessionOrder).toHaveLength(MAX_PREVIEW_TAB_SESSIONS)
    expect(multi.tabsBySession['sess-1']).toBeUndefined()
    expect(multi.tabsBySession[`sess-${MAX_PREVIEW_TAB_SESSIONS + 1}`]).toBeDefined()
  })

  it('namespaces tab IDs by rootScope, guards stale requestId settlements, and supports rich-block and close actions', () => {
    const idMain = buildFilePreviewTabId('sess-1', 'file', 'docs/a.md', { kind: 'main' })
    const idWt = buildFilePreviewTabId('sess-1', 'file', 'docs/a.md', {
      kind: 'worktree',
      worktreeId: 'wt-1',
    })
    const idCurrent = buildFilePreviewTabId('sess-1', 'file', 'docs/a.md')
    expect(new Set([idMain, idWt, idCurrent]).size).toBe(3)

    let state = EMPTY_PREVIEW_WORKBENCH_STATE
    const t1 = openFilePreviewTab(state, {
      sessionId: 'sess-1',
      kind: 'file',
      target: { path: 'docs/a.md', rootScope: { kind: 'main' } },
      requestId: 10,
      pin: true,
    })
    state = t1.state

    // Re-trigger load with requestId=11 -> stale requestId=10 MUST be ignored
    const t1Reload = openFilePreviewTab(state, {
      sessionId: 'sess-1',
      kind: 'file',
      target: { path: 'docs/a.md', rootScope: { kind: 'main' } },
      requestId: 11,
    })
    state = t1Reload.state
    state = resolvePreviewTabRequest(state, 'sess-1', t1.tabId, 10, { error: 'stale failure' })
    expect(getSessionPreviewTabs(state, 'sess-1').activeTab?.loading).toBe(true)
    expect(getSessionPreviewTabs(state, 'sess-1').activeTab?.error).toBeUndefined()

    // Matching requestId=11 settles cleanly
    state = resolvePreviewTabRequest(state, 'sess-1', t1.tabId, 11, {
      file: {
        sessionId: 'sess-1',
        relativePath: '[main] docs/a.md',
        content: '# Fresh',
        contentHash: 'a'.repeat(64),
        lineCount: 1,
        updatedAt: '2026-12-16T00:00:00.000Z',
      },
    })
    expect(getSessionPreviewTabs(state, 'sess-1').activeTab?.loading).toBe(false)
    expect(getSessionPreviewTabs(state, 'sess-1').activeTab?.title).toBe('a.md')

    // Mark dirty + update htmlViewport
    state = updatePreviewTabUi(state, 'sess-1', t1.tabId, {
      dirtyOnDisk: true,
      htmlViewport: 'mobile',
      bumpReloadNonce: true,
    })
    expect(getSessionPreviewTabs(state, 'sess-1').activeTab).toMatchObject({
      dirtyOnDisk: true,
      htmlViewport: 'mobile',
      reloadNonce: 1,
    })

    // Add a rich-block tab and a third file tab, then exercise close-to-right, close-others, close-tab, close-all
    const tRich = openRichBlockPreviewTab(state, {
      sessionId: 'sess-1',
      payload: { kind: 'mermaid', title: 'Flow', code: 'graph LR; A-->B' },
      pin: true,
    })
    state = tRich.state
    const t3 = openFilePreviewTab(state, {
      sessionId: 'sess-1',
      kind: 'file',
      target: { path: 'docs/c.ts' },
      requestId: 12,
      pin: true,
    })
    state = t3.state
    expect(getSessionPreviewTabs(state, 'sess-1').tabs).toHaveLength(3)

    state = closePreviewTabsToRight(state, 'sess-1', tRich.tabId)
    expect(getSessionPreviewTabs(state, 'sess-1').tabs.map((t) => t.id)).toEqual([
      t1.tabId,
      tRich.tabId,
    ])
    state = closeOtherPreviewTabs(state, 'sess-1', tRich.tabId)
    expect(getSessionPreviewTabs(state, 'sess-1').tabs.map((t) => t.id)).toEqual([tRich.tabId])
    state = closePreviewTab(state, 'sess-1', tRich.tabId)
    expect(getSessionPreviewTabs(state, 'sess-1').tabs).toHaveLength(0)
    expect(closeAllPreviewTabs(state, 'sess-1').tabsBySession['sess-1']).toBeUndefined()
  })

  it('enforces per-session (12 MiB) & global (24 MiB) resident budgets while protecting displayedSessionId and excluding the displayed active tab from 5-min idle expiry', () => {
    let state = EMPTY_PREVIEW_WORKBENCH_STATE
    const chunk2MiB = 'X'.repeat(1_024 * 1_024) // 2 MiB UTF-16 in-memory estimate

    // Populate 7 tabs (~14 MiB total) in sess-1 -> exceeds 12 MiB per-session budget
    const tabIds: string[] = []
    for (let i = 1; i <= 7; i += 1) {
      const opened = openFilePreviewTab(state, {
        sessionId: 'sess-1',
        kind: 'file',
        target: { path: `src/big-${i}.ts` },
        requestId: i,
        now: i * 100,
      })
      tabIds.push(opened.tabId)
      state = resolvePreviewTabRequest(opened.state, 'sess-1', opened.tabId, i, {
        file: {
          sessionId: 'sess-1',
          relativePath: `src/big-${i}.ts`,
          content: chunk2MiB,
          contentHash: String(i).repeat(64).slice(0, 64),
          lineCount: 1,
          updatedAt: '2026-12-16T00:00:00.000Z',
        },
        now: i * 100,
        displayedSessionId: 'sess-1',
      })
    }
    expect(estimateWorkbenchResidentBytes(state)).toBeLessThanOrEqual(
      MAX_PREVIEW_SESSION_RESIDENT_BYTES,
    )
    // Oldest background tab (big-1) was dehydrated while active tab (big-7) stayed resident
    const sess1Tabs = getSessionPreviewTabs(state, 'sess-1').tabs
    expect(isPreviewTabDehydrated(sess1Tabs[0]!)).toBe(true)
    expect(isPreviewTabDehydrated(sess1Tabs.at(-1)!)).toBe(false)

    // Already-displayed active tab (big-7) after >5 min is NOT idle-expired; non-active tab (big-6) IS
    const afterTtl = 700 + PREVIEW_TAB_IDLE_TTL_MS + 10_000
    const activeTab = getSessionPreviewTabs(state, 'sess-1').activeTab!
    const bgTab = sess1Tabs.find((t) => t.id === tabIds[5])!
    expect(isPreviewTabIdleExpired(state, 'sess-1', 'sess-1', activeTab, afterTtl)).toBe(false)
    expect(isPreviewTabIdleExpired(state, 'sess-1', 'sess-1', bgTab, afterTtl)).toBe(true)

    // Clicking the already-displayed active tab after >5 min keeps its payload intact while dehydrating idle bg tabs
    state = activatePreviewTab(state, 'sess-1', activeTab.id, afterTtl, 'sess-1')
    expect(isPreviewTabDehydrated(getSessionPreviewTabs(state, 'sess-1').activeTab!)).toBe(false)
    expect(
      isPreviewTabDehydrated(
        getSessionPreviewTabs(state, 'sess-1').tabs.find((t) => t.id === tabIds[5])!,
      ),
    ).toBe(true)

    // Populate 3 sessions to exceed global 24 MiB cap while protecting displayedSessionId='sess-display'
    let multi = EMPTY_PREVIEW_WORKBENCH_STATE
    const big4MiB = 'Y'.repeat(2 * 1024 * 1024) // 4 MiB UTF-16
    for (const sid of ['sess-display', 'sess-bg-1', 'sess-bg-2', 'sess-bg-3']) {
      for (let k = 1; k <= 2; k += 1) {
        const opened = openFilePreviewTab(multi, {
          sessionId: sid,
          kind: 'file',
          target: { path: `src/${sid}-${k}.ts` },
          requestId: k,
          now: 1000 + k,
        })
        multi = resolvePreviewTabRequest(opened.state, sid, opened.tabId, k, {
          file: {
            sessionId: sid,
            relativePath: `src/${sid}-${k}.ts`,
            content: big4MiB,
            contentHash: 'b'.repeat(64),
            lineCount: 1,
            updatedAt: '2026-12-16T00:00:00.000Z',
          },
          now: 1000 + k,
          displayedSessionId: 'sess-display',
        })
      }
    }
    multi = dehydrateBackgroundPreviewPayloads(multi, 'sess-display', 2000)
    expect(estimateWorkbenchResidentBytes(multi)).toBeLessThanOrEqual(
      MAX_PREVIEW_WORKBENCH_RESIDENT_BYTES,
    )
    expect(isPreviewTabDehydrated(getSessionPreviewTabs(multi, 'sess-display').activeTab!)).toBe(
      false,
    )
  })
})
