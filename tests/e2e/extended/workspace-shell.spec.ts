import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { defaultBuiltInAdvisorRole } from '../../../packages/contracts/src/index.js'
import { PactDatabase } from '../../../packages/persistence/src/index.js'
import { quitPact } from '../native-quit.js'
import { test } from '../runtime-fixture.js'
import { createRuntimeFixture, type RuntimeFixture } from '../runtime-fixture.js'

const migrationsFolder = resolve(import.meta.dirname, '../../../packages/persistence/drizzle')

async function setContentSize(
  electronApp: ElectronApplication,
  window: Page,
  width: number,
  height: number,
  viewport: 'wide' | 'compact' | 'narrow',
): Promise<void> {
  await electronApp.evaluate(
    ({ BrowserWindow }, size) => {
      const mainWindow = BrowserWindow.getAllWindows().at(0)
      if (!mainWindow) throw new Error('Main Electron window was not available.')
      mainWindow.setContentSize(size.width, size.height)
    },
    { height, width },
  )
  await expect
    .poll(() => window.evaluate(() => [globalThis.innerWidth, globalThis.innerHeight]))
    .toEqual([width, height])
  await expect(window.locator(`[data-workspace-viewport="${viewport}"]`)).toBeVisible()
}

async function addProject(
  fixture: RuntimeFixture,
  electronApp: ElectronApplication,
  window: Page,
): Promise<void> {
  const projectDirectory = await fixture.createProjectDirectory('layout-project')
  await electronApp.evaluate(({ dialog }, directoryPath) => {
    Reflect.set(dialog, 'showOpenDialog', async () => ({
      canceled: false,
      filePaths: [directoryPath],
    }))
  }, projectDirectory)
  await window.getByRole('button', { name: 'Add project', exact: true }).click()
  await expect(
    window.getByRole('button', { name: 'Collapse Project layout-project', exact: true }),
  ).toBeVisible()
  await expect(
    window.getByRole('button', { name: 'Collapse Project layout-project', exact: true }),
  ).toHaveText('layout-project')
}

test('resizes and collapses the Project navigation without squeezing its content', async () => {
  const fixture = await createRuntimeFixture()
  const electronApp = await fixture.launch()

  try {
    const window = await electronApp.firstWindow()
    await addProject(fixture, electronApp, window)
    await setContentSize(electronApp, window, 1600, 1000, 'wide')

    const navigationPanel = window.getByTestId('workspace-navigation')
    const workspacePanel = window.getByTestId('workspace-center')
    const separator = window.getByRole('separator', { name: 'Resize navigation' })
    const navigationContent = navigationPanel.locator(':scope > .workspace-panel-content')

    await expect(navigationPanel).toBeVisible()
    await expect(workspacePanel).toBeVisible()
    await expect(separator).toHaveCSS('width', '1px')
    const initialNavigationWidth = (await navigationPanel.boundingBox())?.width
    await separator.focus()
    await window.keyboard.press('ArrowRight')
    await expect
      .poll(async () => (await navigationPanel.boundingBox())?.width)
      .not.toBe(initialNavigationWidth)

    const contentWidthBeforeClose = await navigationContent.evaluate(
      (element) => element.getBoundingClientRect().width,
    )
    await window.getByRole('button', { name: 'Hide navigation panel' }).click()
    const navigationToggle = window.getByRole('button', { name: 'Show navigation panel' })
    await expect(navigationToggle).toBeFocused()
    await window.waitForTimeout(100)
    await expect
      .poll(() => navigationContent.evaluate((element) => element.getBoundingClientRect().width))
      .toBeCloseTo(contentWidthBeforeClose, 0)
    await expect
      .poll(() => navigationPanel.evaluate((element) => element.getBoundingClientRect().width))
      .toBeLessThan(1)

    await navigationToggle.click()
    await expect
      .poll(() => navigationPanel.evaluate((element) => element.getBoundingClientRect().width))
      .toBeGreaterThan(190)
    await expect(window.getByRole('button', { name: 'Open context panel' })).toHaveCount(0)
  } finally {
    await quitPact(electronApp)
    await fixture.dispose()
  }
})

test('keeps Project navigation left of the workspace at the minimum supported width', async () => {
  const fixture = await createRuntimeFixture()
  const electronApp = await fixture.launch()

  try {
    const window = await electronApp.firstWindow()
    await addProject(fixture, electronApp, window)
    await setContentSize(electronApp, window, 720, 900, 'narrow')

    const readTopology = async (): Promise<{
      navigation: number[]
      rootScroll: number[]
      workspace: number[]
      sheetGap: number
    }> =>
      window.evaluate(() => {
        const navigation = document.querySelector<HTMLElement>('[aria-label="Navigation"]')
        const workspace = document.querySelector<HTMLElement>('[aria-label="Workspace"]')
        if (!navigation || !workspace) throw new Error('Constrained topology target missing.')
        const navigationBounds = navigation.getBoundingClientRect()
        const workspaceBounds = workspace.getBoundingClientRect()
        const sheetGap = Number.parseFloat(
          getComputedStyle(document.documentElement).getPropertyValue('--pact-sheet-gap'),
        )
        return {
          navigation: [navigationBounds.left, navigationBounds.right],
          workspace: [workspaceBounds.left, workspaceBounds.right],
          rootScroll: [document.documentElement.scrollLeft, document.documentElement.scrollTop],
          sheetGap: Number.isFinite(sheetGap) ? sheetGap : 0,
        }
      })

    // The navigation surface has an existing 240 ms entrance transition.
    // Observe its settled position before asserting the unchanged topology.
    await expect.poll(async () => (await readTopology()).navigation[0]).toBe(0)
    const expanded = await readTopology()
    expect(expanded.navigation[0]).toBe(0)
    expect(expanded.navigation[1]).toBeLessThanOrEqual(expanded.workspace[0] ?? 0)
    expect(expanded.rootScroll).toEqual([0, 0])

    const separator = window.getByRole('separator', { name: 'Resize navigation' })
    await window.getByRole('button', { name: 'Hide navigation panel' }).click()
    await expect
      .poll(() =>
        window
          .getByTestId('workspace-navigation')
          .evaluate((element) => element.getBoundingClientRect().width),
      )
      .toBeLessThan(1)
    await expect(separator).toHaveCSS('width', '0px')
    const collapsed = await readTopology()
    expect(collapsed.sheetGap).toBe(8)
    expect(collapsed.workspace[0]).toBeCloseTo(collapsed.sheetGap, 0)
    expect(collapsed.rootScroll).toEqual([0, 0])

    await window.getByRole('button', { name: 'Show navigation panel' }).click()
    await expect
      .poll(() =>
        window
          .getByTestId('workspace-navigation')
          .evaluate((element) => element.getBoundingClientRect().width),
      )
      .toBeGreaterThan(190)
    await expect
      .poll(() =>
        window.evaluate(
          () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        ),
      )
      .toBe(true)
  } finally {
    await quitPact(electronApp)
    await fixture.dispose()
  }
})

test('keeps unified overlay scrollbars zero-shift across drag, hover stages, sidebar menus, and HTML mobile toggles', async () => {
  const fixture = await createRuntimeFixture({ mode: 'ui' })
  let electronApp: ElectronApplication | undefined
  try {
    const projectDir = await fixture.createProjectDirectory('scrollbar-e2e', true)
    const extraProjectDirs = [
      await fixture.createProjectDirectory('scrollbar-e2e-extra-1', true),
      await fixture.createProjectDirectory('scrollbar-e2e-extra-2', true),
      await fixture.createProjectDirectory('scrollbar-e2e-extra-3', true),
      await fixture.createProjectDirectory('scrollbar-e2e-extra-4', true),
    ]
    await writeFile(
      join(projectDir, 'preview.html'),
      `<!doctype html><html><body><h1 id="probe-heading">HTML Sandbox Alive</h1><p>${'Scrollable preview paragraph. '.repeat(60)}</p></body></html>`,
      'utf8',
    )

    const db = await PactDatabase.open({ filePath: fixture.databaseFile, migrationsFolder })
    const projectId = randomUUID()
    const sessionId = randomUUID()
    const nowMs = Date.now()
    const now = new Date(nowMs).toISOString()
    try {
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'Scrollbar E2E',
        directoryPath: projectDir,
        kind: 'git',
        createdAt: now,
      })
      const sessionDefaults = {
        lead: { agentId: 'codex' as const, model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('claude')],
      }
      db.sessionRepository.create(
        { id: sessionId, projectId, title: 'Unified Scrollbars E2E', createdAt: now },
        sessionDefaults,
      )
      for (let i = 0; i < 4; i += 1) {
        db.sessionRepository.create(
          {
            id: randomUUID(),
            projectId,
            title: `Sidebar Overflow Session ${i + 1}`,
            createdAt: new Date(nowMs - (i + 2) * 1000).toISOString(),
          },
          sessionDefaults,
        )
      }
      for (const [projectIndex, extraDir] of extraProjectDirs.entries()) {
        const extraProjectId = randomUUID()
        db.projectCatalogRepository.add({
          id: extraProjectId,
          name: `Scrollbar E2E Extra ${projectIndex + 1}`,
          directoryPath: extraDir,
          kind: 'git',
          createdAt: new Date(nowMs - (projectIndex + 1) * 1000).toISOString(),
        })
        for (let i = 0; i < 5; i += 1) {
          db.sessionRepository.create(
            {
              id: randomUUID(),
              projectId: extraProjectId,
              title: `Extra ${projectIndex + 1} Session ${i + 1}`,
              createdAt: new Date(nowMs - (projectIndex * 10 + i + 20) * 1000).toISOString(),
            },
            sessionDefaults,
          )
        }
      }
      for (let i = 0; i < 6; i += 1) {
        const started = db.conversationRepository.beginRun({
          sessionId,
          clientMessageId: randomUUID(),
          content: `Turn ${i + 1}: verify unified overlay scrollbar behavior`,
          expectedCommentsRevision: i,
          commentIds: [],
          agentId: 'codex',
          settingsRevision: 1,
          model: null,
          effort: null,
        })
        db.conversationRepository.applyEvent(sessionId, started.run.id, {
          type: 'text.completed',
          agentId: 'codex',
          turnId: `sb-turn-${i + 1}`,
          outputId: `sb-out-${i + 1}`,
          text: `Inspect [\`preview.html\`](preview.html).\n\n${'Long transcript paragraph for unified overlay scrollbar regression testing. '.repeat(14)}`,
        })
        db.conversationRepository.applyEvent(sessionId, started.run.id, {
          type: 'turn.completed',
          agentId: 'codex',
          turnId: `sb-turn-${i + 1}`,
          outcome: 'completed',
        })
        db.conversationRepository.recordNativeEffects(started.run.id, 'settled')
      }
    } finally {
      db.close()
    }

    electronApp = await fixture.launch()
    const window = await electronApp.firstWindow()
    await setContentSize(electronApp, window, 1440, 920, 'wide')

    const sessionBtn = window.getByRole('button', { name: 'Unified Scrollbars E2E', exact: true })
    await expect(sessionBtn).toBeVisible()
    await sessionBtn.click()

    const transcript = window.locator('[data-pact-transcript-scroll]')
    await expect(transcript).toBeVisible()
    await expect
      .poll(() => transcript.evaluate((el) => el.scrollHeight > el.clientHeight + 200))
      .toBe(true)

    // 1. Zero horizontal layout shift & zero native double-scrollbar width across all OS viewports.
    const layoutMetrics = await window.evaluate(() => {
      const vp = document.querySelector<HTMLElement>('[data-pact-transcript-scroll]')!
      const inner = vp.firstElementChild!
      const before = inner.getBoundingClientRect()
      vp.scrollTop = Math.max(0, vp.scrollTop - 160)
      vp.dispatchEvent(new Event('scroll'))
      const after = inner.getBoundingClientRect()
      const leakyCount = [
        ...document.querySelectorAll<HTMLElement>('[data-overlayscrollbars-viewport]'),
      ].filter(
        (el) => el.offsetWidth - el.clientWidth > 0 || el.offsetHeight - el.clientHeight > 0,
      ).length
      return {
        shiftX: Math.abs(after.x - before.x),
        shiftW: Math.abs(after.width - before.width),
        leakyCount,
      }
    })
    expect(layoutMetrics).toEqual({ shiftX: 0, shiftW: 0, leakyCount: 0 })

    // 2. Dragging the transcript OS handle upward disengages sticky-to-bottom without snapping back.
    await transcript.evaluate((el) => {
      el.scrollTop = el.scrollHeight
      el.dispatchEvent(new Event('scroll'))
    })
    const handleBox = await window
      .locator('[data-pact-transcript-scroll]')
      .locator('..')
      .locator('> .os-scrollbar-vertical .os-scrollbar-handle')
      .boundingBox()
    expect(handleBox).not.toBeNull()
    const startScrollTop = await transcript.evaluate((el) => el.scrollTop)
    await window.mouse.move(
      handleBox!.x + handleBox!.width / 2,
      handleBox!.y + handleBox!.height / 2,
    )
    await window.mouse.down()
    await window.mouse.move(
      handleBox!.x + handleBox!.width / 2,
      Math.max(80, handleBox!.y + handleBox!.height / 2 - 220),
      { steps: 8 },
    )
    await window.mouse.up()
    await window.waitForTimeout(550)
    const afterDragScrollTop = await transcript.evaluate((el) => el.scrollTop)
    expect(afterDragScrollTop).toBeLessThan(startScrollTop - 200)

    // 3. Two-stage hover: transparent track, 5px on edge track hover -> 6.5px on direct handle hover.
    await window.mouse.move(400, 400)
    await expect
      .poll(() =>
        window.evaluate(() => {
          const bar = document
            .querySelector<HTMLElement>('[data-pact-transcript-scroll]')
            ?.parentElement?.querySelector<HTMLElement>(':scope > .os-scrollbar-vertical')
          return bar ? getComputedStyle(bar).opacity : null
        }),
      )
      .toBe('0')
    const hoverPoints = await window.evaluate(() => {
      const host = document.querySelector<HTMLElement>(
        '[data-pact-transcript-scroll]',
      )!.parentElement!
      const bar = host.querySelector<HTMLElement>(':scope > .os-scrollbar-vertical')!
      const handle = bar.querySelector<HTMLElement>('.os-scrollbar-handle')!
      const barRect = bar.getBoundingClientRect()
      const handleRect = handle.getBoundingClientRect()
      const edgeY =
        handleRect.bottom + 80 < barRect.bottom
          ? Math.min(barRect.bottom - 20, handleRect.bottom + 80)
          : Math.max(barRect.top + 20, handleRect.top - 80)
      return {
        edgeX: barRect.left + barRect.width / 2,
        edgeY,
      }
    })
    await window.mouse.move(hoverPoints.edgeX, hoverPoints.edgeY)
    await expect
      .poll(() =>
        window.evaluate(() => {
          const bar = document
            .querySelector<HTMLElement>('[data-pact-transcript-scroll]')!
            .parentElement!.querySelector<HTMLElement>(':scope > .os-scrollbar-vertical')!
          const track = bar.querySelector<HTMLElement>('.os-scrollbar-track')!
          const handle = bar.querySelector<HTMLElement>('.os-scrollbar-handle')!
          return {
            opacity: getComputedStyle(bar).opacity,
            trackBg: getComputedStyle(track).backgroundColor,
            width: getComputedStyle(handle).width,
          }
        }),
      )
      .toEqual({ opacity: '1', trackBg: 'rgba(0, 0, 0, 0)', width: '5px' })

    await window
      .locator('[data-pact-transcript-scroll]')
      .locator('..')
      .locator('> .os-scrollbar-vertical .os-scrollbar-handle')
      .hover({ force: true })
    await expect
      .poll(() =>
        window.evaluate(() => {
          const bar = document
            .querySelector<HTMLElement>('[data-pact-transcript-scroll]')!
            .parentElement!.querySelector<HTMLElement>(':scope > .os-scrollbar-vertical')!
          const track = bar.querySelector<HTMLElement>('.os-scrollbar-track')!
          const handle = bar.querySelector<HTMLElement>('.os-scrollbar-handle')!
          return {
            trackBg: getComputedStyle(track).backgroundColor,
            width: getComputedStyle(handle).width,
          }
        }),
      )
      .toEqual({ trackBg: 'rgba(0, 0, 0, 0)', width: '6.5px' })
    await window.mouse.move(400, 400)

    // 3b. Sidebar scrollbar stays flush to right edge, clear of rows, and coexists with resize separator.
    const sidebarViewport = window.locator(
      '#workspace-navigation [data-overlayscrollbars-viewport]',
    )
    await expect
      .poll(() => sidebarViewport.evaluate((el) => el.scrollHeight > el.clientHeight + 120))
      .toBe(true)
    await sidebarViewport.evaluate((el) => {
      el.scrollTop = 48
      el.dispatchEvent(new Event('scroll'))
    })
    const sidebarMetrics = await window.evaluate(() => {
      const panel = document.querySelector<HTMLElement>('#workspace-navigation')!
      const host = panel.querySelector<HTMLElement>('[data-overlayscrollbars~="host"]')!
      const viewport = panel.querySelector<HTMLElement>('[data-overlayscrollbars-viewport]')!
      const handle = host.querySelector<HTMLElement>(
        ':scope > .os-scrollbar-vertical .os-scrollbar-handle',
      )!
      const rows = [...viewport.querySelectorAll<HTMLElement>('li[data-nav-key]')]
      const panelRect = panel.getBoundingClientRect()
      const hostRect = host.getBoundingClientRect()
      const handleRect = handle.getBoundingClientRect()
      const maxRowRight = Math.max(...rows.map((row) => row.getBoundingClientRect().right))
      return {
        insetAttr: host.getAttribute('data-pact-scroll-inset'),
        hostRightGap: Math.abs(panelRect.right - hostRect.right),
        handleRightGap: panelRect.right - handleRect.right,
        rowClearance: handleRect.left - maxRowRight,
        handleWidth: handleRect.width,
        horizontalOverflow: viewport.scrollWidth - viewport.clientWidth,
        handleCenter: {
          x: handleRect.left + handleRect.width / 2,
          y: handleRect.top + handleRect.height / 2,
        },
      }
    })
    expect(sidebarMetrics.insetAttr).toBe('sidebar')
    expect(sidebarMetrics.hostRightGap).toBeLessThanOrEqual(0.5)
    expect(sidebarMetrics.handleRightGap).toBeLessThanOrEqual(2.5)
    expect(sidebarMetrics.rowClearance).toBeGreaterThanOrEqual(1.5)
    expect(sidebarMetrics.handleWidth).toBe(3)
    expect(sidebarMetrics.horizontalOverflow).toBeLessThanOrEqual(0)

    await window.mouse.move(sidebarMetrics.handleCenter.x, sidebarMetrics.handleCenter.y)
    await expect
      .poll(() =>
        window.evaluate(() => {
          const panel = document.querySelector<HTMLElement>('#workspace-navigation')!
          const host = panel.querySelector<HTMLElement>('[data-overlayscrollbars~="host"]')!
          const viewport = panel.querySelector<HTMLElement>('[data-overlayscrollbars-viewport]')!
          const handle = host.querySelector<HTMLElement>(
            ':scope > .os-scrollbar-vertical .os-scrollbar-handle',
          )!
          const rows = [...viewport.querySelectorAll<HTMLElement>('li[data-nav-key]')]
          const maxRowRight = Math.max(...rows.map((row) => row.getBoundingClientRect().right))
          return {
            width: getComputedStyle(handle).width,
            cursor: getComputedStyle(handle).cursor,
            clearance: handle.getBoundingClientRect().left - maxRowRight,
          }
        }),
      )
      .toEqual({
        width: '4.5px',
        cursor: 'default',
        clearance: expect.any(Number),
      })
    const hoverClearance = await window.evaluate(() => {
      const panel = document.querySelector<HTMLElement>('#workspace-navigation')!
      const host = panel.querySelector<HTMLElement>('[data-overlayscrollbars~="host"]')!
      const viewport = panel.querySelector<HTMLElement>('[data-overlayscrollbars-viewport]')!
      const handle = host.querySelector<HTMLElement>(
        ':scope > .os-scrollbar-vertical .os-scrollbar-handle',
      )!
      const rows = [...viewport.querySelectorAll<HTMLElement>('li[data-nav-key]')]
      const maxRowRight = Math.max(...rows.map((row) => row.getBoundingClientRect().right))
      return handle.getBoundingClientRect().left - maxRowRight
    })
    expect(hoverClearance).toBeGreaterThanOrEqual(1.5)

    const beforeSidebarDrag = await window.evaluate(() => {
      const panel = document.querySelector<HTMLElement>('#workspace-navigation')!
      const viewport = panel.querySelector<HTMLElement>('[data-overlayscrollbars-viewport]')!
      return { panelWidth: panel.getBoundingClientRect().width, scrollTop: viewport.scrollTop }
    })
    // Drag diagonally (left + down) so accidental react-resizable-panels capture would visibly shrink panelWidth.
    await window.mouse.down()
    await window.mouse.move(
      sidebarMetrics.handleCenter.x - 40,
      sidebarMetrics.handleCenter.y + 90,
      {
        steps: 8,
      },
    )
    await window.mouse.up()
    const afterSidebarHandleDrag = await window.evaluate(() => {
      const panel = document.querySelector<HTMLElement>('#workspace-navigation')!
      const viewport = panel.querySelector<HTMLElement>('[data-overlayscrollbars-viewport]')!
      return { panelWidth: panel.getBoundingClientRect().width, scrollTop: viewport.scrollTop }
    })
    expect(
      Math.abs(afterSidebarHandleDrag.panelWidth - beforeSidebarDrag.panelWidth),
    ).toBeLessThanOrEqual(1)
    expect(afterSidebarHandleDrag.scrollTop).toBeGreaterThan(beforeSidebarDrag.scrollTop + 40)

    const sepPoint = await window.evaluate(() => {
      const sep = document.querySelector<HTMLElement>(
        '#workspace-navigation + .workspace-separator',
      )!
      const handle = document.querySelector<HTMLElement>(
        '#workspace-navigation [data-overlayscrollbars~="host"] > .os-scrollbar-vertical .os-scrollbar-handle',
      )!
      const sr = sep.getBoundingClientRect()
      const hr = handle.getBoundingClientRect()
      const y = sr.top + 16 < hr.top - 10 ? sr.top + 16 : sr.bottom - 16
      return { x: sr.left + sr.width / 2, y }
    })
    await window.mouse.move(sepPoint.x, sepPoint.y)
    await window.mouse.down()
    await window.mouse.move(sepPoint.x + 36, sepPoint.y, { steps: 6 })
    await window.mouse.up()
    const resizedWidth = await window
      .locator('#workspace-navigation')
      .evaluate((el) => el.getBoundingClientRect().width)
    expect(resizedWidth).toBeGreaterThan(afterSidebarHandleDrag.panelWidth + 20)

    // Double-clicking the visible sidebar handle must NOT reset panel width; double-clicking the separator outside it DOES.
    const resizedHandleCenter = await window.evaluate(() => {
      const handle = document.querySelector<HTMLElement>(
        '#workspace-navigation [data-overlayscrollbars~="host"] > .os-scrollbar-vertical .os-scrollbar-handle',
      )!
      const r = handle.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })
    await window.mouse.dblclick(resizedHandleCenter.x, resizedHandleCenter.y)
    const widthAfterHandleDblClick = await window
      .locator('#workspace-navigation')
      .evaluate((el) => el.getBoundingClientRect().width)
    expect(Math.abs(widthAfterHandleDblClick - resizedWidth)).toBeLessThanOrEqual(1)

    await window.mouse.dblclick(sepPoint.x + 36, sepPoint.y)
    await expect
      .poll(() =>
        window.locator('#workspace-navigation').evaluate((el) => el.getBoundingClientRect().width),
      )
      .toBeLessThan(resizedWidth - 15)

    await sidebarViewport.evaluate((el) => {
      el.scrollTop = 0
      el.dispatchEvent(new Event('scroll'))
    })

    // 4. Sidebar menu stays open when pointerdown hits its .os-scrollbar.
    await sessionBtn.hover()
    await window
      .getByRole('button', { name: 'Session Unified Scrollbars E2E actions', exact: true })
      .click()
    await expect(
      window.locator('body > [data-overlayscrollbars~="host"] [role="menu"]'),
    ).toBeVisible()
    const menuStayedOpen = await window.evaluate(() => {
      const host = document.querySelector<HTMLElement>('body > [data-overlayscrollbars~="host"]')
      const scrollbar = host?.querySelector<HTMLElement>(':scope > .os-scrollbar-vertical')
      scrollbar?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }))
      return (
        Boolean(scrollbar) &&
        Boolean(document.querySelector('body > [data-overlayscrollbars~="host"] [role="menu"]'))
      )
    })
    expect(menuStayedOpen).toBe(true)
    await window.keyboard.press('Escape')

    // 5. ProjectHtmlViewer Desktop -> Mobile -> Desktop keeps iframe content alive with exact geometry.
    await window
      .getByRole('button', { name: /preview\.html/ })
      .first()
      .click()
    const iframe = window.locator('[data-pact-html-sandbox] iframe').first()
    await expect(iframe).toBeVisible()
    await expect(
      window.frameLocator('[data-pact-html-sandbox] iframe').first().locator('#probe-heading'),
    ).toHaveText('HTML Sandbox Alive')
    // Wait for the right ContextInspector entrance slide animation to settle before reading baseline geometry.
    await expect
      .poll(async () =>
        window.evaluate(() => {
          const panel = document.querySelector<HTMLElement>('[data-testid="workspace-context"]')
          return panel ? getComputedStyle(panel).transform : 'none'
        }),
      )
      .toBe('none')
    const desktopBeforeBox = await iframe.boundingBox()
    expect(desktopBeforeBox).not.toBeNull()

    await window
      .getByRole('button', { name: /Mobile/i })
      .first()
      .click()
    await expect(
      window.frameLocator('[data-pact-html-sandbox] iframe').first().locator('#probe-heading'),
    ).toHaveText('HTML Sandbox Alive')

    await window
      .getByRole('button', { name: /Desktop/i })
      .first()
      .click()
    await expect(
      window.frameLocator('[data-pact-html-sandbox] iframe').first().locator('#probe-heading'),
    ).toHaveText('HTML Sandbox Alive')
    const desktopAfterBox = await iframe.boundingBox()
    expect(desktopAfterBox).toEqual(desktopBeforeBox)
  } finally {
    if (electronApp) await quitPact(electronApp)
    await fixture.dispose()
  }
})
